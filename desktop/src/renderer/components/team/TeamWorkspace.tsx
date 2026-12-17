import React, { useMemo, useState } from 'react'
import { ChevronRight, Columns2, Play, Plus, RefreshCw, Square, Users, X } from 'lucide-react'
import { machineLabel, sessionKey, type AgentTeam, type Session, type TeamNode } from '@shared/types'
import { shortTitle } from '@shared/format'
import { useWorkspaceStore } from '../../stores/workspace'
import { AccentSpinner, AgentMark } from '../AgentMark'

const DEFAULT_WORKER_AGENTS = ['Codex', 'DeepSeek Harness', 'Antigravity', 'Claude Code'] as const

export function findTeamForSession(teams: AgentTeam[], key: string | null): AgentTeam | null {
  if (!key) return null
  return teams.find((t) => t.nodes.some((n) => n.sessionKey === key)) || null
}

export function getTeamNodePath(team: AgentTeam, targetKey: string): TeamNode[] {
  const byKey = new Map(team.nodes.map((n) => [n.sessionKey, n]))
  const chain: TeamNode[] = []
  let cur: TeamNode | undefined = byKey.get(targetKey)
  const seen = new Set<string>()
  while (cur && !seen.has(cur.sessionKey)) {
    seen.add(cur.sessionKey)
    chain.unshift(cur)
    cur = cur.parentKey ? byKey.get(cur.parentKey) : undefined
  }
  return chain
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
  } = useWorkspaceStore()
  const [busy, setBusy] = useState(false)
  const [addOpen, setAddOpen] = useState(false)
  const [newAlias, setNewAlias] = useState('worker')
  const [newAgent, setNewAgent] = useState('Codex')
  const [bindSid, setBindSid] = useState('')
  const [msg, setMsg] = useState('')

  const activeCount = team.nodes.filter((n) => runningKeys.has(n.sessionKey)).length
  const maxDepthActual = team.nodes.reduce((m, n) => Math.max(m, n.depth), 0)

  const candidateSessions = useMemo(() => {
    const memberKeys = new Set(team.nodes.map((n) => n.sessionKey))
    return sessions.filter((s) => s.host === team.host && !memberKeys.has(sessionKey(s))).slice(0, 20)
  }, [sessions, team])

  const workerAgents = useMemo(() => {
    const allowed = (team.allowedAgents || []).map((a) => a.trim()).filter(Boolean)
    return allowed.length > 0 ? Array.from(new Set(allowed)) : [...DEFAULT_WORKER_AGENTS]
  }, [team.allowedAgents])
  const selectedAgent = workerAgents.includes(newAgent) ? newAgent : workerAgents[0]

  const handleStop = async (): Promise<void> => {
    setBusy(true)
    setMsg('')
    try {
      const res = await window.onecode.pauseTeam({ host: team.host, teamId: team.id })
      upsertTeam(res.team)
      setMsg(res.interrupted.length ? `已中断 ${res.interrupted.length} 个节点` : '已暂停协同')
      setTimeout(() => setMsg(''), 3000)
    } finally {
      setBusy(false)
    }
  }

  const handleResume = async (): Promise<void> => {
    setBusy(true)
    try {
      const next = await window.onecode.resumeTeam({ host: team.host, teamId: team.id })
      upsertTeam(next)
    } finally {
      setBusy(false)
    }
  }

  const handleExtend = async (): Promise<void> => {
    setBusy(true)
    try {
      const next = await window.onecode.extendTeamTurns({ host: team.host, teamId: team.id, delta: 20 })
      upsertTeam(next)
      setMsg('已续 20 轮')
      setTimeout(() => setMsg(''), 2500)
    } finally {
      setBusy(false)
    }
  }

  const handleExtendNodes = async (): Promise<void> => {
    if (!window.onecode.extendTeamNodes) return
    setBusy(true)
    try {
      const next = await window.onecode.extendTeamNodes({ host: team.host, teamId: team.id, delta: 8 })
      upsertTeam(next)
      setMsg(`节点上限已扩至 ${next.maxNodes}`)
      setTimeout(() => setMsg(''), 2500)
    } finally {
      setBusy(false)
    }
  }

  const handleAddWorker = async (): Promise<void> => {
    setBusy(true)
    try {
      let member: { alias: string; agent: string; project?: string; sessionId?: string }
      if (bindSid) {
        const hit = candidateSessions.find((s) => s.id === bindSid)
        if (!hit) return
        member = { alias: newAlias.trim() || shortTitle(hit).slice(0, 14), agent: hit.agent, project: hit.project, sessionId: hit.id }
      } else {
        member = { alias: newAlias.trim() || selectedAgent, agent: selectedAgent, project: team.defaultProject }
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
      await onRefresh()
    } finally {
      setBusy(false)
    }
  }

  const statusColor =
    team.status === 'active' ? 'var(--ok)' : team.status === 'completed' ? 'var(--accent)' : 'var(--warn)'
  const statusLabel = team.status === 'active' ? '协同中' : team.status === 'completed' ? '已完成' : '已中断'

  return (
    <div className="shrink-0 relative">
      <div
        className="min-h-[36px] px-3.5 py-1 border-b flex items-center gap-2 text-[11.5px] flex-wrap"
        style={{
          borderColor: 'color-mix(in srgb, var(--accent) 26%, var(--border))',
          background: 'linear-gradient(90deg, color-mix(in srgb, var(--accent-soft) 75%, transparent), color-mix(in srgb, var(--ok-soft) 35%, transparent) 65%, var(--shelf))'
        }}
      >
        <span className="w-2 h-2 rounded-full shrink-0" style={{ background: statusColor }} />
        <span className="font-semibold">{statusLabel}</span>
        {!mobile && (
          <span style={{ color: 'var(--text-3)' }}>
            · {machineLabel(team.host)} 常驻守护
          </span>
        )}
        <span className="tabular-nums" style={{ color: 'var(--text-2)' }}>
          · <b>{team.nodes.length}/{team.maxNodes}</b> Agents
          {activeCount > 0 ? ` (${activeCount} 活跃)` : ''}
          {maxDepthActual > 1 ? ` · L${maxDepthActual}` : ''}
        </span>
        <span className="tabular-nums" style={{ color: 'var(--text-2)' }}>
          · 交互 <b>{team.usedTurns}{team.maxTurns != null ? ` / ${team.maxTurns}` : ''}</b> 轮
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
        {msg && (
          <span className="px-1.5 py-0.5 rounded-[4px] text-[10.5px]" style={{ background: 'var(--ok-soft)', color: 'var(--ok)' }}>
            {msg}
          </span>
        )}

        <div className="flex-1" />

        {team.maxTurns != null && (
          <button
            disabled={busy}
            onClick={() => void handleExtend()}
            className="h-6 px-2 rounded-[6px] border text-[11px] font-medium hover:bg-[var(--hover)] disabled:opacity-40"
            style={{ borderColor: 'var(--border-strong)', color: 'var(--text-1)' }}
          >
            + 续 20 轮
          </button>
        )}

        {team.maxNodes < 64 && (
          <button
            disabled={busy}
            onClick={() => void handleExtendNodes()}
            title={`当前 ${team.nodes.length}/${team.maxNodes} 节点，点击扩容 +8`}
            className="h-6 px-2 rounded-[6px] border text-[11px] font-medium hover:bg-[var(--hover)] disabled:opacity-40"
            style={{
              borderColor: team.nodes.length >= team.maxNodes ? 'var(--warn)' : 'var(--border-strong)',
              background: team.nodes.length >= team.maxNodes ? 'rgba(233,163,76,0.16)' : undefined,
              color: team.nodes.length >= team.maxNodes ? 'var(--warn)' : 'var(--text-1)'
            }}
          >
            + 扩容
          </button>
        )}

        {!mobile && (
          <button
            disabled={busy}
            onClick={() => setAddOpen((v) => !v)}
            className="h-6 px-2 rounded-[6px] border text-[11px] font-medium inline-flex items-center gap-1 hover:bg-[var(--hover)]"
            style={{ borderColor: 'var(--border-strong)', color: 'var(--text-1)' }}
          >
            <Plus size={11} />
            <span>Worker</span>
          </button>
        )}

        {!mobile && (
          <button
            onClick={() => setTeamSplitEnabled(!teamSplitEnabled)}
            className="h-6 px-2 rounded-[6px] border text-[11px] font-medium inline-flex items-center gap-1"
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

        <button
          disabled={busy}
          onClick={() => void onRefresh()}
          title="同步远端协作树状态"
          className="w-6 h-6 rounded-[6px] border flex items-center justify-center hover:bg-[var(--hover)]"
          style={{ borderColor: 'var(--border-strong)', color: 'var(--text-2)' }}
        >
          <RefreshCw size={11} />
        </button>

        {team.status === 'paused' ? (
          <button
            disabled={busy}
            onClick={() => void handleResume()}
            title="恢复 Agent Team 协同"
            className="h-6 px-2.5 rounded-[6px] border text-[11px] font-semibold inline-flex items-center gap-1 disabled:opacity-50"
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
            disabled={busy}
            onClick={() => void handleStop()}
            title="点击立即中断并暂停整个 Agent Team"
            className="h-6 px-2.5 rounded-[6px] border text-[11px] font-semibold inline-flex items-center gap-1 disabled:opacity-50"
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

      {/* Quick inline Add Worker popover */}
      {addOpen && (
        <div
          className="absolute right-4 top-10 z-40 w-[320px] rounded-[11px] border p-3 space-y-2.5 text-[12px]"
          style={{ background: 'var(--raised)', borderColor: 'var(--border-strong)', boxShadow: 'var(--shadow-float)' }}
        >
          <div className="flex items-center justify-between font-semibold">
            <span>添加 Worker 到此 Agent Team</span>
            <button onClick={() => setAddOpen(false)} style={{ color: 'var(--text-3)' }}>
              <X size={13} />
            </button>
          </div>
          <div className="space-y-1.5">
            <input
              value={newAlias}
              onChange={(e) => setNewAlias(e.target.value)}
              placeholder="角色名（如 code-impl / bench / review）"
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
              <select
                value={selectedAgent}
                onChange={(e) => setNewAgent(e.target.value)}
                className="w-full h-7 px-2 rounded-[6px] border bg-transparent outline-none"
                style={{ borderColor: 'var(--border-strong)', background: 'var(--subtle)' }}
              >
                {workerAgents.map((ag) => (
                  <option key={ag} value={ag}>
                    {ag}
                  </option>
                ))}
              </select>
            )}
          </div>
          <div className="flex justify-end gap-1.5">
            <button
              onClick={() => setAddOpen(false)}
              className="h-7 px-2.5 rounded-[6px] text-[11.5px]"
              style={{ color: 'var(--text-3)' }}
            >
              取消
            </button>
            <button
              disabled={busy}
              onClick={() => void handleAddWorker()}
              className="h-7 px-3 rounded-[6px] text-[11.5px] font-semibold"
              style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
            >
              {busy ? '添加中…' : '确认添加'}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

export const MobileTeamStrip: React.FC<{
  team: AgentTeam
  currentKey: string
  onSelectKey: (key: string) => void
}> = ({ team, currentKey, onSelectKey }) => {
  const { runningKeys, pendingQuestionKeys } = useWorkspaceStore()
  return (
    <div
      data-no-swipe-back="true"
      className="px-3 py-1.5 border-b flex items-center gap-1.5 overflow-x-auto shrink-0"
      style={{ borderColor: 'var(--border)', background: 'var(--shelf)' }}
    >
      {team.nodes.map((n) => {
        const active = n.sessionKey === currentKey
        const isRun = runningKeys.has(n.sessionKey)
        const hasQ = pendingQuestionKeys.has(n.sessionKey)
        const prefix = n.depth === 0 ? 'Lead' : n.depth === 1 ? 'Worker' : `L${n.depth}`
        return (
          <button
            key={n.sessionKey}
            onClick={() => onSelectKey(n.sessionKey)}
            className="px-2.5 h-7 rounded-full text-[11.5px] font-medium inline-flex items-center gap-1.5 shrink-0 border transition-colors"
            style={{
              background: active ? 'var(--accent)' : hasQ ? 'rgba(233,163,76,0.14)' : 'var(--raised)',
              borderColor: active ? 'var(--accent)' : hasQ ? 'var(--warn)' : 'var(--border)',
              color: active ? 'var(--accent-fg)' : hasQ ? 'var(--warn)' : 'var(--text-2)'
            }}
          >
            {isRun && <AccentSpinner size={9} stroke={1.6} />}
            {hasQ && !isRun && <span className="font-bold">?</span>}
            <span>{n.depth === 0 ? 'Lead' : `${prefix} · ${n.alias}`}</span>
          </button>
        )
      })}
    </div>
  )
}

export const WorkerDeckHeader: React.FC<{
  team: AgentTeam
  selectedWorkerKey: string | null
  onSelectWorker: (key: string) => void
}> = ({ team, selectedWorkerKey, onSelectWorker }) => {
  const { runningKeys, pendingQuestionKeys } = useWorkspaceStore()
  const workers = team.nodes.filter((n) => n.depth === 1)
  const activeNode = team.nodes.find((n) => n.sessionKey === selectedWorkerKey) || workers[0] || null
  const breadcrumb = activeNode ? getTeamNodePath(team, activeNode.sessionKey) : []
  const subAgentsOfActive = activeNode ? team.nodes.filter((n) => n.parentKey === activeNode.sessionKey) : []

  return (
    <div className="shrink-0">
      {/* Level-1 Worker tabs */}
      <div
        className="h-[38px] px-2.5 border-b flex items-center gap-1.5 overflow-x-auto"
        style={{ borderColor: 'var(--border)', background: 'var(--shelf)' }}
      >
        {workers.length === 0 ? (
          <span className="text-[11.5px] inline-flex items-center gap-1.5 px-1" style={{ color: 'var(--text-3)' }}>
            <Users size={12} />
            <span>等待 Lead 自主创建 Worker…</span>
          </span>
        ) : (
          workers.map((w) => {
            const subs = team.nodes.filter((n) => n.parentKey === w.sessionKey)
            const active =
              activeNode?.sessionKey === w.sessionKey ||
              breadcrumb.some((b) => b.sessionKey === w.sessionKey)
            const isRun = runningKeys.has(w.sessionKey)
            const hasQ = pendingQuestionKeys.has(w.sessionKey)
            return (
              <button
                key={w.sessionKey}
                onClick={() => onSelectWorker(w.sessionKey)}
                className="h-[26px] px-2.5 rounded-[7px] text-[11.5px] inline-flex items-center gap-1.5 shrink-0 border transition-colors"
                style={{
                  background: active ? 'var(--raised)' : 'transparent',
                  borderColor: active ? 'var(--border-strong)' : 'transparent',
                  color: active ? 'var(--text-1)' : 'var(--text-2)',
                  fontWeight: active ? 600 : 400
                }}
              >
                <AgentMark agent={w.agent} size={13} />
                <span className="max-w-[120px] truncate">{w.alias}</span>
                {isRun && <AccentSpinner size={9.5} stroke={1.6} />}
                {hasQ && <span className="font-bold text-[11px]" style={{ color: 'var(--warn)' }}>?</span>}
                {subs.length > 0 && (
                  <span
                    className="px-1 rounded-[4px] text-[9.5px] font-semibold"
                    style={{ background: 'var(--subtle)', color: 'var(--text-3)' }}
                  >
                    +{subs.length} Sub
                  </span>
                )}
              </button>
            )
          })
        )}
      </div>

      {/* Recursive Breadcrumb & Sub-agent quick jump */}
      {activeNode && (
        <div
          className="min-h-[28px] px-3 py-1 border-b flex items-center justify-between gap-2 text-[11px] flex-wrap"
          style={{ borderColor: 'var(--border)', background: 'var(--canvas)', color: 'var(--text-3)' }}
        >
          <div className="flex items-center gap-1 flex-wrap">
            {breadcrumb.map((b, idx) => (
              <React.Fragment key={b.sessionKey}>
                {idx > 0 && <ChevronRight size={10} />}
                <button
                  onClick={() => b.depth > 0 && onSelectWorker(b.sessionKey)}
                  className="px-1.5 py-0.5 rounded-[4px]"
                  style={{
                    background: b.sessionKey === activeNode.sessionKey ? 'var(--accent-soft)' : 'transparent',
                    color: b.sessionKey === activeNode.sessionKey ? 'var(--accent)' : 'var(--text-2)',
                    fontWeight: b.sessionKey === activeNode.sessionKey ? 600 : 400
                  }}
                >
                  {b.depth === 0 ? 'Lead' : b.alias}
                  {b.depth >= 2 ? ` (Sub·L${b.depth})` : b.depth === 1 ? ' (Worker)' : ''}
                </button>
              </React.Fragment>
            ))}
            {subAgentsOfActive.map((sub) => (
              <button
                key={sub.sessionKey}
                onClick={() => onSelectWorker(sub.sessionKey)}
                className="ml-1 px-1.5 py-0.5 rounded-[4px] border inline-flex items-center gap-1 hover:bg-[var(--hover)]"
                style={{ borderColor: 'var(--border-strong)', color: 'var(--accent)' }}
              >
                <span>↳ Sub: {sub.alias}</span>
              </button>
            ))}
          </div>
          <span className="truncate font-mono text-[10.5px]">
            {activeNode.agent} · {machineLabel(activeNode.host)}
          </span>
        </div>
      )}
    </div>
  )
}
