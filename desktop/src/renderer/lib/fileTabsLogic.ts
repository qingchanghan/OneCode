import type { AgentTeam, FilePreviewTarget } from '../../shared/types'

export const MAX_TABS_PER_SCOPE = 24
export const MAX_DOCK_SCOPES = 40

export type DockActiveView = 'none' | 'workers' | 'file' | 'changes' | 'inspector'
export type SplitRightView = 'none' | 'file' | 'changes' | 'inspector'

export interface FileTab {
  id: string
  dedupKey: string
  target: FilePreviewTarget
  isDirectory?: boolean
  jumpSeq: number
  openedAt: number
  lastActiveAt: number
}

export interface FileTabViewState {
  scrollTop?: number
  renderMd?: boolean
  htmlViewMode?: 'preview' | 'source' | string
  wrap?: boolean
}

export interface ScopeDockState {
  tabs: FileTab[]
  activeTabId: string | null
  lastActiveTabId: string | null
  activeView: DockActiveView
  sideBySide: boolean
  splitRightView: SplitRightView
}

export interface OpenFileTabOptions {
  isDirectory?: boolean
  inPlace?: boolean
  now?: number
  maxTabs?: number
}

export interface OpenFileTabResult {
  scope: ScopeDockState
  tab: FileTab
  evictedTabIds: string[]
}

export interface CloseFileTabsResult {
  scope: ScopeDockState
  removedTabIds: string[]
}

export interface ToggleFileViewResult {
  scope: ScopeDockState
  evictedTabIds: string[]
}

export interface MigrateScopesResult {
  scopeDocks: Record<string, ScopeDockState>
  scopeDockOrder: string[]
  changed: boolean
  removedTabIds: string[]
}

export interface PruneScopesResult {
  scopeDocks: Record<string, ScopeDockState>
  scopeDockOrder: string[]
  evictedTabIds: string[]
}

let tabIdCounter = 1

function nextTabId(): string {
  return `ftab-${tabIdCounter++}`
}

export function isTeamScopeKey(scopeKey: string): boolean {
  return scopeKey.startsWith('team:')
}

export function createDefaultScopeDock(isTeam = false): ScopeDockState {
  return {
    tabs: [],
    activeTabId: null,
    lastActiveTabId: null,
    activeView: isTeam ? 'workers' : 'none',
    sideBySide: false,
    splitRightView: 'none'
  }
}

export function resolveDockScopeKey(selectedKey: string | null, teams: AgentTeam[]): string {
  if (!selectedKey) return 'global'
  const list = Array.isArray(teams) ? teams : []
  // 1. Exact rootKey or node.sessionKey or team-host rewritten key match
  for (const t of list) {
    if (t.rootKey === selectedKey) return `team:${t.id}`
    for (const n of t.nodes || []) {
      if (n.sessionKey === selectedKey) return `team:${t.id}`
      if (t.host && `${t.host}\u001f${n.agent}\u001f${n.sessionId}` === selectedKey) {
        return `team:${t.id}`
      }
    }
  }
  // 2. Cross-host fallback by agent + sessionId (matches mobile/relay host alias differences)
  const parts = selectedKey.split('\u001f')
  if (parts.length === 3) {
    const [, agent, sessionId] = parts
    for (const t of list) {
      if ((t.nodes || []).some((n) => n.agent === agent && n.sessionId === sessionId)) {
        return `team:${t.id}`
      }
    }
  }
  return `session:${selectedKey}`
}

function normalizePosixSegments(input: string): string {
  const slashNorm = input.replace(/\\/g, '/').trim()
  if (!slashNorm) return ''

  let prefix = ''
  let body = slashNorm

  if (body === '~' || body === '~/') return '~'
  if (body.startsWith('~/')) {
    prefix = '~/'
    body = body.slice(2)
  } else if (/^[A-Za-z]:\//.test(body) || /^[A-Za-z]:$/.test(body)) {
    prefix = body.slice(0, 2) + '/'
    body = body.slice(2).replace(/^\/+/, '')
  } else if (body.startsWith('/')) {
    prefix = '/'
    body = body.slice(1)
  }

  const stack: string[] = []
  for (const rawSeg of body.split('/')) {
    if (!rawSeg || rawSeg === '.') continue
    if (rawSeg === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') {
        stack.pop()
      } else if (!prefix) {
        stack.push('..')
      }
      continue
    }
    stack.push(rawSeg)
  }

  if (prefix === '~/') {
    return stack.length ? `~/${stack.join('/')}` : '~'
  }
  if (prefix) {
    return stack.length ? `${prefix}${stack.join('/')}` : prefix
  }
  return stack.join('/') || '.'
}

