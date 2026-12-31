import { create } from 'zustand'
import {
  type AgentTeam,
  type AppSettings,
  type DraftFile,
  type DraftImage,
  type FilePreviewTarget,
  type History,
  type LiveDelta,
  type NativeInfo,
  type Owner,
  type Session,
  collectTeamWorkerMatcher,
  isSessionArchived,
  isTeamWorkerSession,
  sessionKey
} from '@shared/types'
import {
  createInitialExpandedTeams,
  toggleTeamExpanded as toggleTeamExpandedSet
} from '../components/sidebarLogic'
import {
  type DockActiveView,
  type FileTabViewState,
  type OpenFileTabOptions,
  type ScopeDockState,
  activateFileTab as activateFileTabInScope,
  closeAllFileTabs as closeAllFileTabsInScope,
  closeFileTab as closeFileTabInScope,
  closeOtherFileTabs as closeOtherFileTabsInScope,
  closeRightFileTabs as closeRightFileTabsInScope,
  createDefaultScopeDock,
  deleteTabScrollTops,
  deriveRightPaneFromScope,
  isTeamScopeKey,
  markTabIsDirectory,
  migrateSessionScopeToTeam,
  openFileTabInScope,
  resolveDockScopeKey,
  setScopeActiveView,
  toggleScopeFileView,
  toggleScopeRightView,
  toggleScopeSideBySide,
  touchAndPruneScopeDocks
} from '../lib/fileTabsLogic'
import { setsHaveSameElements } from '../lib/perfLogic'

export type RightPaneState =
  | null
  | { kind: 'changes' }
  | { kind: 'file'; target: FilePreviewTarget }
  | { kind: 'inspector' }

interface WorkspaceState {
  bootstrapped: boolean
  dark: boolean
  settings: AppSettings
  sessions: Session[]
  teams: AgentTeam[]
  expandedTeamNodes: Set<string>
  teamSplitEnabled: boolean
  activeWorkerKey: string | null
  newTeamOpen: boolean
  newTeamPresetWorkerKey: string | null
  online: string[]
  warnings: string[]
  loadingSessions: boolean

  selectedKey: string | null
  creating: boolean
  inheritedNewFrom: string | null
  sidebarVisible: boolean
  sidebarWidth: number
  search: string
  hostFilter: string
  agentFilter: string
  runningOnly: boolean
  unreadOnly: boolean
  showEmpty: boolean
  showHidden: boolean
  archivedView: boolean

  trail: string[]
  cursor: number

  rightPane: RightPaneState
  rightPaneExpanded: boolean
  rightPaneWidth: number
  inspectorWidth: number
  scopeDocks: Record<string, ScopeDockState>
  scopeDockOrder: string[]
  fileTabViewStates: Record<string, FileTabViewState>

  runningKeys: Set<string>
  pendingQuestionKeys: Set<string>
  drafts: Record<string, string>
  draftImages: Record<string, DraftImage[]>
  draftFiles: Record<string, DraftFile[]>
  historyCache: Record<string, { data: History; stamp: number }>
  ownerCache: Record<string, Owner>
  infoCache: Record<string, NativeInfo>
  liveDeltas: Record<string, LiveDelta>

  quickSwitcherOpen: boolean
  settingsOpen: boolean
  pairingOpen: boolean
  addHostOpen: boolean
  pendingFindQuery: string | null

