import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  MAX_DOCK_SCOPES,
  MAX_TABS_PER_SCOPE,
  activateFileTab,
  buildFileTabDedupKey,
  closeAllFileTabs,
  closeFileTab,
  closeOtherFileTabs,
  closeRightFileTabs,
  computeTabDisplayLabels,
  createDefaultScopeDock,
  deriveRightPaneFromScope,
  isTeamScopeKey,
  markTabIsDirectory,
  migrateSessionScopeToTeam,
  normalizeTabPath,
  openFileTabInScope,
  resolveDockScopeKey,
  setScopeActiveView,
  toggleScopeFileView,
  toggleScopeRightView,
  toggleScopeSideBySide,
  touchAndPruneScopeDocks
} from '../desktop/src/renderer/lib/fileTabsLogic.ts'

function makeTeam(id = 'team-1', host = 'local') {
  const leadKey = `${host}\u001fAntigravity\u001flead-1`
  const w1Key = `${host}\u001fCodex\u001fworker-1`
  const subKey = `${host}\u001fDeepSeek Harness\u001fsub-2`
  return {
    id,
    title: 'OneCode Team',
    host,
    rootKey: leadKey,
    status: 'active',
    workerMode: 'auto',
    allowedAgents: ['Codex', 'DeepSeek Harness', 'Antigravity'],
    nodes: [
      { sessionKey: leadKey, host, agent: 'Antigravity', sessionId: 'lead-1', alias: 'Lead', parentKey: null, depth: 0, addedAt: 1 },
      { sessionKey: w1Key, host, agent: 'Codex', sessionId: 'worker-1', alias: 'w1', parentKey: leadKey, depth: 1, addedAt: 2 },
      { sessionKey: subKey, host, agent: 'DeepSeek Harness', sessionId: 'sub-2', alias: 'sub', parentKey: w1Key, depth: 2, addedAt: 3 }
    ],
    maxTurns: null,
    usedTurns: 0,
    maxDepth: 2,
    maxNodes: 16,
    allowSubspawn: true,
    questionPolicy: 'parent_first',
    createdAt: 1,
    updatedAt: 1
  }
}

test('resolveDockScopeKey maps Lead, Workers, and cross-host aliases to shared team scope and falls back cleanly', () => {
  const team = makeTeam('alpha', 'dev-gpu')
  assert.equal(resolveDockScopeKey(null, [team]), 'global')
  assert.equal(resolveDockScopeKey('dev-gpu\u001fAntigravity\u001flead-1', [team]), 'team:alpha')
  assert.equal(resolveDockScopeKey('dev-gpu\u001fCodex\u001fworker-1', [team]), 'team:alpha')
  assert.equal(resolveDockScopeKey('dev-gpu\u001fDeepSeek Harness\u001fsub-2', [team]), 'team:alpha')
  // Cross-host relay alias fallback by agent + sessionId
  assert.equal(resolveDockScopeKey('mac-relay\u001fCodex\u001fworker-1', [team]), 'team:alpha')
  // Regular standalone session
  assert.equal(resolveDockScopeKey('local\u001fCodex\u001fsolo-1', [team]), 'session:local\u001fCodex\u001fsolo-1')
  assert.equal(isTeamScopeKey('team:alpha'), true)
  assert.equal(isTeamScopeKey('session:local\u001fCodex\u001fsolo-1'), false)
})

