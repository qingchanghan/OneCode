import React, { useEffect, useMemo, useState } from 'react'
import { Bot, Folder, Plus, Sparkles, Trash2, Users, X } from 'lucide-react'
import { SUPPORTED_AGENTS, machineLabel, sessionKey, type Session, type TeamCreateInput } from '@shared/types'
import { shortTitle } from '@shared/format'
import { useWorkspaceStore } from '../../stores/workspace'
import { AccentSpinner, AgentMark } from '../AgentMark'
import { RemoteFolderModal } from '../RemoteFolderModal'

interface WorkerDraft {
  id: string
  kind: 'bind' | 'new'
  alias: string
  host: string
  agent: string
  project: string
  sessionId?: string
  sessionTitle?: string
}

const LEAD_AGENTS = ['DeepSeek Harness', 'Codex', 'Claude Code'] as const
const TURN_PRESETS: Array<{ label: string; value: number | null }> = [
  { label: '15 轮', value: 15 },
  { label: '30 轮 · 推荐', value: 30 },
  { label: '100 轮', value: 100 },
  { label: '无上限', value: null }
]

export const NewTeamModal: React.FC<{ onSwitchSingle?: () => void }> = ({ onSwitchSingle }) => {
  const {
    newTeamOpen,
    newTeamPresetWorkerKey,
    closeNewTeamModal,
    settings,
    sessions,
    upsertTeam,
    refreshSessions,
    selectSessionByKey,
    setActiveWorkerKey,
    setTeamSplitEnabled
  } = useWorkspaceStore()

  // Default to the first remote host (e.g. H20) + DeepSeek Harness as Lead
  const defaultHost = useMemo(
    () => settings.hosts.find((h) => h !== 'local') || settings.hosts[0] || 'local',
    [settings.hosts]
  )

  const [host, setHost] = useState(defaultHost)
  const [leadAgent, setLeadAgent] = useState<string>('DeepSeek Harness')
  const [leadProject, setLeadProject] = useState('')
  const [title, setTitle] = useState('')
  const [workerMode, setWorkerMode] = useState<'auto' | 'manual'>('auto')
  const [allowedAgents, setAllowedAgents] = useState<string[]>(['Codex', 'DeepSeek Harness', 'Claude Code'])
  const [workers, setWorkers] = useState<WorkerDraft[]>([])
  const [task, setTask] = useState('')
  const [maxTurns, setMaxTurns] = useState<number | null>(30)
  const [allowSubspawn, setAllowSubspawn] = useState(true)
  const [maxDepth, setMaxDepth] = useState(2)
  const [maxNodes, setMaxNodes] = useState(8)
  const [questionPolicy, setQuestionPolicy] = useState<'parent_first' | 'ask_human'>('parent_first')

  const [pickingExisting, setPickingExisting] = useState(false)
  const [existingQuery, setExistingQuery] = useState('')
  const [pickingFolder, setPickingFolder] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')

  // Initialize defaults whenever modal opens
  useEffect(() => {
    if (!newTeamOpen) return
    setError('')
    setPickingExisting(false)
    setExistingQuery('')
    if (newTeamPresetWorkerKey) {
      const hit = sessions.find((s) => sessionKey(s) === newTeamPresetWorkerKey)
      if (hit) {
        setHost(hit.host)
        setLeadProject(hit.project || '')
        setWorkerMode('manual')
        setWorkers([
          {
            id: `bind-${Date.now()}`,
            kind: 'bind',
            alias: shortTitle(hit).slice(0, 14) || hit.agent,
            host: hit.host,
            agent: hit.agent,
            project: hit.project,
            sessionId: hit.id,
            sessionTitle: shortTitle(hit)
          }
        ])
        return
      }
    }
    setHost(defaultHost)
    const latestOnHost = sessions.find((s) => s.host === defaultHost && s.project)
    setLeadProject(latestOnHost?.project || '')
    setWorkerMode('auto')
    setWorkers([])
  }, [newTeamOpen, newTeamPresetWorkerKey])

  // Update suggested project when host switches
  useEffect(() => {
    if (!newTeamOpen) return
    if (!leadProject) {
      const latestOnHost = sessions.find((s) => s.host === host && s.project)
      if (latestOnHost?.project) setLeadProject(latestOnHost.project)
    }
  }, [host])

  const hostSessions = useMemo(() => {
    const q = existingQuery.trim().toLowerCase()
    const boundIds = new Set(workers.map((w) => w.sessionId).filter(Boolean))
    return sessions
      .filter((s) => s.host === host && !boundIds.has(s.id) && SUPPORTED_AGENTS.includes(s.agent as (typeof SUPPORTED_AGENTS)[number]))
      .filter((s) => !q || shortTitle(s).toLowerCase().includes(q) || s.agent.toLowerCase().includes(q) || s.project.toLowerCase().includes(q))
      .slice(0, 24)
  }, [sessions, host, existingQuery, workers])

  if (!newTeamOpen) return null

  const toggleAllowed = (ag: string): void => {
    setAllowedAgents((prev) =>
      prev.includes(ag) ? (prev.length > 1 ? prev.filter((x) => x !== ag) : prev) : [...prev, ag]
    )
  }

  const addExistingWorker = (s: Session): void => {
    setWorkers((prev) => [
      ...prev,
      {
        id: `bind-${s.id}`,
        kind: 'bind',
        alias: shortTitle(s).slice(0, 14) || s.agent,
        host: s.host,
        agent: s.agent,
        project: s.project,
        sessionId: s.id,
        sessionTitle: shortTitle(s)
      }
    ])
    setPickingExisting(false)
  }

  const addPresetNewWorker = (): void => {
    const idx = workers.length + 1
    setWorkers((prev) => [
      ...prev,
      {
        id: `new-${Date.now()}-${idx}`,
        kind: 'new',
        alias: idx === 1 ? 'code-impl' : idx === 2 ? 'bench' : `worker-${idx}`,
        host,
        agent: 'Codex',
        project: leadProject
      }
    ])
  }

  const handleBrowseFolder = async (): Promise<void> => {
    if (host === 'local') {
      const picked = await window.onecode.pickDirectory(leadProject || undefined)
      if (picked) setLeadProject(picked)
    } else {
      setPickingFolder(true)
    }
  }

  const submit = async (): Promise<void> => {
    if (submitting) return
    if (!leadProject.trim()) {
      setError('请选择或填写 Lead 的工作目录')
      return
    }
    if (!task.trim()) {
      setError('请填写要布置给 Lead 的任务目标')
      return
    }
    setSubmitting(true)
    setError('')
    try {
      const input: TeamCreateInput = {
        title: title.trim() || undefined,
        host,
        workerMode,
        allowedAgents,
        lead: {
          agent: leadAgent,
          project: leadProject.trim()
        },
        workers: workers.map((w) => ({
          alias: w.alias.trim() || w.agent,
          host: w.host,
          agent: w.agent,
          project: w.project || leadProject.trim(),
          sessionId: w.sessionId
        })),
        task: task.trim(),
        maxTurns,
        maxDepth: allowSubspawn ? maxDepth : 1,
        maxNodes,
        allowSubspawn,
        questionPolicy
      }
      const created = await window.onecode.createTeam(input)
      upsertTeam(created)
      await refreshSessions()
      closeNewTeamModal()
      setTeamSplitEnabled(true)
      selectSessionByKey(created.rootKey)
      const firstWorker = created.nodes.find((n) => n.depth === 1)
      setActiveWorkerKey(firstWorker?.sessionKey || null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 bg-black/55 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={closeNewTeamModal}
    >
      <div
        className="w-[700px] max-w-[96vw] max-h-[88vh] rounded-[15px] border flex flex-col overflow-hidden"
        style={{
          background: 'var(--raised)',
          borderColor: 'var(--border-strong)',
          boxShadow: 'var(--shadow-float)'
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header with Single / Agent Team switcher */}
        <div className="px-5 py-3.5 border-b flex items-center justify-between shrink-0" style={{ borderColor: 'var(--border)' }}>
          <div className="inline-flex p-0.5 rounded-[9px]" style={{ background: 'var(--subtle)' }}>
            {onSwitchSingle && (
              <button
                onClick={() => {
                  closeNewTeamModal()
                  onSwitchSingle()
                }}
                className="px-3.5 py-1 rounded-[7px] text-[12.5px] font-medium hover:text-[var(--text-1)]"
                style={{ color: 'var(--text-2)' }}
              >
                普通会话
              </button>
            )}
            <span
              className="px-3.5 py-1 rounded-[7px] text-[12.5px] font-semibold inline-flex items-center gap-1.5"
              style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
            >
              <Users size={12.5} />
              <span>Agent Team</span>
            </span>
          </div>
          <button
            onClick={closeNewTeamModal}
            className="w-7 h-7 rounded-[7px] flex items-center justify-center hover:bg-[var(--hover)]"
            style={{ color: 'var(--text-3)' }}
          >
            <X size={15} />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 overflow-y-auto space-y-4 text-[12.5px]">
          {/* 1. Lead Agent */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-semibold">1. Lead Agent（总控 / 验收官）</span>
              <span className="text-[11px]" style={{ color: 'var(--text-3)' }}>
                {host === 'local' ? '本机常驻守护' : `${machineLabel(host)} 原生常驻守护（Mac 合盖继续运行）`}
              </span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <div className="px-2.5 py-1.5 rounded-[8px] border" style={{ background: 'var(--subtle)', borderColor: 'var(--border-strong)' }}>
                <div className="text-[10px]" style={{ color: 'var(--text-3)' }}>运行主机</div>
                <select
                  value={host}
                  onChange={(e) => {
                    setHost(e.target.value)
                    setWorkers([])
                  }}
                  className="w-full bg-transparent font-medium outline-none text-[12.5px] mt-0.5"
                >
                  {settings.hosts.map((h) => (
                    <option key={h} value={h}>
                      {machineLabel(h)}
                    </option>
                  ))}
                </select>
              </div>
              <div className="px-2.5 py-1.5 rounded-[8px] border" style={{ background: 'var(--subtle)', borderColor: 'var(--border-strong)' }}>
                <div className="text-[10px]" style={{ color: 'var(--text-3)' }}>Lead Agent</div>
                <select
                  value={leadAgent}
                  onChange={(e) => setLeadAgent(e.target.value)}
                  className="w-full bg-transparent font-medium outline-none text-[12.5px] mt-0.5"
                >
                  {LEAD_AGENTS.map((ag) => (
                    <option key={ag} value={ag}>
                      {ag}
                    </option>
                  ))}
                </select>
              </div>
              <div className="px-2.5 py-1.5 rounded-[8px] border" style={{ background: 'var(--subtle)', borderColor: 'var(--border-strong)' }}>
                <div className="text-[10px]" style={{ color: 'var(--text-3)' }}>团队标题（可选）</div>
                <input
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="自动取任务首行"
                  className="w-full bg-transparent outline-none text-[12.5px] mt-0.5"
                />
              </div>
            </div>
            <div className="flex items-center gap-2">
              <input
                value={leadProject}
                onChange={(e) => setLeadProject(e.target.value)}
                placeholder="工作目录绝对路径（例如 /data/.../repo）"
                className="flex-1 h-8 px-2.5 rounded-[8px] border bg-transparent font-mono text-[11.5px] outline-none"
                style={{ background: 'var(--subtle)', borderColor: 'var(--border-strong)' }}
              />
              <button
                type="button"
                onClick={() => void handleBrowseFolder()}
                className="h-8 px-2.5 rounded-[8px] border inline-flex items-center gap-1.5 text-[12px] hover:bg-[var(--hover)] shrink-0"
                style={{ borderColor: 'var(--border-strong)' }}
              >
                <Folder size={12.5} />
                <span>浏览…</span>
              </button>
            </div>
          </div>

          {/* 2. Workers mode: Auto (Lead decides!) vs Manual */}
          <div className="space-y-2.5 pt-2 border-t" style={{ borderColor: 'var(--border)' }}>
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="font-semibold">2. Workers 组建方式</span>
              <div className="inline-flex p-0.5 rounded-[8px]" style={{ background: 'var(--subtle)' }}>
                <button
                  type="button"
                  onClick={() => setWorkerMode('auto')}
                  className="px-2.5 py-1 rounded-[6px] text-[11.5px] font-medium inline-flex items-center gap-1 transition-colors"
                  style={{
                    background: workerMode === 'auto' ? 'var(--accent)' : 'transparent',
                    color: workerMode === 'auto' ? 'var(--accent-fg)' : 'var(--text-2)'
                  }}
                >
                  <Sparkles size={11} />
                  <span>由 Lead 自主规划</span>
                </button>
                <button
                  type="button"
                  onClick={() => setWorkerMode('manual')}
                  className="px-2.5 py-1 rounded-[6px] text-[11.5px] font-medium transition-colors"
                  style={{
                    background: workerMode === 'manual' ? 'var(--accent)' : 'transparent',
                    color: workerMode === 'manual' ? 'var(--accent-fg)' : 'var(--text-2)'
                  }}
                >
                  手选 / 绑定 Workers
                </button>
              </div>
            </div>

            {workerMode === 'auto' ? (
              <div
                className="p-3 rounded-[10px] border space-y-2"
                style={{ background: 'color-mix(in srgb, var(--accent-soft) 45%, var(--subtle))', borderColor: 'color-mix(in srgb, var(--accent) 30%, var(--border))' }}
              >
                <div className="text-[12px] leading-relaxed" style={{ color: 'var(--text-1)' }}>
                  Lead 启动后将先自行调研任务，再按需动态调用 <code className="font-mono text-[11px]">onecode-orch spawn</code> 创建专职 Worker 并行推进；右侧分屏栏会在首个 Worker 创建时自动点亮。
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-[11px]" style={{ color: 'var(--text-3)' }}>允许 Lead 选用：</span>
                  {LEAD_AGENTS.map((ag) => {
                    const on = allowedAgents.includes(ag)
                    return (
                      <button
                        key={ag}
                        type="button"
                        onClick={() => toggleAllowed(ag)}
                        className="px-2 py-0.5 rounded-full text-[11px] font-medium border inline-flex items-center gap-1.5"
                        style={{
                          background: on ? 'var(--raised)' : 'transparent',
                          borderColor: on ? 'var(--accent)' : 'var(--border-strong)',
                          color: on ? 'var(--text-1)' : 'var(--text-3)'
                        }}
                      >
                        <AgentMark agent={ag} size={12} />
                        <span>{ag}</span>
                      </button>
                    )
                  })}
                </div>
              </div>
            ) : null}

            {/* Existing / Preset Workers list (always shown if any added, plus buttons in Manual or optional in Auto) */}
            {workers.length > 0 && (
              <div className="space-y-1.5">
                {workers.map((w) => (
                  <div
                    key={w.id}
                    className="px-3 py-2 rounded-[9px] border flex items-center gap-2 text-[12px]"
                    style={{ background: 'var(--subtle)', borderColor: 'var(--border)' }}
                  >
                    <span
                      className="px-1.5 py-0.5 rounded-[4px] text-[10px] font-semibold shrink-0"
                      style={{
                        background: w.kind === 'bind' ? 'var(--ok-soft)' : 'var(--accent-soft)',
                        color: w.kind === 'bind' ? 'var(--ok)' : 'var(--accent)'
                      }}
                    >
                      {w.kind === 'bind' ? '绑定已有' : '预设新建'}
                    </span>
                    <AgentMark agent={w.agent} size={14} />
                    {w.kind === 'new' ? (
                      <select
                        value={w.agent}
                        onChange={(e) =>
                          setWorkers((prev) => prev.map((x) => (x.id === w.id ? { ...x, agent: e.target.value } : x)))
                        }
                        className="bg-transparent font-medium outline-none text-[12px]"
                      >
                        {LEAD_AGENTS.map((ag) => (
                          <option key={ag} value={ag}>
                            {ag}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <span className="truncate flex-1 font-medium">{w.sessionTitle}</span>
                    )}
                    {w.kind === 'new' && <div className="flex-1" />}
                    <span className="text-[11px] shrink-0" style={{ color: 'var(--text-3)' }}>角色</span>
                    <input
                      value={w.alias}
                      onChange={(e) =>
                        setWorkers((prev) => prev.map((x) => (x.id === w.id ? { ...x, alias: e.target.value } : x)))
                      }
                      className="w-24 h-6 px-2 rounded-[5px] border bg-transparent text-[11.5px] outline-none"
                      style={{ background: 'var(--raised)', borderColor: 'var(--border-strong)' }}
                    />
                    <button
                      type="button"
                      onClick={() => setWorkers((prev) => prev.filter((x) => x.id !== w.id))}
                      className="w-6 h-6 rounded-[5px] flex items-center justify-center hover:bg-[var(--hover)]"
                      style={{ color: 'var(--text-3)' }}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                ))}
              </div>
            )}

            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={() => setPickingExisting((v) => !v)}
                className="h-7 px-2.5 rounded-[7px] border border-dashed text-[11.5px] font-medium inline-flex items-center gap-1 hover:bg-[var(--hover)]"
                style={{ borderColor: 'color-mix(in srgb, var(--accent) 45%, var(--border))', color: 'var(--accent)' }}
              >
                <Plus size={12} />
                <span>{workerMode === 'auto' ? '可选附带已有会话…' : '绑定已有会话…'}</span>
              </button>
              {workerMode === 'manual' && (
                <button
                  type="button"
                  onClick={addPresetNewWorker}
                  className="h-7 px-2.5 rounded-[7px] border border-dashed text-[11.5px] font-medium inline-flex items-center gap-1 hover:bg-[var(--hover)]"
                  style={{ borderColor: 'color-mix(in srgb, var(--accent) 45%, var(--border))', color: 'var(--accent)' }}
                >
                  <Bot size={12} />
                  <span>预设新建 Worker</span>
                </button>
              )}
            </div>

            {pickingExisting && (
              <div className="p-2.5 rounded-[9px] border space-y-2" style={{ background: 'var(--canvas)', borderColor: 'var(--border-strong)' }}>
                <input
                  autoFocus
                  value={existingQuery}
                  onChange={(e) => setExistingQuery(e.target.value)}
                  placeholder={`搜索 ${machineLabel(host)} 上的已有会话…`}
                  className="w-full h-7 px-2.5 rounded-[6px] border bg-transparent text-[12px] outline-none"
                  style={{ borderColor: 'var(--border)' }}
                />
                <div className="max-h-36 overflow-y-auto space-y-0.5">
                  {hostSessions.length === 0 ? (
                    <div className="py-3 text-center text-[11.5px]" style={{ color: 'var(--text-3)' }}>
                      该主机暂无可绑定的会话
                    </div>
                  ) : (
                    hostSessions.map((s) => (
                      <button
                        key={sessionKey(s)}
                        type="button"
                        onClick={() => addExistingWorker(s)}
                        className="w-full px-2 py-1.5 rounded-[6px] flex items-center gap-2 text-left hover:bg-[var(--hover)] text-[12px]"
                      >
                        <AgentMark agent={s.agent} size={13} />
                        <span className="truncate flex-1">{shortTitle(s)}</span>
                        <span className="text-[10.5px] font-mono truncate max-w-[140px]" style={{ color: 'var(--text-3)' }}>
                          {s.project.split('/').pop()}
                        </span>
                      </button>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>

          {/* 3. Mission Objective */}
          <div className="space-y-1.5 pt-2 border-t" style={{ borderColor: 'var(--border)' }}>
            <div className="flex items-center justify-between">
              <span className="font-semibold">3. 给 Lead 的任务目标</span>
              <span className="text-[11px]" style={{ color: 'var(--text-3)' }}>OneCode 会自动注入 onecode-orch 协调工具与作用域凭证</span>
            </div>
            <textarea
              rows={3}
              value={task}
              onChange={(e) => setTask(e.target.value)}
              placeholder="例如：调研并实现算子融合优化，安排 Worker 分别负责代码修改、边界审查与基准压测，单测全绿且吞吐达标后向我汇报。"
              className="w-full p-2.5 rounded-[9px] border bg-transparent text-[12.5px] leading-relaxed outline-none resize-y"
              style={{ background: 'var(--canvas)', borderColor: 'var(--border-strong)' }}
            />
          </div>

          {/* 4. Budget & Recursion Guardrails */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 border-t" style={{ borderColor: 'var(--border)' }}>
            <div className="p-3 rounded-[10px] border space-y-2" style={{ background: 'var(--subtle)', borderColor: 'var(--border)' }}>
              <div className="font-semibold text-[12px]">长程轮数预算（可随时 +20 轮续命）</div>
              <div className="grid grid-cols-4 gap-1">
                {TURN_PRESETS.map((p) => {
                  const on = maxTurns === p.value
                  return (
                    <button
                      key={p.label}
                      type="button"
                      onClick={() => setMaxTurns(p.value)}
                      className="py-1 rounded-[6px] text-[11px] font-medium border transition-colors"
                      style={{
                        background: on ? 'var(--accent)' : 'var(--raised)',
                        borderColor: on ? 'var(--accent)' : 'var(--border)',
                        color: on ? 'var(--accent-fg)' : 'var(--text-2)'
                      }}
                    >
                      {p.label.replace(' · 推荐', '')}
                    </button>
                  )
                })}
              </div>
              <div className="text-[11px]" style={{ color: 'var(--text-3)' }}>
                暂停即强中断整棵协作树内所有运行中节点。
              </div>
            </div>

            <div className="p-3 rounded-[10px] border space-y-2" style={{ background: 'var(--subtle)', borderColor: 'var(--border)' }}>
              <div className="font-semibold text-[12px]">Sub-agent 递归与提问策略</div>
              <label className="flex items-center justify-between cursor-pointer text-[12px]">
                <span>允许 Worker 自主派生 Sub-agent</span>
                <input
                  type="checkbox"
                  checked={allowSubspawn}
                  onChange={(e) => setAllowSubspawn(e.target.checked)}
                  className="w-4 h-4 accent-[var(--accent)]"
                />
              </label>
              <div className="flex items-center gap-2.5 text-[11px] flex-wrap" style={{ color: 'var(--text-2)' }}>
                <label className="inline-flex items-center gap-1 whitespace-nowrap">
                  <span>最大深度</span>
                  <select
                    disabled={!allowSubspawn}
                    value={maxDepth}
                    onChange={(e) => setMaxDepth(Number(e.target.value))}
                    className="px-1.5 py-0.5 rounded-[5px] border bg-transparent"
                    style={{ borderColor: 'var(--border-strong)' }}
                  >
                    <option value={2}>2 层 (默认)</option>
                    <option value={3}>3 层</option>
                  </select>
                </label>
                <label className="inline-flex items-center gap-1 whitespace-nowrap">
                  <span>上限</span>
                  <input
                    type="number"
                    min={2}
                    max={20}
                    value={maxNodes}
                    onChange={(e) => setMaxNodes(Math.max(2, Math.min(20, Number(e.target.value) || 8)))}
                    className="w-11 px-1 py-0.5 rounded-[5px] border bg-transparent text-center tabular-nums"
                    style={{ borderColor: 'var(--border-strong)' }}
                  />
                  <span>节点</span>
                </label>
              </div>
              <div className="flex items-center gap-2 text-[11px]">
                <span style={{ color: 'var(--text-3)' }}>提问：</span>
                <button
                  type="button"
                  onClick={() => setQuestionPolicy('parent_first')}
                  className="px-2 py-0.5 rounded-[5px] border"
                  style={{
                    background: questionPolicy === 'parent_first' ? 'var(--accent-soft)' : 'transparent',
                    borderColor: questionPolicy === 'parent_first' ? 'var(--accent)' : 'var(--border)',
                    color: questionPolicy === 'parent_first' ? 'var(--accent)' : 'var(--text-2)'
                  }}
                >
                  Lead 优先代答
                </button>
                <button
                  type="button"
                  onClick={() => setQuestionPolicy('ask_human')}
                  className="px-2 py-0.5 rounded-[5px] border"
                  style={{
                    background: questionPolicy === 'ask_human' ? 'var(--accent-soft)' : 'transparent',
                    borderColor: questionPolicy === 'ask_human' ? 'var(--accent)' : 'var(--border)',
                    color: questionPolicy === 'ask_human' ? 'var(--accent)' : 'var(--text-2)'
                  }}
                >
                  直接交给我
                </button>
              </div>
            </div>
          </div>

          {error && (
            <div className="px-3 py-2 rounded-[8px] text-[12px]" style={{ background: 'var(--error-soft)', color: 'var(--error)' }}>
              {error}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t flex items-center justify-between shrink-0" style={{ borderColor: 'var(--border)', background: 'var(--shelf)' }}>
          <span className="text-[11px]" style={{ color: 'var(--text-3)' }}>
            完工、达轮数上限或升级提问时自动发 Mac 横幅与 Bark / 微信推送
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={closeNewTeamModal}
              className="h-8 px-3.5 rounded-[8px] border text-[12.5px] hover:bg-[var(--hover)]"
              style={{ borderColor: 'var(--border-strong)', color: 'var(--text-2)' }}
            >
              取消
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={() => void submit()}
              className="h-8 px-4 rounded-[8px] text-[12.5px] font-semibold inline-flex items-center gap-1.5 disabled:opacity-50"
              style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
            >
              {submitting ? <AccentSpinner size={12} /> : <Users size={13} />}
              <span>{submitting ? '启动中…' : '启动 Agent Team'}</span>
            </button>
          </div>
        </div>
      </div>

      {pickingFolder && (
        <RemoteFolderModal
          host={host}
          initialPath={leadProject || '~'}
          onSelect={(p) => {
            setLeadProject(p)
            setPickingFolder(false)
          }}
          onClose={() => setPickingFolder(false)}
        />
      )}
    </div>
  )
}
