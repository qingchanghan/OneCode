import React, { useEffect, useImperativeHandle, useRef } from 'react'
import { EditorState, Prec } from '@codemirror/state'
import { EditorView, keymap, placeholder as cmPlaceholder } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, indentLess, indentMore } from '@codemirror/commands'
import { markdown } from '@codemirror/lang-markdown'
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { tags } from '@lezer/highlight'
import {
  createDeferredReconfigState,
  createInitialSelection,
  createMarkdownEditorCompartments,
  flushDeferredReconfigs,
  planFontSizeReconfig,
  planPlaceholderReconfig,
  shouldAutoFocusEditor
} from './markdownInputLogic'

export type MarkdownFormatOp = 'bold' | 'italic' | 'code' | 'codeBlock' | 'link' | 'bullet' | 'quote' | 'table'

export interface MarkdownInputHandle {
  focus: () => void
  getText: () => string
  setText: (text: string) => void
  applyFormat: (op: MarkdownFormatOp) => void
}

interface MarkdownInputProps {
  initialValue: string
  placeholder: string
  fontSize: number
  autoFocus?: boolean
  onChange: (text: string) => void
  onSubmit: () => void
  onTogglePreview: () => void
  onPasteFiles: (files: File[]) => void
  onPasteClipboardFiles?: () => void
  onFocusChange?: (focused: boolean) => void
}

const mdHighlight = HighlightStyle.define([
  { tag: tags.heading, fontWeight: '600', color: 'var(--text-1)' },
  { tag: tags.processingInstruction, color: 'var(--accent)', opacity: '0.78' },
  { tag: tags.strong, fontWeight: '600' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.strikethrough, textDecoration: 'line-through', color: 'var(--text-3)' },
  { tag: tags.monospace, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', backgroundColor: 'var(--code-bg)', borderRadius: '4px' },
  { tag: tags.link, color: 'var(--accent)' },
  { tag: tags.url, color: 'var(--text-3)' },
  { tag: tags.quote, color: 'var(--text-2)' },
  { tag: tags.list, color: 'var(--accent)' }
])

function isInsideOpenFence(state: EditorState): boolean {
  const pos = state.selection.main.head
  const prefix = state.doc.sliceString(0, pos)
  let open = false
  for (const line of prefix.split('\n')) {
    const t = line.trim()
    if (t.startsWith('```') || t.startsWith('~~~')) open = !open
  }
  return open
}

function wrapRange(view: EditorView, left: string, right: string): boolean {
  const { from, to } = view.state.selection.main
  const sel = view.state.doc.sliceString(from, to)
  const before = from >= left.length ? view.state.doc.sliceString(from - left.length, from) : ''
  const after = to + right.length <= view.state.doc.length ? view.state.doc.sliceString(to, to + right.length) : ''
  if (before === left && after === right) {
    view.dispatch({
      changes: { from: from - left.length, to: to + right.length, insert: sel },
      selection: { anchor: from - left.length, head: from - left.length + sel.length }
    })
  } else {
    view.dispatch({
      changes: { from, to, insert: `${left}${sel}${right}` },
      selection: { anchor: from + left.length, head: from + left.length + sel.length }
    })
  }
  return true
}

function insertCodeBlock(view: EditorView): boolean {
  const { from, to } = view.state.selection.main
  const sel = view.state.doc.sliceString(from, to)
  const prevChar = from > 0 ? view.state.doc.sliceString(from - 1, from) : '\n'
  const lead = prevChar === '\n' ? '' : '\n'
  const prefix = `${lead}\`\`\`\n`
  const insert = `${prefix}${sel}\n\`\`\``
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: from + prefix.length, head: from + prefix.length + sel.length }
  })
  return true
}

function smartListNewline(view: EditorView): boolean {
  const { from, to } = view.state.selection.main
  if (from !== to) return false
  const line = view.state.doc.lineAt(from)
  const raw = line.text
  const checks: Array<[RegExp, (m: RegExpMatchArray) => string]> = [
    [/^(\s*[-*+]\s+\[[ xX]\]\s+)(.*)$/, (m) => m[1].replace(/\[[xX]\]/, '[ ]')],
    [/^(\s*[-*+]\s+)(.*)$/, (m) => m[1]],
    [/^(\s*)(\d+)(\.\s+)(.*)$/, (m) => `${m[1]}${Number(m[2]) + 1}. `],
    [/^(\s*>\s+)(.*)$/, (m) => m[1]]
  ]
  for (const [re, nextPrefix] of checks) {
    const m = raw.match(re)
    if (!m) continue
    const body = (m[m.length - 1] || '').trim()
    if (!body) {
      view.dispatch({ changes: { from: line.from, to: line.to, insert: '' } })
      return true
    }
    const insert = '\n' + nextPrefix(m)
    view.dispatch({
      changes: { from, to, insert },
      selection: { anchor: from + insert.length }
    })
    return true
  }
  return false
}