  // Actions
  init: () => Promise<void>
  refreshSessions: () => Promise<void>
  updateSettings: (patch: Partial<AppSettings>) => Promise<void>
  setDark: (dark: boolean) => void
  selectSession: (session: Session, findQuery?: string) => void
  selectSessionByKey: (key: string) => void
  navigate: (dir: -1 | 1) => void
  openGlobalNewChat: () => void
  openNewInProject: (session: Session) => void
  closeNewChat: () => void
  setSidebarVisible: (v: boolean) => void
  setSidebarWidth: (w: number, commit?: boolean) => void
  setSearch: (q: string) => void
  setHostFilter: (h: string) => void
  setAgentFilter: (a: string) => void
  setRunningOnly: (v: boolean) => void
  setUnreadOnly: (v: boolean) => void
  setShowEmpty: (v: boolean) => void
  setShowHidden: (v: boolean) => void
  setArchivedView: (v: boolean) => void
  setRightPane: (pane: RightPaneState) => void
  toggleRightPane: (kind: 'changes' | 'inspector') => void
  setRightPaneExpanded: (v: boolean) => void
  setRightPaneWidth: (w: number, commit?: boolean) => void
  setInspectorWidth: (w: number) => void
  openFilePreview: (target: FilePreviewTarget, opts?: OpenFileTabOptions) => void
  selectFileTab: (tabId: string) => void
  closeFileTab: (tabId: string) => void
  closeOtherFileTabs: (tabId: string) => void
  closeRightFileTabs: (tabId: string) => void
  closeAllFileTabs: () => void
  setFileTabDirectoryFlag: (tabId: string, isDirectory: boolean) => void
  updateFileTabViewState: (tabId: string, patch: Partial<FileTabViewState>) => void
  setScopeDockView: (view: DockActiveView) => void
  toggleFilePane: (fallbackDirTarget?: FilePreviewTarget | null) => void
  toggleTeamSideBySide: (fallbackDirTarget?: FilePreviewTarget | null) => void
  togglePin: (key: string) => void
  toggleHidden: (key: string) => void
  archiveSession: (session: Session) => void
  unarchiveSession: (session: Session) => void
  toggleArchive: (session: Session) => void
  markUnread: (key: string) => void
  markRead: (key: string) => void
  markAllRead: () => void
  addHost: (host: string) => Promise<void>
  removeHost: (host: string) => Promise<void>
  renameSession: (session: Session, title: string) => Promise<void>
  openCreatedSession: (session: Session) => void
  setDraftText: (key: string, text: string) => void
  setDraftImages: (key: string, images: DraftImage[]) => void
  setDraftFiles: (key: string, files: DraftFile[]) => void
  storeHistory: (key: string, data: History) => void
  prependHistory: (key: string, older: History) => void
  storeOwner: (key: string, owner: Owner) => void
  storeInfo: (key: string, info: NativeInfo) => void
  applyDelta: (delta: LiveDelta) => void
  setRunningKeys: (keys: string[]) => void
  setPendingQuestionKeys: (keys: string[]) => void
  refreshTeams: () => Promise<void>
  upsertTeam: (team: AgentTeam) => void
  removeTeamLocal: (teamId: string) => void
  toggleTeamExpanded: (expandKey: string) => void
  setTeamSplitEnabled: (v: boolean) => void
  setActiveWorkerKey: (key: string | null) => void
  openNewTeamModal: (presetWorkerKey?: string | null) => void
  closeNewTeamModal: () => void
  setQuickSwitcherOpen: (v: boolean) => void
  setSettingsOpen: (v: boolean) => void
  setPairingOpen: (v: boolean) => void
  setAddHostOpen: (v: boolean) => void
  consumePendingFind: () => string | null
}

const DEFAULT_SETTINGS: AppSettings = {
  hosts: ['local'],
  appearance: 'system',
  readingSize: 13.5,
  wideReading: false,
  notifyReplies: true,
  dockBadge: true,
  pins: [],
  hidden: [],
  unread: [],
  archived: [],
  unarchived: [],
  sidebarMode: 'recent',
  browseOrder: '机器|项目',
  newDraft: { host: 'local', agent: 'DeepSeek Harness', project: '', message: '' }
}

const recentCreated = new Map<string, { session: Session; at: number }>()

function omitTabViewStates(
  prev: Record<string, FileTabViewState>,
  tabIds: string[]
): Record<string, FileTabViewState> {
  if (!tabIds.length) return prev
  let changed = false
  const next = { ...prev }
  for (const id of tabIds) {
    if (Object.prototype.hasOwnProperty.call(next, id)) {
      delete next[id]
      changed = true
    }
  }
  return changed ? next : prev
}

function getActiveScopeContext(st: Pick<WorkspaceState, 'selectedKey' | 'teams' | 'scopeDocks'>): {
  scopeKey: string
  isTeam: boolean
  scope: ScopeDockState
} {
  const scopeKey = resolveDockScopeKey(st.selectedKey, st.teams)
  const isTeam = isTeamScopeKey(scopeKey)
  const scope = st.scopeDocks[scopeKey] || createDefaultScopeDock(isTeam)
  return { scopeKey, isTeam, scope }
}

function commitScopeDockUpdate(
  st: Pick<WorkspaceState, 'scopeDocks' | 'scopeDockOrder' | 'fileTabViewStates'>,
  scopeKey: string,
  nextScope: ScopeDockState,
  removedTabIds: string[] = [],
  resetExpanded = false
): Partial<WorkspaceState> {
  const updatedDocks: Record<string, ScopeDockState> = {
    ...st.scopeDocks,
    [scopeKey]: nextScope
  }
  const pruned = touchAndPruneScopeDocks(updatedDocks, st.scopeDockOrder, scopeKey)
  const allRemoved =
    pruned.evictedTabIds.length > 0 ? [...removedTabIds, ...pruned.evictedTabIds] : removedTabIds
  if (allRemoved.length > 0) deleteTabScrollTops(allRemoved)
  const nextViewStates = omitTabViewStates(st.fileTabViewStates, allRemoved)
  return {
    scopeDocks: pruned.scopeDocks,
    scopeDockOrder: pruned.scopeDockOrder,
    fileTabViewStates: nextViewStates,
    rightPane: deriveRightPaneFromScope(pruned.scopeDocks[scopeKey]),
    ...(resetExpanded ? { rightPaneExpanded: false } : {})
  }
}

