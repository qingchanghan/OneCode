import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import {
  deleteTabScrollTops,
  getTabScrollTop,
  setTabScrollTop
} from '../desktop/src/renderer/lib/fileTabsLogic.ts'
import {
  computeCodeVirtualWindow,
  setsHaveSameElements
} from '../desktop/src/renderer/lib/perfLogic.ts'
import {
  buildLineTokensCacheKey,
  clearLineTokensCache,
  getCachedLineTokens,
  setCachedLineTokens
} from '../desktop/src/renderer/components/markdown/shiki.ts'

function collectTsxFiles(dir) {
  const out = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) out.push(...collectTsxFiles(full))
    else if (entry.endsWith('.tsx') || entry.endsWith('.ts')) out.push(full)
  }
  return out
}

test('zero bare useWorkspaceStore() calls remain anywhere in desktop/src/renderer/', () => {
  const rendererDir = fileURLToPath(new URL('../desktop/src/renderer', import.meta.url))
  const files = collectTsxFiles(rendererDir)
  const offenders = []
  for (const f of files) {
    const src = readFileSync(f, 'utf8')
    if (/useWorkspaceStore\(\s*\)/.test(src)) {
      offenders.push(f)
    }
  }
  assert.deepEqual(offenders, [], `Found bare useWorkspaceStore() calls: ${offenders.join(', ')}`)
})

test('setsHaveSameElements avoids unnecessary Set churn for identical keys and detects additions/removals/duplicates', () => {
  const empty = new Set()
  assert.equal(setsHaveSameElements(empty, []), true)
  assert.equal(setsHaveSameElements(empty, ['a']), false)

  const s = new Set(['a', 'b', 'c'])
  assert.equal(setsHaveSameElements(s, ['c', 'a', 'b']), true)
  assert.equal(setsHaveSameElements(s, ['a', 'b', 'c', 'a']), true)
  assert.equal(setsHaveSameElements(s, ['a', 'b']), false)
  assert.equal(setsHaveSameElements(s, ['a', 'b', 'd']), false)
  assert.equal(setsHaveSameElements(s, ['a', 'a', 'b']), false)
  assert.equal(setsHaveSameElements(s, []), false)
})

test('non-reactive tab scrollTop cache stores, restores, clears zero/invalid values, and deletes closed tab IDs', () => {
  deleteTabScrollTops(['t-a', 't-b'])
  assert.equal(getTabScrollTop('t-a'), 0)
  assert.equal(getTabScrollTop(null), 0)

  setTabScrollTop('t-a', 480)
  setTabScrollTop('t-b', 1240)
  assert.equal(getTabScrollTop('t-a'), 480)
  assert.equal(getTabScrollTop('t-b'), 1240)

  // Non-positive or NaN removes entry cleanly
  setTabScrollTop('t-a', 0)
  assert.equal(getTabScrollTop('t-a'), 0)
  setTabScrollTop('t-b', Number.NaN)
  assert.equal(getTabScrollTop('t-b'), 0)

  setTabScrollTop('t-a', 300)
  setTabScrollTop('t-b', 600)
  deleteTabScrollTops(['t-a'])
  assert.equal(getTabScrollTop('t-a'), 0)
  assert.equal(getTabScrollTop('t-b'), 600)
  deleteTabScrollTops(['t-b'])
})

test('Shiki lineTokens LRU cache hits, refreshes recency, and evicts oldest entry beyond maxEntries', () => {
  clearLineTokensCache()
  const k1 = buildLineTokensCacheKey('const a = 1', 'typescript', true)
  const k2 = buildLineTokensCacheKey('const b = 2', 'typescript', true)
  const k3 = buildLineTokensCacheKey('const c = 3', 'typescript', true)
  const k4 = buildLineTokensCacheKey('const a = 1', 'typescript', false)
  assert.notEqual(k1, k4)

  const v1 = [[{ content: 'a' }]]
  const v2 = [[{ content: 'b' }]]
  const v3 = [[{ content: 'c' }]]
  setCachedLineTokens(k1, v1, 2)
  setCachedLineTokens(k2, v2, 2)
  // Touch k1 to refresh its recency -> k2 becomes oldest
  assert.equal(getCachedLineTokens(k1), v1)
  // Insert k3 with cap 2 -> k2 should be evicted, k1 and k3 retained
  setCachedLineTokens(k3, v3, 2)
  assert.equal(getCachedLineTokens(k2), undefined)
  assert.equal(getCachedLineTokens(k1), v1)
  assert.equal(getCachedLineTokens(k3), v3)
  clearLineTokensCache()
})