export function normalizeTabPath(rawPath: string, root?: string): string {
  const p = (rawPath || '').replace(/\\/g, '/').trim()
  if (!p) return ''
  const isAbs = p.startsWith('/') || p === '~' || p.startsWith('~/') || /^[A-Za-z]:(?:\/|$)/.test(p)
  if (isAbs) {
    return normalizePosixSegments(p)
  }
  const r = (root || '').replace(/\\/g, '/').trim()
  if (r) {
    const normRoot = normalizePosixSegments(r)
    const joined = normRoot.endsWith('/') ? `${normRoot}${p}` : `${normRoot}/${p}`
    return normalizePosixSegments(joined)
  }
  return normalizePosixSegments(p)
}

export function buildFileTabDedupKey(host: string, rawPath: string, root?: string): string {
  const cleanHost = (host || 'local').trim() || 'local'
  const normPath = normalizeTabPath(rawPath, root)
  return `${cleanHost}\u001f${normPath}`
}

function resolveFallbackActiveTabId(tabs: FileTab[], preferredIds: Array<string | null | undefined>): string | null {
  for (const id of preferredIds) {
    if (id && tabs.some((t) => t.id === id)) return id
  }
  return tabs.length ? tabs[tabs.length - 1].id : null
}

function withFileViewActivated(scope: ScopeDockState, activeTabId: string): ScopeDockState {
  if (scope.sideBySide) {
    return {
      ...scope,
      activeTabId,
      lastActiveTabId: activeTabId,
      splitRightView: 'file'
    }
  }
  return {
    ...scope,
    activeTabId,
    lastActiveTabId: activeTabId,
    activeView: 'file'
  }
}

export function openFileTabInScope(
  scope: ScopeDockState,
  target: FilePreviewTarget,
  opts: OpenFileTabOptions = {}
): OpenFileTabResult {
  const now = opts.now ?? Date.now()
  const maxTabs = Math.max(1, opts.maxTabs ?? MAX_TABS_PER_SCOPE)
  const dedupKey = buildFileTabDedupKey(target.host, target.path, target.root)
  const nextTarget: FilePreviewTarget = { ...target }

  // 1. Existing tab with same dedupKey -> activate, update target (line/comments), bump jumpSeq
  const existingIdx = scope.tabs.findIndex((t) => t.dedupKey === dedupKey)
  if (existingIdx >= 0) {
    const existing = scope.tabs[existingIdx]
    const updated: FileTab = {
      ...existing,
      target: nextTarget,
      isDirectory: opts.isDirectory !== undefined ? opts.isDirectory : existing.isDirectory,
      jumpSeq: existing.jumpSeq + 1,
      lastActiveAt: now
    }
    const nextTabs = scope.tabs.slice()
    nextTabs[existingIdx] = updated
    return {
      scope: withFileViewActivated({ ...scope, tabs: nextTabs }, updated.id),
      tab: updated,
      evictedTabIds: []
    }
  }

  // 2. In-place navigation (e.g. directory browsing inside the active tab) when target isn't already open
  if (opts.inPlace && scope.activeTabId) {
    const activeIdx = scope.tabs.findIndex((t) => t.id === scope.activeTabId)
    if (activeIdx >= 0) {
      const current = scope.tabs[activeIdx]
      const updated: FileTab = {
        ...current,
        dedupKey,
        target: nextTarget,
        isDirectory: opts.isDirectory !== undefined ? opts.isDirectory : current.isDirectory,
        jumpSeq: current.jumpSeq + 1,
        lastActiveAt: now
      }
      const nextTabs = scope.tabs.slice()
      nextTabs[activeIdx] = updated
      return {
        scope: withFileViewActivated({ ...scope, tabs: nextTabs }, updated.id),
        tab: updated,
        evictedTabIds: []
      }
    }
  }

  // 3. Open as a brand-new tab; evict oldest non-active tab(s) if over maxTabs
  const created: FileTab = {
    id: nextTabId(),
    dedupKey,
    target: nextTarget,
    ...(opts.isDirectory !== undefined ? { isDirectory: opts.isDirectory } : {}),
    jumpSeq: 1,
    openedAt: now,
    lastActiveAt: now
  }
  let nextTabs = [...scope.tabs, created]
  const evictedTabIds: string[] = []
  while (nextTabs.length > maxTabs) {
    let victimIdx = -1
    let oldestTime = Infinity
    for (let i = 0; i < nextTabs.length; i++) {
      if (nextTabs[i].id === created.id) continue
      if (nextTabs[i].lastActiveAt < oldestTime) {
        oldestTime = nextTabs[i].lastActiveAt
        victimIdx = i
      }
    }
    if (victimIdx < 0) break
    evictedTabIds.push(nextTabs[victimIdx].id)
    nextTabs = [...nextTabs.slice(0, victimIdx), ...nextTabs.slice(victimIdx + 1)]
  }

  return {
    scope: withFileViewActivated({ ...scope, tabs: nextTabs }, created.id),
    tab: created,
    evictedTabIds
  }
}