test('normalizeTabPath and buildFileTabDedupKey normalize relative paths, slashes, and host boundaries', () => {
  assert.equal(normalizeTabPath('src/index.ts', '/repo/'), '/repo/src/index.ts')
  assert.equal(normalizeTabPath('./src//nested/../index.ts', '/repo'), '/repo/src/index.ts')
  assert.equal(normalizeTabPath('/repo/src/index.ts/', '/repo'), '/repo/src/index.ts')
  assert.equal(normalizeTabPath('src\\app\\main.tsx', '/repo/'), '/repo/src/app/main.tsx')
  assert.equal(normalizeTabPath('~/docs//guide.md/'), '~/docs/guide.md')
  assert.equal(normalizeTabPath('~/'), '~')
  assert.equal(normalizeTabPath('/'), '/')

  // Same file expressed relatively vs absolutely produces identical dedupKey
  assert.equal(
    buildFileTabDedupKey('local', 'src/App.tsx', '/repo/'),
    buildFileTabDedupKey('local', '/repo/src//App.tsx', '/repo')
  )
  // Different hosts with same path produce distinct dedupKeys
  assert.notEqual(
    buildFileTabDedupKey('local', '/repo/src/App.tsx', '/repo'),
    buildFileTabDedupKey('remote-a', '/repo/src/App.tsx', '/repo')
  )
})

test('openFileTabInScope deduplicates, updates target/jumpSeq, supports inPlace without duplicates, and enforces 24-tab LRU cap', () => {
  let scope = createDefaultScopeDock(false)

  // Open new file via relative path
  const r1 = openFileTabInScope(
    scope,
    { host: 'local', path: 'src/a.ts', root: '/repo', line: 10 },
    { now: 100 }
  )
  scope = r1.scope
  assert.equal(scope.tabs.length, 1)
  assert.equal(scope.activeTabId, r1.tab.id)
  assert.equal(scope.activeView, 'file')
  assert.equal(r1.tab.jumpSeq, 1)

  // Re-open same file via absolute path with new line & comments -> dedupes, updates target, increments jumpSeq
  const r2 = openFileTabInScope(
    scope,
    {
      host: 'local',
      path: '/repo/src/a.ts',
      root: '/repo',
      line: 42,
      endLine: 50,
      comments: [{ title: 'Check', body: 'Fix null', file: 'src/a.ts', start: 42, end: 50 }],
      activeCommentIndex: 0
    },
    { now: 200 }
  )
  scope = r2.scope
  assert.equal(scope.tabs.length, 1)
  assert.equal(r2.tab.id, r1.tab.id)
  assert.equal(r2.tab.jumpSeq, 2)
  assert.equal(r2.tab.target.line, 42)
  assert.equal(r2.tab.target.comments?.length, 1)

  // Open directory tab, then navigate inPlace to another directory (keeps tab id, updates path & jumpSeq)
  const d1 = openFileTabInScope(
    scope,
    { host: 'local', path: '/repo/src', root: '/repo' },
    { isDirectory: true, now: 300 }
  )
  scope = d1.scope
  assert.equal(scope.tabs.length, 2)
  assert.equal(d1.tab.isDirectory, true)

  const d2 = openFileTabInScope(
    scope,
    { host: 'local', path: '/repo/src/components', root: '/repo' },
    { isDirectory: true, inPlace: true, now: 400 }
  )
  scope = d2.scope
  assert.equal(scope.tabs.length, 2)
  assert.equal(d2.tab.id, d1.tab.id)
  assert.equal(d2.tab.target.path, '/repo/src/components')
  assert.equal(d2.tab.jumpSeq, 2)

  // inPlace navigation to an already-open dedupKey activates existing tab without creating duplicates
  const d3 = openFileTabInScope(
    scope,
    { host: 'local', path: '/repo/src/a.ts', root: '/repo', line: 99 },
    { inPlace: true, now: 500 }
  )
  scope = d3.scope
  assert.equal(scope.tabs.length, 2)
  assert.equal(scope.activeTabId, r1.tab.id)
  assert.equal(d3.tab.jumpSeq, 3)

  // Enforce default MAX_TABS_PER_SCOPE (24) by evicting oldest non-active tabs
  let bulk = createDefaultScopeDock(false)
  const openedIds = []
  for (let i = 0; i < MAX_TABS_PER_SCOPE + 2; i++) {
    const res = openFileTabInScope(
      bulk,
      { host: 'local', path: `/repo/file-${i}.ts`, root: '/repo' },
      { now: 1000 + i * 10 }
    )
    bulk = res.scope
    openedIds.push(res.tab.id)
    if (i < MAX_TABS_PER_SCOPE) {
      assert.deepEqual(res.evictedTabIds, [])
    } else {
      assert.equal(res.evictedTabIds.length, 1)
      assert.equal(res.evictedTabIds[0], openedIds[i - MAX_TABS_PER_SCOPE])
    }
  }
  assert.equal(bulk.tabs.length, MAX_TABS_PER_SCOPE)
  assert.equal(bulk.tabs.some((t) => t.id === openedIds[0]), false)
  assert.equal(bulk.tabs.some((t) => t.id === openedIds[1]), false)
  assert.equal(bulk.activeTabId, openedIds[openedIds.length - 1])
})