test('computeCodeVirtualWindow computes bounded slice, overscan, and accurate top/bottom spacer heights', () => {
  // Top of a 2000-line file
  const topWin = computeCodeVirtualWindow({
    totalLines: 2000,
    scrollTop: 0,
    viewportHeight: 600,
    lineHeightPx: 20,
    overscan: 40
  })
  assert.equal(topWin.startIdx, 0)
  assert.equal(topWin.endIdx, 70) // 30 visible + 40 overscan
  assert.equal(topWin.topSpacerPx, 0)
  assert.equal(topWin.bottomSpacerPx, (2000 - 70) * 20)

  // Middle of a 2000-line file (scrolled to line 1000)
  const midWin = computeCodeVirtualWindow({
    totalLines: 2000,
    scrollTop: 1000 * 20,
    viewportHeight: 600,
    lineHeightPx: 20,
    overscan: 40
  })
  assert.equal(midWin.startIdx, 960)
  assert.equal(midWin.endIdx, 1070)
  assert.equal(midWin.topSpacerPx, 960 * 20)
  assert.equal(midWin.bottomSpacerPx, (2000 - 1070) * 20)
  // Total height invariant: topSpacer + rendered + bottomSpacer === totalLines * lineHeight
  assert.equal(
    midWin.topSpacerPx + (midWin.endIdx - midWin.startIdx) * 20 + midWin.bottomSpacerPx,
    2000 * 20
  )

  // Empty file
  assert.deepEqual(
    computeCodeVirtualWindow({ totalLines: 0, scrollTop: 0, viewportHeight: 600, lineHeightPx: 20 }),
    { startIdx: 0, endIdx: 0, topSpacerPx: 0, bottomSpacerPx: 0 }
  )
})

test('Renderer performance static wiring assertions: streaming isolation, thin modals, debounced draft, and non-reactive file scroll', () => {
  const appSrc = readFileSync(new URL('../desktop/src/renderer/App.tsx', import.meta.url), 'utf8')
  const workerSrc = readFileSync(
    new URL('../desktop/src/renderer/components/team/WorkerSessionPane.tsx', import.meta.url),
    'utf8'
  )
  const sidebarSrc = readFileSync(
    new URL('../desktop/src/renderer/components/Sidebar.tsx', import.meta.url),
    'utf8'
  )
  const transcriptSrc = readFileSync(
    new URL('../desktop/src/renderer/components/transcript/TranscriptPanel.tsx', import.meta.url),
    'utf8'
  )
  const mdSrc = readFileSync(
    new URL('../desktop/src/renderer/components/markdown/MarkdownView.tsx', import.meta.url),
    'utf8'
  )
  const composerSrc = readFileSync(
    new URL('../desktop/src/renderer/components/composer/ComposerPanel.tsx', import.meta.url),
    'utf8'
  )
  const previewSrc = readFileSync(
    new URL('../desktop/src/renderer/components/rightpane/FilePreviewPane.tsx', import.meta.url),
    'utf8'
  )
  const modalsSrc = readFileSync(
    new URL('../desktop/src/renderer/components/Modals.tsx', import.meta.url),
    'utf8'
  )

  // ConversationWorkspace & WorkerSessionPane no longer subscribe to liveDeltas
  assert.equal(/\bliveDeltas\b/.test(appSrc), false)
  assert.equal(/\bliveDeltas\b/.test(workerSrc), false)

  // Sidebar is memoized and never subscribes to high-frequency caches
  assert.match(sidebarSrc, /export const Sidebar: React\.FC<SidebarProps> = React\.memo\(/)
  assert.equal(/\bliveDeltas\b|\bhistoryCache\b|\bownerCache\b|\binfoCache\b|\bfileTabViewStates\b/.test(sidebarSrc), false)

  // TranscriptPanel isolates streaming into StreamingPreview, uses content-visibility, and coalesces rAF scroll
  assert.match(transcriptSrc, /const StreamingPreview:/)
  assert.match(transcriptSrc, /s\.liveDeltas\[sKey\]/)
  assert.match(transcriptSrc, /contentVisibility: 'auto'/)
  assert.match(transcriptSrc, /scheduleScrollToBottom/)
  assert.match(transcriptSrc, /isProgrammaticFollow/)

  // MarkdownView supports isStreaming and passes it to CodeBlock, MermaidBlock, StickyTable
  assert.match(mdSrc, /isStreaming\?: boolean/)
  assert.match(mdSrc, /<CodeBlock language=\{lang\} code=\{raw\} isStreaming=\{isStreaming\} \/>/)
  assert.match(mdSrc, /<MermaidBlock code=\{raw\} isStreaming=\{isStreaming\} \/>/)
  assert.match(mdSrc, /<StickyTable isStreaming=\{isStreaming\}>/)

  // ComposerPanel debounces setDraftText with flush on send/blur/switch
  assert.match(composerSrc, /scheduleDraftSave\(key, txt\)/)
  assert.match(composerSrc, /flushDraft\(\)/)

  // FilePreviewPane uses non-reactive setTabScrollTop & computeCodeVirtualWindow
  assert.match(previewSrc, /setTabScrollTop\(/)
  assert.match(previewSrc, /getTabScrollTop\(/)
  assert.match(previewSrc, /computeCodeVirtualWindow\(/)

  // Modals use thin-shell wrappers returning null before inner subscriptions mount
  assert.match(modalsSrc, /const QuickSwitcherModalInner/)
  assert.match(modalsSrc, /const SettingsModalInner/)
  assert.match(modalsSrc, /const AddHostModalInner/)
  assert.match(modalsSrc, /const PairingModalInner/)
})