export function activateFileTab(scope: ScopeDockState, tabId: string, now = Date.now()): ScopeDockState {
  const idx = scope.tabs.findIndex((t) => t.id === tabId)
  if (idx < 0) return scope
  const nextTabs = scope.tabs.slice()
  nextTabs[idx] = { ...nextTabs[idx], lastActiveAt: now }
  return withFileViewActivated({ ...scope, tabs: nextTabs }, tabId)
}

export function closeFileTab(scope: ScopeDockState, tabId: string, isTeam: boolean): CloseFileTabsResult {
  const idx = scope.tabs.findIndex((t) => t.id === tabId)
  if (idx < 0) return { scope, removedTabIds: [] }

  const nextTabs = [...scope.tabs.slice(0, idx), ...scope.tabs.slice(idx + 1)]
  if (nextTabs.length === 0) {
    if (scope.sideBySide) {
      return {
        scope: {
          ...scope,
          tabs: [],
          activeTabId: null,
          lastActiveTabId: null,
          splitRightView: scope.splitRightView === 'file' ? 'none' : scope.splitRightView
        },
        removedTabIds: [tabId]
      }
    }
    return {
      scope: {
        ...scope,
        tabs: [],
        activeTabId: null,
        lastActiveTabId: null,
        activeView: scope.activeView === 'file' ? (isTeam ? 'workers' : 'none') : scope.activeView
      },
      removedTabIds: [tabId]
    }
  }

  let nextActiveId = scope.activeTabId
  let nextLastActiveId = scope.lastActiveTabId
  if (scope.activeTabId === tabId) {
    // Prefer right neighbor, fallback to left neighbor
    const neighbor = nextTabs[idx] ?? nextTabs[idx - 1]
    nextActiveId = neighbor ? neighbor.id : null
    nextLastActiveId = nextActiveId
  } else if (scope.lastActiveTabId === tabId) {
    nextLastActiveId = resolveFallbackActiveTabId(nextTabs, [nextActiveId])
  }

  return {
    scope: {
      ...scope,
      tabs: nextTabs,
      activeTabId: nextActiveId,
      lastActiveTabId: nextLastActiveId
    },
    removedTabIds: [tabId]
  }
}

export function closeOtherFileTabs(scope: ScopeDockState, keepTabId: string): CloseFileTabsResult {
  const keep = scope.tabs.find((t) => t.id === keepTabId)
  if (!keep) return { scope, removedTabIds: [] }
  const removedTabIds = scope.tabs.filter((t) => t.id !== keepTabId).map((t) => t.id)
  if (!removedTabIds.length) return { scope, removedTabIds: [] }
  return {
    scope: {
      ...scope,
      tabs: [keep],
      activeTabId: keep.id,
      lastActiveTabId: keep.id
    },
    removedTabIds
  }
}

