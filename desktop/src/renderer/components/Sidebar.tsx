import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  Archive,
  ArchiveRestore,
  ChevronLeft,
  ChevronRight,
  EyeOff,
  FileSearch,
  Filter,
  Folder,
  Gauge,
  Laptop,
  MoreHorizontal,
  PanelLeft,
  Pencil,
  Pin,
  Plus,
  RefreshCw,
  Search,
  Server,
  Settings,
  Smartphone,
  SquarePen,
  Users,
  X
} from 'lucide-react'
import {
  SUPPORTED_AGENTS,
  collectTeamWorkerMatcher,
  folderName,
  isEmptySession,
  isSessionArchived,
  isTeamWorkerSession,
  machineLabel,
  sessionKey,
  type AgentTeam,
  type GlobalSearchHit,
  type QuotaSnapshot,
  type Session
} from '@shared/types'
import {
  BROWSE_ORDERS,
  TIME_BUCKETS,
  bucketOf,
  groupSessions,
  matchesSessionQuery,
  relativeStamp,
  shortTitle,
  titleSpacing,
  type SessionGroupNode
} from '@shared/format'
import { useWorkspaceStore } from '../stores/workspace'
import { openNativePairing, triggerHaptic } from '../mobile-bridge'
import { AccentSpinner, AgentMark } from './AgentMark'
import { QuotaPopover, lowestQuotaRemaining } from './QuotaPopover'
import {
  makeTeamExpandKey,
  makeTeamNodeExpandKey,
  sortAgentTeams
} from './sidebarLogic'

interface SidebarProps {
  searchInputRef: React.RefObject<HTMLInputElement | null>
  mobile?: boolean
  onSelectMobile?: () => void
}

