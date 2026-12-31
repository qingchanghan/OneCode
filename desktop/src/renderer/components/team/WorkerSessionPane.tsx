import React, { useCallback, useEffect, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { Bot } from 'lucide-react'
import { canControlSession, sessionKey, type AgentTeam, type Session } from '@shared/types'
import {
  createOptimisticMessage,
  reconcileOptimisticMessages,
  type OptimisticMessage
} from '@shared/transcript'
import { useWorkspaceStore } from '../../stores/workspace'
import {
  createSessionRequestGuard,
  shouldRefreshNativeInfoOnRunningChange,
  type RunningTransitionState,
  type SessionRequestGuard
} from '../../lib/nativeInfoRefresh'
import { ComposerPanel } from '../composer/ComposerPanel'
import { TranscriptPanel } from '../transcript/TranscriptPanel'
import { WorkerDeckHeader } from './TeamWorkspace'

export const WorkerSessionPane: React.FC<{
  team: AgentTeam
  selectedWorkerKey: string | null
  onSelectWorker: (key: string) => void
  onSelectLead?: () => void
}> = React.memo(({ team, selectedWorkerKey, onSelectWorker, onSelectLead }) => {
  const { sessions, storeHistory, storeOwner, storeInfo } = useWorkspaceStore(
    useShallow((s) => ({
      sessions: s.sessions,
      storeHistory: s.storeHistory,
      storeOwner: s.storeOwner,
      storeInfo: s.storeInfo
    }))
  )

  const activeNode =
    team.nodes.find((n) => n.sessionKey === selectedWorkerKey && n.depth >= 1) ||
    team.nodes.find((n) => n.depth === 1) ||
    null

  const workerSession: Session | null = activeNode
    ? sessions.find((s) => sessionKey(s) === activeNode.sessionKey) || {
        host: activeNode.host,
        agent: activeNode.agent as Session['agent'],
        id: activeNode.sessionId,
        title: activeNode.alias,
        project: activeNode.project || team.defaultProject || '',
        updated: activeNode.addedAt
      }
    : null

  const key = workerSession ? sessionKey(workerSession) : ''
  const cachedHistory = useWorkspaceStore((s) => (key ? s.historyCache[key]?.data ?? null : null))
  const owner = useWorkspaceStore((s) => (key ? s.ownerCache[key] ?? null : null))
  const info = useWorkspaceStore((s) => (key ? s.infoCache[key] ?? null : null))

  const [loading, setLoading] = useState(false)
  const [ownerError, setOwnerError] = useState('')
  const [pendingMsgs, setPendingMsgs] = useState<OptimisticMessage[]>([])
  const [scrollToBottomToken, setScrollToBottomToken] = useState(0)
  const paneRef = useRef<HTMLDivElement>(null)
  const [paneHeight, setPaneHeight] = useState(0)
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
    const el = paneRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const update = (): void => {
      const h = el.clientHeight
      if (h > 0) setPaneHeight(h)
    }
    update()
    const obs = new ResizeObserver(update)
    obs.observe(el)
    return () => obs.disconnect()
  }, [])

  useEffect(() => {
    setPendingMsgs([])
    setScrollToBottomToken(0)
    setOwnerError('')
  }, [key])

  useEffect(() => {
    if (pendingMsgs.length === 0 || !cachedHistory) return
    setPendingMsgs((prev) => reconcileOptimisticMessages(prev, cachedHistory, owner?.queued))
  }, [cachedHistory?.revision, cachedHistory?.items.length, owner?.queued, pendingMsgs.length])

  const loadHistory = useCallback(async () => {
    if (!workerSession || !key) return
    setLoading(true)
    try {
      const h = await window.onecode.getHistory({
        host: workerSession.host,
        agent: workerSession.agent,
        id: workerSession.id,
        limit: 180
      })
      storeHistory(key, h)
    } catch {
      // Quietly retry on next poll
    } finally {
      setLoading(false)
    }
  }, [workerSession?.host, workerSession?.agent, workerSession?.id, key, storeHistory])

  const refreshStatus = useCallback(async () => {
    if (!workerSession || !key) return
    if (!canControlSession(workerSession)) {
      storeOwner(key, { connected: false, running: false, detail: '此来源暂仅支持历史阅读' })
      return
    }
    try {
      const o = await window.onecode.getStatus({ session: workerSession })
      storeOwner(key, o)
      setOwnerError('')
    } catch (err) {
      setOwnerError(err instanceof Error ? err.message : String(err))
    }
  }, [workerSession?.host, workerSession?.agent, workerSession?.id, key, storeOwner])

  const refreshInfo = useCallback(async () => {
    if (!workerSession || !key || !canControlSession(workerSession)) return
    const guard = getInfoGuard()
    const token = guard.begin(key)
    if (!token) return
    try {
      const inf = await window.onecode.getInfo({
        host: workerSession.host,
        agent: workerSession.agent,
        id: workerSession.id
      })
      if (!guard.isCurrent(token)) return
      storeInfo(key, inf)
    } catch {}
  }, [workerSession?.host, workerSession?.agent, workerSession?.id, key, storeInfo, getInfoGuard])

  // Keep nativeInfo request guard synchronized with active worker key & discard stale responses on switch/unmount
  useEffect(() => {
    const guard = getInfoGuard()
    guard.setActiveKey(key)
    return () => {
      guard.invalidate()
    }
  }, [key, getInfoGuard])

  useEffect(() => {
    if (!workerSession || !key) return
    void loadHistory()
    void refreshStatus()
    void refreshInfo()
  }, [key])

  // Refresh nativeInfo once when the same worker session finishes a turn (running: true -> false)
  useEffect(() => {
    const { shouldRefresh, next } = shouldRefreshNativeInfoOnRunningChange(
      prevRunningRef.current,
      key,
      Boolean(owner?.running)
    )
    prevRunningRef.current = next
    if (shouldRefresh) {
      void refreshInfo()
    }
  }, [key, owner?.running, refreshInfo])

  // Subscribe to live fs.watch + periodic poll while Worker pane is mounted
  useEffect(() => {
    if (!workerSession || !key) return
    const isRunning = Boolean(owner?.running)
    void window.onecode.subscribe({
      host: workerSession.host,
      agent: workerSession.agent,
      id: workerSession.id,
      limit: 180,
      after: cachedHistory?.revision ?? null,
      canStream: isRunning && (workerSession.agent === 'DeepSeek Harness' || workerSession.agent === 'Codex')
    })
    const timer = setInterval(() => {
      void refreshStatus()
    }, isRunning ? 3500 : 10000)
    return () => {
      clearInterval(timer)
      void window.onecode.unsubscribe({
        host: workerSession.host,
        agent: workerSession.agent,
        id: workerSession.id
      })
    }
  }, [key, owner?.running])

  return (
    <div ref={paneRef} className="h-full flex flex-col min-w-0" style={{ background: 'var(--canvas)' }}>
      <WorkerDeckHeader
        team={team}
        selectedWorkerKey={activeNode?.sessionKey || null}
        onSelectWorker={onSelectWorker}
        onSelectLead={onSelectLead}
        containerHeight={paneHeight}
      />

      {!workerSession ? (
        <div className="flex-1 flex flex-col items-center justify-center p-8 text-center gap-3">
          <div
            className="w-11 h-11 rounded-[12px] flex items-center justify-center"
            style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
          >
            <Bot size={20} />
          </div>
          <div className="text-[13.5px] font-semibold">
            {team.workerMode === 'auto' ? 'Lead 正在规划并自主创建 Workers…' : '暂无 Worker 节点'}
          </div>
          <div className="text-[12px] max-w-[280px] leading-relaxed" style={{ color: 'var(--text-3)' }}>
            {team.workerMode === 'auto'
              ? '一旦 Lead 调用 onecode-orch spawn 创建了首个 Worker，右侧分屏会自动切换到实时视图；你也可以点顶部「+ Worker」手动挂载。'
              : '点击顶部「+ Worker」即可绑定已有会话或新建专职 Worker。'}
          </div>
        </div>
      ) : (
        <>
          <TranscriptPanel
            session={workerSession}
            history={cachedHistory}
            loading={loading}
            loadingOlder={false}
            pendingMessages={pendingMsgs}
            scrollToBottomToken={scrollToBottomToken}
            isRunning={Boolean(owner?.running)}
            findOpen={false}
            findQuery=""
            onFindOpenChange={() => {}}
            onFindQueryChange={() => {}}
            onLoadOlder={() => {}}
          />
          <ComposerPanel
            session={workerSession}
            owner={owner}
            info={info}
            ownerError={ownerError}
            metrics={cachedHistory?.metrics}
            todos={cachedHistory?.todos || []}
            pendingQuestions={
              owner?.pendingQuestions?.length
                ? owner.pendingQuestions
                : cachedHistory?.pendingQuestions || []
            }
            beforePaging={false}
            autoFocus={false}
            onSentOptimistic={(sent, queued) => {
              setScrollToBottomToken((n) => n + 1)
              if (!queued && (sent.text.trim() || (sent.images && sent.images.length > 0))) {
                setPendingMsgs((p) => [...p, createOptimisticMessage(sent, cachedHistory, p)])
              }
            }}
            onScrollToBottom={() => setScrollToBottomToken((n) => n + 1)}
            onRefreshStatus={refreshStatus}
            onRefreshHistory={loadHistory}
            onRefreshInfo={refreshInfo}
          />
        </>
      )}
    </div>
  )
})
