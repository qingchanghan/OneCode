import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { AlertTriangle, Columns2, Infinity as InfinityIcon, Play, Plus, RefreshCw, Settings, Square, X } from 'lucide-react'
import { machineLabel, sessionKey, type AgentTeam, type TeamNode } from '@shared/types'
import { shortTitle } from '@shared/format'
import { useWorkspaceStore } from '../../stores/workspace'
import {
  canSwitchTeamToUnlimitedTurns,
  formatTeamTurnsBudget,
  getTeamAncestorChain,
  isTeamTurnsExhausted
} from '../../lib/teamTreeLayout'
import {
  EMPTY_TEAM_MODEL_SELECTION,
  buildAddWorkerAllowSyncPayload,
  canExtendTeamNodes,
  formatTeamNodesBudget,
  isTeamNodesFull,
  modelSelectionFromOptions,
  orderWorkerAgentChoices,
  resolveExplicitModelOptions,
  type TeamModelSelection
} from '../../lib/teamConfigLogic'
import { MobileTeamTopologyBar, TeamTopologyHeader } from './TeamTopologyGraph'
import { TeamModelPickers, TeamSettingsModal, useHostAgentCatalogs } from './TeamSettingsModal'

type ControlBarAction =
  | 'stop'
  | 'resume'
  | 'extend'
  | 'unlimited'
  | 'extendNodes'
  | 'unlimitedNodes'
  | 'addWorker'
type ControlBarNotice = { kind: 'ok' | 'error'; text: string }

function formatActionError(err: unknown, fallback: string): string {
  const detail = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  const cleaned = detail.trim()
  return cleaned ? `${fallback}：${cleaned}` : fallback
}

export function findTeamForSession(teams: AgentTeam[], key: string | null): AgentTeam | null {
  if (!key) return null
  return teams.find((t) => t.nodes.some((n) => n.sessionKey === key)) || null
}

export function getTeamNodePath(team: AgentTeam, targetKey: string): TeamNode[] {
  return getTeamAncestorChain(team, targetKey)
}