test('closeFileTab neighbor selection, last-tab fallback (team vs non-team), closeOther, closeRight, closeAll, and markTabIsDirectory', () => {
  let scope = createDefaultScopeDock(false)
  const t1 = openFileTabInScope(scope, { host: 'local', path: '/repo/1.ts', root: '/repo' }, { now: 1 })
  scope = t1.scope
  const t2 = openFileTabInScope(scope, { host: 'local', path: '/repo/2.ts', root: '/repo' }, { now: 2 })
  scope = t2.scope
  const t3 = openFileTabInScope(scope, { host: 'local', path: '/repo/3.ts', root: '/repo' }, { now: 3 })
  scope = t3.scope
  const t4 = openFileTabInScope(scope, { host: 'local', path: '/repo/4.ts', root: '/repo' }, { now: 4 })
  scope = t4.scope

  // markTabIsDirectory
  scope = markTabIsDirectory(scope, t1.tab.id, true)
  assert.equal(scope.tabs[0].isDirectory, true)

  // Activate t2, then close t2 -> prefers right neighbor (t3)
  scope = activateFileTab(scope, t2.tab.id, 10)
  const cMid = closeFileTab(scope, t2.tab.id, false)
  scope = cMid.scope
  assert.deepEqual(cMid.removedTabIds, [t2.tab.id])
  assert.equal(scope.activeTabId, t3.tab.id)

  // Activate rightmost (t4), close t4 -> falls back to left neighbor (t3)
  scope = activateFileTab(scope, t4.tab.id, 20)
  const cRightmost = closeFileTab(scope, t4.tab.id, false)
  scope = cRightmost.scope
  assert.equal(scope.activeTabId, t3.tab.id)

  // closeRightFileTabs from t1 removes t3 and moves active to t1
  const cRight = closeRightFileTabs(scope, t1.tab.id)
  scope = cRight.scope
  assert.deepEqual(cRight.removedTabIds, [t3.tab.id])
  assert.equal(scope.tabs.length, 1)
  assert.equal(scope.activeTabId, t1.tab.id)

  // Closing last tab in non-team scope falls back to activeView: 'none'
  const cLastNonTeam = closeFileTab(scope, t1.tab.id, false)
  assert.equal(cLastNonTeam.scope.tabs.length, 0)
  assert.equal(cLastNonTeam.scope.activeTabId, null)
  assert.equal(cLastNonTeam.scope.activeView, 'none')

  // Closing last tab in Team merged scope falls back to activeView: 'workers'
  let teamScope = createDefaultScopeDock(true)
  const tw1 = openFileTabInScope(teamScope, { host: 'local', path: '/repo/a.ts', root: '/repo' }, { now: 1 })
  teamScope = tw1.scope
  const tw2 = openFileTabInScope(teamScope, { host: 'local', path: '/repo/b.ts', root: '/repo' }, { now: 2 })
  teamScope = tw2.scope
  const cOther = closeOtherFileTabs(teamScope, tw1.tab.id)
  teamScope = cOther.scope
  assert.deepEqual(cOther.removedTabIds, [tw2.tab.id])
  assert.equal(teamScope.tabs.length, 1)

  const cAllTeam = closeAllFileTabs(teamScope, true)
  assert.deepEqual(cAllTeam.removedTabIds, [tw1.tab.id])
  assert.equal(cAllTeam.scope.tabs.length, 0)
  assert.equal(cAllTeam.scope.activeView, 'workers')
})