export function closeRightFileTabs(scope: ScopeDockState, anchorTabId: string): CloseFileTabsResult {
  const idx = scope.tabs.findIndex((t) => t.id === anchorTabId)
  if (idx < 0 || idx >= scope.tabs.length - 1) return { scope, removedTabIds: [] }
  const nextTabs = scope.tabs.slice(0, idx + 1)
  const removedTabIds = scope.tabs.slice(idx + 1).map((t) => t.id)
  const removedSet = new Set(removedTabIds)
  const nextActiveId = scope.activeTabId && removedSet.has(scope.activeTabId) ? anchorTabId : scope.activeTabId
  const nextLastActiveId =
    scope.lastActiveTabId && removedSet.has(scope.lastActiveTabId)
      ? resolveFallbackActiveTabId(nextTabs, [nextActiveId, anchorTabId])
      : scope.lastActiveTabId

  return {
    scope: {
      ...scope,
      tabs: nextTabs,
      activeTabId: nextActiveId,
      lastActiveTabId: nextLastActiveId
    },
    removedTabIds
  }
}

export function closeAllFileTabs(scope: ScopeDockState, isTeam: boolean): CloseFileTabsResult {
  if (!scope.tabs.length) return { scope, removedTabIds: [] }
  const removedTabIds = scope.tabs.map((t) => t.id)
  if (scope.sideBySide) {
    return {
      scope: {
        ...scope,
        tabs: [],
        activeTabId: null,
        lastActiveTabId: null,
        splitRightView: scope.splitRightView === 'file' ? 'none' : scope.splitRightView
      },
      removedTabIds
    }
  }
  return {
    scope: {
      ...scope,
      tabs: [],
      activeTabId: null,
      lastActiveTabId: null,
      activeView: scope.activeView === 'file' ? (isTeam ? 'workers' : 'none') : scope.activeView
    },
    removedTabIds
  }
}

export function markTabIsDirectory(scope: ScopeDockState, tabId: string, isDirectory: boolean): ScopeDockState {
  const idx = scope.tabs.findIndex((t) => t.id === tabId)
  if (idx < 0 || scope.tabs[idx].isDirectory === isDirectory) return scope
  const nextTabs = scope.tabs.slice()
  nextTabs[idx] = { ...nextTabs[idx], isDirectory }
  return { ...scope, tabs: nextTabs }
}

export function setScopeActiveView(scope: ScopeDockState, view: DockActiveView, isTeam = false): ScopeDockState {
  if (scope.sideBySide) {
    if (view === 'workers') {
      return { ...scope, activeView: 'workers' }
    }
    if (view === 'none') {
      return { ...scope, activeView: isTeam ? 'workers' : 'none', splitRightView: 'none' }
    }
    if (view === 'file') {
      const nextActiveId = resolveFallbackActiveTabId(scope.tabs, [scope.activeTabId, scope.lastActiveTabId])
      return {
        ...scope,
        activeTabId: nextActiveId,
        lastActiveTabId: nextActiveId ?? scope.lastActiveTabId,
        splitRightView: nextActiveId ? 'file' : 'none'
      }
    }
    return { ...scope, splitRightView: view }
  }

  if (view === 'file') {
    const nextActiveId = resolveFallbackActiveTabId(scope.tabs, [scope.activeTabId, scope.lastActiveTabId])
    return {
      ...scope,
      activeTabId: nextActiveId,
      lastActiveTabId: nextActiveId ?? scope.lastActiveTabId,
      activeView: nextActiveId ? 'file' : isTeam ? 'workers' : 'none'
    }
  }
  return { ...scope, activeView: view }
}

export function toggleScopeRightView(
  scope: ScopeDockState,
  kind: 'changes' | 'inspector',
  isTeam = false
): ScopeDockState {
  if (scope.sideBySide) {
    return {
      ...scope,
      splitRightView: scope.splitRightView === kind ? 'none' : kind
    }
  }
  if (scope.activeView === kind) {
    return {
      ...scope,
      activeView: isTeam ? 'workers' : 'none'
    }
  }
  return {
    ...scope,
    activeView: kind
  }
}