function buildEditorTheme(fontSize: number) {
  return EditorView.theme({
    '&': {
      backgroundColor: 'transparent',
      color: 'var(--text-1)',
      fontSize: `${fontSize}px`,
      maxHeight: '220px'
    },
    '.cm-scroller': {
      fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif',
      lineHeight: '1.58',
      overflowY: 'auto'
    },
    '.cm-content': {
      padding: '2px 0',
      caretColor: 'var(--accent)',
      minHeight: '24px'
    },
    '.cm-line': {
      padding: '0 2px'
    },
    '&.cm-focused': {
      outline: 'none'
    },
    '.cm-placeholder': {
      color: 'var(--text-3)'
    }
  })
}

export const MarkdownInput = React.forwardRef<MarkdownInputHandle, MarkdownInputProps>(
  ({ initialValue, placeholder, fontSize, autoFocus = true, onChange, onSubmit, onTogglePreview, onPasteFiles, onPasteClipboardFiles, onFocusChange }, ref) => {
    const hostRef = useRef<HTMLDivElement>(null)
    const viewRef = useRef<EditorView | null>(null)
    const compartmentsRef = useRef(createMarkdownEditorCompartments())
    const reconfigStateRef = useRef(createDeferredReconfigState(placeholder, fontSize))
    const initialMountRef = useRef({ initialValue, placeholder, fontSize, autoFocus })
    const cbRef = useRef({ onChange, onSubmit, onTogglePreview, onPasteFiles, onPasteClipboardFiles, onFocusChange })
    cbRef.current = { onChange, onSubmit, onTogglePreview, onPasteFiles, onPasteClipboardFiles, onFocusChange }

    useImperativeHandle(ref, () => ({
      focus: () => viewRef.current?.focus(),
      getText: () => viewRef.current?.state.doc.toString() || '',
      setText: (text: string) => {
        const v = viewRef.current
        if (!v) return
        const cur = v.state.doc.toString()
        if (cur === text) return
        v.dispatch({
          changes: { from: 0, to: cur.length, insert: text },
          selection: { anchor: text.length }
        })
      },
      applyFormat: (op: MarkdownFormatOp) => {
        const v = viewRef.current
        if (!v) return
        v.focus()
        if (op === 'bold') wrapRange(v, '**', '**')
        else if (op === 'italic') wrapRange(v, '*', '*')
        else if (op === 'code') wrapRange(v, '`', '`')
        else if (op === 'codeBlock') insertCodeBlock(v)
        else if (op === 'link') {
          const { from, to } = v.state.selection.main
          const sel = v.state.doc.sliceString(from, to) || '链接'
          const insert = `[${sel}](https://)`
          v.dispatch({
            changes: { from, to, insert },
            selection: { anchor: from + sel.length + 3, head: from + insert.length - 1 }
          })
        } else if (op === 'bullet' || op === 'quote') {
          const line = v.state.doc.lineAt(v.state.selection.main.head)
          const prefix = op === 'bullet' ? '- ' : '> '
          v.dispatch({ changes: { from: line.from, to: line.from, insert: prefix } })
        } else if (op === 'table') {
          const { from, to } = v.state.selection.main
          const tpl = `${from > 0 ? '\n' : ''}| 列 1 | 列 2 |\n|---|---|\n| 内容 | 内容 |`
          v.dispatch({ changes: { from, to, insert: tpl }, selection: { anchor: from + tpl.length } })
        }
      }
    }))

    useEffect(() => {
      if (!hostRef.current) return
      const customKeys = Prec.high(
        keymap.of([
          {
            key: 'Enter',
            run: (view) => {
              if (view.composing) return false
              if (isInsideOpenFence(view.state)) {
                const pos = view.state.selection.main.head
                view.dispatch({ changes: { from: pos, to: pos, insert: '\n' }, selection: { anchor: pos + 1 } })
                return true
              }
              cbRef.current.onSubmit()
              return true
            }
          },
          {
            key: 'Mod-Enter',
            run: (view) => {
              if (view.composing) return false
              cbRef.current.onSubmit()
              return true
            }
          },
          {
            key: 'Shift-Enter',
            run: (view) => {
              if (view.composing) return false
              if (smartListNewline(view)) return true
              const { from, to } = view.state.selection.main
              view.dispatch({ changes: { from, to, insert: '\n' }, selection: { anchor: from + 1 } })
              return true
            }
          },
          { key: 'Mod-b', run: (v) => wrapRange(v, '**', '**') },
          { key: 'Mod-i', run: (v) => wrapRange(v, '*', '*') },
          { key: 'Mod-e', run: (v) => wrapRange(v, '`', '`') },
          { key: 'Mod-Shift-c', run: (v) => insertCodeBlock(v) },
          {
            key: 'Mod-k',
            run: (v) => {
              const { from, to } = v.state.selection.main
              const sel = v.state.doc.sliceString(from, to) || '链接'
              const insert = `[${sel}](https://)`
              v.dispatch({
                changes: { from, to, insert },
                selection: { anchor: from + sel.length + 3, head: from + insert.length - 1 }
              })
              return true
            }
          },
          {
            key: 'Mod-Shift-p',
            run: () => {
              cbRef.current.onTogglePreview()
              return true
            }
          },
          { key: 'Tab', run: indentMore },
          { key: 'Shift-Tab', run: indentLess }
        ])
      )

      const { initialValue: mountDoc, placeholder: mountPlaceholder, fontSize: mountFontSize, autoFocus: mountAutoFocus } =
        initialMountRef.current
      const compartments = compartmentsRef.current
      reconfigStateRef.current = createDeferredReconfigState(mountPlaceholder, mountFontSize)

      const state = EditorState.create({
        doc: mountDoc,
        selection: createInitialSelection(mountDoc),
        extensions: [
          history(),
          markdown(),
          syntaxHighlighting(mdHighlight),
          EditorView.lineWrapping,
          compartments.placeholder.of(cmPlaceholder(mountPlaceholder)),
          customKeys,
          keymap.of([...defaultKeymap, ...historyKeymap]),
          compartments.theme.of(buildEditorTheme(mountFontSize)),
          EditorView.updateListener.of((u) => {
            if (u.docChanged) {
              cbRef.current.onChange(u.state.doc.toString())
            }
          }),
          EditorView.domEventHandlers({
            compositionend: (_event, view) => {
              requestAnimationFrame(() => {
                if (viewRef.current !== view) return
                cbRef.current.onChange(view.state.doc.toString())
                const effects = flushDeferredReconfigs(
                  reconfigStateRef.current,
                  compartments,
                  cmPlaceholder,
                  buildEditorTheme
                )
                if (effects.length > 0) view.dispatch({ effects })
              })
            },
            focus: () => {
              cbRef.current.onFocusChange?.(true)
            },
            blur: () => {
              cbRef.current.onFocusChange?.(false)
            },
            paste: (event) => {
              // On macOS Electron, Finder Cmd+C puts real file paths in NSFilenamesPboardType / public.file-url
              // while DOM clipboardData often only carries the filename text. Check native Finder clipboard first!
              if (cbRef.current.onPasteClipboardFiles && window.onecode.hasClipboardFiles?.()) {
                event.preventDefault()
                cbRef.current.onPasteClipboardFiles()
                return true
              }
              const items = Array.from(event.clipboardData?.items || [])
              const files = items
                .filter((it) => it.kind === 'file')
                .map((it) => it.getAsFile())
                .filter((f): f is File => Boolean(f))
              if (files.length > 0) {
                event.preventDefault()
                cbRef.current.onPasteFiles(files)
                return true
              }
              return false
            }
          })
        ]
      })

      const view = new EditorView({ state, parent: hostRef.current })
      viewRef.current = view
      const activeEl = document.activeElement
      if (
        shouldAutoFocusEditor(
          mountAutoFocus,
          activeEl instanceof HTMLElement ? activeEl : null,
          activeEl === document.body
        )
      ) {
        view.focus()
      }
      return () => {
        view.destroy()
        viewRef.current = null
      }
    }, [])

    // Dynamically update placeholder via Compartment without destroying EditorView or moving cursor
    useEffect(() => {
      const view = viewRef.current
      if (!view) return
      const effects = planPlaceholderReconfig(
        reconfigStateRef.current,
        compartmentsRef.current,
        placeholder,
        view.composing,
        cmPlaceholder
      )
      if (effects.length > 0) view.dispatch({ effects })
    }, [placeholder])

    // Dynamically update font size theme via Compartment without destroying EditorView or moving cursor
    useEffect(() => {
      const view = viewRef.current
      if (!view) return
      const effects = planFontSizeReconfig(
        reconfigStateRef.current,
        compartmentsRef.current,
        fontSize,
        view.composing,
        buildEditorTheme
      )
      if (effects.length > 0) view.dispatch({ effects })
    }, [fontSize])

    return <div ref={hostRef} className="w-full" />
  }
)