test('toggleScopeFileView, toggleScopeRightView, setScopeActiveView, and toggleScopeSideBySide preserve tabs across transitions', () => {
  const dirTarget = { host: 'local', path: '/repo', root: '/repo' }
  const fileTarget = { host: 'local', path: '/repo/app.ts', root: '/repo' }

  // 1) Non-team: toggleScopeFileView with no tabs opens fallbackDirTarget
  let s = createDefaultScopeDock(false)
  s = toggleScopeFileView(s, dirTarget, false, { now: 10 }).scope
  assert.equal(s.activeView, 'file')
  assert.equal(s.tabs.length, 1)
  assert.equal(s.tabs[0].isDirectory, true)

  // Open a real file tab too, then toggle file view off -> collapses without clearing tabs
  const f = openFileTabInScope(s, fileTarget, { now: 20 })
  s = f.scope
  assert.equal(s.tabs.length, 2)
  assert.equal(deriveRightPaneFromScope(s)?.kind, 'file')

  s = toggleScopeFileView(s, dirTarget, false, { now: 30 }).scope
  assert.equal(s.activeView, 'none')
  assert.equal(s.tabs.length, 2)
  assert.equal(s.lastActiveTabId, f.tab.id)
  assert.equal(deriveRightPaneFromScope(s), null)

  // Toggle file view back on -> restores lastActiveTabId (fileTarget) without creating another dir tab
  s = toggleScopeFileView(s, dirTarget, false, { now: 40 }).scope
  assert.equal(s.activeView, 'file')
  assert.equal(s.activeTabId, f.tab.id)
  assert.equal(s.tabs.length, 2)

  // Toggle changes on & off
  s = toggleScopeRightView(s, 'changes', false)
  assert.equal(s.activeView, 'changes')
  assert.equal(deriveRightPaneFromScope(s)?.kind, 'changes')
  s = toggleScopeRightView(s, 'changes', false)
  assert.equal(s.activeView, 'none')

  // 2) Team merged <-> sideBySide 4-column switching
  let ts = createDefaultScopeDock(true)
  assert.equal(ts.activeView, 'workers')

  // Turn on sideBySide with no tabs + fallbackDirTarget -> opens dir tab in splitRightView while keeping workers
  ts = toggleScopeSideBySide(ts, dirTarget, { now: 100 }).scope
  assert.equal(ts.sideBySide, true)
  assert.equal(ts.activeView, 'workers')
  assert.equal(ts.splitRightView, 'file')
  assert.equal(ts.tabs.length, 1)
  assert.equal(deriveRightPaneFromScope(ts)?.kind, 'file')

  // Toggle inspector in sideBySide mode -> changes splitRightView, keeps workers active
  ts = toggleScopeRightView(ts, 'inspector', true)
  assert.equal(ts.sideBySide, true)
  assert.equal(ts.activeView, 'workers')
  assert.equal(ts.splitRightView, 'inspector')

  // Turn off sideBySide (4-col -> 3-col merged) -> keeps tabs and active inspector view
  ts = toggleScopeSideBySide(ts, dirTarget, { now: 110 }).scope
  assert.equal(ts.sideBySide, false)
  assert.equal(ts.activeView, 'inspector')
  assert.equal(ts.splitRightView, 'none')
  assert.equal(ts.tabs.length, 1)

  // Switch back to workers via setScopeActiveView
  ts = setScopeActiveView(ts, 'workers', true)
  assert.equal(ts.activeView, 'workers')
  assert.equal(deriveRightPaneFromScope(ts), null)
})