export function toggleScopeFileView(
  scope: ScopeDockState,
  fallbackDirTarget: FilePreviewTarget | null,
  isTeam: boolean,
  opts: { now?: number; maxTabs?: number } = {}
): ToggleFileViewResult {
  const viewingFile = scope.sideBySide ? scope.splitRightView === 'file' : scope.activeView === 'file'
  if (viewingFile) {
    // Collapse file view while retaining all tabs & lastActiveTabId
    const remembered = resolveFallbackActiveTabId(scope.tabs, [scope.activeTabId, scope.lastActiveTabId])
    if (scope.sideBySide) {
      return {
        scope: {
          ...scope,
          lastActiveTabId: remembered,
          splitRightView: 'none'
        },
        evictedTabIds: []
      }
    }
    return {
      scope: {
        ...scope,
        lastActiveTabId: remembered,
        activeView: isTeam ? 'workers' : 'none'
      },
      evictedTabIds: []
    }
  }

  // Not viewing file: restore last active tab if any exists
  if (scope.tabs.length > 0) {
    const targetId = resolveFallbackActiveTabId(scope.tabs, [scope.lastActiveTabId, scope.activeTabId])
    if (targetId) {
      return {
        scope: activateFileTab(scope, targetId, opts.now ?? Date.now()),
        evictedTabIds: []
      }
    }
  }

  // No tabs open yet: open fallback directory target if supplied
  if (fallbackDirTarget) {
    const res = openFileTabInScope(scope, fallbackDirTarget, {
      isDirectory: true,
      now: opts.now,
      maxTabs: opts.maxTabs
    })
    return { scope: res.scope, evictedTabIds: res.evictedTabIds }
  }

  return { scope, evictedTabIds: [] }
}

export function toggleScopeSideBySide(
  scope: ScopeDockState,
  fallbackDirTarget?: FilePreviewTarget | null,
  opts: { now?: number; maxTabs?: number } = {}
): ToggleFileViewResult {
  if (scope.sideBySide) {
    // 4-column -> 3-column merged: keep all tabs, preserve active right view or default to workers
    const nextActiveView: DockActiveView =
      scope.splitRightView !== 'none' ? scope.splitRightView : 'workers'
    return {
      scope: {
        ...scope,
        sideBySide: false,
        activeView: nextActiveView,
        splitRightView: 'none'
      },
      evictedTabIds: []
    }
  }

  // 3-column merged -> 4-column side-by-side (Lead | Worker | Right)
  if (scope.activeView === 'changes' || scope.activeView === 'inspector') {
    return {
      scope: {
        ...scope,
        sideBySide: true,
        activeView: 'workers',
        splitRightView: scope.activeView
      },
      evictedTabIds: []
    }
  }

  if (scope.tabs.length > 0) {
    const activeId = resolveFallbackActiveTabId(scope.tabs, [scope.activeTabId, scope.lastActiveTabId])
    return {
      scope: {
        ...scope,
        sideBySide: true,
        activeView: 'workers',
        activeTabId: activeId,
        lastActiveTabId: activeId,
        splitRightView: activeId ? 'file' : 'none'
      },
      evictedTabIds: []
    }
  }

  if (fallbackDirTarget) {
    const base: ScopeDockState = {
      ...scope,
      sideBySide: true,
      activeView: 'workers',
      splitRightView: 'file'
    }
    const opened = openFileTabInScope(base, fallbackDirTarget, {
      isDirectory: true,
      now: opts.now,
      maxTabs: opts.maxTabs
    })
    return { scope: opened.scope, evictedTabIds: opened.evictedTabIds }
  }

  return {
    scope: {
      ...scope,
      sideBySide: true,
      activeView: 'workers',
      splitRightView: 'none'
    },
    evictedTabIds: []
  }
}

