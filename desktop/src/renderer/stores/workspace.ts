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
  findTeamContainingSession,
  makeTeamVisitKey,
  normalizeTeamLastVisitedAt,
  recordTeamVisitInMap,
  toggleTeamExpanded as toggleTeamExpandedSet
} from '../components/sidebarLogic'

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
  openFilePreview: (target: FilePreviewTarget) => void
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
  recordTeamVisit: (team: Pick<AgentTeam, 'host' | 'id'>, nowMs?: number) => void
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
  teamLastVisitedAt: {},
  sidebarMode: 'recent',
  browseOrder: '机器|项目',
  newDraft: { host: 'local', agent: 'DeepSeek Harness', project: '', message: '' }
}

const recentCreated = new Map<string, { session: Session; at: number }>()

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
      teamLastVisitedAt: normalizeTeamLastVisitedAt(boot.settings.teamLastVisitedAt),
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
    const matchingTeam = findTeamContainingSession(st.teams, key)
    if (matchingTeam) {
      get().recordTeamVisit(matchingTeam)
    }
    set({
      selectedKey: key,
      creating: false,
      inheritedNewFrom: null,
      trail,
      cursor,
      pendingFindQuery: findQuery || null,
      rightPane: st.rightPane?.kind === 'file' ? null : st.rightPane
    })
  },

  selectSessionByKey: (key) => {
    const found = get().sessions.find((s) => sessionKey(s) === key)
    if (found) {
      get().selectSession(found)
      return
    }
    const matchingTeam = findTeamContainingSession(get().teams, key)
    if (matchingTeam) {
      get().recordTeamVisit(matchingTeam)
    }
  },

  navigate: (dir) => {
    const st = get()
    const nextIdx = st.cursor + dir
    if (nextIdx < 0 || nextIdx >= st.trail.length) return
    const key = st.trail[nextIdx]
    if (!st.sessions.some((s) => sessionKey(s) === key)) return
    const matchingTeam = findTeamContainingSession(st.teams, key)
    if (matchingTeam) {
      get().recordTeamVisit(matchingTeam)
    }
    set({ selectedKey: key, creating: false, inheritedNewFrom: null, cursor: nextIdx })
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

  setRightPane: (pane) => set({ rightPane: pane, rightPaneExpanded: false }),
  toggleRightPane: (kind) =>
    set((st) => ({
      rightPane: st.rightPane?.kind === kind ? null : { kind },
      rightPaneExpanded: false
    })),
  setRightPaneExpanded: (v) => set({ rightPaneExpanded: v }),
  setRightPaneWidth: (w, commit) => {
    const maxW = Math.max(420, window.innerWidth - 400)
    const clamped = Math.round(Math.max(300, Math.min(maxW, w)))
    set({ rightPaneWidth: clamped })
    if (commit) void get().updateSettings({ rightPaneWidth: clamped })
  },
  setInspectorWidth: (w) => set({ inspectorWidth: Math.round(Math.max(260, Math.min(520, w))) }),
  openFilePreview: (target) => set({ rightPane: { kind: 'file', target }, rightPaneExpanded: false }),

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
    set((st) => ({
      sessions: [session, ...st.sessions.filter((s) => sessionKey(s) !== key)],
      selectedKey: key,
      creating: false,
      inheritedNewFrom: null
    }))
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

  setRunningKeys: (keys) => set({ runningKeys: new Set(keys) }),
  setPendingQuestionKeys: (keys) => set({ pendingQuestionKeys: new Set(keys) }),
  refreshTeams: async () => {
    try {
      const hosts = get().settings.hosts
      const list = await window.onecode.listTeams(hosts)
      set({ teams: Array.isArray(list) ? list : [] })
    } catch {}
  },
  upsertTeam: (team) =>
    set((st) => {
      const exists = st.teams.some((t) => t.id === team.id)
      const next = exists ? st.teams.map((t) => (t.id === team.id ? team : t)) : [team, ...st.teams]
      return { teams: next }
    }),
  removeTeamLocal: (teamId) => set((st) => ({ teams: st.teams.filter((t) => t.id !== teamId) })),
  recordTeamVisit: (team, nowMs = Date.now()) => {
    const curMap = get().settings.teamLastVisitedAt || {}
    const tk = makeTeamVisitKey(team)
    const prevTs = curMap[tk] || 0
    let maxTs = 0
    for (const v of Object.values(curMap)) {
      if (v > maxTs) maxTs = v
    }
    // Avoid redundant IPC writes if this team was already recorded as the newest within the last second
    if (prevTs > 0 && prevTs >= maxTs && nowMs - prevTs < 1000) return
    const nextMap = recordTeamVisitInMap(curMap, team, nowMs)
    set((st) => ({
      settings: { ...st.settings, teamLastVisitedAt: nextMap }
    }))
    void get().updateSettings({ teamLastVisitedAt: nextMap })
  },
  toggleTeamExpanded: (expandKey) =>
    set((st) => ({
      expandedTeamNodes: toggleTeamExpandedSet(st.expandedTeamNodes, expandKey)
    })),
  setTeamSplitEnabled: (v) => set({ teamSplitEnabled: v }),
  setActiveWorkerKey: (key) => {
    if (key) {
      const matchingTeam = findTeamContainingSession(get().teams, key)
      if (matchingTeam) get().recordTeamVisit(matchingTeam)
    }
    set({ activeWorkerKey: key })
  },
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