function pickInitialSessionKey(
  sessions: Session[],
  settings: Pick<AppSettings, 'archived' | 'unarchived' | 'hidden'>,
  teams: AgentTeam[]
): string | null {
  if (!sessions.length) return null
  const archivedSet = new Set(settings.archived || [])
  const unarchivedSet = new Set(settings.unarchived || [])
  const hiddenSet = new Set(settings.hidden || [])
  const workerMatcher = collectTeamWorkerMatcher(teams)
  const preferred = sessions.find(
    (s) =>
      !isSessionArchived(s, archivedSet, unarchivedSet) &&
      !hiddenSet.has(sessionKey(s)) &&
      !isTeamWorkerSession(s, workerMatcher)
  )
  return preferred ? sessionKey(preferred) : sessionKey(sessions[0])
}

export const useWorkspaceStore = create<WorkspaceState>((set, get) => ({
  bootstrapped: false,
  dark: true,
  settings: DEFAULT_SETTINGS,
  sessions: [],
  teams: [],
  expandedTeamNodes: createInitialExpandedTeams(),
  teamSplitEnabled: true,
  activeWorkerKey: null,
  newTeamOpen: false,
  newTeamPresetWorkerKey: null,
  online: [],
  warnings: [],
  loadingSessions: false,

  selectedKey: null,
  creating: false,
  inheritedNewFrom: null,
  sidebarVisible: true,
  sidebarWidth: 288,
  search: '',
  hostFilter: '',
  agentFilter: '',
  runningOnly: false,
  unreadOnly: false,
  showEmpty: false,
  showHidden: false,
  archivedView: false,

  trail: [],
  cursor: -1,

  rightPane: null,
  rightPaneExpanded: false,
  rightPaneWidth: 500,
  inspectorWidth: 320,
  scopeDocks: {},
  scopeDockOrder: [],
  fileTabViewStates: {},

  runningKeys: new Set<string>(),
  pendingQuestionKeys: new Set<string>(),
  drafts: {},
  draftImages: {},
  draftFiles: {},
  historyCache: {},
  ownerCache: {},
  infoCache: {},
  liveDeltas: {},

  quickSwitcherOpen: false,
  settingsOpen: false,
  pairingOpen: false,
  addHostOpen: false,
  pendingFindQuery: null,

  init: async () => {
    const boot = await window.onecode.bootstrap()
    const isDark =
      boot.settings.appearance === 'dark'
        ? true
        : boot.settings.appearance === 'light'
          ? false
          : boot.systemDark
    document.documentElement.classList.toggle('dark', isDark)
    const normalizedSettings: AppSettings = {
      ...DEFAULT_SETTINGS,
      ...boot.settings,
      pins: Array.isArray(boot.settings.pins) ? boot.settings.pins : [],
      hidden: Array.isArray(boot.settings.hidden) ? boot.settings.hidden : [],
      unread: Array.isArray(boot.settings.unread) ? boot.settings.unread : [],
      archived: Array.isArray(boot.settings.archived) ? boot.settings.archived : [],
      unarchived: Array.isArray(boot.settings.unarchived) ? boot.settings.unarchived : [],
      newDraft: { ...DEFAULT_SETTINGS.newDraft, ...(boot.settings.newDraft || {}) }
    }
    const initialKey = pickInitialSessionKey(boot.cachedSessions, normalizedSettings, get().teams)
    set({
      bootstrapped: true,
      dark: isDark,
      settings: normalizedSettings,
      sidebarWidth: normalizedSettings.sidebarWidth || 288,
      rightPaneWidth: normalizedSettings.rightPaneWidth || 500,
      drafts: boot.drafts,
      sessions: boot.cachedSessions,
      runningKeys: new Set(boot.running),
      pendingQuestionKeys: new Set(boot.pendingQuestionKeys || []),
      selectedKey: initialKey,
      trail: initialKey ? [initialKey] : [],
      cursor: initialKey ? 0 : -1
    })
    await Promise.all([get().refreshSessions(), get().refreshTeams()])
  },

  refreshSessions: async () => {
    set({ loadingSessions: true })
    try {
      const prevSessions = get().sessions
      const prevUpdated = new Map(prevSessions.map((s) => [sessionKey(s), s.updated]))
      const hosts = get().settings.hosts
      const idx = await window.onecode.listSessions(hosts)
      const nowMs = Date.now()
      const idxKeys = new Set(idx.sessions.map((s) => sessionKey(s)))
      const retained: Session[] = []
      for (const [k, entry] of recentCreated.entries()) {
        if (idxKeys.has(k) || nowMs - entry.at > 60_000) {
          recentCreated.delete(k)
        } else {
          retained.push(entry.session)
        }
      }
      const mergedSessions = retained.length ? [...retained, ...idx.sessions] : idx.sessions
      const currentSelected = get().selectedKey
      const creating = get().creating
      const stSettings = get().settings
      const archivedSet = new Set(stSettings.archived || [])
      const unarchivedSet = new Set(stSettings.unarchived || [])
      const workerMatcher = collectTeamWorkerMatcher(get().teams)
      const nextSelected =
        currentSelected && mergedSessions.some((s) => sessionKey(s) === currentSelected)
          ? currentSelected
          : pickInitialSessionKey(mergedSessions, stSettings, get().teams)
      // Independent OneCode-only unread tracking: mark background sessions unread if updated while not currently open.
      if (prevSessions.length > 0) {
        const unreadSet = new Set(stSettings.unread || [])
        let unreadChanged = false
        for (const s of mergedSessions) {
          const k = sessionKey(s)
          if (!creating && k === currentSelected) continue
          if (isSessionArchived(s, archivedSet, unarchivedSet)) continue
          if (isTeamWorkerSession(s, workerMatcher)) continue
          const before = prevUpdated.get(k)
          if (before !== undefined && s.updated > before + 5_000 && !unreadSet.has(k)) {
            unreadSet.add(k)
            unreadChanged = true
          }
        }
        if (unreadChanged) {
          void get().updateSettings({ unread: [...unreadSet] })
        }
      }
      let hostsExpanded = false
      set((st) => {
        const mergedHosts = Array.from(new Set([...st.settings.hosts, ...idx.online]))
        hostsExpanded = mergedHosts.length !== st.settings.hosts.length
        return {
          sessions: mergedSessions,
          online: idx.online,
          warnings: idx.warnings,
          loadingSessions: false,
          selectedKey: nextSelected,
          settings: hostsExpanded ? { ...st.settings, hosts: mergedHosts } : st.settings,
          trail: st.trail.length === 0 && nextSelected ? [nextSelected] : st.trail,
          cursor: st.trail.length === 0 && nextSelected ? 0 : st.cursor
        }
      })
      if (hostsExpanded) {
        void get().refreshTeams()
      }
    } catch (err) {
      set({
        warnings: [err instanceof Error ? err.message : String(err)],
        loadingSessions: false
      })
    }
  },

  updateSettings: async (patch) => {
    const next = await window.onecode.updateSettings(patch)
    if (patch.appearance) {
      const isDark =
        next.appearance === 'dark'
          ? true
          : next.appearance === 'light'
            ? false
            : window.matchMedia('(prefers-color-scheme: dark)').matches
      document.documentElement.classList.toggle('dark', isDark)
      set({ settings: next, dark: isDark })
    } else {
      set({ settings: next })
    }
  },

  setDark: (dark) => {
    document.documentElement.classList.toggle('dark', dark)
    set({ dark })
  },

  selectSession: (session, findQuery) => {
    const key = sessionKey(session)
    const st = get()
    let trail = st.trail
    let cursor = st.cursor
    if (trail[cursor] !== key) {
      trail = [...trail.slice(0, cursor + 1), key].slice(-60)
      cursor = trail.length - 1
    }
    if ((st.settings.unread || []).includes(key)) {
      get().markRead(key)
    }
    const nextScopeKey = resolveDockScopeKey(key, st.teams)
    const touchedOrder = Object.prototype.hasOwnProperty.call(st.scopeDocks, nextScopeKey)
      ? [...st.scopeDockOrder.filter((k) => k !== nextScopeKey), nextScopeKey]
      : st.scopeDockOrder
    set({
      selectedKey: key,
      creating: false,
      inheritedNewFrom: null,
      trail,
      cursor,
      pendingFindQuery: findQuery || null,
      scopeDockOrder: touchedOrder,
      rightPane: deriveRightPaneFromScope(st.scopeDocks[nextScopeKey]),
      rightPaneExpanded: false
    })
  },

  selectSessionByKey: (key) => {
    const found = get().sessions.find((s) => sessionKey(s) === key)
    if (found) get().selectSession(found)
  },

  navigate: (dir) => {
    const st = get()
    const nextIdx = st.cursor + dir
    if (nextIdx < 0 || nextIdx >= st.trail.length) return
    const key = st.trail[nextIdx]
    if (!st.sessions.some((s) => sessionKey(s) === key)) return
    const nextScopeKey = resolveDockScopeKey(key, st.teams)
    const touchedOrder = Object.prototype.hasOwnProperty.call(st.scopeDocks, nextScopeKey)
      ? [...st.scopeDockOrder.filter((k) => k !== nextScopeKey), nextScopeKey]
      : st.scopeDockOrder
    set({
      selectedKey: key,
      creating: false,
      inheritedNewFrom: null,
      cursor: nextIdx,
      scopeDockOrder: touchedOrder,
      rightPane: deriveRightPaneFromScope(st.scopeDocks[nextScopeKey]),
      rightPaneExpanded: false
    })
  },

  openGlobalNewChat: () => {
    const st = get()
    const draftMsg = (st.settings.newDraft.message || '').trim()
    const active = st.sessions.find((s) => sessionKey(s) === st.selectedKey)
    if (!draftMsg && active) {
      void get().updateSettings({
        newDraft: {
          ...st.settings.newDraft,
          host: active.host,
          agent: active.agent,
          project: active.project || st.settings.newDraft.project
        }
      })
      set({ creating: true, inheritedNewFrom: active.title })
    } else {
      set({ creating: true, inheritedNewFrom: null })
    }
    void window.onecode.setVisibleSession(null)
  },

  openNewInProject: (session) => {
    const st = get()
    void get().updateSettings({
      newDraft: {
        ...st.settings.newDraft,
        host: session.host,
        agent: session.agent,
        project: session.project
      }
    })
    set({ creating: true, inheritedNewFrom: session.title })
    void window.onecode.setVisibleSession(null)
  },

  closeNewChat: () => set({ creating: false, inheritedNewFrom: null }),

  setSidebarVisible: (v) => set({ sidebarVisible: v }),
  setSidebarWidth: (w, commit) => {
    const clamped = Math.round(Math.max(220, Math.min(420, w)))
    set({ sidebarWidth: clamped })
    if (commit) void get().updateSettings({ sidebarWidth: clamped })
  },
  setSearch: (q) => set({ search: q }),
  setHostFilter: (h) => set({ hostFilter: h }),
  setAgentFilter: (a) => set({ agentFilter: a }),
  setRunningOnly: (v) => set({ runningOnly: v }),
  setUnreadOnly: (v) => set({ unreadOnly: v }),
  setShowEmpty: (v) => set({ showEmpty: v }),
  setShowHidden: (v) => set({ showHidden: v }),
  setArchivedView: (v) => set({ archivedView: v }),

  setRightPane: (pane) =>
    set((st) => {
      const { scopeKey, isTeam, scope } = getActiveScopeContext(st)
      if (pane === null) {
        const nextView: DockActiveView = isTeam && !scope.sideBySide ? 'workers' : 'none'
        const nextScope = setScopeActiveView(scope, nextView, isTeam)
        return commitScopeDockUpdate(st, scopeKey, nextScope, [], true)
      }
      if (pane.kind === 'file') {
        const res = openFileTabInScope(scope, pane.target)
        return commitScopeDockUpdate(st, scopeKey, res.scope, res.evictedTabIds, true)
      }
      const nextScope = setScopeActiveView(scope, pane.kind, isTeam)
      return commitScopeDockUpdate(st, scopeKey, nextScope, [], true)
    }),
  toggleRightPane: (kind) =>
    set((st) => {
      const { scopeKey, isTeam, scope } = getActiveScopeContext(st)
      const nextScope = toggleScopeRightView(scope, kind, isTeam)
      return commitScopeDockUpdate(st, scopeKey, nextScope, [], true)
    }),
  setRightPaneExpanded: (v) => set({ rightPaneExpanded: v }),
  setRightPaneWidth: (w, commit) => {
    const maxW = Math.max(420, window.innerWidth - 400)
    const clamped = Math.round(Math.max(300, Math.min(maxW, w)))
    set({ rightPaneWidth: clamped })
    if (commit) void get().updateSettings({ rightPaneWidth: clamped })
  },
  setInspectorWidth: (w) => set({ inspectorWidth: Math.round(Math.max(260, Math.min(520, w))) }),
  openFilePreview: (target, opts) =>
    set((st) => {
      const { scopeKey, scope } = getActiveScopeContext(st)
      const res = openFileTabInScope(scope, target, opts)
      return commitScopeDockUpdate(st, scopeKey, res.scope, res.evictedTabIds, true)
    }),
  selectFileTab: (tabId) =>
    set((st) => {
      const { scopeKey, scope } = getActiveScopeContext(st)
      const nextScope = activateFileTabInScope(scope, tabId)
      if (nextScope === scope) return st
      return commitScopeDockUpdate(st, scopeKey, nextScope, [], false)
    }),
  closeFileTab: (tabId) =>
    set((st) => {
      const { scopeKey, isTeam, scope } = getActiveScopeContext(st)
      const res = closeFileTabInScope(scope, tabId, isTeam)
      if (!res.removedTabIds.length) return st
      return commitScopeDockUpdate(st, scopeKey, res.scope, res.removedTabIds, res.scope.tabs.length === 0)
    }),
  closeOtherFileTabs: (tabId) =>
    set((st) => {
      const { scopeKey, scope } = getActiveScopeContext(st)
      const res = closeOtherFileTabsInScope(scope, tabId)
      if (!res.removedTabIds.length) return st
      return commitScopeDockUpdate(st, scopeKey, res.scope, res.removedTabIds, false)
    }),
  closeRightFileTabs: (tabId) =>
    set((st) => {
      const { scopeKey, scope } = getActiveScopeContext(st)
      const res = closeRightFileTabsInScope(scope, tabId)
      if (!res.removedTabIds.length) return st
      return commitScopeDockUpdate(st, scopeKey, res.scope, res.removedTabIds, false)
    }),
  closeAllFileTabs: () =>
    set((st) => {
      const { scopeKey, isTeam, scope } = getActiveScopeContext(st)
      const res = closeAllFileTabsInScope(scope, isTeam)
      if (!res.removedTabIds.length) return st
      return commitScopeDockUpdate(st, scopeKey, res.scope, res.removedTabIds, true)
    }),
  setFileTabDirectoryFlag: (tabId, isDirectory) =>
    set((st) => {
      const { scopeKey, scope } = getActiveScopeContext(st)
      const nextScope = markTabIsDirectory(scope, tabId, isDirectory)
      if (nextScope === scope) return st
      return commitScopeDockUpdate(st, scopeKey, nextScope, [], false)
    }),
  updateFileTabViewState: (tabId, patch) =>
    set((st) => {
      const prev = st.fileTabViewStates[tabId] || {}
      let changed = false
      for (const k of Object.keys(patch) as Array<keyof FileTabViewState>) {
        if (prev[k] !== patch[k]) {
          changed = true
          break
        }
      }
      if (!changed) return st
      return {
        fileTabViewStates: {
          ...st.fileTabViewStates,
          [tabId]: { ...prev, ...patch }
        }
      }
    }),
  setScopeDockView: (view) =>
    set((st) => {
      const { scopeKey, isTeam, scope } = getActiveScopeContext(st)
      const nextScope = setScopeActiveView(scope, view, isTeam)
      return commitScopeDockUpdate(st, scopeKey, nextScope, [], true)
    }),
  toggleFilePane: (fallbackDirTarget = null) =>
    set((st) => {
      const { scopeKey, isTeam, scope } = getActiveScopeContext(st)
      const res = toggleScopeFileView(scope, fallbackDirTarget, isTeam)
      return commitScopeDockUpdate(st, scopeKey, res.scope, res.evictedTabIds, true)
    }),
  toggleTeamSideBySide: (fallbackDirTarget = null) =>
    set((st) => {
      const { scopeKey, scope } = getActiveScopeContext(st)
      const res = toggleScopeSideBySide(scope, fallbackDirTarget)
      return commitScopeDockUpdate(st, scopeKey, res.scope, res.evictedTabIds, true)
    }),

  togglePin: (key) => {
    const pins = get().settings.pins || []
    const next = pins.includes(key) ? pins.filter((k) => k !== key) : [key, ...pins]
    set((st) => ({ settings: { ...st.settings, pins: next } }))
    void get().updateSettings({ pins: next })
  },

  toggleHidden: (key) => {
    const hidden = get().settings.hidden || []
    const next = hidden.includes(key) ? hidden.filter((k) => k !== key) : [...hidden, key]
    void get().updateSettings({ hidden: next })
  },

  archiveSession: (session) => {
    const k = sessionKey(session)
    const cur = get().settings
    const nextArchived = [k, ...(cur.archived || []).filter((x) => x !== k)]
    const nextUnarchived = (cur.unarchived || []).filter((x) => x !== k)
    const nextPins = (cur.pins || []).filter((x) => x !== k)
    const nextUnread = (cur.unread || []).filter((x) => x !== k)
    const patch: Partial<AppSettings> = {
      archived: nextArchived,
      unarchived: nextUnarchived,
      pins: nextPins,
      unread: nextUnread
    }
    set((st) => ({ settings: { ...st.settings, ...patch } }))
    void get().updateSettings(patch)
  },

  unarchiveSession: (session) => {
    const k = sessionKey(session)
    const cur = get().settings
    const nextArchived = (cur.archived || []).filter((x) => x !== k)
    const prevUnarchived = cur.unarchived || []
    const nextUnarchived = session.archived === true
      ? [k, ...prevUnarchived.filter((x) => x !== k)]
      : prevUnarchived
    const patch: Partial<AppSettings> = {
      archived: nextArchived,
      unarchived: nextUnarchived
    }
    set((st) => ({ settings: { ...st.settings, ...patch } }))
    void get().updateSettings(patch)
  },

  toggleArchive: (session) => {
    const st = get()
    const archivedSet = new Set(st.settings.archived || [])
    const unarchivedSet = new Set(st.settings.unarchived || [])
    if (isSessionArchived(session, archivedSet, unarchivedSet)) {
      st.unarchiveSession(session)
    } else {
      st.archiveSession(session)
    }
  },

  markUnread: (key) => {
    const cur = get().settings.unread || []
    if (!cur.includes(key)) {
      void get().updateSettings({ unread: [key, ...cur] })
    }
  },

  markRead: (key) => {
    const cur = get().settings.unread || []
    if (cur.includes(key)) {
      void get().updateSettings({ unread: cur.filter((k) => k !== key) })
    }
  },

  markAllRead: () => {
    if ((get().settings.unread || []).length > 0) {
      void get().updateSettings({ unread: [] })
    }
  },

  addHost: async (raw) => {
    const host = raw.trim()
    if (!/^[A-Za-z0-9][A-Za-z0-9_@.-]*$/.test(host)) {
      throw new Error('请输入 ~/.ssh/config 中的主机别名')
    }
    const hosts = get().settings.hosts
    if (!hosts.includes(host)) {
      await get().updateSettings({ hosts: [...hosts, host] })
    }
    await Promise.all([get().refreshSessions(), get().refreshTeams()])
  },

  removeHost: async (host) => {
    if (host === 'local') return
    const nextHosts = get().settings.hosts.filter((h) => h !== host)
    await get().updateSettings({ hosts: nextHosts })
    set((st) => ({
      sessions: st.sessions.filter((s) => s.host !== host),
      online: st.online.filter((h) => h !== host)
    }))
  },

  renameSession: async (session, title) => {
    const clean = title.trim()
    if (!clean || clean === session.title) return
    await window.onecode.renameSession({ host: session.host, agent: session.agent, id: session.id, title: clean })
    const key = sessionKey(session)
    const matchingTeams = get().teams.filter((t) => t.rootKey === key)
    set((st) => ({
      sessions: st.sessions.map((s) => (sessionKey(s) === key ? { ...s, title: clean } : s)),
      teams: st.teams.map((t) => (t.rootKey === key ? { ...t, title: clean } : t))
    }))
    for (const t of matchingTeams) {
      void window.onecode.renameTeam?.({ host: t.host, teamId: t.id, title: clean }).catch(() => {})
    }
  },

  openCreatedSession: (session) => {
    const key = sessionKey(session)
    recentCreated.set(key, { session, at: Date.now() })
    set((st) => {
      const nextScopeKey = resolveDockScopeKey(key, st.teams)
      return {
        sessions: [session, ...st.sessions.filter((s) => sessionKey(s) !== key)],
        selectedKey: key,
        creating: false,
        inheritedNewFrom: null,
        rightPane: deriveRightPaneFromScope(st.scopeDocks[nextScopeKey]),
        rightPaneExpanded: false
      }
    })
    void get().refreshSessions()
  },

  setDraftText: (key, text) => {
    void window.onecode.setDraft(key, text)
    set((st) => {
      const next = { ...st.drafts }
      if (!text.trim()) delete next[key]
      else next[key] = text
      return { drafts: next }
    })
  },

  setDraftImages: (key, images) => {
    set((st) => {
      const next = { ...st.draftImages }
      if (!images.length) delete next[key]
      else next[key] = images
      return { draftImages: next }
    })
  },

  setDraftFiles: (key, files) => {
    set((st) => {
      const next = { ...st.draftFiles }
      if (!files.length) delete next[key]
      else next[key] = files
      return { draftFiles: next }
    })
  },

  storeHistory: (key, data) => {
    set((st) => {
      const prev = st.historyCache[key]?.data
      // Preserve any older history prefix the user already scrolled up to load when live pushes arrive.
      if (
        prev &&
        prev.start < data.start &&
        data.start <= prev.start + prev.items.length &&
        data.items.length > 0
      ) {
        const prefixLen = data.start - prev.start
        const merged: History = {
          ...data,
          start: prev.start,
          items: [...prev.items.slice(0, prefixLen), ...data.items]
        }
        return { historyCache: { ...st.historyCache, [key]: { data: merged, stamp: Date.now() } } }
      }
      return { historyCache: { ...st.historyCache, [key]: { data, stamp: Date.now() } } }
    })
  },

  prependHistory: (key, older) => {
    set((st) => {
      const prev = st.historyCache[key]?.data
      if (!prev) {
        return { historyCache: { ...st.historyCache, [key]: { data: older, stamp: Date.now() } } }
      }
      if (older.start >= prev.start || older.items.length === 0) return st
      const keep = Math.min(older.items.length, prev.start - older.start)
      const merged: History = {
        ...prev,
        start: older.start,
        total: Math.max(prev.total, older.total),
        items: [...older.items.slice(0, keep), ...prev.items]
      }
      return { historyCache: { ...st.historyCache, [key]: { data: merged, stamp: Date.now() } } }
    })
  },

  storeOwner: (key, owner) => {
    set((st) => {
      if (!owner.running && st.liveDeltas[key]) {
        const nextDeltas = { ...st.liveDeltas }
        delete nextDeltas[key]
        return { ownerCache: { ...st.ownerCache, [key]: owner }, liveDeltas: nextDeltas }
      }
      return { ownerCache: { ...st.ownerCache, [key]: owner } }
    })
  },

  storeInfo: (key, info) => {
    set((st) => ({
      infoCache: { ...st.infoCache, [key]: info }
    }))
  },

  applyDelta: (delta) => {
    const key = sessionKey(delta)
    set((st) => {
      const next = { ...st.liveDeltas }
      if (delta.active || delta.text || delta.reasoning) next[key] = delta
      else delete next[key]
      return { liveDeltas: next }
    })
  },

  setRunningKeys: (keys) =>
    set((st) => (setsHaveSameElements(st.runningKeys, keys) ? st : { runningKeys: new Set(keys) })),
  setPendingQuestionKeys: (keys) =>
    set((st) =>
      setsHaveSameElements(st.pendingQuestionKeys, keys) ? st : { pendingQuestionKeys: new Set(keys) }
    ),
  refreshTeams: async () => {
    try {
      const hosts = get().settings.hosts
      const list = await window.onecode.listTeams(hosts)
      const nextTeams = Array.isArray(list) ? list : []
      set((st) => {
        const migrated = migrateSessionScopeToTeam(st.scopeDocks, nextTeams, st.scopeDockOrder)
        if (migrated.removedTabIds.length > 0) deleteTabScrollTops(migrated.removedTabIds)
        const nextViewStates = omitTabViewStates(st.fileTabViewStates, migrated.removedTabIds)
        const activeScopeKey = resolveDockScopeKey(st.selectedKey, nextTeams)
        return {
          teams: nextTeams,
          scopeDocks: migrated.scopeDocks,
          scopeDockOrder: migrated.scopeDockOrder,
          fileTabViewStates: nextViewStates,
          rightPane: migrated.changed ? deriveRightPaneFromScope(migrated.scopeDocks[activeScopeKey]) : st.rightPane
        }
      })
    } catch {}
  },
  upsertTeam: (team) =>
    set((st) => {
      const exists = st.teams.some((t) => t.id === team.id)
      const nextTeams = exists ? st.teams.map((t) => (t.id === team.id ? team : t)) : [team, ...st.teams]
      const migrated = migrateSessionScopeToTeam(st.scopeDocks, nextTeams, st.scopeDockOrder)
      if (migrated.removedTabIds.length > 0) deleteTabScrollTops(migrated.removedTabIds)
      const nextViewStates = omitTabViewStates(st.fileTabViewStates, migrated.removedTabIds)
      const activeScopeKey = resolveDockScopeKey(st.selectedKey, nextTeams)
      return {
        teams: nextTeams,
        scopeDocks: migrated.scopeDocks,
        scopeDockOrder: migrated.scopeDockOrder,
        fileTabViewStates: nextViewStates,
        rightPane: migrated.changed ? deriveRightPaneFromScope(migrated.scopeDocks[activeScopeKey]) : st.rightPane
      }
    }),
  removeTeamLocal: (teamId) => set((st) => ({ teams: st.teams.filter((t) => t.id !== teamId) })),
  toggleTeamExpanded: (expandKey) =>
    set((st) => ({
      expandedTeamNodes: toggleTeamExpandedSet(st.expandedTeamNodes, expandKey)
    })),
  setTeamSplitEnabled: (v) => set({ teamSplitEnabled: v }),
  setActiveWorkerKey: (key) =>
    set((st) => {
      if (!key) return { activeWorkerKey: key }
      const { scopeKey, isTeam, scope } = getActiveScopeContext(st)
      if (isTeam && !scope.sideBySide && scope.activeView !== 'workers') {
        const nextScope = setScopeActiveView(scope, 'workers', true)
        return {
          activeWorkerKey: key,
          ...commitScopeDockUpdate(st, scopeKey, nextScope, [], true)
        }
      }
      return { activeWorkerKey: key }
    }),
  openNewTeamModal: (presetWorkerKey = null) =>
    set({ newTeamOpen: true, newTeamPresetWorkerKey: presetWorkerKey, creating: false }),
  closeNewTeamModal: () => set({ newTeamOpen: false, newTeamPresetWorkerKey: null }),
  setQuickSwitcherOpen: (v) => set({ quickSwitcherOpen: v }),
  setSettingsOpen: (v) => set({ settingsOpen: v }),
  setPairingOpen: (v) => set({ pairingOpen: v }),
  setAddHostOpen: (v) => set({ addHostOpen: v }),
  consumePendingFind: () => {
    const q = get().pendingFindQuery
    if (q) set({ pendingFindQuery: null })
    return q
  }
}))