test('computeTabDisplayLabels uses basename by default, shortest unique parent segments on collision, and host suffix for cross-host identical paths', () => {
  let s = createDefaultScopeDock(false)
  const unique = openFileTabInScope(s, { host: 'local', path: '/repo/README.md', root: '/repo' }, { now: 1 })
  s = unique.scope
  const pkg1 = openFileTabInScope(s, { host: 'local', path: '/repo/pkg1/src/index.ts', root: '/repo' }, { now: 2 })
  s = pkg1.scope
  const pkg2 = openFileTabInScope(s, { host: 'local', path: '/repo/pkg2/src/index.ts', root: '/repo' }, { now: 3 })
  s = pkg2.scope
  const remotePkg1 = openFileTabInScope(s, { host: 'remote-a', path: '/repo/pkg1/src/index.ts', root: '/repo' }, { now: 4 })
  s = remotePkg1.scope

  const labels = computeTabDisplayLabels(s.tabs)
  assert.equal(labels[unique.tab.id], 'README.md')
  assert.equal(labels[pkg2.tab.id], 'pkg2/src/index.ts')
  assert.equal(labels[pkg1.tab.id], 'pkg1/src/index.ts (local)')
  assert.equal(labels[remotePkg1.tab.id], 'pkg1/src/index.ts (remote-a)')
})

test('migrateSessionScopeToTeam merges session tabs into team scope without duplicates, and touchAndPruneScopeDocks enforces 40-scope LRU cap', () => {
  const team = makeTeam('t-one', 'local')
  const leadKey = 'local\u001fAntigravity\u001flead-1'
  const workerKey = 'local\u001fCodex\u001fworker-1'
  const soloKey = 'local\u001fCodex\u001fsolo-1'

  let leadDock = createDefaultScopeDock(false)
  const l1 = openFileTabInScope(leadDock, { host: 'local', path: '/repo/shared.ts', root: '/repo' }, { now: 10 })
  leadDock = l1.scope
  const l2 = openFileTabInScope(leadDock, { host: 'local', path: '/repo/lead-only.ts', root: '/repo' }, { now: 20 })
  leadDock = l2.scope

  let workerDock = createDefaultScopeDock(false)
  const w1 = openFileTabInScope(workerDock, { host: 'local', path: '/repo/shared.ts', root: '/repo' }, { now: 30 })
  workerDock = w1.scope
  const w2 = openFileTabInScope(workerDock, { host: 'local', path: '/repo/worker-only.ts', root: '/repo' }, { now: 40 })
  workerDock = w2.scope

  let soloDock = createDefaultScopeDock(false)
  soloDock = openFileTabInScope(soloDock, { host: 'local', path: '/repo/solo.ts', root: '/repo' }, { now: 50 }).scope

  const docks = {
    [`session:${leadKey}`]: leadDock,
    [`session:${workerKey}`]: workerDock,
    [`session:${soloKey}`]: soloDock
  }
  const order = [`session:${leadKey}`, `session:${workerKey}`, `session:${soloKey}`]

  const migrated = migrateSessionScopeToTeam(docks, [team], order)
  assert.equal(migrated.changed, true)
  assert.equal(migrated.scopeDocks[`session:${leadKey}`], undefined)
  assert.equal(migrated.scopeDocks[`session:${workerKey}`], undefined)
  assert.ok(migrated.scopeDocks[`session:${soloKey}`])
  assert.ok(migrated.scopeDocks['team:t-one'])
  // Deduplicated shared.ts: 3 unique tabs remain, duplicate w1 tab id reported in removedTabIds
  assert.equal(migrated.scopeDocks['team:t-one'].tabs.length, 3)
  assert.deepEqual(migrated.removedTabIds, [w1.tab.id])

  // LRU scope cap (MAX_DOCK_SCOPES = 40): adding 41st scope evicts the oldest scope and reports its tab IDs
  let lruDocks = {}
  let lruOrder = []
  let firstScopeTabId = ''
  for (let i = 0; i < MAX_DOCK_SCOPES + 1; i++) {
    const sk = `session:local\u001fCodex\u001fs-${i}`
    const opened = openFileTabInScope(
      createDefaultScopeDock(false),
      { host: 'local', path: `/repo/s-${i}.ts`, root: '/repo' },
      { now: 100 + i }
    )
    if (i === 0) firstScopeTabId = opened.tab.id
    lruDocks = { ...lruDocks, [sk]: opened.scope }
    const pruned = touchAndPruneScopeDocks(lruDocks, lruOrder, sk)
    lruDocks = pruned.scopeDocks
    lruOrder = pruned.scopeDockOrder
    if (i < MAX_DOCK_SCOPES) {
      assert.deepEqual(pruned.evictedTabIds, [])
    } else {
      assert.deepEqual(pruned.evictedTabIds, [firstScopeTabId])
    }
  }
  assert.equal(Object.keys(lruDocks).length, MAX_DOCK_SCOPES)
  assert.equal(lruOrder.length, MAX_DOCK_SCOPES)
  assert.equal(lruDocks['session:local\u001fCodex\u001fs-0'], undefined)
})