export const TeamControlBar: React.FC<{
  team: AgentTeam
  mobile: boolean
  onRefresh: () => Promise<void>
}> = ({ team, mobile, onRefresh }) => {
  const {
    teamSplitEnabled,
    setTeamSplitEnabled,
    upsertTeam,
    runningKeys,
    sessions,
    setActiveWorkerKey
  } = useWorkspaceStore(
    useShallow((s) => ({
      teamSplitEnabled: s.teamSplitEnabled,
      setTeamSplitEnabled: s.setTeamSplitEnabled,
      upsertTeam: s.upsertTeam,
      runningKeys: s.runningKeys,
      sessions: s.sessions,
      setActiveWorkerKey: s.setActiveWorkerKey
    }))
  )
  const [busyAction, setBusyAction] = useState<ControlBarAction | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [addOpen, setAddOpen] = useState(false)
  const [newAlias, setNewAlias] = useState('worker')
  const [newRole, setNewRole] = useState('')
  const [newAgent, setNewAgent] = useState('Codex')
  const [newWorkerSel, setNewWorkerSel] = useState<TeamModelSelection>(EMPTY_TEAM_MODEL_SELECTION)
  const [syncAgentToTeam, setSyncAgentToTeam] = useState(true)
  const [bindSid, setBindSid] = useState('')
  const [addError, setAddError] = useState('')
  const [notice, setNotice] = useState<ControlBarNotice | null>(null)
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const busy = busyAction !== null
  const canUnlimited = canSwitchTeamToUnlimitedTurns(team)
  const turnsExhausted = isTeamTurnsExhausted(team)
  const canExtendNodes = canExtendTeamNodes(team)
  const nodesFull = isTeamNodesFull(team)
  const activeCount = team.nodes.filter((n) => runningKeys.has(n.sessionKey)).length
  const maxDepthActual = team.nodes.reduce((m, n) => Math.max(m, n.depth), 0)

  const { catalogs: addCatalogs } = useHostAgentCatalogs(team.host, addOpen)

  const showNotice = (kind: 'ok' | 'error', text: string, durationMs?: number): void => {
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current)
    setNotice({ kind, text })
    noticeTimerRef.current = setTimeout(
      () => {
        noticeTimerRef.current = null
        setNotice(null)
      },
      durationMs ?? (kind === 'error' ? 5000 : 2800)
    )
  }

  useEffect(() => {
    if (noticeTimerRef.current) {
      clearTimeout(noticeTimerRef.current)
      noticeTimerRef.current = null
    }
    setNotice(null)
    setSettingsOpen(false)
    setAddOpen(false)
    setAddError('')
  }, [team.id])

  useEffect(
    () => () => {
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current)
    },
    []
  )

  const candidateSessions = useMemo(() => {
    const memberKeys = new Set(team.nodes.map((n) => n.sessionKey))
    return sessions.filter((s) => s.host === team.host && !memberKeys.has(sessionKey(s))).slice(0, 20)
  }, [sessions, team])

  const orderedAgentChoices = useMemo(
    () => orderWorkerAgentChoices(team.allowedAgents),
    [team.allowedAgents]
  )
  const selectedAgent = orderedAgentChoices.some((c) => c.agent === newAgent)
    ? newAgent
    : orderedAgentChoices[0].agent
  const selectedAgentEnabled =
    orderedAgentChoices.find((c) => c.agent === selectedAgent)?.enabled ?? true

  const handleToggleAddOpen = (): void => {
    setAddOpen((prev) => {
      const nextOpen = !prev
      if (nextOpen) {
        const defaultAg = orderedAgentChoices[0]?.agent || 'Codex'
        setNewAgent(defaultAg)
        setNewWorkerSel(modelSelectionFromOptions(team.workerModelDefaults?.[defaultAg]))
        setSyncAgentToTeam(true)
        setAddError('')
      }
      return nextOpen
    })
  }

  const handleStop = async (): Promise<void> => {
    if (busy) return
    setBusyAction('stop')
    setNotice(null)
    try {
      const res = await window.onecode.pauseTeam({ host: team.host, teamId: team.id })
      upsertTeam(res.team)
      showNotice('ok', res.interrupted.length ? `已中断 ${res.interrupted.length} 个节点` : '已暂停协同', 3000)
    } catch (err) {
      showNotice('error', formatActionError(err, '暂停协同失败'))
    } finally {
      setBusyAction(null)
    }
  }

  const handleResume = async (): Promise<void> => {
    if (busy) return
    setBusyAction('resume')
    setNotice(null)
    try {
      const next = await window.onecode.resumeTeam({ host: team.host, teamId: team.id })
      upsertTeam(next)
      showNotice('ok', '已恢复协同')
    } catch (err) {
      showNotice('error', formatActionError(err, '恢复协同失败'))
    } finally {
      setBusyAction(null)
    }
  }

  const handleExtend = async (): Promise<void> => {
    if (busy || !canUnlimited) return
    setBusyAction('extend')
    setNotice(null)
    try {
      const wasInactive = team.status !== 'active'
      const next = await window.onecode.extendTeamTurns({ host: team.host, teamId: team.id, delta: 20 })
      upsertTeam(next)
      showNotice('ok', wasInactive && next.status === 'active' ? '已续 20 轮并恢复协同' : '已续 20 轮', 2500)
    } catch (err) {
      showNotice('error', formatActionError(err, '续轮失败'))
    } finally {
      setBusyAction(null)
    }
  }

  const handleUnlimitedTurns = async (): Promise<void> => {
    if (busy || !canUnlimited) return
    setBusyAction('unlimited')
    setNotice(null)
    try {
      const wasInactive = team.status !== 'active'
      const next = await window.onecode.extendTeamTurns({
        host: team.host,
        teamId: team.id,
        unlimitedTurns: true
      })
      upsertTeam(next)
      showNotice(
        'ok',
        wasInactive && next.status === 'active' ? '已设为无限轮并恢复协同' : '已设为无限轮',
        2800
      )
    } catch (err) {
      showNotice('error', formatActionError(err, '设为无限轮失败'))
    } finally {
      setBusyAction(null)
    }
  }

  const handleExtendNodes = async (): Promise<void> => {
    if (busy || !window.onecode.extendTeamNodes) return
    setBusyAction('extendNodes')
    setNotice(null)
    setAddError('')
    try {
      const next = await window.onecode.extendTeamNodes({ host: team.host, teamId: team.id, delta: 8 })
      upsertTeam(next)
      showNotice(
        'ok',
        next.maxNodes == null ? '节点上限已设为无上限' : `节点上限已扩至 ${next.maxNodes}`,
        2500
      )
    } catch (err) {
      const msg = formatActionError(err, '节点扩容失败')
      setAddError(msg)
      showNotice('error', msg)
    } finally {
      setBusyAction(null)
    }
  }

  const handleUnlimitedNodes = async (): Promise<void> => {
    if (busy) return
    if (!window.onecode.updateTeamConfig) {
      const msg = '当前客户端桥接层暂不支持无限节点配置'
      setAddError(msg)
      showNotice('error', msg)
      return
    }
    setBusyAction('unlimitedNodes')
    setNotice(null)
    setAddError('')
    try {
      const next = await window.onecode.updateTeamConfig({
        host: team.host,
        teamId: team.id,
        unlimitedNodes: true,
        maxNodes: null
      })
      upsertTeam(next)
      showNotice('ok', '节点上限已设为无上限', 2500)
    } catch (err) {
      const msg = formatActionError(err, '设为无限节点失败')
      setAddError(msg)
      showNotice('error', msg)
    } finally {
      setBusyAction(null)
    }
  }

  const handleAddWorker = async (): Promise<void> => {
    if (busy) return
    if (nodesFull) {
      setAddError('当前节点已满，请先点击上方扩容或改为无限节点')
      return
    }
    setBusyAction('addWorker')
    setNotice(null)
    setAddError('')
    try {
      const trimmedRole = newRole.trim() || undefined
      let member: {
        alias: string
        role?: string
        agent: string
        project?: string
        sessionId?: string
        options?: Record<string, string>
      }
      let syncedAllowed = false
      if (bindSid) {
        const hit = candidateSessions.find((s) => s.id === bindSid)
        if (!hit) return
        member = {
          alias: newAlias.trim() || shortTitle(hit).slice(0, 14),
          role: trimmedRole,
          agent: hit.agent,
          project: hit.project,
          sessionId: hit.id
        }
      } else {
        const memberOptions = resolveExplicitModelOptions(newWorkerSel, addCatalogs[selectedAgent])
        const syncPayload = buildAddWorkerAllowSyncPayload(
          team,
          selectedAgent,
          memberOptions,
          syncAgentToTeam
        )
        if (syncPayload && window.onecode.updateTeamConfig) {
          const syncedTeam = await window.onecode.updateTeamConfig(syncPayload)
          upsertTeam(syncedTeam)
          syncedAllowed = true
        }
        member = {
          alias: newAlias.trim() || selectedAgent,
          role: trimmedRole,
          agent: selectedAgent,
          project: team.defaultProject,
          options: memberOptions
        }
      }
      const next = await window.onecode.addTeamMember({
        host: team.host,
        teamId: team.id,
        parentKey: team.rootKey,
        member
      })
      upsertTeam(next)
      const added = next.nodes[next.nodes.length - 1]
      if (added) setActiveWorkerKey(added.sessionKey)
      setAddOpen(false)
      setBindSid('')
      setNewRole('')
      setAddError('')
      showNotice('ok', syncedAllowed ? `已启用 ${selectedAgent} 并添加 Worker` : '已添加 Worker', 2500)
      await onRefresh()
    } catch (err) {
      const msg = formatActionError(err, '添加 Worker 失败')
      setAddError(msg)
      showNotice('error', msg)
    } finally {
      setBusyAction(null)
    }
  }

  const statusColor =
    team.status === 'active' ? 'var(--ok)' : team.status === 'completed' ? 'var(--accent)' : 'var(--warn)'
  const statusLabel =
    team.status === 'active'
      ? '协同中'
      : team.status === 'completed'
        ? '已完成'
        : team.status === 'exhausted'
          ? '轮数已耗尽'
          : '已中断'

  return (
    <div className="shrink-0 relative">
      <div
        className={`min-h-[36px] ${mobile ? 'px-3 py-1.5 gap-x-2 gap-y-1.5' : 'px-3.5 py-1 gap-x-2 gap-y-1.5'} border-b flex items-center text-[11.5px] flex-wrap`}
        style={{
          borderColor: 'color-mix(in srgb, var(--accent) 26%, var(--border))',
          background: 'linear-gradient(90deg, color-mix(in srgb, var(--accent-soft) 75%, transparent), color-mix(in srgb, var(--ok-soft) 35%, transparent) 65%, var(--shelf))'
        }}
      >
        <div className="flex items-center gap-x-2 gap-y-1 flex-wrap min-w-0">
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap shrink-0">
            <span className="w-2 h-2 rounded-full shrink-0" style={{ background: statusColor }} />
            <span className="font-semibold">{statusLabel}</span>
          </span>
          {!mobile && (
            <span className="whitespace-nowrap shrink-0" style={{ color: 'var(--text-3)' }}>
              · {machineLabel(team.host)} 常驻守护
            </span>
          )}
          <span
            className="tabular-nums whitespace-nowrap shrink-0"
            style={{ color: nodesFull ? 'var(--warn)' : 'var(--text-2)' }}
            title={
              team.maxNodes == null
                ? `当前 ${team.nodes.length} 个节点（节点数无上限）`
                : `当前 ${team.nodes.length} / ${team.maxNodes} 节点`
            }
          >
            · <b>{formatTeamNodesBudget(team.nodes.length, team.maxNodes)}</b> Agents
            {activeCount > 0 ? ` (${activeCount} 活跃)` : ''}
            {maxDepthActual > 1 ? ` · L${maxDepthActual}` : ''}
          </span>
          <span
            className="tabular-nums whitespace-nowrap shrink-0"
            style={{ color: turnsExhausted ? 'var(--warn)' : 'var(--text-2)' }}
            title={
              team.maxTurns == null
                ? '当前轮数上限：无上限'
                : `已交互 ${team.usedTurns} 轮 / 上限 ${team.maxTurns} 轮`
            }
          >
            · 交互 <b>{formatTeamTurnsBudget(team.usedTurns, team.maxTurns)}</b> 轮
            {team.subagentTurns != null && team.subagentTurns > 0 && (
              <span
                className="ml-1 text-[10.5px]"
                style={{ color: 'var(--text-3)' }}
                title="Sub-agent 独立交互轮数，不占用 Lead 主轮数预算"
              >
                (+{team.subagentTurns} 子轮)
              </span>
            )}
          </span>
          {notice && (
            <span
              role={notice.kind === 'error' ? 'alert' : 'status'}
              title={notice.text}
              className="px-1.5 py-0.5 rounded-[4px] text-[10.5px] max-w-[260px] truncate"
              style={
                notice.kind === 'error'
                  ? { background: 'var(--error-soft)', color: 'var(--error)' }
                  : { background: 'var(--ok-soft)', color: 'var(--ok)' }
              }
            >
              {notice.text}
            </span>
          )}
        </div>

        <div className={`flex items-center gap-1.5 flex-wrap ${mobile ? 'w-full' : 'ml-auto'}`}>
          {canUnlimited && (
            <>
              <button
                type="button"
                disabled={busy}
                aria-busy={busyAction === 'extend'}
                onClick={() => void handleExtend()}
                title="将轮数上限增加 20 轮，若已耗尽将同步恢复协同"
                className="h-6 px-2 rounded-[6px] border text-[11px] font-medium whitespace-nowrap shrink-0 hover:bg-[var(--hover)] disabled:opacity-40"
                style={{ borderColor: 'var(--border-strong)', color: 'var(--text-1)' }}
              >
                {busyAction === 'extend' ? '续轮中…' : '+ 续 20 轮'}
              </button>
              <button
                type="button"
                disabled={busy}
                aria-busy={busyAction === 'unlimited'}
                onClick={() => void handleUnlimitedTurns()}
                title="将轮数上限修改为无上限，若已耗尽将同步恢复协同"
                className="h-6 px-2 rounded-[6px] border text-[11px] font-medium inline-flex items-center gap-1 whitespace-nowrap shrink-0 hover:bg-[var(--hover)] disabled:opacity-40 transition-colors"
                style={{
                  borderColor: turnsExhausted
                    ? 'var(--warn)'
                    : 'color-mix(in srgb, var(--accent) 45%, var(--border-strong))',
                  background: turnsExhausted
                    ? 'rgba(233,163,76,0.16)'
                    : 'color-mix(in srgb, var(--accent-soft) 55%, transparent)',
                  color: turnsExhausted ? 'var(--warn)' : 'var(--accent)'
                }}
              >
                <InfinityIcon size={12} className="shrink-0" />
                <span>{busyAction === 'unlimited' ? '设置中…' : '无限轮'}</span>
              </button>
            </>
          )}

          {canExtendNodes && (
            <button
              type="button"
              disabled={busy}
              aria-busy={busyAction === 'extendNodes'}
              onClick={() => void handleExtendNodes()}
              title={`当前 ${formatTeamNodesBudget(team.nodes.length, team.maxNodes)} 节点，点击扩容 +8`}
              className="h-6 px-2 rounded-[6px] border text-[11px] font-medium whitespace-nowrap shrink-0 hover:bg-[var(--hover)] disabled:opacity-40"
              style={{
                borderColor: nodesFull ? 'var(--warn)' : 'var(--border-strong)',
                background: nodesFull ? 'rgba(233,163,76,0.16)' : undefined,
                color: nodesFull ? 'var(--warn)' : 'var(--text-1)'
              }}
            >
              {busyAction === 'extendNodes' ? '扩容中…' : '+ 扩容'}
            </button>
          )}

          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setAddOpen(false)
              setSettingsOpen(true)
            }}
            title="热修改团队可用 Harness、默认模型/档位、节点数上限与最大深度"
            className="h-6 px-2 rounded-[6px] border text-[11px] font-medium inline-flex items-center gap-1 whitespace-nowrap shrink-0 hover:bg-[var(--hover)] disabled:opacity-40"
            style={{ borderColor: 'var(--border-strong)', color: 'var(--text-1)' }}
          >
            <Settings size={11} className="shrink-0" />
            <span>设置</span>
          </button>

          {!mobile && (
            <button
              type="button"
              disabled={busy}
              onClick={handleToggleAddOpen}
              className="h-6 px-2 rounded-[6px] border text-[11px] font-medium inline-flex items-center gap-1 whitespace-nowrap shrink-0 hover:bg-[var(--hover)] disabled:opacity-40"
              style={{
                borderColor: addOpen ? 'var(--accent)' : 'var(--border-strong)',
                background: addOpen ? 'var(--accent-soft)' : undefined,
                color: addOpen ? 'var(--accent)' : 'var(--text-1)'
              }}
            >
              <Plus size={11} />
              <span>Worker</span>
            </button>
          )}

          {!mobile && (
            <button
              type="button"
              onClick={() => setTeamSplitEnabled(!teamSplitEnabled)}
              className="h-6 px-2 rounded-[6px] border text-[11px] font-medium inline-flex items-center gap-1 whitespace-nowrap shrink-0"
              style={{
                borderColor: teamSplitEnabled ? 'var(--accent)' : 'var(--border-strong)',
                background: teamSplitEnabled ? 'var(--accent-soft)' : 'transparent',
                color: teamSplitEnabled ? 'var(--accent)' : 'var(--text-2)'
              }}
            >
              <Columns2 size={11} />
              <span>分屏</span>
            </button>
          )}

          {mobile && <div className="flex-1" />}

          <button
            type="button"
            disabled={busy}
            onClick={() => void onRefresh()}
            title="同步远端协作树状态"
            className="w-6 h-6 rounded-[6px] border flex items-center justify-center shrink-0 hover:bg-[var(--hover)] disabled:opacity-40"
            style={{ borderColor: 'var(--border-strong)', color: 'var(--text-2)' }}
          >
            <RefreshCw size={11} />
          </button>

          {team.status === 'paused' ? (
            <button
              type="button"
              disabled={busy}
              aria-busy={busyAction === 'resume'}
              onClick={() => void handleResume()}
              title="恢复 Agent Team 协同"
              className="h-6 px-2.5 rounded-[6px] border text-[11px] font-semibold inline-flex items-center gap-1 whitespace-nowrap shrink-0 disabled:opacity-50"
              style={{
                borderColor: 'color-mix(in srgb, var(--ok) 50%, transparent)',
                background: 'var(--ok-soft)',
                color: 'var(--ok)'
              }}
            >
              <Play size={9.5} fill="currentColor" />
              <span>恢复协同</span>
            </button>
          ) : (
            <button
              type="button"
              disabled={busy}
              aria-busy={busyAction === 'stop'}
              onClick={() => void handleStop()}
              title="点击立即中断并暂停整个 Agent Team"
              className="h-6 px-2.5 rounded-[6px] border text-[11px] font-semibold inline-flex items-center gap-1 whitespace-nowrap shrink-0 disabled:opacity-50"
              style={{
                borderColor: 'color-mix(in srgb, var(--error) 50%, transparent)',
                background: 'var(--error-soft)',
                color: 'var(--error)'
              }}
            >
              <Square size={9} fill="currentColor" />
              <span>暂停协同</span>
            </button>
          )}
        </div>
      </div>

      {/* Quick inline Add Worker popover */}
      {addOpen && (
        <div
          className="absolute right-4 top-10 z-40 w-[356px] max-w-[calc(100vw-24px)] rounded-[11px] border p-3 space-y-2.5 text-[12px]"
          style={{ background: 'var(--raised)', borderColor: 'var(--border-strong)', boxShadow: 'var(--shadow-float)' }}
        >
          <div className="flex items-center justify-between font-semibold">
            <span>添加 Worker 到此 Agent Team</span>
            <button
              type="button"
              onClick={() => setAddOpen(false)}
              style={{ color: 'var(--text-3)' }}
            >
              <X size={13} />
            </button>
          </div>

          {nodesFull && (
            <div
              className="p-2.5 rounded-[8px] border space-y-2 text-[11.5px]"
              style={{
                background: 'rgba(233,163,76,0.12)',
                borderColor: 'color-mix(in srgb, var(--warn) 55%, transparent)',
                color: 'var(--warn)'
              }}
            >
              <div className="flex items-start gap-1.5 leading-snug">
                <AlertTriangle size={13} className="shrink-0 mt-0.5" />
                <span>
                  当前节点已满（{formatTeamNodesBudget(team.nodes.length, team.maxNodes)}），需先扩容后才能添加新 Worker。
                </span>
              </div>
              <div className="flex items-center gap-1.5 flex-wrap">
                {canExtendNodes && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleExtendNodes()}
                    className="h-6 px-2 rounded-[6px] border text-[11px] font-semibold whitespace-nowrap shrink-0 hover:bg-[var(--hover)] disabled:opacity-50"
                    style={{
                      borderColor: 'var(--warn)',
                      background: 'var(--raised)',
                      color: 'var(--warn)'
                    }}
                  >
                    {busyAction === 'extendNodes' ? '扩容中…' : '先扩容 +8'}
                  </button>
                )}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleUnlimitedNodes()}
                  className="h-6 px-2 rounded-[6px] border text-[11px] font-semibold inline-flex items-center gap-1 whitespace-nowrap shrink-0 hover:bg-[var(--hover)] disabled:opacity-50"
                  style={{
                    borderColor: 'color-mix(in srgb, var(--accent) 55%, var(--border-strong))',
                    background: 'var(--accent-soft)',
                    color: 'var(--accent)'
                  }}
                >
                  <InfinityIcon size={11.5} />
                  <span>{busyAction === 'unlimitedNodes' ? '切换中…' : '改为无限节点'}</span>
                </button>
              </div>
            </div>
          )}

          <div className="space-y-1.5">
            <input
              value={newAlias}
              onChange={(e) => setNewAlias(e.target.value)}
              placeholder="角色名（如 code-impl / bench / review）"
              className="w-full h-7 px-2 rounded-[6px] border bg-transparent outline-none"
              style={{ borderColor: 'var(--border-strong)', background: 'var(--subtle)' }}
            />
            <input
              value={newRole}
              onChange={(e) => setNewRole(e.target.value)}
              placeholder="职责（可选，如 树形拓扑图与交互组件）"
              className="w-full h-7 px-2 rounded-[6px] border bg-transparent outline-none"
              style={{ borderColor: 'var(--border-strong)', background: 'var(--subtle)' }}
            />
            <select
              value={bindSid}
              onChange={(e) => setBindSid(e.target.value)}
              className="w-full h-7 px-2 rounded-[6px] border bg-transparent outline-none"
              style={{ borderColor: 'var(--border-strong)', background: 'var(--subtle)' }}
            >
              <option value="">＋ 新建一个 Worker 会话</option>
              {candidateSessions.map((s) => (
                <option key={s.id} value={s.id}>
                  绑定已有 · [{s.agent}] {shortTitle(s).slice(0, 26)}
                </option>
              ))}
            </select>

            {!bindSid && (
              <>
                <select
                  value={selectedAgent}
                  onChange={(e) => {
                    const nextAg = e.target.value
                    setNewAgent(nextAg)
                    setNewWorkerSel(modelSelectionFromOptions(team.workerModelDefaults?.[nextAg]))
                    setSyncAgentToTeam(true)
                  }}
                  className="w-full h-7 px-2 rounded-[6px] border bg-transparent outline-none"
                  style={{ borderColor: 'var(--border-strong)', background: 'var(--subtle)' }}
                >
                  {orderedAgentChoices.map(({ agent, enabled }) => (
                    <option key={agent} value={agent}>
                      {enabled ? `${agent}（已启用）` : `${agent}（未在团队列表）`}
                    </option>
                  ))}
                </select>

                {addCatalogs[selectedAgent] && addCatalogs[selectedAgent]!.models.length > 0 && (
                  <div className="pt-0.5 space-y-1">
                    <div className="text-[10.5px]" style={{ color: 'var(--text-3)' }}>
                      模型与思考档位（默认带出团队配置）：
                    </div>
                    <TeamModelPickers
                      agent={selectedAgent}
                      catalog={addCatalogs[selectedAgent] || null}
                      sel={newWorkerSel}
                      allowFollowDefault={false}
                      showPermission={false}
                      compact
                      disabled={busy}
                      onChange={(nextSel) => setNewWorkerSel(nextSel)}
                    />
                  </div>
                )}

                {!selectedAgentEnabled && (
                  <label
                    className="flex items-start gap-2 p-2 rounded-[7px] border cursor-pointer text-[11px] leading-snug"
                    style={{
                      background: 'color-mix(in srgb, var(--accent-soft) 35%, var(--subtle))',
                      borderColor: 'color-mix(in srgb, var(--accent) 35%, var(--border))',
                      color: 'var(--text-1)'
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={syncAgentToTeam}
                      onChange={(e) => setSyncAgentToTeam(e.target.checked)}
                      className="mt-0.5 w-3.5 h-3.5 accent-[var(--accent)] shrink-0"
                    />
                    <span>同时将该 Harness 加入团队允许列表（允许 Lead/Worker 自主派生）</span>
                  </label>
                )}
              </>
            )}
          </div>

          {addError && (
            <div
              role="alert"
              className="px-2 py-1.5 rounded-[6px] text-[11px]"
              style={{ background: 'var(--error-soft)', color: 'var(--error)' }}
            >
              {addError}
            </div>
          )}

          <div className="flex justify-end gap-1.5">
            <button
              type="button"
              onClick={() => setAddOpen(false)}
              className="h-7 px-2.5 rounded-[6px] text-[11.5px]"
              style={{ color: 'var(--text-3)' }}
            >
              取消
            </button>
            <button
              type="button"
              disabled={busy || nodesFull}
              title={nodesFull ? '请先扩容或改为无限节点' : undefined}
              onClick={() => void handleAddWorker()}
              className="h-7 px-3 rounded-[6px] text-[11.5px] font-semibold disabled:opacity-45"
              style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
            >
              {busyAction === 'addWorker' ? '添加中…' : '确认添加'}
            </button>
          </div>
        </div>
      )}

      <TeamSettingsModal
        team={team}
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        onSaved={() => showNotice('ok', '团队设置已更新', 2500)}
      />
    </div>
  )
}

export const MobileTeamStrip: React.FC<{
  team: AgentTeam
  currentKey: string
  onSelectKey: (key: string) => void
}> = ({ team, currentKey, onSelectKey }) => (
  <MobileTeamTopologyBar team={team} currentKey={currentKey} onSelectKey={onSelectKey} />
)

export const WorkerDeckHeader: React.FC<{
  team: AgentTeam
  selectedWorkerKey: string | null
  onSelectWorker: (key: string) => void
  onSelectLead?: () => void
  containerHeight?: number
  mobile?: boolean
}> = ({ team, selectedWorkerKey, onSelectWorker, onSelectLead, containerHeight, mobile }) => (
  <TeamTopologyHeader
    team={team}
    selectedWorkerKey={selectedWorkerKey}
    onSelectWorker={onSelectWorker}
    onSelectLead={onSelectLead}
    containerHeight={containerHeight}
    mobile={mobile}
  />
)
