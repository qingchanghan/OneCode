import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { EditorSelection, EditorState, Facet } from '../desktop/node_modules/@codemirror/state/dist/index.js'
import { history, undo } from '../desktop/node_modules/@codemirror/commands/dist/index.js'
import {
  createDeferredReconfigState,
  createInitialSelection,
  createMarkdownEditorCompartments,
  flushDeferredReconfigs,
  planFontSizeReconfig,
  planPlaceholderReconfig,
  shouldAutoFocusEditor
} from '../desktop/src/renderer/components/composer/markdownInputLogic.ts'

const placeholderFacet = Facet.define({ combine: (vals) => vals[vals.length - 1] ?? '' })
const fontSizeFacet = Facet.define({ combine: (vals) => vals[vals.length - 1] ?? 13.5 })

const makePlaceholderExt = (text) => placeholderFacet.of(text)
const makeThemeExt = (size) => fontSizeFacet.of(size)

test('Compartment reconfiguration for placeholder and fontSize preserves caret, range selection, doc, and undo history', () => {
  const compartments = createMarkdownEditorCompartments()
  const reconfigState = createDeferredReconfigState('给 Codex 发消息', 13.5)

  let state = EditorState.create({
    doc: '请排查焦点跳动问题',
    selection: createInitialSelection('请排查焦点跳动问题'),
    extensions: [
      history(),
      compartments.placeholder.of(makePlaceholderExt('给 Codex 发消息')),
      compartments.theme.of(makeThemeExt(13.5))
    ]
  })

  // Initial selection starts at end of saved draft (not 0)
  assert.equal(state.selection.main.anchor, 9)
  assert.equal(state.selection.main.head, 9)

  // User moves cursor to middle (pos 3) and types "输入"
  state = state.update({
    changes: { from: 3, to: 3, insert: '输入' },
    selection: EditorSelection.cursor(5)
  }).state
  assert.equal(state.doc.toString(), '请排查输入焦点跳动问题')
  assert.equal(state.selection.main.head, 5)

  // Session transitions idle -> running -> idle repeatedly (placeholder changes)
  for (const nextPlaceholder of [
    '补充或纠正当前轮（发送将引导当前轮）',
    '给 Codex 发消息',
    '补充或纠正当前轮（发送将引导当前轮）',
    '等待当前轮完成…',
    '给 Codex 发消息'
  ]) {
    const effects = planPlaceholderReconfig(
      reconfigState,
      compartments,
      nextPlaceholder,
      false,
      makePlaceholderExt
    )
    assert.equal(effects.length, 1)
    state = state.update({ effects }).state
    assert.equal(state.facet(placeholderFacet), nextPlaceholder)
    // Cursor MUST stay at position 5 and NEVER jump to 0
    assert.equal(state.selection.main.anchor, 5)
    assert.equal(state.selection.main.head, 5)
    assert.equal(state.doc.toString(), '请排查输入焦点跳动问题')
  }

  // Range selection + fontSize change preserves exact range selection
  state = state.update({ selection: EditorSelection.range(2, 7) }).state
  const fontEffects = planFontSizeReconfig(reconfigState, compartments, 15, false, makeThemeExt)
  assert.equal(fontEffects.length, 1)
  state = state.update({ effects: fontEffects }).state
  assert.equal(state.facet(fontSizeFacet), 15)
  assert.equal(state.selection.main.anchor, 2)
  assert.equal(state.selection.main.head, 7)

  // Undo history survived all placeholder & fontSize reconfigurations
  let dispatched = null
  const ran = undo({
    state,
    dispatch: (tr) => {
      dispatched = tr
    }
  })
  assert.equal(ran, true)
  assert.equal(dispatched.state.doc.toString(), '请排查焦点跳动问题')
})