export function computeTabDisplayLabels(tabs: FileTab[]): Record<string, string> {
  const result: Record<string, string> = {}
  if (!tabs.length) return result

  interface Entry {
    id: string
    host: string
    normPath: string
    segs: string[]
    depth: number
    label: string
  }

  const entries: Entry[] = tabs.map((tab) => {
    const normPath = normalizeTabPath(tab.target.path, tab.target.root)
    const segs = normPath.split('/').filter(Boolean)
    const label = segs.length > 0 ? segs[segs.length - 1] : normPath || tab.target.path || '文件'
    return {
      id: tab.id,
      host: tab.target.host || 'local',
      normPath,
      segs,
      depth: 1,
      label
    }
  })

  // Incrementally prepend parent path segments only for colliding tabs whose paths actually differ
  for (let round = 0; round < 32; round++) {
    const byLabel = new Map<string, Entry[]>()
    for (const e of entries) {
      const list = byLabel.get(e.label)
      if (list) list.push(e)
      else byLabel.set(e.label, [e])
    }

    let progressed = false
    for (const group of byLabel.values()) {
      if (group.length < 2) continue
      const distinctPaths = new Set(group.map((e) => e.normPath))
      if (distinctPaths.size < 2) continue
      for (const e of group) {
        if (e.depth < e.segs.length) {
          e.depth++
          e.label = e.segs.slice(-e.depth).join('/')
          progressed = true
        }
      }
    }
    if (!progressed) break
  }

  // Remaining collisions share the exact same normalized path across different hosts -> append host
  const finalGroups = new Map<string, Entry[]>()
  for (const e of entries) {
    const list = finalGroups.get(e.label)
    if (list) list.push(e)
    else finalGroups.set(e.label, [e])
  }
  for (const group of finalGroups.values()) {
    if (group.length < 2) continue
    const distinctHosts = new Set(group.map((e) => e.host))
    if (distinctHosts.size >= 2) {
      for (const e of group) {
        e.label = `${e.label} (${e.host})`
      }
    }
  }

  for (const e of entries) {
    result[e.id] = e.label
  }
  return result
}

export function migrateSessionScopeToTeam(
  scopeDocks: Record<string, ScopeDockState>,
  teams: AgentTeam[],
  scopeDockOrder: string[] = Object.keys(scopeDocks),
  maxTabs = MAX_TABS_PER_SCOPE
): MigrateScopesResult {
  if (!teams.length) {
    return { scopeDocks, scopeDockOrder, changed: false, removedTabIds: [] }
  }

  let changed = false
  const nextDocks: Record<string, ScopeDockState> = { ...scopeDocks }
  let nextOrder = scopeDockOrder.slice()
  const removedTabIds: string[] = []

  for (const scopeKey of Object.keys(scopeDocks)) {
    if (!scopeKey.startsWith('session:')) continue
    const sessKey = scopeKey.slice('session:'.length)
    const teamScopeKey = resolveDockScopeKey(sessKey, teams)
    if (!teamScopeKey.startsWith('team:')) continue

    changed = true
    const src = nextDocks[scopeKey]
    delete nextDocks[scopeKey]

    const existingTeam = nextDocks[teamScopeKey]
    if (!existingTeam) {
      const migratedActiveView: DockActiveView = src.activeView === 'none' ? 'workers' : src.activeView
      nextDocks[teamScopeKey] = {
        ...src,
        activeView: migratedActiveView
      }
    } else {
      // Merge src tabs into existingTeam without duplicating dedupKey
      const seenDedup = new Set(existingTeam.tabs.map((t) => t.dedupKey))
      const mergedTabs = existingTeam.tabs.slice()
      for (const tab of src.tabs) {
        if (seenDedup.has(tab.dedupKey)) {
          removedTabIds.push(tab.id)
        } else {
          seenDedup.add(tab.dedupKey)
          mergedTabs.push(tab)
        }
      }

      const preferredActiveId =
        existingTeam.activeTabId ||
        (src.activeTabId && mergedTabs.some((t) => t.id === src.activeTabId) ? src.activeTabId : null) ||
        resolveFallbackActiveTabId(mergedTabs, [existingTeam.lastActiveTabId, src.lastActiveTabId])

      let cappedTabs = mergedTabs
      while (cappedTabs.length > maxTabs) {
        let victimIdx = -1
        let oldest = Infinity
        for (let i = 0; i < cappedTabs.length; i++) {
          if (cappedTabs[i].id === preferredActiveId) continue
          if (cappedTabs[i].lastActiveAt < oldest) {
            oldest = cappedTabs[i].lastActiveAt
            victimIdx = i
          }
        }
        if (victimIdx < 0) break
        removedTabIds.push(cappedTabs[victimIdx].id)
        cappedTabs = [...cappedTabs.slice(0, victimIdx), ...cappedTabs.slice(victimIdx + 1)]
      }

      const nextActiveId = resolveFallbackActiveTabId(cappedTabs, [preferredActiveId])
      const nextActiveView: DockActiveView =
        existingTeam.activeView !== 'workers' && existingTeam.activeView !== 'none'
          ? existingTeam.activeView
          : src.activeView !== 'none'
            ? src.activeView
            : 'workers'

      nextDocks[teamScopeKey] = {
        ...existingTeam,
        tabs: cappedTabs,
        activeTabId: nextActiveId,
        lastActiveTabId: resolveFallbackActiveTabId(cappedTabs, [
          existingTeam.lastActiveTabId,
          src.lastActiveTabId,
          nextActiveId
        ]),
        activeView: nextActiveView
      }
    }

    // Replace old scopeKey in LRU order with teamScopeKey (keeping latest position)
    nextOrder = nextOrder.filter((k) => k !== scopeKey && k !== teamScopeKey)
    nextOrder.push(teamScopeKey)
  }

  return {
    scopeDocks: changed ? nextDocks : scopeDocks,
    scopeDockOrder: changed ? nextOrder : scopeDockOrder,
    changed,
    removedTabIds
  }
}