export const Sidebar: React.FC<SidebarProps> = React.memo(({ searchInputRef, mobile = false, onSelectMobile }) => {
  const {
    settings,
    sessions,
    online,
    warnings,
    loadingSessions,
    selectedKey,
    creating,
    search,
    hostFilter,
    agentFilter,
    runningOnly,
    unreadOnly,
    showEmpty,
    showHidden,
    archivedView,
    cursor,
    trail,
    runningKeys,
    pendingQuestionKeys,
    teams,
    expandedTeamNodes,
    activeWorkerKey,
    drafts,
    draftImages,
    refreshSessions,
    updateSettings,
    selectSession,
    selectSessionByKey,
    navigate,
    openGlobalNewChat,
    openNewTeamModal,
    toggleTeamExpanded,
    setActiveWorkerKey,
    setTeamSplitEnabled,
    setSidebarVisible,
    setSearch,
    setHostFilter,
    setAgentFilter,
    setRunningOnly,
    setUnreadOnly,
    setShowEmpty,
    setShowHidden,
    setArchivedView,
    togglePin,
    toggleHidden,
    archiveSession,
    unarchiveSession,
    toggleArchive,
    markUnread,
    markRead,
    markAllRead,
    renameSession,
    removeHost,
    setSettingsOpen,
    setAddHostOpen,
    setPairingOpen
  } = useWorkspaceStore(
    useShallow((s) => ({
      settings: s.settings,
      sessions: s.sessions,
      online: s.online,
      warnings: s.warnings,
      loadingSessions: s.loadingSessions,
      selectedKey: s.selectedKey,
      creating: s.creating,
      search: s.search,
      hostFilter: s.hostFilter,
      agentFilter: s.agentFilter,
      runningOnly: s.runningOnly,
      unreadOnly: s.unreadOnly,
      showEmpty: s.showEmpty,
      showHidden: s.showHidden,
      archivedView: s.archivedView,
      cursor: s.cursor,
      trail: s.trail,
      runningKeys: s.runningKeys,
      pendingQuestionKeys: s.pendingQuestionKeys,
      teams: s.teams,
      expandedTeamNodes: s.expandedTeamNodes,
      activeWorkerKey: s.activeWorkerKey,
      drafts: s.drafts,
      draftImages: s.draftImages,
      refreshSessions: s.refreshSessions,
      updateSettings: s.updateSettings,
      selectSession: s.selectSession,
      selectSessionByKey: s.selectSessionByKey,
      navigate: s.navigate,
      openGlobalNewChat: s.openGlobalNewChat,
      openNewTeamModal: s.openNewTeamModal,
      toggleTeamExpanded: s.toggleTeamExpanded,
      setActiveWorkerKey: s.setActiveWorkerKey,
      setTeamSplitEnabled: s.setTeamSplitEnabled,
      setSidebarVisible: s.setSidebarVisible,
      setSearch: s.setSearch,
      setHostFilter: s.setHostFilter,
      setAgentFilter: s.setAgentFilter,
      setRunningOnly: s.setRunningOnly,
      setUnreadOnly: s.setUnreadOnly,
      setShowEmpty: s.setShowEmpty,
      setShowHidden: s.setShowHidden,
      setArchivedView: s.setArchivedView,
      togglePin: s.togglePin,
      toggleHidden: s.toggleHidden,
      archiveSession: s.archiveSession,
      unarchiveSession: s.unarchiveSession,
      toggleArchive: s.toggleArchive,
      markUnread: s.markUnread,
      markRead: s.markRead,
      markAllRead: s.markAllRead,
      renameSession: s.renameSession,
      removeHost: s.removeHost,
      setSettingsOpen: s.setSettingsOpen,
      setAddHostOpen: s.setAddHostOpen,
      setPairingOpen: s.setPairingOpen
    }))
  )

  const [filterOpen, setFilterOpen] = useState(false)
  const [hostsOpen, setHostsOpen] = useState(false)
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('onecode.collapsedGroups.v1') || '[]')
      if (Array.isArray(saved)) return new Set(saved.filter((x): x is string => typeof x === 'string'))
    } catch {}
    return new Set()
  })
  const toggleCollapsedGroup = (id: string): void => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      try {
        localStorage.setItem('onecode.collapsedGroups.v1', JSON.stringify(Array.from(next)))
      } catch {}
      return next
    })
  }
  const [recentLimit, setRecentLimit] = useState(120)
  const [quotasOpen, setQuotasOpen] = useState(false)
  const [quotaSnap, setQuotaSnap] = useState<QuotaSnapshot | null>(null)
  const [quotaLoading, setQuotaLoading] = useState(false)
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; session: Session } | null>(null)
  const [renaming, setRenaming] = useState<Session | null>(null)
  const [renameText, setRenameText] = useState('')
  const [renameError, setRenameError] = useState('')

  // Cross-session full-text search
  const [bodySearching, setBodySearching] = useState(false)
  const [bodySearchedQuery, setBodySearchedQuery] = useState('')
  const [bodyHits, setBodyHits] = useState<GlobalSearchHit[]>([])
  const [bodyScanned, setBodyScanned] = useState(0)

  const filterRef = useRef<HTMLDivElement>(null)
  const hostsRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setBodyHits([])
    setBodySearchedQuery('')
    setBodySearching(false)
  }, [search])

  const fetchQuotas = async (): Promise<void> => {
    setQuotaLoading(true)
    try {
      const snap = await window.onecode.getQuotas(settings.hosts)
      setQuotaSnap(snap)
    } catch {}
    setQuotaLoading(false)
  }

  useEffect(() => {
    if (!online.length) return
    void fetchQuotas()
    const timer = window.setInterval(() => void fetchQuotas(), 5 * 60 * 1000)
    return () => window.clearInterval(timer)
  }, [online.join(',')])

  useEffect(() => {
    return window.onecode.onTourCommand(({ cmd }) => {
      if (cmd === 'quotas') {
        setHostsOpen(false)
        setQuotasOpen(true)
        void fetchQuotas()
      } else if (cmd === 'archived') {
        setArchivedView(true)
      } else if (cmd === 'recent') {
        setArchivedView(false)
        void updateSettings({ sidebarMode: 'recent' })
      } else if (cmd === 'grouped') {
        setArchivedView(false)
        void updateSettings({ sidebarMode: 'grouped' })
      }
    })
  }, [settings.hosts.join(',')])

  const minQuota = lowestQuotaRemaining(quotaSnap)

  useEffect(() => {
    const close = (e: MouseEvent): void => {
      if (filterRef.current && !filterRef.current.contains(e.target as Node)) setFilterOpen(false)
      if (hostsRef.current && !hostsRef.current.contains(e.target as Node)) {
        setHostsOpen(false)
        setQuotasOpen(false)
      }
      setCtxMenu(null)
    }
    window.addEventListener('mousedown', close)
    return () => window.removeEventListener('mousedown', close)
  }, [])

  const hasNewChatDraft = Boolean(settings.newDraft.message?.trim())
  const hasMultipleHosts = settings.hosts.length > 1
  const trimmedSearch = search.trim()
  const hiddenSet = useMemo(() => new Set(settings.hidden || []), [settings.hidden])
  const pinSet = useMemo(() => new Set(settings.pins || []), [settings.pins])
  const unreadSet = useMemo(() => new Set(settings.unread || []), [settings.unread])
  const archivedSet = useMemo(() => new Set(settings.archived || []), [settings.archived])
  const unarchivedSet = useMemo(() => new Set(settings.unarchived || []), [settings.unarchived])
  const workerMatcher = useMemo(() => collectTeamWorkerMatcher(teams), [teams])
  const sessionByKey = useMemo(() => {
    const map = new Map<string, Session>()
    for (const s of sessions) map.set(sessionKey(s), s)
    return map
  }, [sessions])

  const unreadCount = useMemo(
    () =>
      sessions.filter((s) => {
        const k = sessionKey(s)
        return (
          unreadSet.has(k) &&
          !hiddenSet.has(k) &&
          !isSessionArchived(s, archivedSet, unarchivedSet) &&
          !isTeamWorkerSession(s, workerMatcher)
        )
      }).length,
    [sessions, unreadSet, hiddenSet, archivedSet, unarchivedSet, workerMatcher]
  )
  const activeRunningCount = useMemo(() => {
    if (runningKeys.size === 0) return 0
    const archivedTeamNodeKeys = new Set<string>()
    const activeTeamNodeKeys = new Set<string>()
    for (const team of teams) {
      const leadSess = sessionByKey.get(team.rootKey)
      const teamIsArchived = leadSess
        ? isSessionArchived(leadSess, archivedSet, unarchivedSet)
        : archivedSet.has(team.rootKey) && !unarchivedSet.has(team.rootKey)
      for (const n of team.nodes) {
        if (teamIsArchived) archivedTeamNodeKeys.add(n.sessionKey)
        else activeTeamNodeKeys.add(n.sessionKey)
      }
    }
    let count = 0
    for (const k of runningKeys) {
      if (archivedTeamNodeKeys.has(k)) continue
      const sess = sessionByKey.get(k)
      if (sess) {
        if (isSessionArchived(sess, archivedSet, unarchivedSet)) continue
        if (isTeamWorkerSession(sess, workerMatcher) && !activeTeamNodeKeys.has(k)) continue
        count += 1
      } else if (activeTeamNodeKeys.has(k)) {
        count += 1
      }
    }
    return count
  }, [runningKeys, teams, sessionByKey, archivedSet, unarchivedSet, workerMatcher])

  const activeFilters = Boolean(hostFilter || agentFilter || runningOnly || unreadOnly)

  const archivedAll = useMemo(() => {
    const order = new Map<string, number>()
    ;(settings.archived || []).forEach((k, idx) => order.set(k, idx))
    return sessions
      .filter((s) => !isTeamWorkerSession(s, workerMatcher) && isSessionArchived(s, archivedSet, unarchivedSet))
      .sort((a, b) => {
        const ka = sessionKey(a)
        const kb = sessionKey(b)
        const ia = order.has(ka) ? order.get(ka)! : Number.MAX_SAFE_INTEGER
        const ib = order.has(kb) ? order.get(kb)! : Number.MAX_SAFE_INTEGER
        if (ia !== ib) return ia - ib
        return (b.updated || 0) - (a.updated || 0)
      })
  }, [sessions, settings.archived, workerMatcher, archivedSet, unarchivedSet])

  const archivedCount = archivedAll.length

  const archivedFiltered = useMemo(() => {
    return archivedAll.filter((s) => {
      if (hostFilter && s.host !== hostFilter) return false
      if (agentFilter && s.agent !== agentFilter) return false
      return matchesSessionQuery(s, search)
    })
  }, [archivedAll, hostFilter, agentFilter, search])

  const filtered = useMemo(() => {
    const hourAgo = Date.now() - 3_600_000
    const searching = Boolean(trimmedSearch)
    return sessions.filter((s) => {
      if (isTeamWorkerSession(s, workerMatcher)) return false
      if (isSessionArchived(s, archivedSet, unarchivedSet)) return false
      const k = sessionKey(s)
      const isSelected = k === selectedKey
      if (!showHidden && !searching && hiddenSet.has(k) && !isSelected) return false
      if (!showEmpty && isEmptySession(s) && s.updated <= hourAgo && !isSelected) return false
      if (runningOnly && !runningKeys.has(k)) return false
      if (unreadOnly && !unreadSet.has(k)) return false
      if (hostFilter && s.host !== hostFilter) return false
      if (agentFilter && s.agent !== agentFilter) return false
      return matchesSessionQuery(s, search)
    })
  }, [
    sessions,
    workerMatcher,
    archivedSet,
    unarchivedSet,
    search,
    trimmedSearch,
    selectedKey,
    showHidden,
    hiddenSet,
    showEmpty,
    runningOnly,
    unreadOnly,
    unreadSet,
    runningKeys,
    hostFilter,
    agentFilter
  ])

  const pinnedRows = useMemo(() => {
    if (archivedView || trimmedSearch) return []
    const byKey = new Map(filtered.map((s) => [sessionKey(s), s]))
    return (settings.pins || []).map((k) => byKey.get(k)).filter((s): s is Session => Boolean(s))
  }, [archivedView, filtered, settings.pins, trimmedSearch])

  const pinnedKeySet = useMemo(() => new Set(pinnedRows.map((s) => sessionKey(s))), [pinnedRows])

  const recentRows = useMemo(() => {
    if (pinnedKeySet.size === 0) return filtered
    return filtered.filter((s) => !pinnedKeySet.has(sessionKey(s)))
  }, [filtered, pinnedKeySet])

  const groupedTree = useMemo(() => {
    if (archivedView || settings.sidebarMode !== 'grouped') return []
    return groupSessions(filtered, settings.browseOrder)
  }, [archivedView, filtered, settings.sidebarMode, settings.browseOrder])

  const { activeTeams, archivedTeams } = useMemo(() => {
    const q = trimmedSearch.toLowerCase()
    const queryParts = q ? q.split(/\s+/) : []
    const matchesTeam = (team: AgentTeam): boolean => {
      if (!q) return true
      const leadSess = sessionByKey.get(team.rootKey)
      if (leadSess && matchesSessionQuery(leadSess, trimmedSearch)) return true
      const hay = [
        team.title,
        team.host,
        machineLabel(team.host),
        team.defaultProject || '',
        team.defaultProject ? folderName(team.defaultProject) : '',
        ...team.nodes.map((n) => {
          const ns = sessionByKey.get(n.sessionKey)
          return `${n.alias} ${n.agent} ${n.project || ''} ${ns?.title || ''}`
        })
      ]
        .join(' ')
        .toLowerCase()
      return queryParts.every((part) => hay.includes(part))
    }

    const activeList: AgentTeam[] = []
    const archivedList: AgentTeam[] = []
    for (const team of teams) {
      if (hostFilter && team.host !== hostFilter) continue
      if (agentFilter && !team.nodes.some((n) => n.agent === agentFilter)) continue
      if (q && !matchesTeam(team)) continue
      const leadSess = sessionByKey.get(team.rootKey)
      const teamIsArchived = leadSess
        ? isSessionArchived(leadSess, archivedSet, unarchivedSet)
        : archivedSet.has(team.rootKey) && !unarchivedSet.has(team.rootKey)
      if (teamIsArchived) {
        archivedList.push(team)
      } else {
        if (runningOnly && !team.nodes.some((n) => runningKeys.has(n.sessionKey))) continue
        activeList.push(team)
      }
    }
    return {
      activeTeams: sortAgentTeams(activeList, { pinSet, sessionByKey }),
      archivedTeams: sortAgentTeams(archivedList, { pinSet, sessionByKey })
    }
  }, [
    teams,
    hostFilter,
    agentFilter,
    trimmedSearch,
    runningOnly,
    runningKeys,
    sessionByKey,
    archivedSet,
    unarchivedSet,
    pinSet
  ])

  const archivedTeamRootKeys = useMemo(() => new Set(archivedTeams.map((t) => t.rootKey)), [archivedTeams])

  const archivedStandaloneRows = useMemo(() => {
    if (archivedTeamRootKeys.size === 0) return archivedFiltered
    return archivedFiltered.filter((s) => !archivedTeamRootKeys.has(sessionKey(s)))
  }, [archivedFiltered, archivedTeamRootKeys])

  const archivedVisibleCount = useMemo(() => {
    const keys = new Set(archivedFiltered.map((s) => sessionKey(s)))
    for (const t of archivedTeams) keys.add(t.rootKey)
    return keys.size
  }, [archivedFiltered, archivedTeams])

  const archivedSearchMatchCount = useMemo(() => {
    if (!trimmedSearch) return 0
    return archivedVisibleCount
  }, [trimmedSearch, archivedVisibleCount])

  const runBodySearch = async (query: string): Promise<void> => {
    setBodySearching(true)
    setBodyHits([])
    try {
      const res = await window.onecode.searchAll(settings.hosts, query)
      setBodyHits(res.hits)
      setBodyScanned(res.scanned)
      setBodySearchedQuery(query)
    } catch {
      setBodyHits([])
      setBodyScanned(0)
      setBodySearchedQuery(query)
    } finally {
      setBodySearching(false)
    }
  }

  const submitRename = async (): Promise<void> => {
    if (!renaming) return
    try {
      await renameSession(renaming, renameText)
      setRenaming(null)
      setRenameError('')
    } catch (err) {
      setRenameError(err instanceof Error ? err.message : String(err))
    }
  }

  const renderRow = (
    s: Session,
    prefix: string,
    indent = 0,
    opts?: { showPinIndicator?: boolean; archivedMode?: boolean }
  ): React.ReactNode => {
    const k = sessionKey(s)
    const active = !mobile && !creating && k === selectedKey
    const isRunning = runningKeys.has(k)
    const hasQuestion = pendingQuestionKeys.has(k)
    const isUnread = !active && unreadSet.has(k)
    const hasDraft = Boolean(drafts[k]?.trim() || draftImages[k]?.length)
    const isPinned = pinSet.has(k)
    const isRowArchived = opts?.archivedMode ?? isSessionArchived(s, archivedSet, unarchivedSet)
    const showPinBadge = Boolean(opts?.showPinIndicator && isPinned && !isRowArchived)

    return (
      <div
        key={`${prefix}:${k}`}
        role="button"
        tabIndex={0}
        onClick={() => {
          triggerHaptic('light')
          selectSession(s)
          onSelectMobile?.()
        }}
        onKeyDown={(e) => {
          if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault()
            selectSession(s)
            onSelectMobile?.()
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault()
          setCtxMenu({ x: e.clientX, y: e.clientY, session: s })
        }}
        className={`relative w-full flex items-center gap-2 px-2.5 rounded-[10px] text-left transition-colors cursor-default select-none group ${
          mobile ? 'min-h-[46px] py-1.5' : 'h-[34px]'
        }`}
        style={{
          paddingLeft: 10 + indent * 12,
          background: active ? 'var(--selected)' : undefined
        }}
        onMouseEnter={(e) => {
          if (!active) e.currentTarget.style.background = 'var(--hover)'
        }}
        onMouseLeave={(e) => {
          if (!active) e.currentTarget.style.background = 'transparent'
        }}
      >
        <AgentMark agent={s.agent} size={15} />
        <span
          className="flex-1 min-w-0 truncate text-[13px]"
          style={{
            color: 'var(--text-1)',
            fontWeight: active || isUnread ? 600 : 400
          }}
        >
          {shortTitle(s)}
        </span>
        <span
          className={`flex items-center gap-1.5 shrink-0 ${
            !mobile ? 'transition-opacity group-hover:opacity-0' : ''
          }`}
        >
          {showPinBadge && (
            <span title="已置顶" className="inline-flex items-center shrink-0" style={{ color: 'var(--accent)' }}>
              <Pin size={10.5} />
            </span>
          )}
          {isUnread && !isRunning && !isRowArchived && (
            <span
              title="OneCode 本机未读"
              className="w-2 h-2 rounded-full shrink-0"
              style={{ background: 'var(--accent)' }}
            />
          )}
          {hasDraft && <Pencil size={10} style={{ color: 'var(--accent)' }} />}
          {hasMultipleHosts && s.host === 'local' && (
            <Laptop size={11} style={{ color: 'var(--accent)', opacity: 0.78 }} />
          )}
          {hasQuestion ? (
            <span
              className="px-1.5 py-0.5 rounded-[5px] text-[10.5px] font-semibold shrink-0"
              style={{ background: 'rgba(233,163,76,0.18)', color: 'var(--warn)' }}
            >
              ? 待回答
            </span>
          ) : isRunning ? (
            <span className="flex items-center gap-1 text-[11px] font-medium" style={{ color: 'var(--accent)' }}>
              <AccentSpinner size={9.5} stroke={1.5} />
              回复中
            </span>
          ) : (
            <span className="text-[11px] tabular-nums" style={{ color: 'var(--text-3)' }}>
              {relativeStamp(s.updated)}
            </span>
          )}
        </span>

        {/* Desktop hover quick actions (floating overlay, zero layout jitter) */}
        {!mobile && (
          <span
            className="absolute right-1.5 top-1/2 -translate-y-1/2 flex items-center gap-0.5 p-0.5 rounded-[7px] border opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto has-[:focus-visible]:opacity-100 has-[:focus-visible]:pointer-events-auto transition-opacity"
            style={{
              background: 'var(--raised)',
              borderColor: 'var(--border)',
              boxShadow: '0 2px 6px rgba(0,0,0,0.08)'
            }}
          >
            {!isRowArchived && (
              <button
                type="button"
                title={isPinned ? '取消置顶' : '置顶会话'}
                aria-label={isPinned ? '取消置顶' : '置顶会话'}
                onClick={(e) => {
                  e.stopPropagation()
                  togglePin(k)
                }}
                className="w-[22px] h-[22px] rounded-[5px] flex items-center justify-center transition-colors hover:bg-[var(--hover)]"
                style={{
                  color: isPinned ? 'var(--accent)' : 'var(--text-2)',
                  background: isPinned ? 'var(--accent-soft)' : undefined
                }}
              >
                <Pin size={12} />
              </button>
            )}
            <button
              type="button"
              title={isRowArchived ? '取消归档' : '归档会话'}
              aria-label={isRowArchived ? '取消归档' : '归档会话'}
              onClick={(e) => {
                e.stopPropagation()
                if (isRowArchived) unarchiveSession(s)
                else archiveSession(s)
              }}
              className={`${
                isRowArchived ? 'h-[22px] px-1.5 gap-1 text-[11px] font-medium' : 'w-[22px] h-[22px]'
              } rounded-[5px] flex items-center justify-center transition-colors hover:bg-[var(--hover)]`}
              style={{
                color: isRowArchived ? 'var(--accent)' : 'var(--text-2)',
                background: isRowArchived ? 'var(--accent-soft)' : undefined
              }}
            >
              {isRowArchived ? (
                <>
                  <ArchiveRestore size={12} />
                  <span>恢复</span>
                </>
              ) : (
                <Archive size={12} />
              )}
            </button>
          </span>
        )}

        {/* Mobile quick actions: restore button (archived view) + compact "⋯" menu trigger */}
        {mobile && (
          <span className="flex items-center gap-1 shrink-0 ml-0.5">
            {isRowArchived && (
              <button
                type="button"
                title="取消归档"
                aria-label="取消归档"
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation()
                  triggerHaptic('light')
                  unarchiveSession(s)
                }}
                className="h-7 px-2 rounded-[7px] flex items-center gap-1 text-[11px] font-medium active:brightness-95"
                style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
              >
                <ArchiveRestore size={13} />
                <span>恢复</span>
              </button>
            )}
            <button
              type="button"
              title="更多操作"
              aria-label="更多操作"
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation()
                triggerHaptic('light')
                const rect = e.currentTarget.getBoundingClientRect()
                setCtxMenu((prev) =>
                  prev && sessionKey(prev.session) === k
                    ? null
                    : { x: rect.right - 176, y: rect.bottom + 4, session: s }
                )
              }}
              className="w-7 h-7 rounded-[7px] flex items-center justify-center active:bg-[var(--hover)]"
              style={{ color: 'var(--text-3)' }}
            >
              <MoreHorizontal size={15} />
            </button>
          </span>
        )}
      </div>
    )
  }

  const renderGroupNode = (node: SessionGroupNode, depth: number): React.ReactNode => {
    const collapsed = collapsedGroups.has(node.id)
    const toggle = (): void => toggleCollapsedGroup(node.id)
    return (
      <div key={node.id} className="mb-0.5">
        <button
          onClick={toggle}
          className="w-full flex items-center gap-1.5 px-2.5 h-[28px] rounded-[7px] text-left cursor-default select-none hover:bg-[var(--hover)]"
          style={{ paddingLeft: 8 + depth * 12 }}
        >
          <ChevronRight
            size={12}
            className="shrink-0 transition-transform"
            style={{
              color: 'var(--text-3)',
              transform: collapsed ? 'rotate(0deg)' : 'rotate(90deg)'
            }}
          />
          {node.kind === 'machine' ? (
            node.label === '本机' ? (
              <Laptop size={12} style={{ color: 'var(--text-2)' }} />
            ) : (
              <Server size={12} style={{ color: 'var(--text-2)' }} />
            )
          ) : node.kind === 'project' ? (
            <Folder size={12} style={{ color: 'var(--text-2)' }} />
          ) : (
            <AgentMark agent={node.label} size={13} />
          )}
          <span className="text-[12px] font-medium truncate flex-1" style={{ color: 'var(--text-2)' }}>
            {node.label}
          </span>
          <span className="text-[11px] tabular-nums" style={{ color: 'var(--text-3)' }}>
            {node.count}
          </span>
        </button>
        {!collapsed && (
          <div>
            {node.children?.map((c) => renderGroupNode(c, depth + 1))}
            {node.sessions?.map((s) => renderRow(s, node.id, depth + 1, { showPinIndicator: true }))}
          </div>
        )}
      </div>
    )
  }

  const renderTeamsSection = (
    teamList: AgentTeam[],
    sectionId: string,
    title: string,
    isArchivedSection: boolean
  ): React.ReactNode => {
    if (teamList.length === 0) return null
    const forceExpand = Boolean(trimmedSearch)
    const sectionCollapsed = !forceExpand && collapsedGroups.has(sectionId)

    return (
      <div className="mb-2.5 space-y-1.5">
        <button
          type="button"
          onClick={() => toggleCollapsedGroup(sectionId)}
          className="w-full px-2 py-1 rounded-[6px] flex items-center gap-1.5 text-[11px] font-semibold hover:bg-[var(--hover)]"
          style={{ color: isArchivedSection ? 'var(--text-2)' : 'var(--accent)' }}
        >
          <ChevronRight
            size={11}
            style={{
              transform: sectionCollapsed ? undefined : 'rotate(90deg)',
              transition: 'transform 120ms ease'
            }}
          />
          <Users size={11} />
          <span>
            {title} ({teamList.length})
          </span>
        </button>
        {!sectionCollapsed &&
          teamList.map((team) => {
            const leadNode = team.nodes.find((n) => n.depth === 0) || team.nodes[0]
            const leadSession = sessionByKey.get(team.rootKey)
            const teamDisplayName = leadSession ? shortTitle(leadSession) : team.title
            const nodeKeys = new Set(team.nodes.map((n) => n.sessionKey))
            const childrenByParent = new Map<string, typeof team.nodes>()
            for (const n of team.nodes) {
              if (leadNode && n.sessionKey === leadNode.sessionKey) continue
              const parentKey = n.parentKey && nodeKeys.has(n.parentKey) ? n.parentKey : leadNode?.sessionKey
              if (parentKey) {
                const arr = childrenByParent.get(parentKey) || []
                arr.push(n)
                childrenByParent.set(parentKey, arr)
              }
            }

            const getSubtreeStatus = (rootSessionKey: string): { count: number; hasQ: boolean; runCount: number } => {
              let count = 0
              let hasQ = false
              let runCount = 0
              const visited = new Set<string>([rootSessionKey])
              const stack = [...(childrenByParent.get(rootSessionKey) || [])]
              while (stack.length > 0) {
                const cur = stack.pop()!
                if (visited.has(cur.sessionKey)) continue
                visited.add(cur.sessionKey)
                count += 1
                if (pendingQuestionKeys.has(cur.sessionKey)) hasQ = true
                if (runningKeys.has(cur.sessionKey)) runCount += 1
                const nextKids = childrenByParent.get(cur.sessionKey)
                if (nextKids?.length) stack.push(...nextKids)
              }
              return { count, hasQ, runCount }
            }

            const renderTeamBranch = (node: (typeof team.nodes)[number]): React.ReactNode => {
              const kids = childrenByParent.get(node.sessionKey) || []
              const hasKids = kids.length > 0
              const isLead = node.depth === 0
              const expandKey = isLead ? makeTeamExpandKey(team) : makeTeamNodeExpandKey(team, node.sessionKey)
              const nodeCollapsed = !forceExpand && hasKids && !expandedTeamNodes.has(expandKey)
              const toggleNode = (): void => toggleTeamExpanded(expandKey)
              const isSelected = isLead
                ? selectedKey === node.sessionKey
                : activeWorkerKey === node.sessionKey || selectedKey === node.sessionKey
              const isPinnedLead = isLead && pinSet.has(team.rootKey) && !isArchivedSection
              const isRun = runningKeys.has(node.sessionKey)
              const hasQ = pendingQuestionKeys.has(node.sessionKey)
              const sub = hasKids ? getSubtreeStatus(node.sessionKey) : { count: 0, hasQ: false, runCount: 0 }
              const effectiveHasQ = hasQ || (nodeCollapsed && sub.hasQ)
              const effectiveIsRun = isRun || (nodeCollapsed && sub.runCount > 0)
              const targetSess = isLead ? leadSession : sessionByKey.get(node.sessionKey)

              const activateNode = (): void => {
                triggerHaptic('light')
                if (mobile) {
                  selectSessionByKey(node.sessionKey)
                  onSelectMobile?.()
                } else if (isLead) {
                  setTeamSplitEnabled(true)
                  selectSessionByKey(node.sessionKey)
                } else {
                  setTeamSplitEnabled(true)
                  if (selectedKey !== team.rootKey) selectSessionByKey(team.rootKey)
                  setActiveWorkerKey(node.sessionKey)
                }
              }

              return (
                <div key={node.sessionKey}>
                  <div
                    role="button"
                    tabIndex={0}
                    onContextMenu={(e) => {
                      if (targetSess) {
                        e.preventDefault()
                        setCtxMenu({ x: e.clientX, y: e.clientY, session: targetSess })
                      }
                    }}
                    onClick={activateNode}
                    onKeyDown={(e) => {
                      if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                        e.preventDefault()
                        activateNode()
                      }
                    }}
                    className={`group/teamrow relative w-full flex items-center gap-1.5 px-2 rounded-[7px] text-left transition-colors cursor-default hover:bg-[var(--hover)] ${
                      mobile ? 'min-h-[38px] py-1' : 'h-[29px]'
                    }`}
                    style={{
                      paddingLeft: isLead ? 6 : 8 + node.depth * 13,
                      background: isSelected ? 'var(--selected)' : undefined
                    }}
                  >
                    {(isLead || hasKids) && (
                      <button
                        type="button"
                        title={nodeCollapsed ? '展开成员' : '收起成员'}
                        aria-label={nodeCollapsed ? '展开成员' : '收起成员'}
                        onClick={(e) => {
                          e.stopPropagation()
                          if (hasKids) toggleNode()
                        }}
                        className="w-4 h-4 rounded-[4px] flex items-center justify-center shrink-0 hover:bg-[var(--hover)]"
                        style={{ color: 'var(--text-3)', opacity: hasKids ? 1 : 0.35 }}
                      >
                        <ChevronRight
                          size={11}
                          style={{
                            transform: nodeCollapsed || !hasKids ? undefined : 'rotate(90deg)',
                            transition: 'transform 120ms ease'
                          }}
                        />
                      </button>
                    )}
                    <AgentMark agent={node.agent} size={13} />
                    <span
                      className="text-[12px] truncate flex-1"
                      style={{
                        color: isSelected ? 'var(--text-1)' : 'var(--text-2)',
                        fontWeight: isLead || isSelected ? 600 : 400
                      }}
                    >
                      {isLead ? teamDisplayName : node.alias}
                    </span>
                    {isPinnedLead && (
                      <span title="已置顶" className="inline-flex items-center shrink-0" style={{ color: 'var(--accent)' }}>
                        <Pin size={10} />
                      </span>
                    )}
                    {nodeCollapsed && sub.count > 0 && (
                      <button
                        type="button"
                        title={`点击展开 ${sub.count} 个成员`}
                        onClick={(e) => {
                          e.stopPropagation()
                          toggleNode()
                        }}
                        className="px-1.5 py-0.5 rounded-full text-[9.5px] font-medium tabular-nums shrink-0 transition-colors hover:brightness-110"
                        style={{ background: 'var(--subtle)', color: 'var(--text-2)' }}
                      >
                        +{sub.count}
                      </button>
                    )}
                    {isLead ? (
                      <span
                        className="px-1.5 py-0.5 rounded-[4px] text-[9.5px] font-semibold shrink-0"
                        style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                      >
                        Lead
                      </span>
                    ) : node.depth >= 2 ? (
                      <span
                        className="px-1 rounded-[4px] text-[9.5px] font-medium shrink-0"
                        style={{ background: 'var(--subtle)', color: 'var(--text-3)' }}
                      >
                        L{node.depth}
                      </span>
                    ) : null}
                    {effectiveHasQ && (
                      <span
                        title={hasQ ? '等待回答' : '下属 Worker 有待回答问题'}
                        className="px-1 py-0.5 rounded-[4px] text-[10px] font-semibold shrink-0"
                        style={{ background: 'rgba(233,163,76,0.18)', color: 'var(--warn)' }}
                      >
                        ?
                      </span>
                    )}
                    {effectiveIsRun && (
                      <span
                        title={isRun ? '正在回复' : `有 ${sub.runCount} 个下属 Worker 正在回复`}
                        className="inline-flex items-center shrink-0"
                      >
                        <AccentSpinner size={9.5} stroke={1.6} />
                      </span>
                    )}
                    {isLead && isArchivedSection && leadSession && (
                      <button
                        type="button"
                        title="取消归档"
                        aria-label="取消归档"
                        onMouseDown={(e) => e.stopPropagation()}
                        onClick={(e) => {
                          e.stopPropagation()
                          triggerHaptic('light')
                          unarchiveSession(leadSession)
                        }}
                        className={`w-[22px] h-[22px] rounded-[5px] flex items-center justify-center shrink-0 transition-opacity hover:bg-[var(--hover)] ${
                          mobile ? 'opacity-100' : 'opacity-0 group-hover/teamrow:opacity-100'
                        }`}
                        style={{ color: 'var(--accent)', background: 'var(--accent-soft)' }}
                      >
                        <ArchiveRestore size={12} />
                      </button>
                    )}
                  </div>
                  {!nodeCollapsed && hasKids && (
                    <div className="space-y-0.5">{kids.map((k) => renderTeamBranch(k))}</div>
                  )}
                </div>
              )
            }

            return (
              <div
                key={team.id}
                className="p-1 rounded-[10px] border space-y-0.5"
                style={{
                  background: isArchivedSection
                    ? 'var(--subtle)'
                    : 'color-mix(in srgb, var(--accent-soft) 24%, transparent)',
                  borderColor: isArchivedSection
                    ? 'var(--border)'
                    : 'color-mix(in srgb, var(--accent) 24%, var(--border))'
                }}
              >
                {leadNode && renderTeamBranch(leadNode)}
              </div>
            )
          })}
      </div>
    )
  }

  return (
    <aside
      className="h-full flex flex-col shrink-0 border-r select-none"
      style={{
        background: 'var(--shelf)',
        borderColor: 'var(--border)'
      }}
    >
      {/* Top header: iOS Safe Area header on mobile, macOS traffic-light bar on desktop */}
      {mobile ? (
        <div
          className="px-4 pb-2.5 flex items-center justify-between shrink-0"
          style={{ paddingTop: 'max(14px, env(safe-area-inset-top))' }}
        >
          <span className="text-[20px] font-bold tracking-tight">OneCode</span>
          <div className="flex items-center gap-1">
            <button
              onClick={() => {
                triggerHaptic('light')
                void refreshSessions()
              }}
              title="刷新会话"
              className="w-9 h-9 rounded-[9px] flex items-center justify-center active:bg-[var(--hover)]"
              style={{ color: 'var(--text-2)' }}
            >
              <RefreshCw size={16} className={loadingSessions ? 'animate-spin' : ''} />
            </button>
            <button
              onClick={() => {
                triggerHaptic('light')
                openGlobalNewChat()
              }}
              title="新会话"
              className="w-9 h-9 rounded-[9px] flex items-center justify-center active:bg-[var(--hover)]"
              style={{ color: 'var(--accent)' }}
            >
              <SquarePen size={17} />
            </button>
          </div>
        </div>
      ) : (
        <div className="h-[46px] flex items-center justify-between pl-[78px] pr-2.5 shrink-0 app-drag">
          <button
            onClick={() => setSidebarVisible(false)}
            title="隐藏侧栏（⌘\）"
            className="w-7 h-7 flex items-center justify-center rounded-[7px] hover:bg-[var(--hover)] app-no-drag"
            style={{ color: 'var(--text-2)' }}
          >
            <PanelLeft size={15} />
          </button>
          <div className="flex items-center gap-0.5 app-no-drag">
            <button
              onClick={() => navigate(-1)}
              disabled={cursor <= 0}
              title="后退（⌘[）"
              className="w-6 h-6 flex items-center justify-center rounded-[6px] hover:bg-[var(--hover)] disabled:opacity-30"
              style={{ color: 'var(--text-2)' }}
            >
              <ChevronLeft size={14} />
            </button>
            <button
              onClick={() => navigate(1)}
              disabled={cursor < 0 || cursor + 1 >= trail.length}
              title="前进（⌘]）"
              className="w-6 h-6 flex items-center justify-center rounded-[6px] hover:bg-[var(--hover)] disabled:opacity-30"
              style={{ color: 'var(--text-2)' }}
            >
              <ChevronRight size={14} />
            </button>
          </div>
        </div>
      )}

      {/* New Chat & Search */}
      <div className={`${mobile ? 'px-3.5' : 'px-2.5'} flex flex-col gap-1.5 shrink-0`}>
        {!mobile ? (
          <div className="flex items-center gap-1.5">
            <button
              onClick={openGlobalNewChat}
              className="flex-1 h-[32px] px-2.5 rounded-[8px] flex items-center gap-2 text-[12.5px] font-medium transition-colors"
              style={{
                background: creating ? 'var(--selected)' : 'transparent',
                color: 'var(--text-1)'
              }}
              onMouseEnter={(e) => {
                if (!creating) e.currentTarget.style.background = 'var(--hover)'
              }}
              onMouseLeave={(e) => {
                if (!creating) e.currentTarget.style.background = 'transparent'
              }}
            >
              <SquarePen size={13.5} />
              <span>新会话</span>
              {hasNewChatDraft && (
                <span
                  className="text-[10px] px-1 py-0.5 rounded-[4px] font-medium"
                  style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                >
                  草稿
                </span>
              )}
              <span className="ml-auto text-[10.5px]" style={{ color: 'var(--text-3)' }}>
                ⌘N
              </span>
            </button>
            <button
              onClick={() => openNewTeamModal(null)}
              title="新建 Agent Team（Lead / Worker / Sub-agent 多 Agent 协同）"
              className="h-[32px] px-2.5 rounded-[8px] border flex items-center gap-1.5 text-[12px] font-medium shrink-0 hover:brightness-110 transition-colors"
              style={{
                background: 'var(--accent-soft)',
                borderColor: 'color-mix(in srgb, var(--accent) 32%, transparent)',
                color: 'var(--accent)'
              }}
            >
              <Users size={13} />
              <span>Team</span>
            </button>
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <button
              onClick={() => openNewTeamModal(null)}
              className="flex-1 h-[34px] px-3 rounded-[9px] border flex items-center justify-center gap-1.5 text-[12.5px] font-medium"
              style={{
                background: 'var(--accent-soft)',
                borderColor: 'color-mix(in srgb, var(--accent) 35%, transparent)',
                color: 'var(--accent)'
              }}
            >
              <Users size={13.5} />
              <span>新建 Agent Team</span>
            </button>
          </div>
        )}

        {/* Search input */}
        <div
          className="h-[32px] px-2.5 rounded-[8px] flex items-center gap-1.5 border"
          style={{ background: 'var(--subtle)', borderColor: 'transparent' }}
        >
          <Search size={13} style={{ color: 'var(--text-3)' }} className="shrink-0" />
          <input
            ref={searchInputRef}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={archivedView ? '搜索已归档会话' : '搜索会话'}
            className="flex-1 min-w-0 bg-transparent outline-none text-[12.5px]"
            style={{ color: 'var(--text-1)' }}
          />
          {search ? (
            <button onClick={() => setSearch('')} style={{ color: 'var(--text-3)' }}>
              <X size={13} />
            </button>
          ) : !mobile ? (
            <span className="text-[11px]" style={{ color: 'var(--text-3)' }}>
              ⇧⌘F
            </span>
          ) : null}
        </div>

        {/* Mode toggle (最近 / 分组 / 归档) + Filter menu */}
        <div className="flex items-center gap-1.5 pt-0.5">
          <div
            className="flex-1 grid grid-cols-3 p-[2px] rounded-[7px]"
            style={{ background: 'var(--subtle)' }}
          >
            {(
              [
                { id: 'recent', label: '最近' },
                { id: 'grouped', label: '分组' },
                { id: 'archived', label: '归档' }
              ] as const
            ).map((tab) => {
              const active =
                tab.id === 'archived'
                  ? archivedView
                  : !archivedView && settings.sidebarMode === tab.id
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => {
                    if (tab.id === 'archived') {
                      setArchivedView(true)
                    } else {
                      setArchivedView(false)
                      void updateSettings({ sidebarMode: tab.id })
                    }
                  }}
                  className="h-[24px] rounded-[5px] text-[12px] font-medium transition-colors flex items-center justify-center gap-1 px-1"
                  style={{
                    background: active ? 'var(--raised)' : 'transparent',
                    color: active ? 'var(--text-1)' : 'var(--text-2)',
                    boxShadow: active ? '0 1px 2px rgba(0,0,0,0.08)' : undefined
                  }}
                >
                  <span>{tab.label}</span>
                  {tab.id === 'archived' && archivedCount > 0 && (
                    <span
                      className="text-[10.5px] tabular-nums px-1 rounded-[4px] leading-[15px]"
                      style={{
                        background: active ? 'var(--accent-soft)' : 'var(--hover)',
                        color: active ? 'var(--accent)' : 'var(--text-3)'
                      }}
                    >
                      {archivedCount}
                    </span>
                  )}
                </button>
              )
            })}
          </div>

          <div className="relative" ref={filterRef}>
            <button
              onClick={() => setFilterOpen((v) => !v)}
              title="按机器、Agent 或状态筛选"
              className="w-7 h-7 rounded-[7px] flex items-center justify-center hover:bg-[var(--hover)]"
              style={{ color: activeFilters ? 'var(--accent)' : 'var(--text-2)' }}
            >
              <Filter size={14} />
            </button>
            {filterOpen && (
              <div
                className="absolute right-0 top-8 w-[205px] rounded-[10px] p-1.5 z-50 border text-[12.5px]"
                style={{
                  background: 'var(--raised)',
                  borderColor: 'var(--border-strong)',
                  boxShadow: 'var(--shadow-float)'
                }}
              >
                <button
                  onClick={() => setRunningOnly(!runningOnly)}
                  className="w-full px-2.5 py-1.5 rounded-[6px] flex items-center justify-between hover:bg-[var(--hover)]"
                >
                  <span>只看回复中（{activeRunningCount}）</span>
                  {runningOnly && <span style={{ color: 'var(--accent)' }}>✓</span>}
                </button>
                <button
                  onClick={() => setUnreadOnly(!unreadOnly)}
                  className="w-full px-2.5 py-1.5 rounded-[6px] flex items-center justify-between hover:bg-[var(--hover)]"
                >
                  <span>只看未读（{unreadCount}）</span>
                  {unreadOnly && <span style={{ color: 'var(--accent)' }}>✓</span>}
                </button>
                {unreadCount > 0 && (
                  <button
                    onClick={() => {
                      markAllRead()
                      setUnreadOnly(false)
                      setFilterOpen(false)
                    }}
                    className="w-full px-2.5 py-1 rounded-[6px] text-left hover:bg-[var(--hover)]"
                    style={{ color: 'var(--accent)' }}
                  >
                    全部标为已读
                  </button>
                )}
                <div className="my-1 border-t" style={{ borderColor: 'var(--border)' }} />
                <div className="px-2.5 py-1 text-[11px] font-medium" style={{ color: 'var(--text-3)' }}>
                  机器
                </div>
                {['', ...settings.hosts].map((h) => (
                  <button
                    key={h || '__all__'}
                    onClick={() => setHostFilter(h)}
                    className="w-full px-2.5 py-1 rounded-[6px] flex items-center justify-between hover:bg-[var(--hover)]"
                  >
                    <span>{h === '' ? '全部机器' : machineLabel(h)}</span>
                    {hostFilter === h && <span style={{ color: 'var(--accent)' }}>✓</span>}
                  </button>
                ))}
                <div className="my-1 border-t" style={{ borderColor: 'var(--border)' }} />
                <div className="px-2.5 py-1 text-[11px] font-medium" style={{ color: 'var(--text-3)' }}>
                  Agent
                </div>
                {['', ...SUPPORTED_AGENTS].map((a) => (
                  <button
                    key={a || '__all__'}
                    onClick={() => setAgentFilter(a)}
                    className="w-full px-2.5 py-1 rounded-[6px] flex items-center justify-between hover:bg-[var(--hover)]"
                  >
                    <span>{a || '全部 Agent'}</span>
                    {agentFilter === a && <span style={{ color: 'var(--accent)' }}>✓</span>}
                  </button>
                ))}
                <div className="my-1 border-t" style={{ borderColor: 'var(--border)' }} />
                <button
                  onClick={() => setShowEmpty(!showEmpty)}
                  className="w-full px-2.5 py-1 rounded-[6px] flex items-center justify-between hover:bg-[var(--hover)]"
                >
                  <span>显示空会话</span>
                  {showEmpty && <span style={{ color: 'var(--accent)' }}>✓</span>}
                </button>
                <button
                  onClick={() => setShowHidden(!showHidden)}
                  className="w-full px-2.5 py-1 rounded-[6px] flex items-center justify-between hover:bg-[var(--hover)]"
                >
                  <span>显示已隐藏（{settings.hidden.length}）</span>
                  {showHidden && <span style={{ color: 'var(--accent)' }}>✓</span>}
                </button>
                <button
                  onClick={() => {
                    setArchivedView(!archivedView)
                    setFilterOpen(false)
                  }}
                  className="w-full px-2.5 py-1 rounded-[6px] flex items-center justify-between hover:bg-[var(--hover)]"
                >
                  <span className="flex items-center gap-1.5">
                    <Archive size={12} style={{ color: 'var(--text-2)' }} />
                    <span>查看已归档（{archivedCount}）</span>
                  </span>
                  {archivedView && <span style={{ color: 'var(--accent)' }}>✓</span>}
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Grouping order tabs when in grouped mode */}
        {!archivedView && settings.sidebarMode === 'grouped' && (
          <div className="flex items-center gap-1 overflow-x-auto pt-0.5 pb-0.5">
            {BROWSE_ORDERS.map((o) => {
              const on = settings.browseOrder === o.id
              return (
                <button
                  key={o.id}
                  onClick={() => void updateSettings({ browseOrder: o.id })}
                  className="px-2 h-[22px] rounded-[6px] text-[11px] whitespace-nowrap transition-colors"
                  style={{
                    background: on ? 'var(--accent-soft)' : 'transparent',
                    color: on ? 'var(--accent)' : 'var(--text-3)',
                    fontWeight: on ? 500 : 400
                  }}
                >
                  {o.label}
                </button>
              )
            })}
          </div>
        )}

        {/* Quick 1-click "? 待回答 (N)", "回复中 (N)" & "未读 (N)" status pills */}
        {!archivedView &&
          (pendingQuestionKeys.size > 0 || activeRunningCount > 0 || runningOnly || unreadCount > 0 || unreadOnly) && (
          <div className="pt-0.5 pb-0.5 flex items-center gap-1.5 flex-wrap">
            {pendingQuestionKeys.size > 0 && (
              <button
                onClick={() => {
                  const firstKey = Array.from(pendingQuestionKeys)[0]
                  if (firstKey) {
                    selectSessionByKey(firstKey)
                    onSelectMobile?.()
                  }
                }}
                title="点击直达正在等待你回答的会话"
                className="inline-flex items-center gap-1.5 px-2.5 h-[24px] rounded-full text-[11.5px] font-semibold border transition-colors"
                style={{
                  background: 'rgba(233,163,76,0.18)',
                  color: 'var(--warn)',
                  borderColor: 'color-mix(in srgb, var(--warn) 45%, transparent)'
                }}
              >
                <span className="w-1.5 h-1.5 rounded-full" style={{ background: 'var(--warn)' }} />
                <span>待回答</span>
                <span className="tabular-nums">{pendingQuestionKeys.size}</span>
              </button>
            )}
            {(activeRunningCount > 0 || runningOnly) && (
              <button
                onClick={() => setRunningOnly(!runningOnly)}
                className="inline-flex items-center gap-1.5 px-2.5 h-[24px] rounded-full text-[11.5px] font-medium border transition-colors"
                style={{
                  background: runningOnly ? 'var(--accent-soft)' : 'var(--subtle)',
                  color: runningOnly ? 'var(--accent)' : 'var(--text-2)',
                  borderColor: runningOnly ? 'color-mix(in srgb, var(--accent) 45%, transparent)' : 'transparent'
                }}
              >
                {activeRunningCount > 0 ? (
                  <AccentSpinner size={9.5} stroke={1.5} />
                ) : (
                  <span className="w-1.5 h-1.5 rounded-full" style={{ background: 'var(--text-3)' }} />
                )}
                <span>回复中</span>
                <span className="tabular-nums font-semibold">{activeRunningCount}</span>
              </button>
            )}
            {(unreadCount > 0 || unreadOnly) && (
              <button
                onClick={() => setUnreadOnly(!unreadOnly)}
                className="inline-flex items-center gap-1.5 px-2.5 h-[24px] rounded-full text-[11.5px] font-medium border transition-colors"
                style={{
                  background: unreadOnly ? 'var(--accent-soft)' : 'var(--subtle)',
                  color: unreadOnly ? 'var(--accent)' : 'var(--text-2)',
                  borderColor: unreadOnly ? 'color-mix(in srgb, var(--accent) 45%, transparent)' : 'transparent'
                }}
              >
                <span className="w-1.5 h-1.5 rounded-full" style={{ background: 'var(--accent)' }} />
                <span>未读</span>
                <span className="tabular-nums font-semibold">{unreadCount}</span>
              </button>
            )}
          </div>
        )}
      </div>

      {/* Scrollable session list */}
      <div className="flex-1 overflow-y-auto px-2 py-2 space-y-0.5">
        {archivedView ? (
          <>
            {/* Archived view header */}
            <div className="px-2.5 py-1 mb-1 flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-[11.5px] font-semibold" style={{ color: 'var(--text-2)' }}>
                <Archive size={12.5} style={{ color: 'var(--accent)' }} />
                <span>已归档会话（{archivedVisibleCount}）</span>
              </div>
            </div>

            {/* Archived Agent Teams (when Lead is archived) */}
            {renderTeamsSection(archivedTeams, 'section:archived-teams', '已归档 Agent Teams', true)}

            {/* Archived sessions list (deduplicated against archived Team Leads) */}
            {archivedStandaloneRows.length > 0 && (
              <div className="space-y-0.5">
                {archivedStandaloneRows.map((s) => renderRow(s, 'archived', 0, { archivedMode: true }))}
              </div>
            )}

            {/* Archived empty state */}
            {archivedStandaloneRows.length === 0 && archivedTeams.length === 0 && !loadingSessions && (
              <div className="py-10 px-4 text-center flex flex-col items-center gap-2.5">
                <div
                  className="w-10 h-10 rounded-full flex items-center justify-center"
                  style={{ background: 'var(--subtle)', color: 'var(--text-3)' }}
                >
                  <Archive size={18} />
                </div>
                <div className="text-[13px] font-medium" style={{ color: 'var(--text-2)' }}>
                  {trimmedSearch
                    ? `已归档会话中没有匹配「${trimmedSearch}」`
                    : hostFilter || agentFilter
                      ? '当前筛选条件下没有已归档会话'
                      : '暂无已归档会话'}
                </div>
                <div className="text-[11.5px] leading-relaxed max-w-[215px]" style={{ color: 'var(--text-3)' }}>
                  {trimmedSearch || hostFilter || agentFilter
                    ? '可调整搜索词或筛选条件，或切换回活跃会话列表查看'
                    : '在会话行悬停点击归档图标，或右键选择「归档会话」，即可将暂不需要的会话收纳于此'}
                </div>
              </div>
            )}
          </>
        ) : (
          <>
            {/* Agent Teams collapsible Lead -> Worker -> Sub-agent tree cards */}
            {renderTeamsSection(activeTeams, 'section:teams', 'Agent Teams', false)}

            {/* Collapsible Pinned section (shown in both Recent and Grouped modes, hidden during search) */}
            {!trimmedSearch && pinnedRows.length > 0 && (
              <div className="mb-2">
                <button
                  type="button"
                  onClick={() => toggleCollapsedGroup('section:pinned')}
                  className="w-full px-2 py-1 rounded-[6px] flex items-center gap-1.5 text-[11px] font-semibold hover:bg-[var(--hover)]"
                  style={{ color: 'var(--text-2)' }}
                >
                  <ChevronRight
                    size={11}
                    style={{
                      transform: collapsedGroups.has('section:pinned') ? undefined : 'rotate(90deg)',
                      transition: 'transform 120ms ease'
                    }}
                  />
                  <Pin size={10.5} style={{ color: 'var(--accent)' }} />
                  <span>置顶（{pinnedRows.length}）</span>
                </button>
                {!collapsedGroups.has('section:pinned') && (
                  <div className="space-y-0.5 mt-0.5">
                    {pinnedRows.map((s) => renderRow(s, 'pin'))}
                  </div>
                )}
              </div>
            )}

            {settings.sidebarMode === 'recent' ? (
              <>
                {TIME_BUCKETS.map((b) => {
                  const rows = recentRows.slice(0, recentLimit).filter((s) => bucketOf(s.updated) === b.id)
                  if (!rows.length) return null
                  return (
                    <div key={b.id} className="mb-2">
                      <div className="px-2.5 py-1 text-[11px] font-medium" style={{ color: 'var(--text-3)' }}>
                        {b.label}
                      </div>
                      {rows.map((s) => renderRow(s, b.id, 0, { showPinIndicator: Boolean(trimmedSearch) }))}
                    </div>
                  )
                })}
                {recentRows.length > recentLimit && (
                  <button
                    onClick={() => setRecentLimit((n) => n + 120)}
                    className="w-full py-2 text-[12px] hover:underline"
                    style={{ color: 'var(--text-3)' }}
                  >
                    显示更多（剩余 {recentRows.length - recentLimit} 条）
                  </button>
                )}
              </>
            ) : (
              groupedTree.map((n) => renderGroupNode(n, 0))
            )}

            {filtered.length === 0 && activeTeams.length === 0 && !loadingSessions && (
              <div className="py-8 px-3 text-center flex flex-col items-center gap-2">
                <Search size={18} style={{ color: 'var(--text-3)' }} />
                <div className="text-[12.5px]" style={{ color: 'var(--text-2)' }}>
                  {runningOnly
                    ? '当前没有正在回复的会话'
                    : trimmedSearch
                      ? `标题和项目中没有匹配「${trimmedSearch}」`
                      : '没有会话'}
                </div>
                {runningOnly && (
                  <button
                    onClick={() => setRunningOnly(false)}
                    className="px-2.5 py-1 rounded-[6px] text-[12px] border"
                    style={{ borderColor: 'var(--border-strong)', color: 'var(--text-1)' }}
                  >
                    显示全部会话
                  </button>
                )}
              </div>
            )}

            {/* Jump banner when active search has archived matches */}
            {trimmedSearch && archivedSearchMatchCount > 0 && (
              <button
                type="button"
                onClick={() => setArchivedView(true)}
                className="w-full mt-1.5 px-2.5 py-2 rounded-[8px] border flex items-center justify-between gap-2 text-[12px] font-medium text-left transition-colors hover:bg-[var(--hover)]"
                style={{
                  background: 'var(--subtle)',
                  borderColor: 'var(--border)',
                  color: 'var(--text-2)'
                }}
              >
                <span className="flex items-center gap-1.5 min-w-0 truncate">
                  <Archive size={13} className="shrink-0" style={{ color: 'var(--accent)' }} />
                  <span className="truncate">已归档中有 {archivedSearchMatchCount} 条匹配</span>
                </span>
                <span className="shrink-0 font-semibold" style={{ color: 'var(--accent)' }}>
                  → 查看
                </span>
              </button>
            )}
          </>
        )}

        {/* Cross-session full-text search */}
        {trimmedSearch && (
          <div className="pt-2 space-y-1.5">
            {bodySearching ? (
              <div className="px-2.5 py-2 flex items-center gap-2 text-[11.5px]" style={{ color: 'var(--text-2)' }}>
                <AccentSpinner size={11} />
                <span>正在搜索所有会话正文…</span>
              </div>
            ) : bodySearchedQuery !== trimmedSearch ? (
              <button
                onClick={() => void runBodySearch(trimmedSearch)}
                className="w-full px-2.5 py-2 rounded-[8px] flex items-center gap-2 text-[12px] font-medium text-left"
                style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
              >
                <FileSearch size={13} className="shrink-0" />
                <span className="truncate">在所有会话正文中搜索「{trimmedSearch}」</span>
              </button>
            ) : bodyHits.length === 0 ? (
              <div className="px-2.5 py-1 text-[11.5px]" style={{ color: 'var(--text-3)' }}>
                已扫描近期 {bodyScanned} 条会话正文，未找到「{trimmedSearch}」
              </div>
            ) : (
              <div>
                <div className="px-2.5 py-1 text-[11px] font-medium" style={{ color: 'var(--text-3)' }}>
                  正文命中（{bodyHits.length}）
                </div>
                {bodyHits.map((hit) => {
                  const key = sessionKey(hit)
                  return (
                    <button
                      key={`hit:${key}`}
                      onClick={() => {
                        const match = sessions.find((s) => sessionKey(s) === key)
                        if (match) {
                          triggerHaptic('light')
                          selectSession(match, trimmedSearch)
                          onSelectMobile?.()
                        }
                      }}
                      className="w-full px-2.5 py-2 rounded-[8px] text-left hover:bg-[var(--hover)] space-y-0.5"
                    >
                      <div className="flex items-center gap-1.5">
                        <AgentMark agent={hit.agent} size={13} />
                        <span className="text-[12.5px] font-medium truncate flex-1">{titleSpacing(hit.title)}</span>
                        <span className="text-[10.5px] tabular-nums" style={{ color: 'var(--accent)' }}>
                          {hit.count} 处
                        </span>
                      </div>
                      <div className="text-[10.5px] truncate" style={{ color: 'var(--text-3)' }}>
                        {machineLabel(hit.host)}
                        {hit.project ? ` · ${folderName(hit.project)}` : ''}
                      </div>
                      <div className="text-[11px] line-clamp-2" style={{ color: 'var(--text-2)' }}>
                        {hit.snippet}
                      </div>
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Bottom status bar */}
      <div
        className="px-2.5 border-t flex items-center justify-between shrink-0 relative"
        style={{
          borderColor: 'var(--border)',
          minHeight: mobile ? 48 : 42,
          paddingBottom: mobile ? 'max(6px, env(safe-area-inset-bottom))' : 0,
          paddingTop: mobile ? 6 : 0
        }}
        ref={hostsRef}
      >
        <button
          onClick={() => setHostsOpen((v) => !v)}
          className="flex items-center gap-1.5 px-2 h-[28px] rounded-[7px] text-[12px] hover:bg-[var(--hover)]"
          style={{ color: 'var(--text-2)' }}
        >
          {loadingSessions ? (
            <AccentSpinner size={9.5} stroke={1.5} />
          ) : (
            <span
              className="w-2 h-2 rounded-full"
              style={{ background: online.length > 0 ? 'var(--ok)' : 'var(--warn)' }}
            />
          )}
          <span className="tabular-nums">
            {online.length}/{Math.max(settings.hosts.length, online.length)} 在线
          </span>
        </button>

        <div className="flex items-center gap-0.5">
          <button
            onClick={() => {
              const next = !quotasOpen
              setQuotasOpen(next)
              setHostsOpen(false)
              if (next) void fetchQuotas()
            }}
            onMouseDown={(e) => e.stopPropagation()}
            title="订阅余量（Codex / Antigravity / Claude Code）"
            className="px-2 h-7 rounded-[7px] flex items-center gap-1 text-[12px] hover:bg-[var(--hover)]"
            style={{
              color: quotasOpen ? 'var(--accent)' : 'var(--text-2)',
              background: quotasOpen ? 'var(--accent-soft)' : undefined
            }}
          >
            <Gauge size={13.5} />
            <span>余量</span>
            {minQuota !== null && minQuota <= 35 && (
              <span
                className="w-1.5 h-1.5 rounded-full"
                style={{ background: minQuota <= 15 ? 'var(--error)' : 'var(--warn)' }}
              />
            )}
          </button>
          <button
            onClick={() => {
              if (!openNativePairing()) setPairingOpen(true)
            }}
            title="连接与配对"
            className="w-7 h-7 rounded-[7px] flex items-center justify-center hover:bg-[var(--hover)]"
            style={{ color: 'var(--text-2)' }}
          >
            <Smartphone size={14} />
          </button>
          <button
            onClick={() => setSettingsOpen(true)}
            title="设置（⌘,）"
            className="px-1.5 h-7 rounded-[7px] flex items-center gap-1 text-[12px] hover:bg-[var(--hover)]"
            style={{ color: 'var(--text-2)' }}
          >
            <Settings size={14} />
            <span>设置</span>
          </button>
        </div>

        {/* Subscription quotas popover */}
        {quotasOpen && (
          <QuotaPopover
            snapshot={quotaSnap}
            loading={quotaLoading}
            onRefresh={() => void fetchQuotas()}
            onClose={() => setQuotasOpen(false)}
          />
        )}

        {/* Hosts popover */}
        {hostsOpen && (
          <div
            className="absolute left-2 bottom-11 w-[250px] rounded-[11px] p-2 z-50 border text-[12.5px] space-y-1"
            style={{
              background: 'var(--raised)',
              borderColor: 'var(--border-strong)',
              boxShadow: 'var(--shadow-float)'
            }}
          >
            <div className="flex items-center justify-between px-1.5 pb-1">
              <span className="text-[11.5px] font-semibold" style={{ color: 'var(--text-2)' }}>
                已连开发机
              </span>
              <button
                onClick={() => void refreshSessions()}
                className="p-1 rounded hover:bg-[var(--hover)]"
                title="刷新全部主机"
                style={{ color: 'var(--text-2)' }}
              >
                <RefreshCw size={12} />
              </button>
            </div>
            {settings.hosts.map((h) => {
              const isOn = online.includes(h)
              return (
                <div key={h} className="flex items-center gap-2 px-2 py-1.5 rounded-[7px]" style={{ background: 'var(--subtle)' }}>
                  <span className="w-2 h-2 rounded-full shrink-0" style={{ background: isOn ? 'var(--ok)' : 'var(--text-3)' }} />
                  <span className="flex-1 truncate font-medium">{machineLabel(h)}</span>
                  {h !== 'local' && (
                    <button
                      onClick={() => void removeHost(h)}
                      className="text-[11px] hover:underline"
                      style={{ color: 'var(--text-3)' }}
                    >
                      移除
                    </button>
                  )}
                </div>
              )
            })}
            {warnings.length > 0 && (
              <div className="px-2 py-1 text-[11px] rounded-[6px]" style={{ color: 'var(--warn)', background: 'var(--subtle)' }}>
                {warnings[0]}
              </div>
            )}
            {mobile ? (
              <button
                onClick={() => {
                  setHostsOpen(false)
                  if (!openNativePairing()) setPairingOpen(true)
                }}
                className="w-full mt-1 px-2 py-1.5 rounded-[7px] flex items-center gap-1.5 font-medium hover:bg-[var(--hover)]"
                style={{ color: 'var(--accent)' }}
              >
                <Smartphone size={13} />
                <span>管理配对与重新扫码…</span>
              </button>
            ) : (
              <button
                onClick={() => {
                  setHostsOpen(false)
                  setAddHostOpen(true)
                }}
                className="w-full mt-1 px-2 py-1.5 rounded-[7px] flex items-center gap-1.5 font-medium hover:bg-[var(--hover)]"
                style={{ color: 'var(--accent)' }}
              >
                <Plus size={13} />
                <span>添加 SSH 远程机器…</span>
              </button>
            )}
          </div>
        )}
      </div>

      {/* Right-click / mobile "⋯" context menu */}
      {ctxMenu && (
        <div
          className="fixed w-[176px] rounded-[9px] p-1 z-50 border text-[12.5px]"
          style={{
            left: Math.max(8, Math.min(ctxMenu.x, window.innerWidth - 190)),
            top: Math.max(8, Math.min(ctxMenu.y, window.innerHeight - 256)),
            background: 'var(--raised)',
            borderColor: 'var(--border-strong)',
            boxShadow: 'var(--shadow-float)'
          }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <button
            onClick={() => {
              const k = sessionKey(ctxMenu.session)
              if (unreadSet.has(k)) markRead(k)
              else markUnread(k)
              setCtxMenu(null)
            }}
            className="w-full px-2.5 py-1.5 rounded-[6px] flex items-center gap-2 hover:bg-[var(--hover)]"
          >
            <span
              className="w-2.5 h-2.5 rounded-full border shrink-0"
              style={{
                background: unreadSet.has(sessionKey(ctxMenu.session)) ? 'transparent' : 'var(--accent)',
                borderColor: 'var(--accent)'
              }}
            />
            <span>{unreadSet.has(sessionKey(ctxMenu.session)) ? '标为已读' : '标为未读'}</span>
          </button>
          <button
            onClick={() => {
              openNewTeamModal(sessionKey(ctxMenu.session))
              setCtxMenu(null)
            }}
            className="w-full px-2.5 py-1.5 rounded-[6px] flex items-center gap-2 hover:bg-[var(--hover)]"
            style={{ color: 'var(--accent)' }}
          >
            <Users size={13} />
            <span>组建 Agent Team…</span>
          </button>
          <button
            onClick={() => {
              togglePin(sessionKey(ctxMenu.session))
              setCtxMenu(null)
            }}
            className="w-full px-2.5 py-1.5 rounded-[6px] flex items-center gap-2 hover:bg-[var(--hover)]"
          >
            <Pin size={13} style={{ color: pinSet.has(sessionKey(ctxMenu.session)) ? 'var(--accent)' : undefined }} />
            <span>{pinSet.has(sessionKey(ctxMenu.session)) ? '取消置顶' : '置顶会话'}</span>
          </button>
          {(() => {
            const isArch = isSessionArchived(ctxMenu.session, archivedSet, unarchivedSet)
            return (
              <button
                onClick={() => {
                  toggleArchive(ctxMenu.session)
                  setCtxMenu(null)
                }}
                className="w-full px-2.5 py-1.5 rounded-[6px] flex items-center gap-2 hover:bg-[var(--hover)]"
              >
                {isArch ? (
                  <ArchiveRestore size={13} style={{ color: 'var(--accent)' }} />
                ) : (
                  <Archive size={13} />
                )}
                <span>{isArch ? '取消归档' : '归档会话'}</span>
              </button>
            )
          })()}
          <button
            onClick={() => {
              setRenaming(ctxMenu.session)
              setRenameText(ctxMenu.session.title)
              setRenameError('')
              setCtxMenu(null)
            }}
            className="w-full px-2.5 py-1.5 rounded-[6px] flex items-center gap-2 hover:bg-[var(--hover)]"
          >
            <Pencil size={13} />
            <span>重命名…</span>
          </button>
          <button
            onClick={() => {
              void window.onecode.copyText(ctxMenu.session.id)
              setCtxMenu(null)
            }}
            className="w-full px-2.5 py-1.5 rounded-[6px] flex items-center gap-2 hover:bg-[var(--hover)]"
          >
            <span>复制会话 ID</span>
          </button>
          <button
            onClick={() => {
              toggleHidden(sessionKey(ctxMenu.session))
              setCtxMenu(null)
            }}
            className="w-full px-2.5 py-1.5 rounded-[6px] flex items-center gap-2 hover:bg-[var(--hover)]"
          >
            <EyeOff size={13} />
            <span>{hiddenSet.has(sessionKey(ctxMenu.session)) ? '取消隐藏' : '隐藏会话'}</span>
          </button>
        </div>
      )}

      {/* Rename dialog */}
      {renaming && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45" onClick={() => setRenaming(null)}>
          <div
            className="w-[380px] rounded-[13px] p-4 border space-y-3"
            style={{ background: 'var(--raised)', borderColor: 'var(--border-strong)', boxShadow: 'var(--shadow-float)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="text-[14px] font-semibold">重命名会话</div>
            <input
              autoFocus
              value={renameText}
              onChange={(e) => setRenameText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void submitRename()
                if (e.key === 'Escape') setRenaming(null)
              }}
              className="w-full px-3 h-9 rounded-[8px] border bg-transparent text-[13px] outline-none"
              style={{ borderColor: 'var(--border-strong)' }}
            />
            {renameError && <div className="text-[12px]" style={{ color: 'var(--error)' }}>{renameError}</div>}
            <div className="flex justify-end gap-2">
              <button onClick={() => setRenaming(null)} className="px-3 h-8 rounded-[7px] text-[12.5px]" style={{ color: 'var(--text-2)' }}>
                取消
              </button>
              <button
                onClick={() => void submitRename()}
                className="px-3.5 h-8 rounded-[7px] text-[12.5px] font-medium"
                style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
              >
                保存
              </button>
            </div>
          </div>
        </div>
      )}
    </aside>
  )
})