test('RightWorkspaceTabBar, FilePreviewPane, and App wire hybrid tab bar, 3-col/4-col modes, view state, and mobile sheet', () => {
  const tabBarSrc = readFileSync(
    new URL('../desktop/src/renderer/components/rightpane/RightWorkspaceTabBar.tsx', import.meta.url),
    'utf8'
  )
  const previewSrc = readFileSync(
    new URL('../desktop/src/renderer/components/rightpane/FilePreviewPane.tsx', import.meta.url),
    'utf8'
  )
  const appSrc = readFileSync(
    new URL('../desktop/src/renderer/App.tsx', import.meta.url),
    'utf8'
  )

  // RightWorkspaceTabBar: pinned Workers tab, label disambiguation, middle-click close, wheel horizontal scroll, context menu, Columns2 split
  assert.match(tabBarSrc, /computeTabDisplayLabels\(tabs\)/)
  assert.match(tabBarSrc, /showWorkersTab/)
  assert.match(tabBarSrc, /onAuxClick=\{\(e\) => \{\s*if \(e\.button === 1\)/)
  assert.match(tabBarSrc, /addEventListener\('wheel', onWheel, \{ passive: false \}\)/)
  assert.match(tabBarSrc, /关闭当前/)
  assert.match(tabBarSrc, /关闭其他/)
  assert.match(tabBarSrc, /关闭右侧/)
  assert.match(tabBarSrc, /关闭全部/)
  assert.match(tabBarSrc, /复制路径/)
  assert.match(tabBarSrc, /Columns2/)

  // FilePreviewPane: tabId/jumpSeq/savedViewState/onSaveViewState/onDetectDirectory/onOpenFileInNewTab/embeddedInDock + universal refresh
  assert.match(previewSrc, /onDetectDirectoryRef\.current\(currentTabId, res\.kind === 'dir' \|\| res\.kind === 'directory'\)/)
  assert.match(previewSrc, /\[target\.line, jumpSeq, loading, showingRenderedPreview, payload\?\.path\]/)
  assert.match(previewSrc, /onSaveViewStateRef\.current\?\.\(prevTabId, \{ scrollTop: latestScrollTopRef\.current \}\)/)
  assert.match(previewSrc, /onOpenFileInNewTab\(\{/)
  assert.match(previewSrc, /\{!embeddedInDock && \(/)
  assert.match(previewSrc, /aria-label="刷新"/)

  // App.tsx: scopeDocks + resolveDockScopeKey, 3-col merged unified dock, 4-col sideBySide, toggleFilePane + badge, mobile tab bar
  assert.match(appSrc, /resolveDockScopeKey\(key, teams\)/)
  assert.match(appSrc, /toggleFilePane\(projectDirTarget\)/)
  assert.match(appSrc, /toggleTeamSideBySide\(projectDirTarget\)/)
  assert.match(appSrc, /onNavigatePath=\{\(nextPath, opts\) =>/)
  assert.match(appSrc, /inPlace: true, isDirectory: opts\?\.isDirectory/)
  assert.match(appSrc, /showWorkersTab/)
  assert.match(appSrc, /MobileSwipeBackSheet/)
})
