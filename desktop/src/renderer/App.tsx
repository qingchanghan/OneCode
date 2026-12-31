import React, { useCallback, useEffect, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  Archive,
  ArchiveRestore,
  ChevronLeft,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  GitBranch,
  Info,
  Laptop,
  MessageSquarePlus,
  MoreHorizontal,
  PanelLeft,
  Pin,
  PinOff,
  Search,
  Server,
  Terminal
} from 'lucide-react'
import { isMobileShell, triggerHaptic } from './mobile-bridge'
import {
  canControlSession,
  collectTeamWorkerMatcher,
  folderName,
  isSessionArchived,
  isTeamWorkerSession,
  machineLabel,
  sessionKey,
  type FilePreviewTarget,
  type Session
} from '@shared/types'
import { shortTitle } from '@shared/format'
import {
  createOptimisticMessage,
  reconcileOptimisticMessages,
  userDisplayText,
  type OptimisticMessage
} from '@shared/transcript'
import { useWorkspaceStore } from './stores/workspace'
import { AgentMark } from './components/AgentMark'
import { Sidebar } from './components/Sidebar'
import { TranscriptPanel } from './components/transcript/TranscriptPanel'
import { ComposerPanel } from './components/composer/ComposerPanel'
import { ChangesPane } from './components/rightpane/ChangesPane'
import { FilePreviewPane } from './components/rightpane/FilePreviewPane'
import { InspectorPane } from './components/rightpane/InspectorPane'
import { RightWorkspaceTabBar } from './components/rightpane/RightWorkspaceTabBar'
import { NewChatPage } from './components/NewChatPage'
import { MobileNavStack, MobileSwipeBackSheet } from './components/MobileNavStack'
import { AddHostModal, PairingModal, QuickSwitcherModal, SettingsModal } from './components/Modals'
import { NewTeamModal } from './components/team/NewTeamModal'
import { dismissActiveTeamTopologySheet } from './components/team/TeamTopologyGraph'
import { findTeamForSession, MobileTeamStrip, TeamControlBar } from './components/team/TeamWorkspace'
import { WorkerSessionPane } from './components/team/WorkerSessionPane'
import {
  createSessionRequestGuard,
  shouldRefreshNativeInfoOnRunningChange,
  type RunningTransitionState,
  type SessionRequestGuard
} from './lib/nativeInfoRefresh'
import {
  DEFAULT_TEAM_WORKER_SPLIT_RATIO,
  TEAM_WORKER_SPLIT_STORAGE_KEY,
  clampTeamWorkerSplitRatio
} from './lib/teamTreeLayout'
import {
  createDefaultScopeDock,
  isTeamScopeKey,
  resolveDockScopeKey,
  type DockActiveView
} from './lib/fileTabsLogic'

function readSavedWorkerSplitRatio(): number {
  try {
    const raw = window.localStorage.getItem(TEAM_WORKER_SPLIT_STORAGE_KEY)
    if (raw) {
      const parsed = Number(raw)
      if (Number.isFinite(parsed) && parsed > 0 && parsed < 1) return parsed
    }
  } catch {}
  return DEFAULT_TEAM_WORKER_SPLIT_RATIO
}

function writeSavedWorkerSplitRatio(ratio: number): void {
  try {
    window.localStorage.setItem(TEAM_WORKER_SPLIT_STORAGE_KEY, ratio.toFixed(4))
  } catch {}
}