test('IME composition defers placeholder/fontSize reconfiguration until compositionend without losing cursor', () => {
  const compartments = createMarkdownEditorCompartments()
  const reconfigState = createDeferredReconfigState('给 Codex 发消息', 13.5)

  let state = EditorState.create({
    doc: '你好',
    selection: EditorSelection.cursor(2),
    extensions: [
      compartments.placeholder.of(makePlaceholderExt('给 Codex 发消息')),
      compartments.theme.of(makeThemeExt(13.5))
    ]
  })

  // While composing (Chinese IME active), placeholder & fontSize changes must NOT dispatch
  const duringIme1 = planPlaceholderReconfig(
    reconfigState,
    compartments,
    '补充或纠正当前轮（发送将引导当前轮）',
    true,
    makePlaceholderExt
  )
  const duringIme2 = planFontSizeReconfig(reconfigState, compartments, 16, true, makeThemeExt)
  assert.deepEqual(duringIme1, [])
  assert.deepEqual(duringIme2, [])
  assert.equal(state.facet(placeholderFacet), '给 Codex 发消息')
  assert.equal(state.facet(fontSizeFacet), 13.5)

  // User commits Chinese text at cursor 2 -> cursor moves to 4
  state = state.update({
    changes: { from: 2, to: 2, insert: '世界' },
    selection: EditorSelection.cursor(4)
  }).state

  // Flush deferred reconfigs on compositionend
  const flushed = flushDeferredReconfigs(reconfigState, compartments, makePlaceholderExt, makeThemeExt)
  assert.equal(flushed.length, 2)
  state = state.update({ effects: flushed }).state
  assert.equal(state.facet(placeholderFacet), '补充或纠正当前轮（发送将引导当前轮）')
  assert.equal(state.facet(fontSizeFacet), 16)
  assert.equal(state.selection.main.head, 4)

  // Subsequent flush is a no-op
  assert.deepEqual(flushDeferredReconfigs(reconfigState, compartments, makePlaceholderExt, makeThemeExt), [])

  // If placeholder flips A -> B -> A during composition, flushing emits 0 redundant effects
  assert.deepEqual(planPlaceholderReconfig(reconfigState, compartments, '临时', true, makePlaceholderExt), [])
  assert.deepEqual(
    planPlaceholderReconfig(reconfigState, compartments, '补充或纠正当前轮（发送将引导当前轮）', true, makePlaceholderExt),
    []
  )
  assert.deepEqual(flushDeferredReconfigs(reconfigState, compartments, makePlaceholderExt, makeThemeExt), [])
})

test('shouldAutoFocusEditor prevents stealing focus from active inputs or other composers', () => {
  assert.equal(shouldAutoFocusEditor(false, null, true), false)
  assert.equal(shouldAutoFocusEditor(true, null, false), true)
  assert.equal(shouldAutoFocusEditor(true, { tagName: 'BODY', isContentEditable: false }, true), true)
  assert.equal(shouldAutoFocusEditor(true, { tagName: 'BUTTON', isContentEditable: false }, false), true)

  // Active CodeMirror contentEditable (e.g. Lead composer while Worker mounts)
  assert.equal(shouldAutoFocusEditor(true, { tagName: 'DIV', isContentEditable: true }, false), false)
  // Active search input / textarea / select
  assert.equal(shouldAutoFocusEditor(true, { tagName: 'INPUT', isContentEditable: false }, false), false)
  assert.equal(shouldAutoFocusEditor(true, { tagName: 'TEXTAREA', isContentEditable: false }, false), false)
  assert.equal(shouldAutoFocusEditor(true, { tagName: 'SELECT', isContentEditable: false }, false), false)
})

test('MarkdownInput mounts EditorView once without recreating on placeholder or fontSize changes', () => {
  const src = readFileSync(
    new URL('../desktop/src/renderer/components/composer/MarkdownInput.tsx', import.meta.url),
    'utf8'
  )
  assert.doesNotMatch(src, /\},\s*\[placeholder,\s*fontSize\]\)/)
  assert.match(src, /new EditorView\(\{ state, parent: hostRef\.current \}\)/)
  assert.match(src, /planPlaceholderReconfig\(/)
  assert.match(src, /planFontSizeReconfig\(/)
  assert.match(src, /flushDeferredReconfigs\(/)
})
