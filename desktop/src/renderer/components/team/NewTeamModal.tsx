import React, { useEffect, useMemo, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { Bot, Folder, Gauge, Infinity as InfinityIcon, Plus, Sparkles, Trash2, Users, X, Zap } from 'lucide-react'
import { SUPPORTED_AGENTS, machineLabel, sessionKey, type ModelChoice, type NativeInfo, type Session, type TeamCreateInput } from '@shared/types'
import { effortLabel, shortTitle } from '@shared/format'
import { useWorkspaceStore } from '../../stores/workspace'
import { MAX_FINITE_TEAM_NODES, MIN_FINITE_TEAM_NODES } from '../../lib/teamConfigLogic'
import { AccentSpinner, AgentMark } from '../AgentMark'
import { RemoteFolderModal } from '../RemoteFolderModal'

interface ModelSelection {
  provider: string
  model: string
  effort: string
  serviceTier: string
}

interface WorkerDraft {
  id: string
  kind: 'bind' | 'new'
  alias: string
  role: string
  host: string
  agent: string
  project: string
  sessionId?: string
  sessionTitle?: string
  sel: ModelSelection
}

const LEAD_AGENTS = ['DeepSeek Harness', 'Codex', 'Antigravity', 'Claude Code'] as const
const EMPTY_SEL: ModelSelection = { provider: '', model: '', effort: '', serviceTier: '' }
const TURN_PRESETS: Array<{ label: string; value: number | null }> = [
  { label: '15 轮', value: 15 },
  { label: '30 轮 · 推荐', value: 30 },
  { label: '100 轮', value: 100 },
  { label: '无上限', value: null }
]

interface ResolvedModelDisplay {
  active: ModelChoice | null
  provider: string
  model: string
  effort: string
  tiers: string[]
  tier: string
}

function resolveDisplayedSelection(
  sel: ModelSelection,
  catalog: NativeInfo | null | undefined
): ResolvedModelDisplay {
  if (!catalog || catalog.models.length === 0) {
    return {
      active: null,
      provider: sel.provider,
      model: sel.model,
      effort: sel.effort,
      tiers: [],
      tier: sel.serviceTier || '__standard'
    }
  }
  const active =
    (sel.model
      ? catalog.models.find((m) => m.model === sel.model && (!sel.provider || m.provider === sel.provider))
      : null) ||
    catalog.models.find((m) => m.model === catalog.model && (!catalog.provider || m.provider === catalog.provider)) ||
    catalog.models.find((m) => m.isDefault) ||
    catalog.models[0] ||
    null

  const provider = active?.provider || sel.provider || catalog.provider || ''
  const model = active?.model || sel.model || ''

  const rawEffort = sel.effort || catalog.effort || active?.defaultEffort || ''
  let effort = ''
  if (active && active.efforts.length > 0) {
    if (rawEffort && active.efforts.includes(rawEffort)) {
      effort = rawEffort
    } else if (active.defaultEffort && active.efforts.includes(active.defaultEffort)) {
      effort = active.defaultEffort
    } else {
      effort = active.efforts[0]
    }
  } else if (!active && rawEffort) {
    effort = rawEffort
  }

  const tiers = active?.tiers || []
  const rawTier = sel.serviceTier || catalog.serviceTier || '__standard'
  const tier =
    tiers.length > 0
      ? rawTier === '__standard' || tiers.includes(rawTier)
        ? rawTier
        : '__standard'
      : '__standard'

  return { active, provider, model, effort, tiers, tier }
}

/**
 * Resolves the exact model options displayed in InlineModelPickers so submitting without
 * manually re-selecting dropdown values still sends explicit { model, provider?, effort?, serviceTier? }.
 */
export function resolveEffectiveOptions(
  sel: ModelSelection,
  catalog: NativeInfo | null | undefined
): Record<string, string> | undefined {
  const resolved = resolveDisplayedSelection(sel, catalog)
  const out: Record<string, string> = {}
  if (resolved.model) {
    out.model = resolved.model
    if (resolved.provider) out.provider = resolved.provider
  }
  if (resolved.effort) out.effort = resolved.effort
  if (resolved.tiers.length > 0) {
    if (resolved.tier && resolved.tier !== '__standard') {
      out.serviceTier = resolved.tier
    } else if (sel.serviceTier === '__standard' && catalog?.serviceTier && catalog.serviceTier !== '__standard') {
      out.serviceTier = '__standard'
    }
  } else if (sel.serviceTier && sel.serviceTier !== '__standard') {
    out.serviceTier = sel.serviceTier
  }
  return Object.keys(out).length ? out : undefined
}

function tierShortLabel(id: string): string {
  if (id === '__standard' || id === 'default') return '标准'
  if (id === 'priority' || id === 'fast') return '快速'
  if (id === 'ultrafast') return '超快'
  return id
}

const InlineModelPickers: React.FC<{
  catalog: NativeInfo | null
  sel: ModelSelection
  onChange: (next: ModelSelection) => void
  compact?: boolean
}> = ({ catalog, sel, onChange, compact = false }) => {
  if (!catalog || catalog.models.length === 0) return null
  const { active, effort, tiers, tier } = resolveDisplayedSelection(sel, catalog)
  const hCls = compact ? 'h-6 text-[11px] px-1.5' : 'h-7 text-[12px] px-2'

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <select
        value={active ? `${active.provider || ''}\u001f${active.model}` : ''}
        onChange={(e) => {
          const [prov, mod] = e.target.value.split('\u001f')
          const m = catalog.models.find((x) => x.model === mod && (x.provider || '') === prov)
          const nextEffort =
            m && m.efforts.length > 0
              ? effort && m.efforts.includes(effort)
                ? effort
                : m.defaultEffort || ''
              : ''
          const nextTier =
            m && tier && tier !== '__standard' && m.tiers.includes(tier)
              ? tier
              : ''
          onChange({
            provider: prov,
            model: mod,
            effort: nextEffort,
            serviceTier: nextTier
          })
        }}
        className={`${hCls} rounded-[6px] border bg-transparent font-medium outline-none max-w-[160px]`}
        style={{ background: 'var(--raised)', borderColor: 'var(--border-strong)' }}
      >
        {catalog.models.map((m) => (
          <option key={`${m.provider || ''}/${m.model}`} value={`${m.provider || ''}\u001f${m.model}`}>
            {m.label}
          </option>
        ))}
      </select>

      {active && active.efforts.length > 0 && (
        <span
          className={`${hCls} rounded-[6px] border inline-flex items-center gap-1`}
          style={{ background: 'var(--raised)', borderColor: 'var(--border-strong)' }}
        >
          <Gauge size={10.5} style={{ color: 'var(--text-3)' }} />
          <select
            value={effort}
            onChange={(e) => onChange({ ...sel, effort: e.target.value })}
            className="bg-transparent font-medium outline-none"
          >
            {active.efforts.map((ef) => (
              <option key={ef} value={ef}>
                {effortLabel(ef)}
              </option>
            ))}
          </select>
        </span>
      )}

      {tiers.length > 0 && (
        <span
          className={`${hCls} rounded-[6px] border inline-flex items-center gap-1`}
          style={{
            background: tier !== '__standard' ? 'var(--accent-soft)' : 'var(--raised)',
            borderColor: tier !== '__standard' ? 'var(--accent)' : 'var(--border-strong)',
            color: tier !== '__standard' ? 'var(--accent)' : 'var(--text-1)'
          }}
        >
          <Zap size={10.5} fill={tier !== '__standard' ? 'currentColor' : 'none'} />
          <select
            value={tier}
            onChange={(e) => onChange({ ...sel, serviceTier: e.target.value })}
            className="bg-transparent font-medium outline-none"
          >
            {['__standard', ...tiers].map((t) => (
              <option key={t} value={t}>
                {tierShortLabel(t)}
              </option>
            ))}
          </select>
        </span>
      )}
    </div>
  )
}