const ConversationWorkspace: React.FC<{ session: Session; mobile?: boolean; onBackMobile?: () => void }> = ({
  session,
  mobile = false,
  onBackMobile
}) => {
  const key = sessionKey(session)
  const {
    settings,
    sidebarVisible,
    teams,
    teamSplitEnabled,
    activeWorkerKey,
    setActiveWorkerKey,
    refreshTeams,
    selectSessionByKey,
    rightPaneExpanded,
    rightPaneWidth,
    inspectorWidth,
    runningKeys,
    pendingQuestionKeys,
    setSidebarVisible,
    openNewInProject,
    toggleRightPane,
    setRightPane,
    setRightPaneExpanded,
    setRightPaneWidth,
    setInspectorWidth,
    openFilePreview,
    selectFileTab,
    closeFileTab,
    closeOtherFileTabs,
    closeRightFileTabs,
    closeAllFileTabs,
    setFileTabDirectoryFlag,
    updateFileTabViewState,
    setScopeDockView,
    toggleFilePane,
    toggleTeamSideBySide,
    togglePin,
    toggleArchive,
    unarchiveSession,
    updateSettings,
    storeHistory,
    prependHistory,
    storeOwner,
    storeInfo,
    consumePendingFind
  } = useWorkspaceStore(
    useShallow((s) => ({
      settings: s.settings,
      sidebarVisible: s.sidebarVisible,
      teams: s.teams,
      teamSplitEnabled: s.teamSplitEnabled,
      activeWorkerKey: s.activeWorkerKey,
      setActiveWorkerKey: s.setActiveWorkerKey,
      refreshTeams: s.refreshTeams,
      selectSessionByKey: s.selectSessionByKey,
      rightPaneExpanded: s.rightPaneExpanded,
      rightPaneWidth: s.rightPaneWidth,
      inspectorWidth: s.inspectorWidth,
      runningKeys: s.runningKeys,
      pendingQuestionKeys: s.pendingQuestionKeys,
      setSidebarVisible: s.setSidebarVisible,
      openNewInProject: s.openNewInProject,
      toggleRightPane: s.toggleRightPane,
      setRightPane: s.setRightPane,
      setRightPaneExpanded: s.setRightPaneExpanded,
      setRightPaneWidth: s.setRightPaneWidth,
      setInspectorWidth: s.setInspectorWidth,
      openFilePreview: s.openFilePreview,
      selectFileTab: s.selectFileTab,
      closeFileTab: s.closeFileTab,
      closeOtherFileTabs: s.closeOtherFileTabs,
      closeRightFileTabs: s.closeRightFileTabs,
      closeAllFileTabs: s.closeAllFileTabs,
      setFileTabDirectoryFlag: s.setFileTabDirectoryFlag,
      updateFileTabViewState: s.updateFileTabViewState,
      setScopeDockView: s.setScopeDockView,
      toggleFilePane: s.toggleFilePane,
      toggleTeamSideBySide: s.toggleTeamSideBySide,
      togglePin: s.togglePin,
      toggleArchive: s.toggleArchive,
      unarchiveSession: s.unarchiveSession,
      updateSettings: s.updateSettings,
      storeHistory: s.storeHistory,
      prependHistory: s.prependHistory,
      storeOwner: s.storeOwner,
      storeInfo: s.storeInfo,
      consumePendingFind: s.consumePendingFind
    }))
  )

  const activeTeam = findTeamForSession(teams, key)
  const scopeKey = resolveDockScopeKey(key, teams)
  const isTeamScope = isTeamScopeKey(scopeKey)
  const rawScopeDock = useWorkspaceStore((s) => s.scopeDocks[scopeKey])
  const scopeDock = rawScopeDock || createDefaultScopeDock(isTeamScope)
  const isDesktopTeamSplit = Boolean(activeTeam && !mobile && teamSplitEnabled)
  const isTeamMergedMode = isDesktopTeamSplit && !scopeDock.sideBySide
  const isTeamSideBySideMode = isDesktopTeamSplit && scopeDock.sideBySide
  const mergedDockView: DockActiveView = scopeDock.activeView === 'none' ? 'workers' : scopeDock.activeView
  const activeFileTab =
    scopeDock.tabs.find((t) => t.id === scopeDock.activeTabId) ||
    scopeDock.tabs.find((t) => t.id === scopeDock.lastActiveTabId) ||
    scopeDock.tabs[0] ||
    null
  const activeFileTabId = activeFileTab?.id ?? null
  const activeFileTabViewState = useWorkspaceStore((s) =>
    activeFileTabId ? s.fileTabViewStates[activeFileTabId] : undefined
  )
  const splitOrStandaloneRightView: 'none' | 'file' | 'changes' | 'inspector' = isTeamMergedMode
    ? 'none'
    : isTeamSideBySideMode
      ? scopeDock.splitRightView
      : scopeDock.activeView === 'file' || scopeDock.activeView === 'changes' || scopeDock.activeView === 'inspector'
        ? scopeDock.activeView
        : 'none'
  const showRight = splitOrStandaloneRightView !== 'none'
  const effectiveHeaderView: DockActiveView = isTeamSideBySideMode
    ? scopeDock.splitRightView
    : isTeamMergedMode
      ? mergedDockView
      : splitOrStandaloneRightView
  const teamWorkers = activeTeam ? activeTeam.nodes.filter((n) => n.depth >= 1) : []
  const activeWorkerRunningCount = teamWorkers.filter((n) => runningKeys.has(n.sessionKey)).length
  const projectDirTarget: FilePreviewTarget = {
    host: session.host,
    path: session.project || '~',
    root: session.project || ''
  }
  const isPinned = (settings.pins || []).includes(key)
  const isArchived = isSessionArchived(
    session,
    new Set(settings.archived || []),
    new Set(settings.unarchived || [])
  )

  const cachedHistory = useWorkspaceStore((s) => s.historyCache[key]?.data ?? null)
  const owner = useWorkspaceStore((s) => s.ownerCache[key] ?? null)
  const info = useWorkspaceStore((s) => s.infoCache[key] ?? null)

  const [loading, setLoading] = useState(!cachedHistory)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [ownerError, setOwnerError] = useState('')
  const [pendingMsgs, setPendingMsgs] = useState<OptimisticMessage[]>([])
  const [scrollToBottomToken, setScrollToBottomToken] = useState(0)
  const [findOpen, setFindOpen] = useState(false)
  const [findQuery, setFindQuery] = useState('')
  const [menuOpen, setMenuOpen] = useState(false)
  const [leadHighlight, setLeadHighlight] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  const loadingOlderRef = useRef(false)
  const leadHighlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const infoGuardRef = useRef<SessionRequestGuard | null>(null)
  const prevRunningRef = useRef<RunningTransitionState>({
    key,
    running: Boolean(owner?.running)
  })
  const getInfoGuard = useCallback((): SessionRequestGuard => {
    if (!infoGuardRef.current) {
      infoGuardRef.current = createSessionRequestGuard()
    }
    return infoGuardRef.current
  }, [])

  useEffect(() => {
    return () => {
      if (leadHighlightTimerRef.current) clearTimeout(leadHighlightTimerRef.current)
    }
  }, [])

  const handleSelectLead = useCallback(() => {
    if (!activeTeam) return
    if (key !== activeTeam.rootKey) {
      selectSessionByKey(activeTeam.rootKey)
    }
    setLeadHighlight(true)
    if (leadHighlightTimerRef.current) clearTimeout(leadHighlightTimerRef.current)
    leadHighlightTimerRef.current = setTimeout(() => setLeadHighlight(false), 750)
  }, [activeTeam, key, selectSessionByKey])

  useEffect(() => {
    const close = (e: MouseEvent): void => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false)
    }
    window.addEventListener('mousedown', close)
    return () => window.removeEventListener('mousedown', close)
  }, [])

  // Reset per-session UI state & consume cross-session search find query
  useEffect(() => {
    loadingOlderRef.current = false
    setLoadingOlder(false)
    setPendingMsgs([])
    setScrollToBottomToken(0)
    setOwnerError('')
    setMenuOpen(false)
    const jumpQuery = consumePendingFind()
    if (jumpQuery) {
      setFindOpen(true)
      setFindQuery(jumpQuery)
    } else {
      setFindOpen(false)
      setFindQuery('')
    }
  }, [key])

  // Reconcile optimistic pending user bubbles against both recorded transcript AND active DSH inbox queue
  useEffect(() => {
    if (pendingMsgs.length === 0) return
    setPendingMsgs((prev) => reconcileOptimisticMessages(prev, cachedHistory, owner?.queued))
  }, [cachedHistory?.revision, cachedHistory?.items.length, owner?.queued, pendingMsgs.length])

  const loadHistory = useCallback(async () => {
    try {
      const h = await window.onecode.getHistory({
        host: session.host,
        agent: session.agent,
        id: session.id,
        limit: 300
      })
      storeHistory(key, h)
    } finally {
      setLoading(false)
    }
  }, [session.host, session.agent, session.id, key, storeHistory])

  const loadOlderHistory = useCallback(async () => {
    if (loadingOlderRef.current) return
    const cur = useWorkspaceStore.getState().historyCache[key]?.data
    if (!cur || cur.start <= 0) return
    loadingOlderRef.current = true
    setLoadingOlder(true)
    try {
      const older = await window.onecode.getHistory({
        host: session.host,
        agent: session.agent,
        id: session.id,
        before: cur.start,
        limit: 300
      })
      prependHistory(key, older)
    } catch {
      // Silently allow retry on next upward scroll
    } finally {
      loadingOlderRef.current = false
      setLoadingOlder(false)
    }
  }, [session.host, session.agent, session.id, key, prependHistory])

  const refreshStatus = useCallback(async () => {
    if (!canControlSession(session)) return
    try {
      const lastReply = cachedHistory?.items
        .slice()
        .reverse()
        .find((e) => e.kind === 'assistant' && !e.activityType)?.text
      const next = await window.onecode.getStatus({ session, lastReply })
      storeOwner(key, next)
      setOwnerError('')
    } catch (err) {
      setOwnerError(err instanceof Error ? err.message : String(err))
    }
  }, [session, key, cachedHistory, storeOwner])

  const loadInfo = useCallback(async () => {
    const guard = getInfoGuard()
    const token = guard.begin(key)
    if (!token) return
    try {
      const next = await window.onecode.getInfo({ host: session.host, agent: session.agent, id: session.id })
      if (!guard.isCurrent(token)) return
      storeInfo(key, next)
    } catch {}
  }, [session.host, session.agent, session.id, key, storeInfo, getInfoGuard])

  // Keep nativeInfo request guard synchronized with active session key & discard stale responses on switch/unmount
  useEffect(() => {
    const guard = getInfoGuard()
    guard.setActiveKey(key)
    return () => {
      guard.invalidate()
    }
  }, [key, getInfoGuard])

  // Initial load + persistent push subscriptions + lightweight status heartbeat
  useEffect(() => {
    let alive = true
    setLoading(!useWorkspaceStore.getState().historyCache[key])

    void (async () => {
      await Promise.all([loadHistory(), refreshStatus(), loadInfo()])
      if (!alive) return
      const rev = useWorkspaceStore.getState().historyCache[key]?.data.revision
      const curOwner = useWorkspaceStore.getState().ownerCache[key]
      // Only attach native token delta stream (DSH session/follow / Codex WS) when actively running,
      // avoiding unnecessary server-side follow/view subscriptions on idle sessions.
      await window.onecode.subscribe({
        host: session.host,
        agent: session.agent,
        id: session.id,
        limit: 300,
        after: rev,
        canStream: canControlSession(session) && Boolean(curOwner?.running)
      })
    })()

    const timer = setInterval(() => {
      if (alive) void refreshStatus()
    }, owner?.running ? 3_000 : 10_000)

    return () => {
      alive = false
      clearInterval(timer)
      void window.onecode.unsubscribe({ host: session.host, agent: session.agent, id: session.id })
    }
  }, [key])

  // Refresh nativeInfo (model / effort / context usage) once when the same session finishes a turn
  useEffect(() => {
    const { shouldRefresh, next } = shouldRefreshNativeInfoOnRunningChange(
      prevRunningRef.current,
      key,
      Boolean(owner?.running)
    )
    prevRunningRef.current = next
    if (shouldRefresh) {
      void loadInfo()
    }
  }, [key, owner?.running, loadInfo])

  // Attach live token delta stream as soon as an open session transitions to running
  useEffect(() => {
    if (!owner?.running || !canControlSession(session)) return
    const rev = useWorkspaceStore.getState().historyCache[key]?.data.revision
    void window.onecode.subscribe({
      host: session.host,
      agent: session.agent,
      id: session.id,
      limit: 300,
      after: rev,
      canStream: true
    })
  }, [key, owner?.running])

  // Menu commands targeting active conversation
  useEffect(() => {
    return window.onecode.onMenuCommand((cmd) => {
      if (cmd === 'findInSession') setFindOpen(true)
      else if (cmd === 'interrupt' && owner?.running) {
        void window.onecode.interruptTurn({
          host: session.host,
          agent: session.agent,
          id: session.id,
          expectedTurnId: owner.turn
        })
      }
    })
  }, [session, owner])

  // Tour commands for visual verification
  useEffect(() => {
    return window.onecode.onTourCommand(({ cmd, arg }) => {
      if (cmd === 'changes') toggleRightPane('changes')
      else if (cmd === 'details') toggleRightPane('inspector')
      else if (cmd === 'find') {
        setFindOpen(true)
        setFindQuery(arg)
      } else if (cmd === 'openLink' && arg) {
        openFilePreview({ host: session.host, path: arg, root: session.project })
      } else if (cmd === 'rightWidth' && Number(arg) > 0) {
        setRightPaneWidth(Number(arg), false)
      }
    })
  }, [session, toggleRightPane, openFilePreview])

  const sendCodeComment = useCallback(
    async (prompt: string) => {
      if (!canControlSession(session)) throw new Error('此会话暂不支持直接发送消息')
      const curOwner = useWorkspaceStore.getState().ownerCache[key]
      const op: 'send' | 'steer' | 'queue' = !curOwner?.connected
        ? 'queue'
        : curOwner.running
          ? 'steer'
          : 'send'
      const res = await window.onecode.sendTurn({
        host: session.host,
        agent: session.agent,
        id: session.id,
        op,
        text: prompt,
        expectedTurnId: op === 'steer' ? curOwner?.turn : undefined
      })
      if (!res.accepted) throw new Error('原生服务未确认这条评论，请检查会话状态')
      const curHist = useWorkspaceStore.getState().historyCache[key]?.data || null
      setPendingMsgs((prev) => [...prev, createOptimisticMessage({ text: prompt }, curHist, prev)])
      setScrollToBottomToken((n) => n + 1)
      await Promise.all([refreshStatus(), loadHistory()])
    },
    [session, key, refreshStatus, loadHistory]
  )

  const exportMarkdown = async (): Promise<void> => {
    const items = cachedHistory?.items || []
    const md = items
      .filter((e) => (e.kind === 'user' || e.kind === 'assistant') && !e.activityType)
      .map((e) => (e.kind === 'user' ? `**用户**\n\n${userDisplayText(e)}` : `**${session.agent}**\n\n${e.text}`))
      .join('\n\n---\n\n')
    await window.onecode.exportMarkdown(shortTitle(session).slice(0, 48), md)
  }

  const isInspector = splitOrStandaloneRightView === 'inspector'
  const rightWidth = mobile || rightPaneExpanded ? '100%' : isInspector ? inspectorWidth : rightPaneWidth
  const [resizingRight, setResizingRight] = useState(false)
  const [resizingWorkerSplit, setResizingWorkerSplit] = useState(false)
  const [workerSplitRatio, setWorkerSplitRatio] = useState<number>(() => readSavedWorkerSplitRatio())
  const [splitContainerWidth, setSplitContainerWidth] = useState(0)
  const splitContainerRef = useRef<HTMLDivElement>(null)
  const activeDragCleanupRef = useRef<(() => void) | null>(null)
  const swipeStartRef = useRef<{ x: number; y: number } | null>(null)

  useEffect(() => {
    return () => {
      activeDragCleanupRef.current?.()
    }
  }, [])

  useEffect(() => {
    const el = splitContainerRef.current
    if (!isDesktopTeamSplit || !el || typeof ResizeObserver === 'undefined') return
    const update = (): void => {
      const w = el.clientWidth
      if (w > 0) setSplitContainerWidth(w)
    }
    update()
    const obs = new ResizeObserver(update)
    obs.observe(el)
    return () => obs.disconnect()
  }, [isDesktopTeamSplit, rightPaneExpanded, showRight])

  const effectiveWorkerRatio = clampTeamWorkerSplitRatio(workerSplitRatio, splitContainerWidth)
  const workerPaneWidth: number | string =
    splitContainerWidth > 0
      ? Math.round(splitContainerWidth * effectiveWorkerRatio)
      : `${(effectiveWorkerRatio * 100).toFixed(2)}%`

  const startWorkerSplitResize = (e: React.MouseEvent): void => {
    e.preventDefault()
    activeDragCleanupRef.current?.()
    const container = splitContainerRef.current
    if (!container) return
    setResizingWorkerSplit(true)
    const prevCursor = document.body.style.cursor
    const prevSelect = document.body.style.userSelect
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    let latestRatio = effectiveWorkerRatio

    const onMove = (ev: MouseEvent): void => {
      const rect = container.getBoundingClientRect()
      if (rect.width <= 0) return
      const nextRatio = clampTeamWorkerSplitRatio((rect.right - ev.clientX) / rect.width, rect.width)
      latestRatio = nextRatio
      setWorkerSplitRatio(nextRatio)
    }

    const cleanup = (): void => {
      setResizingWorkerSplit(false)
      document.body.style.cursor = prevCursor
      document.body.style.userSelect = prevSelect
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      if (activeDragCleanupRef.current === cleanup) activeDragCleanupRef.current = null
    }

    const onUp = (): void => {
      cleanup()
      writeSavedWorkerSplitRatio(latestRatio)
    }

    activeDragCleanupRef.current = cleanup
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  const startRightResize = (e: React.MouseEvent): void => {
    e.preventDefault()
    activeDragCleanupRef.current?.()
    setResizingRight(true)
    const prevCursor = document.body.style.cursor
    const prevSelect = document.body.style.userSelect
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    let latestW = isInspector ? inspectorWidth : rightPaneWidth
    const onMove = (ev: MouseEvent): void => {
      latestW = window.innerWidth - ev.clientX
      if (isInspector) setInspectorWidth(latestW)
      else setRightPaneWidth(latestW, false)
    }
    const cleanup = (): void => {
      setResizingRight(false)
      document.body.style.cursor = prevCursor
      document.body.style.userSelect = prevSelect
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      if (activeDragCleanupRef.current === cleanup) activeDragCleanupRef.current = null
    }
    const onUp = (): void => {
      cleanup()
      if (!isInspector) setRightPaneWidth(latestW, true)
    }
    activeDragCleanupRef.current = cleanup
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  return (
    <div
      className="flex-1 min-w-0 h-full flex overflow-hidden relative"
      onTouchStart={(e) => {
        if (!mobile || showRight || e.touches.length !== 1) return
        const t = e.touches[0]
        if (t.clientX <= 28) swipeStartRef.current = { x: t.clientX, y: t.clientY }
        else swipeStartRef.current = null
      }}
      onTouchEnd={(e) => {
        const start = swipeStartRef.current
        swipeStartRef.current = null
        if (!start || !e.changedTouches.length) return
        const t = e.changedTouches[0]
        if (t.clientX - start.x > 64 && Math.abs(t.clientY - start.y) < 60) {
          triggerHaptic('light')
          onBackMobile?.()
        }
      }}
    >
      {/* Main conversation column */}
      {!(showRight && (rightPaneExpanded || mobile)) && (
        <div className="flex-1 min-w-0 h-full flex flex-col">
          {/* Conversation header */}
          <header
            className={`${mobile ? 'px-3 pb-2' : 'h-[62px] px-5 pt-2'} border-b flex items-center gap-2 shrink-0 app-drag`}
            style={{
              borderColor: 'var(--border)',
              paddingTop: mobile ? 'max(10px, env(safe-area-inset-top))' : undefined
            }}
          >
            {mobile ? (
              <button
                onClick={() => {
                  triggerHaptic('light')
                  onBackMobile?.()
                }}
                aria-label="返回会话列表"
                className="w-8 h-8 -ml-1 rounded-[8px] flex items-center justify-center active:bg-[var(--hover)] shrink-0"
                style={{ color: 'var(--accent)' }}
              >
                <ChevronLeft size={21} />
              </button>
            ) : (
              !sidebarVisible && (
                <button
                  onClick={() => setSidebarVisible(true)}
                  className="ml-[64px] w-7 h-7 rounded-[7px] flex items-center justify-center hover:bg-[var(--hover)] app-no-drag"
                  style={{ color: 'var(--text-2)' }}
                >
                  <PanelLeft size={15} />
                </button>
              )
            )}
            <div className="flex-1 min-w-0">
              <div className="text-[15px] font-semibold truncate">{shortTitle(session)}</div>
              <div className="flex items-center gap-1.5 mt-0.5 text-[11.5px] overflow-hidden whitespace-nowrap" style={{ color: 'var(--text-2)' }}>
                <span className="inline-flex items-center gap-1 px-1.5 py-[1px] rounded-[5px] shrink-0" style={{ background: 'var(--subtle)' }}>
                  <AgentMark agent={session.agent} size={12} />
                  <span>{session.agent}</span>
                </span>
                <span className="inline-flex items-center gap-1 px-1.5 py-[1px] rounded-[5px] shrink-0" style={{ background: 'var(--subtle)' }}>
                  {session.host === 'local' ? <Laptop size={11} /> : <Server size={11} />}
                  <span>{machineLabel(session.host)}</span>
                </span>
                {!mobile && (
                  <span
                    className="inline-flex items-center px-1.5 py-[1px] rounded-[5px] truncate min-w-0"
                    style={{ background: 'var(--subtle)' }}
                    title={session.project}
                  >
                    {folderName(session.project)}
                  </span>
                )}
                {(() => {
                  const hasPendingQ =
                    Boolean(owner?.pendingQuestions?.length) ||
                    Boolean(cachedHistory?.pendingQuestions?.length) ||
                    pendingQuestionKeys.has(key)
                  if (hasPendingQ) {
                    return (
                      <span
                        className="inline-flex items-center gap-1 px-1.5 py-[1px] rounded-[5px] font-medium shrink-0"
                        style={{ background: 'rgba(233,163,76,0.18)', color: 'var(--warn)' }}
                      >
                        <span className="w-1.5 h-1.5 rounded-full" style={{ background: 'var(--warn)' }} />
                        <span>等待回答</span>
                      </span>
                    )
                  }
                  return (
                    <span className="inline-flex items-center gap-1 pl-0.5 shrink-0">
                      <span
                        className="w-1.5 h-1.5 rounded-full"
                        style={{ background: owner?.connected ? 'var(--ok)' : 'var(--text-3)' }}
                      />
                      <span>{owner?.running ? '执行中' : owner?.connected ? '已连接' : '检查中'}</span>
                    </span>
                  )
                })()}
              </div>
            </div>

            <div className="flex items-center gap-0.5 app-no-drag" ref={menuRef}>
              {!mobile && (
                <>
                  <button
                    onClick={() => togglePin(key)}
                    title={isPinned ? '取消置顶' : '置顶会话'}
                    aria-label={isPinned ? '取消置顶' : '置顶会话'}
                    className="w-8 h-8 rounded-[8px] flex items-center justify-center hover:bg-[var(--hover)]"
                    style={{
                      color: isPinned ? 'var(--accent)' : 'var(--text-2)',
                      background: isPinned ? 'var(--accent-soft)' : undefined
                    }}
                  >
                    <Pin size={15} className={isPinned ? 'fill-current' : undefined} />
                  </button>
                  <button
                    onClick={() => toggleArchive(session)}
                    title={isArchived ? '取消归档' : '归档会话'}
                    aria-label={isArchived ? '取消归档' : '归档会话'}
                    className="w-8 h-8 rounded-[8px] flex items-center justify-center hover:bg-[var(--hover)]"
                    style={{
                      color: isArchived ? 'var(--accent)' : 'var(--text-2)',
                      background: isArchived ? 'var(--accent-soft)' : undefined
                    }}
                  >
                    {isArchived ? <ArchiveRestore size={15} /> : <Archive size={15} />}
                  </button>
                  <button
                    onClick={() => openNewInProject(session)}
                    title="在此项目新建会话"
                    className="w-8 h-8 rounded-[8px] flex items-center justify-center hover:bg-[var(--hover)]"
                    style={{ color: 'var(--text-2)' }}
                  >
                    <MessageSquarePlus size={15} />
                  </button>
                </>
              )}
              <button
                onClick={() => toggleFilePane(projectDirTarget)}
                title={
                  scopeDock.tabs.length > 0
                    ? `${effectiveHeaderView === 'file' ? '收起' : '展开'}已打开的文件标签（${scopeDock.tabs.length} 个）`
                    : session.host === 'local'
                      ? '浏览项目文件'
                      : `浏览 / 下载 ${machineLabel(session.host)} 远程文件`
                }
                className="relative w-8 h-8 rounded-[8px] flex items-center justify-center hover:bg-[var(--hover)]"
                style={{
                  color: effectiveHeaderView === 'file' ? 'var(--accent)' : 'var(--text-2)',
                  background: effectiveHeaderView === 'file' ? 'var(--accent-soft)' : undefined
                }}
              >
                <FolderOpen size={15} />
                {scopeDock.tabs.length > 0 && (
                  <span
                    className="absolute -top-0.5 -right-0.5 min-w-[14px] h-[14px] px-1 rounded-full text-[9.5px] font-semibold leading-[14px] text-center tabular-nums"
                    style={{
                      background: effectiveHeaderView === 'file' ? 'var(--accent)' : 'var(--border-strong)',
                      color: effectiveHeaderView === 'file' ? 'var(--accent-fg)' : 'var(--text-1)'
                    }}
                  >
                    {scopeDock.tabs.length}
                  </span>
                )}
              </button>
              <button
                onClick={() => toggleRightPane('changes')}
                title="Git 变更（⇧⌘G）"
                className="w-8 h-8 rounded-[8px] flex items-center justify-center hover:bg-[var(--hover)]"
                style={{
                  color: effectiveHeaderView === 'changes' ? 'var(--accent)' : 'var(--text-2)',
                  background: effectiveHeaderView === 'changes' ? 'var(--accent-soft)' : undefined
                }}
              >
                <GitBranch size={15} />
              </button>
              <button
                onClick={() => toggleRightPane('inspector')}
                title="会话详情（⇧⌘I）"
                className="w-8 h-8 rounded-[8px] flex items-center justify-center hover:bg-[var(--hover)]"
                style={{
                  color: effectiveHeaderView === 'inspector' ? 'var(--accent)' : 'var(--text-2)',
                  background: effectiveHeaderView === 'inspector' ? 'var(--accent-soft)' : undefined
                }}
              >
                <Info size={15} />
              </button>

              <div className="relative">
                <button
                  onClick={() => setMenuOpen((v) => !v)}
                  title="更多操作"
                  className="w-8 h-8 rounded-[8px] flex items-center justify-center hover:bg-[var(--hover)]"
                  style={{ color: 'var(--text-2)' }}
                >
                  <MoreHorizontal size={16} />
                </button>
                {menuOpen && (
                  <div
                    className="absolute right-0 top-9 w-[220px] rounded-[10px] p-1 border z-50 text-[12.5px]"
                    style={{
                      background: 'var(--raised)',
                      borderColor: 'var(--border-strong)',
                      boxShadow: 'var(--shadow-float)'
                    }}
                  >
                    {mobile && (
                      <>
                        <button
                          onClick={() => {
                            openNewInProject(session)
                            setMenuOpen(false)
                          }}
                          className="w-full px-2.5 py-1.5 rounded-[6px] flex items-center gap-2 hover:bg-[var(--hover)]"
                        >
                          <MessageSquarePlus size={13} />
                          <span>在此项目新建会话</span>
                        </button>
                        <div className="my-1 border-t" style={{ borderColor: 'var(--border)' }} />
                      </>
                    )}
                    <button
                      onClick={() => {
                        triggerHaptic('light')
                        togglePin(key)
                        setMenuOpen(false)
                      }}
                      className="w-full px-2.5 py-1.5 rounded-[6px] flex items-center gap-2 hover:bg-[var(--hover)]"
                      style={{ color: isPinned ? 'var(--accent)' : undefined }}
                    >
                      {isPinned ? <PinOff size={13} /> : <Pin size={13} />}
                      <span>{isPinned ? '取消置顶' : '置顶会话'}</span>
                    </button>
                    <button
                      onClick={() => {
                        triggerHaptic('light')
                        toggleArchive(session)
                        setMenuOpen(false)
                      }}
                      className="w-full px-2.5 py-1.5 rounded-[6px] flex items-center gap-2 hover:bg-[var(--hover)]"
                      style={{ color: isArchived ? 'var(--accent)' : undefined }}
                    >
                      {isArchived ? <ArchiveRestore size={13} /> : <Archive size={13} />}
                      <span>{isArchived ? '取消归档' : '归档会话'}</span>
                    </button>
                    <div className="my-1 border-t" style={{ borderColor: 'var(--border)' }} />
                    {session.host === 'local' && session.agent === 'Codex' && (
                      <>
                        <button
                          onClick={() => {
                            void window.onecode.openApp(session.id, 'codex')
                            setMenuOpen(false)
                          }}
                          className="w-full px-2.5 py-1.5 rounded-[6px] flex items-center gap-2 hover:bg-[var(--hover)]"
                        >
                          <ExternalLink size={13} />
                          <span>在 Codex 中继续</span>
                        </button>
                        <div className="my-1 border-t" style={{ borderColor: 'var(--border)' }} />
                      </>
                    )}
                    <button
                      onClick={() => {
                        void updateSettings({ wideReading: !settings.wideReading })
                        setMenuOpen(false)
                      }}
                      className="w-full px-2.5 py-1.5 rounded-[6px] flex items-center justify-between hover:bg-[var(--hover)]"
                    >
                      <span>宽屏排版</span>
                      {settings.wideReading && <span style={{ color: 'var(--accent)' }}>✓</span>}
                    </button>
                    <button
                      onClick={() => {
                        setFindOpen(true)
                        setMenuOpen(false)
                      }}
                      className="w-full px-2.5 py-1.5 rounded-[6px] flex items-center gap-2 hover:bg-[var(--hover)]"
                    >
                      <Search size={13} />
                      <span>在会话中查找（⌘F）</span>
                    </button>
                    {session.host === 'local' && session.project && (
                      <>
                        <div className="my-1 border-t" style={{ borderColor: 'var(--border)' }} />
                        <button
                          onClick={() => {
                            void window.onecode.openFinder(session.project)
                            setMenuOpen(false)
                          }}
                          className="w-full px-2.5 py-1.5 rounded-[6px] flex items-center gap-2 hover:bg-[var(--hover)]"
                        >
                          <FolderOpen size={13} />
                          <span>在访达中打开项目</span>
                        </button>
                        <button
                          onClick={() => {
                            void window.onecode.openApp(session.project, 'terminal')
                            setMenuOpen(false)
                          }}
                          className="w-full px-2.5 py-1.5 rounded-[6px] flex items-center gap-2 hover:bg-[var(--hover)]"
                        >
                          <Terminal size={13} />
                          <span>在终端中打开</span>
                        </button>
                        <button
                          onClick={() => {
                            void window.onecode.openApp(session.project, 'cursor')
                            setMenuOpen(false)
                          }}
                          className="w-full px-2.5 py-1.5 rounded-[6px] flex items-center gap-2 hover:bg-[var(--hover)]"
                        >
                          <ExternalLink size={13} />
                          <span>在 Cursor 中打开</span>
                        </button>
                      </>
                    )}
                    <div className="my-1 border-t" style={{ borderColor: 'var(--border)' }} />
                    <button
                      onClick={() => {
                        void exportMarkdown()
                        setMenuOpen(false)
                      }}
                      className="w-full px-2.5 py-1.5 rounded-[6px] flex items-center gap-2 hover:bg-[var(--hover)]"
                    >
                      <Download size={13} />
                      <span>导出 Markdown…</span>
                    </button>
                    <button
                      onClick={() => {
                        void window.onecode.copyText(session.id)
                        setMenuOpen(false)
                      }}
                      className="w-full px-2.5 py-1.5 rounded-[6px] flex items-center gap-2 hover:bg-[var(--hover)]"
                    >
                      <Copy size={13} />
                      <span>复制会话 ID</span>
                    </button>
                  </div>
                )}
              </div>
            </div>
          </header>

          {/* Archived Session Banner */}
          {isArchived && (
            <div
              className={`${mobile ? 'px-3 py-2' : 'px-5 py-2'} border-b flex items-center justify-between gap-3 text-[12px] shrink-0`}
              style={{
                background: 'var(--shelf)',
                borderColor: 'var(--border)',
                color: 'var(--text-2)'
              }}
            >
              <div className="flex items-center gap-2 min-w-0">
                <Archive size={13.5} className="shrink-0" style={{ color: 'var(--accent)' }} />
                <span className="truncate">此会话已归档，仅显示在归档列表中</span>
              </div>
              <button
                onClick={() => {
                  triggerHaptic('light')
                  unarchiveSession(session)
                }}
                className="px-2.5 h-6 rounded-[6px] border text-[11.5px] font-medium inline-flex items-center gap-1.5 shrink-0 hover:bg-[var(--hover)] transition-colors"
                style={{
                  background: 'var(--raised)',
                  borderColor: 'var(--border-strong)',
                  color: 'var(--text-1)'
                }}
              >
                <ArchiveRestore size={12} style={{ color: 'var(--accent)' }} />
                <span>取消归档</span>
              </button>
            </div>
          )}

          {/* Agent Team Control Bar + Mobile Horizontal Switcher */}
          {activeTeam && (
            <>
              <TeamControlBar team={activeTeam} mobile={Boolean(mobile)} onRefresh={refreshTeams} />
              {mobile && (
                <MobileTeamStrip
                  team={activeTeam}
                  currentKey={key}
                  onSelectKey={(targetKey) => selectSessionByKey(targetKey)}
                />
              )}
            </>
          )}

          {/* Main Area: Single Transcript OR Left-Lead + Right Unified Dock / Worker Split View */}
          <div ref={splitContainerRef} className="flex-1 min-h-0 flex overflow-hidden">
            {!(isTeamMergedMode && rightPaneExpanded) && (
              <div
                className="flex-1 min-w-0 flex flex-col min-h-0 transition-shadow duration-300"
                style={{
                  boxShadow: leadHighlight ? 'inset 0 0 0 2px var(--accent)' : undefined
                }}
              >
                {/* Transcript */}
                <TranscriptPanel
                  session={session}
                  history={cachedHistory}
                  loading={loading}
                  loadingOlder={loadingOlder}
                  isRunning={Boolean(owner?.running)}
                  pendingMessages={pendingMsgs}
                  scrollToBottomToken={scrollToBottomToken}
                  findOpen={findOpen}
                  findQuery={findQuery}
                  onFindOpenChange={setFindOpen}
                  onFindQueryChange={setFindQuery}
                  onLoadOlder={() => void loadOlderHistory()}
                  mobile={mobile}
                />

                {/* Isolated zero-lag Markdown Composer */}
                <ComposerPanel
                  session={session}
                  owner={owner}
                  ownerError={ownerError}
                  info={info}
                  todos={cachedHistory?.todos || []}
                  pendingQuestions={
                    owner?.pendingQuestions?.length
                      ? owner.pendingQuestions
                      : cachedHistory?.pendingQuestions || []
                  }
                  metrics={cachedHistory?.metrics}
                  beforePaging={false}
                  mobile={mobile}
                  onSentOptimistic={(sent, queuedToNextTurn) => {
                    setScrollToBottomToken((n) => n + 1)
                    if (!queuedToNextTurn && (sent.text.trim() || (sent.images && sent.images.length > 0))) {
                      setPendingMsgs((prev) => [...prev, createOptimisticMessage(sent, cachedHistory, prev)])
                    }
                  }}
                  onScrollToBottom={() => setScrollToBottomToken((n) => n + 1)}
                  onRefreshStatus={refreshStatus}
                  onRefreshHistory={() => loadHistory()}
                  onRefreshInfo={loadInfo}
                />
              </div>
            )}

            {isDesktopTeamSplit && activeTeam && (
              <div
                className={`h-full ${isTeamMergedMode && rightPaneExpanded ? '' : 'border-l'} flex flex-col min-h-0 shrink-0 relative`}
                style={{
                  width: isTeamMergedMode && rightPaneExpanded ? '100%' : workerPaneWidth,
                  borderColor: 'var(--border)'
                }}
              >
                {!(isTeamMergedMode && rightPaneExpanded) && (
                  <div
                    onMouseDown={startWorkerSplitResize}
                    onDoubleClick={() => {
                      setWorkerSplitRatio(DEFAULT_TEAM_WORKER_SPLIT_RATIO)
                      writeSavedWorkerSplitRatio(DEFAULT_TEAM_WORKER_SPLIT_RATIO)
                    }}
                    title="拖动调整宽度，双击重置"
                    className="absolute left-0 top-0 bottom-0 w-[6px] -ml-[3px] z-30 cursor-col-resize group flex justify-center select-none"
                  >
                    <div
                      className="w-[2px] h-full transition-colors group-hover:bg-[var(--accent)]/50"
                      style={{
                        background: resizingWorkerSplit ? 'var(--accent)' : undefined
                      }}
                    />
                  </div>
                )}

                {isTeamMergedMode ? (
                  <>
                    <RightWorkspaceTabBar
                      tabs={scopeDock.tabs}
                      activeView={mergedDockView}
                      activeTabId={activeFileTab?.id ?? null}
                      showWorkersTab
                      workerCount={teamWorkers.length}
                      activeWorkerRunningCount={activeWorkerRunningCount}
                      showSideBySideToggle
                      sideBySide={false}
                      expanded={rightPaneExpanded}
                      showExpandToggle={mergedDockView !== 'workers' && mergedDockView !== 'inspector'}
                      showCloseButton={mergedDockView !== 'workers'}
                      onSelectWorkers={() => setScopeDockView('workers')}
                      onSelectTab={selectFileTab}
                      onCloseTab={closeFileTab}
                      onCloseOtherTabs={closeOtherFileTabs}
                      onCloseRightTabs={closeRightFileTabs}
                      onCloseAllTabs={closeAllFileTabs}
                      onAddDirectoryTab={() => openFilePreview(projectDirTarget, { isDirectory: true })}
                      onToggleSideBySide={() => toggleTeamSideBySide(projectDirTarget)}
                      onToggleExpand={() => setRightPaneExpanded(!rightPaneExpanded)}
                      onClosePanel={() => setRightPane(null)}
                    />
                    <div className="flex-1 min-h-0 min-w-0 flex flex-col">
                      {mergedDockView === 'workers' ? (
                        <WorkerSessionPane
                          team={activeTeam}
                          selectedWorkerKey={activeWorkerKey}
                          onSelectWorker={(wk) => setActiveWorkerKey(wk)}
                          onSelectLead={handleSelectLead}
                        />
                      ) : mergedDockView === 'changes' ? (
                        <ChangesPane
                          session={session}
                          expanded={rightPaneExpanded}
                          onToggleExpand={() => setRightPaneExpanded(!rightPaneExpanded)}
                          onSendCodeComment={sendCodeComment}
                          onClose={() => setRightPane(null)}
                        />
                      ) : mergedDockView === 'inspector' ? (
                        <InspectorPane
                          session={session}
                          owner={owner}
                          info={info}
                          metrics={cachedHistory?.metrics}
                          onClose={() => setRightPane(null)}
                        />
                      ) : activeFileTab ? (
                        <FilePreviewPane
                          target={activeFileTab.target}
                          tabId={activeFileTab.id}
                          jumpSeq={activeFileTab.jumpSeq}
                          savedViewState={activeFileTabViewState}
                          onSaveViewState={updateFileTabViewState}
                          onDetectDirectory={setFileTabDirectoryFlag}
                          onOpenFileInNewTab={(nextTarget) => openFilePreview(nextTarget)}
                          embeddedInDock
                          expanded={rightPaneExpanded}
                          onToggleExpand={() => setRightPaneExpanded(!rightPaneExpanded)}
                          onSwitchChanges={() => setRightPane({ kind: 'changes' })}
                          onNavigatePath={(nextPath, opts) =>
                            openFilePreview(
                              {
                                host: activeFileTab.target.host,
                                path: nextPath,
                                root: activeFileTab.target.root
                              },
                              { inPlace: true, isDirectory: opts?.isDirectory }
                            )
                          }
                          onSelectComment={(nextIdx) => {
                            const comments = activeFileTab.target.comments
                            if (!comments || !comments[nextIdx]) return
                            const c = comments[nextIdx]
                            openFilePreview({
                              ...activeFileTab.target,
                              path: c.file,
                              line: c.start,
                              endLine: c.end,
                              activeCommentIndex: nextIdx
                            })
                          }}
                          onSendCodeComment={sendCodeComment}
                          onClose={() => setRightPane(null)}
                        />
                      ) : (
                        <WorkerSessionPane
                          team={activeTeam}
                          selectedWorkerKey={activeWorkerKey}
                          onSelectWorker={(wk) => setActiveWorkerKey(wk)}
                          onSelectLead={handleSelectLead}
                        />
                      )}
                    </div>
                  </>
                ) : (
                  <WorkerSessionPane
                    team={activeTeam}
                    selectedWorkerKey={activeWorkerKey}
                    onSelectWorker={(wk) => setActiveWorkerKey(wk)}
                    onSelectLead={handleSelectLead}
                  />
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Docked Right Pane: Standalone / Mobile / 4-Column Side-by-Side File, Changes, Inspector */}
      {showRight && (() => {
        const showRightTabBar = mobile
          ? splitOrStandaloneRightView === 'file'
          : splitOrStandaloneRightView === 'file' || isTeamSideBySideMode || scopeDock.tabs.length > 0
        const inner = (
          <>
            {!rightPaneExpanded && !mobile && (
              <div
                onMouseDown={startRightResize}
                onDoubleClick={() => {
                  if (isInspector) setInspectorWidth(320)
                  else setRightPaneWidth(500, true)
                }}
                title="拖动调整宽度，双击重置"
                className="absolute left-0 top-0 bottom-0 w-[6px] -ml-[3px] z-30 cursor-col-resize group flex justify-center select-none"
              >
                <div
                  className="w-[2px] h-full transition-colors group-hover:bg-[var(--accent)]/50"
                  style={{
                    background: resizingRight ? 'var(--accent)' : undefined
                  }}
                />
              </div>
            )}
            <div
              className={`flex-1 min-w-0 h-full flex flex-col ${!mobile && showRightTabBar ? 'border-l' : ''}`}
              style={{ borderColor: 'var(--border)' }}
            >
              {showRightTabBar && (
                <RightWorkspaceTabBar
                  tabs={scopeDock.tabs}
                  activeView={splitOrStandaloneRightView}
                  activeTabId={activeFileTab?.id ?? null}
                  showWorkersTab={false}
                  showSideBySideToggle={isTeamSideBySideMode}
                  sideBySide={isTeamSideBySideMode}
                  expanded={rightPaneExpanded}
                  showExpandToggle={!mobile && splitOrStandaloneRightView !== 'inspector'}
                  showCloseButton
                  mobile={mobile}
                  onSelectTab={selectFileTab}
                  onCloseTab={closeFileTab}
                  onCloseOtherTabs={closeOtherFileTabs}
                  onCloseRightTabs={closeRightFileTabs}
                  onCloseAllTabs={closeAllFileTabs}
                  onAddDirectoryTab={() => openFilePreview(projectDirTarget, { isDirectory: true })}
                  onToggleSideBySide={() => toggleTeamSideBySide(projectDirTarget)}
                  onToggleExpand={() => setRightPaneExpanded(!rightPaneExpanded)}
                  onClosePanel={() => setRightPane(null)}
                />
              )}
              <div className="flex-1 min-h-0 min-w-0">
                {splitOrStandaloneRightView === 'changes' ? (
                  <ChangesPane
                    session={session}
                    expanded={rightPaneExpanded}
                    onToggleExpand={() => setRightPaneExpanded(!rightPaneExpanded)}
                    onSendCodeComment={sendCodeComment}
                    onClose={() => setRightPane(null)}
                  />
                ) : splitOrStandaloneRightView === 'file' && activeFileTab ? (
                  <FilePreviewPane
                    target={activeFileTab.target}
                    tabId={activeFileTab.id}
                    jumpSeq={activeFileTab.jumpSeq}
                    savedViewState={activeFileTabViewState}
                    onSaveViewState={updateFileTabViewState}
                    onDetectDirectory={setFileTabDirectoryFlag}
                    onOpenFileInNewTab={(nextTarget) => openFilePreview(nextTarget)}
                    embeddedInDock={showRightTabBar}
                    expanded={rightPaneExpanded}
                    onToggleExpand={() => setRightPaneExpanded(!rightPaneExpanded)}
                    onSwitchChanges={() => setRightPane({ kind: 'changes' })}
                    onNavigatePath={(nextPath, opts) =>
                      openFilePreview(
                        {
                          host: activeFileTab.target.host,
                          path: nextPath,
                          root: activeFileTab.target.root
                        },
                        { inPlace: true, isDirectory: opts?.isDirectory }
                      )
                    }
                    onSelectComment={(nextIdx) => {
                      const comments = activeFileTab.target.comments
                      if (!comments || !comments[nextIdx]) return
                      const c = comments[nextIdx]
                      openFilePreview({
                        ...activeFileTab.target,
                        path: c.file,
                        line: c.start,
                        endLine: c.end,
                        activeCommentIndex: nextIdx
                      })
                    }}
                    onSendCodeComment={sendCodeComment}
                    onClose={() => setRightPane(null)}
                  />
                ) : (
                  <InspectorPane
                    session={session}
                    owner={owner}
                    info={info}
                    metrics={cachedHistory?.metrics}
                    onClose={() => setRightPane(null)}
                  />
                )}
              </div>
            </div>
          </>
        )
        if (mobile) {
          return (
            <MobileSwipeBackSheet
              onClose={() => setRightPane(null)}
              style={{
                background: 'var(--canvas)',
                paddingTop: 'env(safe-area-inset-top)',
                paddingBottom: 'env(safe-area-inset-bottom)'
              }}
              className="fixed inset-0 z-40 min-w-0 flex"
            >
              {inner}
            </MobileSwipeBackSheet>
          )
        }
        return (
          <div style={{ width: rightWidth }} className="h-full shrink-0 min-w-0 relative flex">
            {inner}
          </div>
        )
      })()}
    </div>
  )
}

export const App: React.FC = () => {
  const {
    bootstrapped,
    sessions,
    selectedKey,
    sidebarVisible,
    sidebarWidth,
    creating,
    init,
    refreshSessions,
    refreshTeams,
    openNewTeamModal,
    upsertTeam,
    setActiveWorkerKey,
    setTeamSplitEnabled,
    setDark,
    selectSession,
    selectSessionByKey,
    navigate,
    openGlobalNewChat,
    openNewInProject,
    setSidebarVisible,
    setSidebarWidth,
    toggleRightPane,
    storeHistory,
    applyDelta,
    setRunningKeys,
    setPendingQuestionKeys,
    markUnread,
    setQuickSwitcherOpen,
    setSettingsOpen,
    setSearch
  } = useWorkspaceStore(
    useShallow((s) => ({
      bootstrapped: s.bootstrapped,
      sessions: s.sessions,
      selectedKey: s.selectedKey,
      sidebarVisible: s.sidebarVisible,
      sidebarWidth: s.sidebarWidth,
      creating: s.creating,
      init: s.init,
      refreshSessions: s.refreshSessions,
      refreshTeams: s.refreshTeams,
      openNewTeamModal: s.openNewTeamModal,
      upsertTeam: s.upsertTeam,
      setActiveWorkerKey: s.setActiveWorkerKey,
      setTeamSplitEnabled: s.setTeamSplitEnabled,
      setDark: s.setDark,
      selectSession: s.selectSession,
      selectSessionByKey: s.selectSessionByKey,
      navigate: s.navigate,
      openGlobalNewChat: s.openGlobalNewChat,
      openNewInProject: s.openNewInProject,
      setSidebarVisible: s.setSidebarVisible,
      setSidebarWidth: s.setSidebarWidth,
      toggleRightPane: s.toggleRightPane,
      storeHistory: s.storeHistory,
      applyDelta: s.applyDelta,
      setRunningKeys: s.setRunningKeys,
      setPendingQuestionKeys: s.setPendingQuestionKeys,
      markUnread: s.markUnread,
      setQuickSwitcherOpen: s.setQuickSwitcherOpen,
      setSettingsOpen: s.setSettingsOpen,
      setSearch: s.setSearch
    }))
  )

  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const sidebarDragCleanupRef = useRef<(() => void) | null>(null)
  const [resizingSidebar, setResizingSidebar] = useState(false)
  const [isMobile, setIsMobile] = useState(() => isMobileShell() || window.innerWidth < 768)
  const [mobileScreen, setMobileScreen] = useState<'list' | 'chat'>('list')

  useEffect(() => {
    return () => {
      sidebarDragCleanupRef.current?.()
    }
  }, [])

  useEffect(() => {
    const onResize = (): void => setIsMobile(isMobileShell() || window.innerWidth < 768)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  useEffect(() => {
    void init()
    const unsubs = [
      window.onecode.onHistoryPush((ev) => storeHistory(sessionKey(ev), ev.data)),
      window.onecode.onDeltaPush((delta) => applyDelta(delta)),
      window.onecode.onRunningChange((keys) => setRunningKeys(keys)),
      window.onecode.onQuestionsChange((keys) => setPendingQuestionKeys(keys)),
      window.onecode.onSessionFinished((k) => {
        const st = useWorkspaceStore.getState()
        const found = st.sessions.find((s) => sessionKey(s) === k)
        if (found) {
          const archivedSet = new Set(st.settings.archived || [])
          const unarchivedSet = new Set(st.settings.unarchived || [])
          if (isSessionArchived(found, archivedSet, unarchivedSet)) return
          if (isTeamWorkerSession(found, collectTeamWorkerMatcher(st.teams))) return
        } else if ((st.settings.archived || []).includes(k)) {
          return
        }
        markUnread(k)
      }),
      window.onecode.onOpenSession((k) => {
        const found = useWorkspaceStore.getState().sessions.find(
          (s) => sessionKey(s) === k || s.title.toLowerCase().includes(k.toLowerCase())
        )
        if (found) {
          selectSession(found)
          setMobileScreen('chat')
        }
      }),
      window.onecode.onThemeUpdated((dark) => setDark(dark)),
      window.onecode.onMenuCommand((cmd) => {
        switch (cmd) {
          case 'newChat':
            openGlobalNewChat()
            break
          case 'quickSwitcher':
            setQuickSwitcherOpen(true)
            break
          case 'searchSidebar':
            setSidebarVisible(true)
            setTimeout(() => searchInputRef.current?.focus(), 40)
            break
          case 'navBack':
            navigate(-1)
            break
          case 'navForward':
            navigate(1)
            break
          case 'toggleSidebar':
            setSidebarVisible(!useWorkspaceStore.getState().sidebarVisible)
            break
          case 'toggleChanges':
            toggleRightPane('changes')
            break
          case 'toggleInspector':
            toggleRightPane('inspector')
            break
          case 'settings':
            setSettingsOpen(true)
            break
          case 'refresh':
            void refreshSessions()
            break
        }
      }),
      window.onecode.onTourCommand(({ cmd, arg }) => {
        const st = useWorkspaceStore.getState()
        if (cmd === 'select') {
          const match = st.sessions.find(
            (s) => s.title.toLowerCase().includes(arg.toLowerCase()) || sessionKey(s).includes(arg)
          )
          if (match) selectSession(match)
        } else if (cmd === 'search') {
          setSearch(arg)
        } else if (cmd === 'new') {
          openGlobalNewChat()
        } else if (cmd === 'newInProject') {
          const active = st.sessions.find((s) => sessionKey(s) === st.selectedKey)
          if (active) openNewInProject(active)
        } else if (cmd === 'quick') {
          setQuickSwitcherOpen(true)
        } else if (cmd === 'settings') {
          setSettingsOpen(true)
        } else if (cmd === 'openFile') {
          const active = st.sessions.find((s) => sessionKey(s) === st.selectedKey)
          if (active && arg) {
            st.openFilePreview({ host: active.host, path: arg, root: active.project || '' })
          }
        } else if (cmd === 'newTeam') {
          openNewTeamModal(null)
        } else if (cmd === 'demoTeam') {
          // Non-destructive visual tour preview using real sessions in the sidebar
          const list = st.sessions
          if (list.length >= 1) {
            const mode = arg === 'large' ? 'large' : 'small'
            const leadS = list[0]
            const w1 = list[1] || list[0]
            const now = Date.now()
            const lk = sessionKey(leadS)
            const host = leadS.host
            const proj = leadS.project || '/workspace/OneCode'
            const mkKey = (agent: string, sid: string): string => `${host}\u001f${agent}\u001f${sid}`
            const mkNode = (
              sid: string,
              alias: string,
              agent: string,
              parentKey: string | null,
              depth: number,
              role?: string,
              useSession?: Session
            ) => ({
              sessionKey: useSession ? sessionKey(useSession) : mkKey(agent, sid),
              host: useSession ? useSession.host : host,
              agent: useSession ? useSession.agent : agent,
              sessionId: useSession ? useSession.id : sid,
              alias,
              role,
              parentKey,
              depth,
              project: useSession?.project || proj,
              allowSubspawn: depth < 2,
              addedAt: now
            })

            st.removeTeamLocal('tour-demo-team')
            st.removeTeamLocal('tour-demo-team-small')
            st.removeTeamLocal('tour-demo-team-large')

            if (mode === 'large') {
              const leadNode = mkNode(leadS.id, 'Lead', leadS.agent, null, 0, '架构规划与协同调度', leadS)
              const wCore = mkNode(
                w1.id !== leadS.id ? w1.id : 'tour-lg-w1',
                'core-runtime',
                w1.id !== leadS.id ? w1.agent : 'Codex',
                lk,
                1,
                '并发调度与核心运行时',
                w1.id !== leadS.id ? w1 : undefined
              )
              const wUi = mkNode('tour-lg-w2', 'ui-topology', 'Antigravity', lk, 1, '树形拓扑图与分屏交互')
              const wApi = mkNode('tour-lg-w3', 'api-bridge', 'DeepSeek Harness', lk, 1, 'IPC / Relay 协议桥接')
              const wBench = mkNode('tour-lg-w4', 'bench-suite', 'Codex', lk, 1, '性能基准与内存剖析')
              const wQa = mkNode('tour-lg-w5', 'qa-review', 'Claude Code', lk, 1, '独立审查与回归验收')
              const wDocs = mkNode('tour-lg-w6', 'docs-release', 'Antigravity', lk, 1, '发布说明与文档同步')

              const sSched = mkNode('tour-lg-s1', 'scheduler-fix', 'Codex', wCore.sessionKey, 2, '修复队列饥饿竞态')
              const sLock = mkNode('tour-lg-s2', 'lock-audit', 'DeepSeek Harness', wCore.sessionKey, 2, '读写锁死锁排查')
              const sOom = mkNode('tour-lg-s3', 'oom-guard', 'Codex', wCore.sessionKey, 2, '长任务内存上限保护')
              const sSvg = mkNode('tour-lg-s4', 'svg-layout', 'Antigravity', wUi.sessionKey, 2, 'LR 贝塞尔连线布局')
              const sMob = mkNode('tour-lg-s5', 'mobile-sheet', 'Antigravity', wUi.sessionKey, 2, '移动端 Bottom Sheet')
              const sWs = mkNode('tour-lg-s6', 'ws-reconnect', 'DeepSeek Harness', wApi.sessionKey, 2, '断线重连退避策略')
              const sSchema = mkNode('tour-lg-s7', 'payload-schema', 'Codex', wApi.sessionKey, 2, '事件载荷类型校验')
              const sP99 = mkNode('tour-lg-s8', 'latency-p99', 'Codex', wBench.sessionKey, 2, 'P99 渲染延迟压测')
              const sMem = mkNode('tour-lg-s9', 'mem-profile', 'DeepSeek Harness', wBench.sessionKey, 2, '堆快照泄漏检测')
              const sReg = mkNode('tour-lg-s10', 'regression-check', 'Claude Code', wQa.sessionKey, 2, '全量单元测试回归')
              const sA11y = mkNode('tour-lg-s11', 'a11y-audit', 'Antigravity', wQa.sessionKey, 2, '亮暗主题对比度核查')

              const nodes = [
                leadNode,
                wCore,
                sSched,
                sLock,
                sOom,
                wUi,
                sSvg,
                sMob,
                wApi,
                sWs,
                sSchema,
                wBench,
                sP99,
                sMem,
                wQa,
                sReg,
                sA11y,
                wDocs
              ]
              upsertTeam({
                id: 'tour-demo-team-large',
                title: `${shortTitle(leadS)} · Large`,
                host,
                rootKey: lk,
                status: 'active',
                workerMode: 'auto',
                allowedAgents: ['Codex', 'DeepSeek Harness', 'Antigravity', 'Claude Code'],
                defaultProject: proj,
                nodes,
                dispatches: [
                  { id: 'd-lg-1', fromAlias: 'Lead', fromKey: lk, toAlias: wCore.alias, toKey: wCore.sessionKey, turn: 14, text: '重构并发调度锁并回归测试', status: 'running', replySummary: '正在执行并发调度压测与死锁检测', startedAt: now - 50_000 },
                  { id: 'd-lg-2', fromAlias: wCore.alias, fromKey: wCore.sessionKey, toAlias: sSched.alias, toKey: sSched.sessionKey, turn: 15, isSubagentTurn: true, text: '修复任务队列饥饿问题', status: 'running', replySummary: '已定位 FIFO 抢占竞态，补齐单测中', startedAt: now - 30_000 },
                  { id: 'd-lg-3', fromAlias: 'Lead', fromKey: lk, toAlias: wUi.alias, toKey: wUi.sessionKey, turn: 16, text: '实现三态树形拓扑图与移动端抽屉', status: 'completed', replySummary: '已完成 LR SVG 布局与 Bottom Sheet', startedAt: now - 40_000, finishedAt: now - 10_000 },
                  { id: 'd-lg-4', fromAlias: wApi.alias, fromKey: wApi.sessionKey, toAlias: sWs.alias, toKey: sWs.sessionKey, turn: 17, isSubagentTurn: true, text: '确认断线重连退避上限策略', status: 'question', replySummary: '是否将最大退避上限设为 30s？', startedAt: now - 20_000 },
                  { id: 'd-lg-5', fromAlias: wQa.alias, fromKey: wQa.sessionKey, toAlias: sA11y.alias, toKey: sA11y.sessionKey, turn: 18, isSubagentTurn: true, text: '核查键盘焦点与对比度', status: 'question', replySummary: '需确认亮色模式下警告边框对比度标准', startedAt: now - 12_000 }
                ],
                maxTurns: 60,
                usedTurns: 21,
                subagentTurns: 11,
                maxDepth: 2,
                maxNodes: 24,
                allowSubspawn: true,
                questionPolicy: 'parent_first',
                createdAt: now - 600_000,
                updatedAt: now
              })
              setRunningKeys([wCore.sessionKey, sSched.sessionKey, sSvg.sessionKey, sReg.sessionKey])
              setPendingQuestionKeys([sWs.sessionKey, sA11y.sessionKey])
              setTeamSplitEnabled(true)
              selectSessionByKey(lk)
              setActiveWorkerKey(wCore.sessionKey)
              setMobileScreen('chat')
            } else {
              const leadNode = mkNode(leadS.id, 'Lead', leadS.agent, null, 0, '任务拆解与协同验收', leadS)
              const wImpl = mkNode(
                w1.id !== leadS.id ? w1.id : 'tour-sm-w1',
                'code-impl',
                w1.id !== leadS.id ? w1.agent : 'Codex',
                lk,
                1,
                '树形拓扑图与交互组件',
                w1.id !== leadS.id ? w1 : undefined
              )
              const sBench = mkNode('tour-sm-s1', 'bench-verify', 'DeepSeek Harness', wImpl.sessionKey, 2, '25 节点布局性能验证')
              const sTests = mkNode('tour-sm-s2', 'edge-tests', 'Antigravity', wImpl.sessionKey, 2, '边界单测与状态冒泡')
              const wReview = mkNode('tour-sm-w2', 'ui-review', 'Claude Code', lk, 1, '视觉走查与亮暗适配')

              upsertTeam({
                id: 'tour-demo-team-small',
                title: shortTitle(leadS),
                host,
                rootKey: lk,
                status: 'active',
                workerMode: 'auto',
                allowedAgents: ['Codex', 'DeepSeek Harness', 'Antigravity', 'Claude Code'],
                defaultProject: proj,
                nodes: [leadNode, wImpl, sBench, sTests, wReview],
                dispatches: [
                  { id: 'd-sm-1', fromAlias: 'Lead', fromKey: lk, toAlias: wImpl.alias, toKey: wImpl.sessionKey, turn: 7, text: '实现核心拓扑图与布局算法', status: 'running', replySummary: '正在完成内联 LR 树图渲染', startedAt: now - 40_000 },
                  { id: 'd-sm-2', fromAlias: wImpl.alias, fromKey: wImpl.sessionKey, toAlias: sBench.alias, toKey: sBench.sessionKey, turn: 8, isSubagentTurn: true, text: '验证 25 节点布局性能与无重叠', status: 'running', replySummary: '25 节点布局耗时 < 0.2ms', startedAt: now - 25_000 },
                  { id: 'd-sm-3', fromAlias: 'Lead', fromKey: lk, toAlias: wReview.alias, toKey: wReview.sessionKey, turn: 9, text: '确认小队默认展开阈值', status: 'question', replySummary: '确认是否保持 ≤6 节点默认展开？', startedAt: now - 15_000 }
                ],
                maxTurns: 30,
                usedTurns: 9,
                subagentTurns: 4,
                maxDepth: 2,
                maxNodes: 8,
                allowSubspawn: true,
                questionPolicy: 'parent_first',
                createdAt: now - 300_000,
                updatedAt: now
              })
              setRunningKeys([wImpl.sessionKey, sBench.sessionKey])
              setPendingQuestionKeys([wReview.sessionKey])
              setTeamSplitEnabled(true)
              selectSessionByKey(lk)
              setActiveWorkerKey(wImpl.sessionKey)
              setMobileScreen('chat')
            }
          }
        }
      })
    ]
    // Periodic quiet sidebar list & team sync every 20 s
    const refreshId = setInterval(() => {
      void refreshSessions()
      void refreshTeams()
    }, 20_000)
    return () => {
      unsubs.forEach((u) => u())
      clearInterval(refreshId)
    }
  }, [])

  const activeSession = sessions.find((s) => sessionKey(s) === selectedKey) || null
  const mobileRightPane = useWorkspaceStore((s) => s.rightPane)
  const setRightPane = useWorkspaceStore((s) => s.setRightPane)
  const closeNewChat = useWorkspaceStore((s) => s.closeNewChat)

  // Native Android system Back gesture / button integration
  useEffect(() => {
    if (!isMobile) return
    window.__onecodeBack = () => {
      if (dismissActiveTeamTopologySheet()) {
        return 'handled'
      }
      const st = useWorkspaceStore.getState()
      if (st.settingsOpen) {
        st.setSettingsOpen(false)
        return 'handled'
      }
      if (st.pairingOpen) {
        st.setPairingOpen(false)
        return 'handled'
      }
      if (st.newTeamOpen) {
        st.closeNewTeamModal()
        return 'handled'
      }
      if (st.rightPane) {
        setRightPane(null)
        return 'handled'
      }
      if (st.creating) {
        closeNewChat()
        return 'handled'
      }
      if (mobileScreen === 'chat') {
        setMobileScreen('list')
        return 'handled'
      }
      return 'exit'
    }
    return () => {
      delete window.__onecodeBack
    }
  }, [isMobile, mobileScreen, setRightPane, closeNewChat])

  if (isMobile) {
    const showDetail = creating || (mobileScreen === 'chat' && Boolean(activeSession))
    const handlePop = (): void => {
      if (creating) {
        closeNewChat()
      } else {
        setMobileScreen('list')
      }
    }
    return (
      <div className="w-full h-full flex overflow-hidden" style={{ background: 'var(--canvas)', color: 'var(--text-1)' }}>
        <MobileNavStack
          showDetail={showDetail}
          blockEdgeBack={Boolean(mobileRightPane)}
          onPop={handlePop}
          root={
            <div className="w-full h-full">
              <Sidebar
                searchInputRef={searchInputRef}
                mobile
                onSelectMobile={() => {
                  if (creating) closeNewChat()
                  setMobileScreen('chat')
                }}
              />
            </div>
          }
          detail={
            creating ? (
              <NewChatPage mobile />
            ) : activeSession ? (
              <ConversationWorkspace
                key={sessionKey(activeSession)}
                session={activeSession}
                mobile
                onBackMobile={() => setMobileScreen('list')}
              />
            ) : null
          }
        />
        <SettingsModal />
        <PairingModal />
        <NewTeamModal onSwitchSingle={openGlobalNewChat} />
      </div>
    )
  }

  return (
    <div className="w-full h-full flex overflow-hidden" style={{ background: 'var(--canvas)', color: 'var(--text-1)' }}>
      {sidebarVisible && (
        <div style={{ width: sidebarWidth }} className="h-full shrink-0 relative">
          <Sidebar searchInputRef={searchInputRef} />
          <div
            onMouseDown={(e) => {
              e.preventDefault()
              sidebarDragCleanupRef.current?.()
              setResizingSidebar(true)
              const prevCursor = document.body.style.cursor
              const prevSelect = document.body.style.userSelect
              document.body.style.cursor = 'col-resize'
              document.body.style.userSelect = 'none'
              let latestW = sidebarWidth
              const onMove = (ev: MouseEvent): void => {
                latestW = ev.clientX
                setSidebarWidth(latestW, false)
              }
              const cleanup = (): void => {
                setResizingSidebar(false)
                document.body.style.cursor = prevCursor
                document.body.style.userSelect = prevSelect
                window.removeEventListener('mousemove', onMove)
                window.removeEventListener('mouseup', onUp)
                if (sidebarDragCleanupRef.current === cleanup) sidebarDragCleanupRef.current = null
              }
              const onUp = (): void => {
                cleanup()
                setSidebarWidth(latestW, true)
              }
              sidebarDragCleanupRef.current = cleanup
              window.addEventListener('mousemove', onMove)
              window.addEventListener('mouseup', onUp)
            }}
            onDoubleClick={() => setSidebarWidth(288, true)}
            title="拖动调整宽度，双击重置"
            className="absolute right-0 top-0 bottom-0 w-[6px] -mr-[3px] z-30 cursor-col-resize group flex justify-center select-none"
          >
            <div
              className="w-[2px] h-full transition-colors group-hover:bg-[var(--accent)]/50"
              style={{
                background: resizingSidebar ? 'var(--accent)' : undefined
              }}
            />
          </div>
        </div>
      )}

      {creating ? (
        <NewChatPage />
      ) : activeSession ? (
        <ConversationWorkspace key={sessionKey(activeSession)} session={activeSession} />
      ) : (
        <div className="flex-1 flex items-center justify-center text-[13px]" style={{ color: 'var(--text-3)' }}>
          {bootstrapped ? '选择一个会话，或按 ⌘N 开始新会话' : '正在初始化 OneCode…'}
        </div>
      )}

      <QuickSwitcherModal />
      <SettingsModal />
      <AddHostModal />
      <PairingModal />
      <NewTeamModal onSwitchSingle={openGlobalNewChat} />
    </div>
  )
}