export function touchAndPruneScopeDocks(
  scopeDocks: Record<string, ScopeDockState>,
  scopeDockOrder: string[],
  activeScopeKey: string,
  maxScopes = MAX_DOCK_SCOPES
): PruneScopesResult {
  const nextOrder = scopeDockOrder.filter((k) => k !== activeScopeKey && Object.prototype.hasOwnProperty.call(scopeDocks, k))
  if (Object.prototype.hasOwnProperty.call(scopeDocks, activeScopeKey)) {
    nextOrder.push(activeScopeKey)
  }

  if (nextOrder.length <= maxScopes) {
    return { scopeDocks, scopeDockOrder: nextOrder, evictedTabIds: [] }
  }

  const nextDocks: Record<string, ScopeDockState> = { ...scopeDocks }
  const evictedTabIds: string[] = []
  while (nextOrder.length > maxScopes) {
    const oldestKey = nextOrder.shift()
    if (!oldestKey || oldestKey === activeScopeKey) continue
    const victim = nextDocks[oldestKey]
    if (victim) {
      for (const tab of victim.tabs) evictedTabIds.push(tab.id)
      delete nextDocks[oldestKey]
    }
  }

  return {
    scopeDocks: nextDocks,
    scopeDockOrder: nextOrder,
    evictedTabIds
  }
}

export function deriveRightPaneFromScope(
  scope: ScopeDockState | undefined
): null | { kind: 'changes' } | { kind: 'file'; target: FilePreviewTarget } | { kind: 'inspector' } {
  if (!scope) return null
  const view = scope.sideBySide ? scope.splitRightView : scope.activeView
  if (view === 'changes') return { kind: 'changes' }
  if (view === 'inspector') return { kind: 'inspector' }
  if (view === 'file') {
    const tab =
      scope.tabs.find((t) => t.id === scope.activeTabId) ||
      scope.tabs.find((t) => t.id === scope.lastActiveTabId) ||
      scope.tabs[0]
    if (tab) return { kind: 'file', target: tab.target }
  }
  return null
}

/**
 * Non-reactive module-level scroll position cache for FilePreviewPane tabs.
 * Keeping high-frequency `scrollTop` outside Zustand avoids triggering store
 * subscriptions while scrolling large source files.
 */
const tabScrollTopCache = new Map<string, number>()

export function getTabScrollTop(tabId: string | null | undefined): number {
  if (!tabId) return 0
  return tabScrollTopCache.get(tabId) ?? 0
}

export function setTabScrollTop(tabId: string | null | undefined, scrollTop: number): void {
  if (!tabId) return
  if (!Number.isFinite(scrollTop) || scrollTop <= 0) {
    tabScrollTopCache.delete(tabId)
  } else {
    tabScrollTopCache.set(tabId, scrollTop)
  }
}

export function deleteTabScrollTops(tabIds: readonly string[]): void {
  for (const id of tabIds) {
    tabScrollTopCache.delete(id)
  }
}