export const NewTeamModal: React.FC<{ onSwitchSingle?: () => void }> = ({ onSwitchSingle }) => {
  const newTeamOpen = useWorkspaceStore((s) => s.newTeamOpen)
  if (!newTeamOpen) return null
  return <NewTeamModalInner onSwitchSingle={onSwitchSingle} />
}

const NewTeamModalInner: React.FC<{ onSwitchSingle?: () => void }> = ({ onSwitchSingle }) => {
  const {
    newTeamOpen,
    newTeamPresetWorkerKey,
    closeNewTeamModal,
    settings,
    sessions,
    infoCache,
    storeInfo,
    upsertTeam,
    refreshSessions,
    selectSessionByKey,
    setActiveWorkerKey,
    setTeamSplitEnabled
  } = useWorkspaceStore(
    useShallow((s) => ({
      newTeamOpen: s.newTeamOpen,
      newTeamPresetWorkerKey: s.newTeamPresetWorkerKey,
      closeNewTeamModal: s.closeNewTeamModal,
      settings: s.settings,
      sessions: s.sessions,
      infoCache: s.infoCache,
      storeInfo: s.storeInfo,
      upsertTeam: s.upsertTeam,
      refreshSessions: s.refreshSessions,
      selectSessionByKey: s.selectSessionByKey,
      setActiveWorkerKey: s.setActiveWorkerKey,
      setTeamSplitEnabled: s.setTeamSplitEnabled
    }))
  )

  // Default to the first remote host (e.g. H20) + DeepSeek Harness as Lead
  const defaultHost = useMemo(
    () => settings.hosts.find((h) => h !== 'local') || settings.hosts[0] || 'local',
    [settings.hosts]
  )

  const [host, setHost] = useState(defaultHost)
  const [leadAgent, setLeadAgent] = useState<string>('DeepSeek Harness')
  const [leadSel, setLeadSel] = useState<ModelSelection>(EMPTY_SEL)
  const [leadProject, setLeadProject] = useState('')
  const [title, setTitle] = useState('')
  const [workerMode, setWorkerMode] = useState<'auto' | 'manual'>('auto')
  const [allowedAgents, setAllowedAgents] = useState<string[]>(['Codex', 'DeepSeek Harness', 'Antigravity', 'Claude Code'])
  const [workerDefaults, setWorkerDefaults] = useState<Record<string, ModelSelection>>({
    Codex: EMPTY_SEL,
    'DeepSeek Harness': EMPTY_SEL,
    Antigravity: EMPTY_SEL
  })
  const [workers, setWorkers] = useState<WorkerDraft[]>([])
  const [task, setTask] = useState('')
  const [maxTurns, setMaxTurns] = useState<number | null>(30)
  const [allowSubspawn, setAllowSubspawn] = useState(true)
  const [maxDepth, setMaxDepth] = useState(2)
  const [maxNodes, setMaxNodes] = useState<number | null>(16)
  const [questionPolicy, setQuestionPolicy] = useState<'parent_first' | 'ask_human'>('parent_first')

  const [catalogs, setCatalogs] = useState<Record<string, NativeInfo | null>>({})
  const [pickingExisting, setPickingExisting] = useState(false)
  const [existingQuery, setExistingQuery] = useState('')
  const [pickingFolder, setPickingFolder] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')

  // Fetch model catalogs for DeepSeek Harness, Codex, and Antigravity on the selected host (stale-while-revalidate)
  useEffect(() => {
    if (!newTeamOpen) return
    let alive = true
    const agentsToLoad = ['DeepSeek Harness', 'Codex', 'Antigravity']
    const initial: Record<string, NativeInfo | null> = {}
    const toFetch: Array<{ agent: string; sample: Session | null }> = []
    for (const ag of agentsToLoad) {
      const matching = sessions.filter((s) => s.host === host && s.agent === ag)
      let hit: NativeInfo | null = null
      for (const s of matching) {
        const cached = infoCache[sessionKey(s)]
        if (cached && cached.models.length > 0) {
          hit = cached
          break
        }
      }
      initial[ag] = hit
      if (matching[0] || ag === 'Antigravity') toFetch.push({ agent: ag, sample: matching[0] || null })
    }
    setCatalogs(initial)
    if (toFetch.length) {
      void Promise.all(
        toFetch.map(async ({ agent, sample }) => {
          try {
            const inf = await window.onecode.getInfo({ host, agent, id: sample?.id || '' })
            if (sample) storeInfo(sessionKey(sample), inf)
            if (alive) setCatalogs((prev) => ({ ...prev, [agent]: inf }))
          } catch {}
        })
      )
    }
    return () => {
      alive = false
    }
  }, [newTeamOpen, host])

  // Initialize defaults whenever modal opens
  useEffect(() => {
    if (!newTeamOpen) return
    setError('')
    setPickingExisting(false)
    setExistingQuery('')
    setLeadSel(EMPTY_SEL)
    setWorkerDefaults({ Codex: EMPTY_SEL, 'DeepSeek Harness': EMPTY_SEL, Antigravity: EMPTY_SEL })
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
            role: '',
            host: hit.host,
            agent: hit.agent,
            project: hit.project,
            sessionId: hit.id,
            sessionTitle: shortTitle(hit),
            sel: EMPTY_SEL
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
        role: '',
        host: s.host,
        agent: s.agent,
        project: s.project,
        sessionId: s.id,
        sessionTitle: shortTitle(s),
        sel: EMPTY_SEL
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
        role: '',
        host,
        agent: 'Codex',
        project: leadProject,
        sel: EMPTY_SEL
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
      const defaultsMap: Record<string, Record<string, string>> = {}
      for (const ag of allowedAgents) {
        const opts = resolveEffectiveOptions(workerDefaults[ag] || EMPTY_SEL, catalogs[ag])
        if (opts) defaultsMap[ag] = opts
      }
      const input: TeamCreateInput = {
        title: title.trim() || undefined,
        host,
        workerMode,
        allowedAgents,
        workerModelDefaults: Object.keys(defaultsMap).length ? defaultsMap : undefined,
        lead: {
          agent: leadAgent,
          project: leadProject.trim(),
          options: resolveEffectiveOptions(leadSel, catalogs[leadAgent])
        },
        workers: workers.map((w) => ({
          alias: w.alias.trim() || w.agent,
          role: w.role.trim() || undefined,
          host: w.host,
          agent: w.agent,
          project: w.project || leadProject.trim(),
          sessionId: w.sessionId,
          options: w.kind === 'new' ? resolveEffectiveOptions(w.sel, catalogs[w.agent]) : undefined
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
        className="w-[720px] max-w-[96vw] max-h-[88vh] rounded-[15px] border flex flex-col overflow-hidden"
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
                    setLeadSel(EMPTY_SEL)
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
                  onChange={(e) => {
                    setLeadAgent(e.target.value)
                    setLeadSel(EMPTY_SEL)
                  }}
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

            {/* Lead model / effort / speed tier picker */}
            {catalogs[leadAgent] && (
              <div className="flex items-center gap-2 flex-wrap pt-0.5">
                <span className="text-[11.5px]" style={{ color: 'var(--text-3)' }}>Lead 模型：</span>
                <InlineModelPickers catalog={catalogs[leadAgent]} sel={leadSel} onChange={setLeadSel} />
              </div>
            )}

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

            {workerMode === 'auto' && (
              <div
                className="p-3 rounded-[10px] border space-y-2.5"
                style={{
                  background: 'color-mix(in srgb, var(--accent-soft) 45%, var(--subtle))',
                  borderColor: 'color-mix(in srgb, var(--accent) 30%, var(--border))'
                }}
              >
                <div className="text-[12px] leading-relaxed" style={{ color: 'var(--text-1)' }}>
                  Lead 启动后将先调研任务，再按需动态调用 <code className="font-mono text-[11px]">onecode-orch spawn</code> 创建专职 Worker；右侧分屏栏会在首个 Worker 创建时自动点亮。
                </div>
                <div className="space-y-1.5">
                  <div className="text-[11px]" style={{ color: 'var(--text-3)' }}>允许 Lead 选用的 Worker 类型与默认模型：</div>
                  {LEAD_AGENTS.map((ag) => {
                    const on = allowedAgents.includes(ag)
                    const cat = catalogs[ag] || null
                    return (
                      <div key={ag} className="flex items-center gap-2 flex-wrap">
                        <button
                          type="button"
                          onClick={() => toggleAllowed(ag)}
                          className="px-2 py-0.5 rounded-full text-[11px] font-medium border inline-flex items-center gap-1.5 shrink-0"
                          style={{
                            background: on ? 'var(--raised)' : 'transparent',
                            borderColor: on ? 'var(--accent)' : 'var(--border-strong)',
                            color: on ? 'var(--text-1)' : 'var(--text-3)'
                          }}
                        >
                          <AgentMark agent={ag} size={12} />
                          <span>{ag}</span>
                        </button>
                        {on && cat && (
                          <InlineModelPickers
                            compact
                            catalog={cat}
                            sel={workerDefaults[ag] || EMPTY_SEL}
                            onChange={(next) => setWorkerDefaults((prev) => ({ ...prev, [ag]: next }))}
                          />
                        )}
                      </div>
                    )
                  })}
                </div>
              </div>
            )}

            {/* Existing / Preset Workers list */}
            {workers.length > 0 && (
              <div className="space-y-1.5">
                {workers.map((w) => (
                  <div
                    key={w.id}
                    className="px-3 py-2 rounded-[9px] border space-y-1.5 text-[12px]"
                    style={{ background: 'var(--subtle)', borderColor: 'var(--border)' }}
                  >
                    <div className="flex items-center gap-2">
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
                            setWorkers((prev) =>
                              prev.map((x) => (x.id === w.id ? { ...x, agent: e.target.value, sel: EMPTY_SEL } : x))
                            )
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
                    <div className="pl-1 flex items-center gap-2">
                      <span className="text-[10.5px] shrink-0" style={{ color: 'var(--text-3)' }}>职责：</span>
                      <input
                        value={w.role}
                        onChange={(e) =>
                          setWorkers((prev) => prev.map((x) => (x.id === w.id ? { ...x, role: e.target.value } : x)))
                        }
                        placeholder="职责（可选，如 树形拓扑图与交互组件）"
                        className="flex-1 min-w-0 h-6 px-2 rounded-[5px] border bg-transparent text-[11px] outline-none"
                        style={{ background: 'var(--raised)', borderColor: 'var(--border)' }}
                      />
                    </div>
                    {w.kind === 'new' && catalogs[w.agent] && (
                      <div className="pl-1 flex items-center gap-2">
                        <span className="text-[10.5px]" style={{ color: 'var(--text-3)' }}>模型：</span>
                        <InlineModelPickers
                          compact
                          catalog={catalogs[w.agent]}
                          sel={w.sel}
                          onChange={(next) =>
                            setWorkers((prev) => prev.map((x) => (x.id === w.id ? { ...x, sel: next } : x)))
                          }
                        />
                      </div>
                    )}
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
              <span className="text-[11px]" style={{ color: 'var(--text-3)' }}>默认以完全权限创建各节点，自动注入 onecode-orch 工具</span>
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
                <div className="inline-flex items-center gap-1 whitespace-nowrap">
                  <span>上限</span>
                  {maxNodes != null ? (
                    <>
                      <input
                        type="number"
                        min={MIN_FINITE_TEAM_NODES}
                        max={MAX_FINITE_TEAM_NODES}
                        value={maxNodes}
                        onChange={(e) =>
                          setMaxNodes(
                            Math.max(
                              MIN_FINITE_TEAM_NODES,
                              Math.min(MAX_FINITE_TEAM_NODES, Number(e.target.value) || 16)
                            )
                          )
                        }
                        className="w-12 px-1 py-0.5 rounded-[5px] border bg-transparent text-center tabular-nums"
                        style={{ borderColor: 'var(--border-strong)' }}
                      />
                      <span>节点</span>
                    </>
                  ) : (
                    <span className="font-semibold" style={{ color: 'var(--accent)' }}>
                      无上限
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => setMaxNodes((prev) => (prev == null ? 16 : null))}
                    title={maxNodes == null ? '切换回有限节点上限' : '切换为无限节点上限'}
                    className="ml-0.5 px-1.5 py-0.5 rounded-[5px] border inline-flex items-center gap-0.5 transition-colors"
                    style={{
                      background: maxNodes == null ? 'var(--accent-soft)' : 'transparent',
                      borderColor: maxNodes == null ? 'var(--accent)' : 'var(--border-strong)',
                      color: maxNodes == null ? 'var(--accent)' : 'var(--text-2)'
                    }}
                  >
                    <InfinityIcon size={10.5} />
                    <span>{maxNodes == null ? '改有限' : '无限'}</span>
                  </button>
                </div>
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
