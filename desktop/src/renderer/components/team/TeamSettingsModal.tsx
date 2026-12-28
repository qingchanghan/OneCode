import React, { useEffect, useMemo, useState } from 'react'
import { Check, Gauge, Infinity as InfinityIcon, RotateCcw, Settings, Shield, X, Zap } from 'lucide-react'
import {
  machineLabel,
  sessionKey,
  type AgentTeam,
  type NativeInfo,
  type Session
} from '@shared/types'
import { effortLabel } from '@shared/format'
import { useWorkspaceStore } from '../../stores/workspace'
import {
  EMPTY_TEAM_MODEL_SELECTION,
  MAX_FINITE_TEAM_NODES,
  MIN_FINITE_TEAM_NODES,
  TEAM_DEPTH_OPTIONS,
  TEAM_HARNESS_AGENTS,
  TEAM_NODE_PRESETS,
  buildUpdateTeamConfigPayload,
  clampFiniteMaxNodes,
  clampTeamMaxDepth,
  formatTeamNodesBudget,
  hasExplicitModelOverride,
  modelSelectionFromOptions,
  normalizeAllowedAgents,
  resolveDisplayedModelSelection,
  toggleAllowedAgent,
  type TeamModelSelection
} from '../../lib/teamConfigLogic'
import { AccentSpinner, AgentMark } from '../AgentMark'

const FOLLOW_DEFAULT_VALUE = '__follow_default__'

function tierShortLabel(id: string): string {
  if (id === '__standard' || id === 'default') return '标准'
  if (id === 'priority' || id === 'fast') return '快速'
  if (id === 'flex') return 'Flex'
  if (id === 'ultrafast') return '超快'
  return id
}

function permissionOptionsForAgent(agent: string): Array<{ id: string; label: string }> {
  if (agent === 'DeepSeek Harness') {
    return [
      { id: '', label: '默认权限' },
      { id: 'danger-full-access', label: '完全权限' },
      { id: 'workspace-write', label: '工作区内' },
      { id: 'read-only', label: '仅可查看' },
      { id: 'auto', label: '自动审查' }
    ]
  }
  if (agent === 'Antigravity') {
    return [
      { id: '', label: '默认权限' },
      { id: 'danger-full-access', label: '完全访问' },
      { id: 'workspace-write', label: '工作区内' },
      { id: 'read-only', label: '审查模式' }
    ]
  }
  if (agent === 'Codex') {
    return [
      { id: '', label: '默认权限' },
      { id: 'danger-full-access', label: '完全访问' },
      { id: 'workspace-write', label: '工作区内' },
      { id: 'read-only', label: '仅可查看' }
    ]
  }
  return []
}

/**
 * Stale-while-revalidate model catalog loader for all 4 Harnesses on a given host.
 * Mirrors NewTeamModal's catalog fetching pattern so TeamSettingsModal and "+ Worker" stay consistent.
 */
export function useHostAgentCatalogs(
  host: string,
  enabled: boolean
): { catalogs: Record<string, NativeInfo | null>; loading: boolean } {
  const sessions = useWorkspaceStore((s) => s.sessions)
  const infoCache = useWorkspaceStore((s) => s.infoCache)
  const storeInfo = useWorkspaceStore((s) => s.storeInfo)
  const [catalogs, setCatalogs] = useState<Record<string, NativeInfo | null>>({})
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    if (!enabled || !host) return
    let alive = true
    const initial: Record<string, NativeInfo | null> = {}
    const toFetch: Array<{ agent: string; sample: Session | null }> = []

    for (const ag of TEAM_HARNESS_AGENTS) {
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
      if (matching[0] || ag === 'Antigravity') {
        toFetch.push({ agent: ag, sample: matching[0] || null })
      }
    }

    setCatalogs(initial)
    if (!toFetch.length) {
      setLoading(false)
      return () => {
        alive = false
      }
    }

    setLoading(true)
    void Promise.all(
      toFetch.map(async ({ agent, sample }) => {
        try {
          const inf = await window.onecode.getInfo({ host, agent, id: sample?.id || '' })
          if (sample) storeInfo(sessionKey(sample), inf)
          if (alive) setCatalogs((prev) => ({ ...prev, [agent]: inf }))
        } catch {}
      })
    ).finally(() => {
      if (alive) setLoading(false)
    })

    return () => {
      alive = false
    }
  }, [enabled, host])

  return { catalogs, loading }
}

export interface TeamModelPickersProps {
  agent: string
  catalog: NativeInfo | null
  sel: TeamModelSelection
  /** Show a leading "跟随默认" option in the model select to allow clearing saved overrides */
  allowFollowDefault?: boolean
  /** True when the user currently selects "跟随默认" (no explicit model/effort/tier override) */
  followingDefault?: boolean
  onChange: (next: TeamModelSelection, followingDefault: boolean) => void
  showPermission?: boolean
  compact?: boolean
  disabled?: boolean
}

export const TeamModelPickers: React.FC<TeamModelPickersProps> = ({
  agent,
  catalog,
  sel,
  allowFollowDefault = false,
  followingDefault = false,
  onChange,
  showPermission = false,
  compact = true,
  disabled = false
}) => {
  const models = catalog?.models || []
  const hasModels = models.length > 0
  const resolved = resolveDisplayedModelSelection(sel, catalog)
  const { active, effort, tiers, tier } = resolved
  const permItems = showPermission ? permissionOptionsForAgent(agent) : []
  const hCls = compact ? 'h-6 text-[11px] px-1.5' : 'h-7 text-[12px] px-2'

  // Preserve custom/saved model ID when catalog hasn't loaded or doesn't include it
  const hasUnlistedSavedModel = Boolean(
    !followingDefault && sel.model.trim() && !models.some((m) => m.model === sel.model.trim())
  )

  const currentModelValue = followingDefault
    ? FOLLOW_DEFAULT_VALUE
    : hasUnlistedSavedModel
      ? `${sel.provider || ''}\u001f${sel.model}`
      : active
        ? `${active.provider || ''}\u001f${active.model}`
        : ''

  const tierLabel = (id: string): string => {
    const detail = active?.tierDetails?.find((d) => d.id === id)
    if (detail?.name) return detail.name
    return tierShortLabel(id)
  }

  if (!hasModels && !hasUnlistedSavedModel && permItems.length === 0) {
    return (
      <span className="text-[11px]" style={{ color: 'var(--text-3)' }}>
        跟随宿主默认模型
      </span>
    )
  }

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {(hasModels || hasUnlistedSavedModel) && (
        <select
          disabled={disabled}
          value={currentModelValue}
          onChange={(e) => {
            const val = e.target.value
            if (val === FOLLOW_DEFAULT_VALUE) {
              onChange(
                {
                  provider: '',
                  model: '',
                  effort: '',
                  serviceTier: '',
                  permission: sel.permission
                },
                true
              )
              return
            }
            const [prov, mod] = val.split('\u001f')
            const m = models.find((x) => x.model === mod && (x.provider || '') === prov)
            const nextEffort =
              m && m.efforts.length > 0
                ? !followingDefault && effort && m.efforts.includes(effort)
                  ? effort
                  : m.defaultEffort && m.efforts.includes(m.defaultEffort)
                    ? m.defaultEffort
                    : m.efforts[0]
                : ''
            const nextTier =
              m && !followingDefault && tier && tier !== '__standard' && m.tiers.includes(tier)
                ? tier
                : ''
            onChange(
              {
                provider: prov,
                model: mod,
                effort: nextEffort,
                serviceTier: nextTier,
                permission: sel.permission
              },
              false
            )
          }}
          className={`${hCls} rounded-[6px] border bg-transparent font-medium outline-none max-w-[175px] disabled:opacity-50`}
          style={{
            background: 'var(--raised)',
            borderColor: !followingDefault && allowFollowDefault ? 'var(--accent)' : 'var(--border-strong)',
            color: followingDefault ? 'var(--text-2)' : 'var(--text-1)'
          }}
        >
          {allowFollowDefault && <option value={FOLLOW_DEFAULT_VALUE}>跟随默认</option>}
          {hasUnlistedSavedModel && (
            <option value={`${sel.provider || ''}\u001f${sel.model}`}>{sel.model}（已保存）</option>
          )}
          {models.map((m) => (
            <option key={`${m.provider || ''}/${m.model}`} value={`${m.provider || ''}\u001f${m.model}`}>
              {m.label}
            </option>
          ))}
        </select>
      )}

      {!followingDefault && active && active.efforts.length > 0 && (
        <span
          className={`${hCls} rounded-[6px] border inline-flex items-center gap-1`}
          style={{ background: 'var(--raised)', borderColor: 'var(--border-strong)' }}
        >
          <Gauge size={10.5} style={{ color: 'var(--text-3)' }} />
          <select
            disabled={disabled}
            value={effort}
            onChange={(e) =>
              onChange(
                {
                  ...sel,
                  provider: active.provider || sel.provider,
                  model: active.model,
                  effort: e.target.value
                },
                false
              )
            }
            className="bg-transparent font-medium outline-none disabled:opacity-50"
          >
            {active.efforts.map((ef) => (
              <option key={ef} value={ef}>
                {effortLabel(ef)}
              </option>
            ))}
          </select>
        </span>
      )}

      {!followingDefault && tiers.length > 0 && (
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
            disabled={disabled}
            value={tier}
            onChange={(e) =>
              onChange(
                {
                  ...sel,
                  provider: active?.provider || sel.provider,
                  model: active?.model || sel.model,
                  effort: effort || sel.effort,
                  serviceTier: e.target.value
                },
                false
              )
            }
            className="bg-transparent font-medium outline-none disabled:opacity-50"
          >
            {['__standard', ...tiers].map((t) => (
              <option key={t} value={t}>
                {tierLabel(t)}
              </option>
            ))}
          </select>
        </span>
      )}

      {permItems.length > 0 && (
        <span
          className={`${hCls} rounded-[6px] border inline-flex items-center gap-1`}
          style={{
            background: sel.permission ? 'var(--raised)' : 'var(--subtle)',
            borderColor: sel.permission ? 'var(--border-strong)' : 'var(--border)',
            color: sel.permission ? 'var(--text-1)' : 'var(--text-2)'
          }}
          title="新建 Worker 的默认权限策略"
        >
          <Shield size={10} style={{ color: 'var(--text-3)' }} />
          <select
            disabled={disabled}
            value={sel.permission}
            onChange={(e) => onChange({ ...sel, permission: e.target.value }, followingDefault)}
            className="bg-transparent font-medium outline-none disabled:opacity-50"
          >
            {permItems.map((p) => (
              <option key={p.id || 'default'} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
        </span>
      )}
    </div>
  )
}

export interface TeamSettingsModalProps {
  team: AgentTeam
  open: boolean
  onClose: () => void
  onSaved?: (next: AgentTeam) => void
}

export const TeamSettingsModal: React.FC<TeamSettingsModalProps> = ({ team, open, onClose, onSaved }) => {
  const upsertTeam = useWorkspaceStore((s) => s.upsertTeam)
  const { catalogs, loading: loadingCatalogs } = useHostAgentCatalogs(team.host, open)

  const minFiniteNodes = Math.max(MIN_FINITE_TEAM_NODES, team.nodes.length)
  const [allowedAgents, setAllowedAgents] = useState<string[]>(() => normalizeAllowedAgents(team.allowedAgents))
  const [modelSelections, setModelSelections] = useState<Record<string, TeamModelSelection>>({})
  const [followingDefaults, setFollowingDefaults] = useState<Record<string, boolean>>({})
  const [unlimitedNodes, setUnlimitedNodes] = useState<boolean>(team.maxNodes == null)
  const [finiteMaxNodesInput, setFiniteMaxNodesInput] = useState<string>(
    String(clampFiniteMaxNodes(team.maxNodes ?? Math.max(16, team.nodes.length), team.nodes.length))
  )
  const [maxDepth, setMaxDepth] = useState<number>(clampTeamMaxDepth(team.maxDepth))
  const [lastAgentHint, setLastAgentHint] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  // Reset form state only when modal opens or switches to a different team (never clobber edits on background poll)
  useEffect(() => {
    if (!open) return
    setAllowedAgents(normalizeAllowedAgents(team.allowedAgents))
    const initSel: Record<string, TeamModelSelection> = {}
    const initFollow: Record<string, boolean> = {}
    for (const ag of TEAM_HARNESS_AGENTS) {
      const saved = team.workerModelDefaults?.[ag]
      initSel[ag] = modelSelectionFromOptions(saved)
      initFollow[ag] = !hasExplicitModelOverride(saved)
    }
    setModelSelections(initSel)
    setFollowingDefaults(initFollow)
    setUnlimitedNodes(team.maxNodes == null)
    setFiniteMaxNodesInput(
      String(clampFiniteMaxNodes(team.maxNodes ?? Math.max(16, team.nodes.length), team.nodes.length))
    )
    setMaxDepth(clampTeamMaxDepth(team.maxDepth))
    setLastAgentHint(false)
    setError('')
  }, [open, team.id])

  // Close on Escape when not saving
  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !saving) onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, saving, onClose])

  const parsedFiniteNodes = useMemo(() => {
    const num = Number(finiteMaxNodesInput)
    return clampFiniteMaxNodes(Number.isFinite(num) && finiteMaxNodesInput.trim() !== '' ? num : NaN, team.nodes.length)
  }, [finiteMaxNodesInput, team.nodes.length])

  if (!open) return null

  const handleToggleAgent = (ag: string): void => {
    const res = toggleAllowedAgent(allowedAgents, ag)
    setAllowedAgents(res.next)
    setLastAgentHint(res.blockedLast)
  }

  const handleSave = async (): Promise<void> => {
    if (saving) return
    if (!window.onecode.updateTeamConfig) {
      setError('当前客户端桥接层暂不支持团队配置热修改，请先升级 OneCode')
      return
    }
    setSaving(true)
    setError('')
    try {
      const payload = buildUpdateTeamConfigPayload({
        host: team.host,
        teamId: team.id,
        currentNodeCount: team.nodes.length,
        existingDefaults: team.workerModelDefaults,
        allowedAgents,
        modelSelections,
        followingDefaults,
        catalogs,
        unlimitedNodes,
        finiteMaxNodes: parsedFiniteNodes,
        maxDepth
      })
      const next = await window.onecode.updateTeamConfig(payload)
      upsertTeam(next)
      onSaved?.(next)
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 bg-black/55 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4"
      onClick={() => {
        if (!saving) onClose()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="团队设置"
        className="w-[640px] max-w-[96vw] max-h-[88dvh] rounded-[14px] border flex flex-col overflow-hidden"
        style={{
          background: 'var(--raised)',
          borderColor: 'var(--border-strong)',
          boxShadow: 'var(--shadow-float)'
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div
          className="px-4 sm:px-5 py-3 border-b flex items-center justify-between gap-2 shrink-0"
          style={{ borderColor: 'var(--border)' }}
        >
          <div className="flex items-center gap-2 min-w-0">
            <span
              className="w-7 h-7 rounded-[8px] flex items-center justify-center shrink-0"
              style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
            >
              <Settings size={14} />
            </span>
            <div className="min-w-0">
              <div className="text-[13.5px] font-semibold leading-tight">团队设置</div>
              <div className="text-[11px] truncate" style={{ color: 'var(--text-3)' }}>
                {team.title} · {machineLabel(team.host)}
              </div>
            </div>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            aria-label="关闭团队设置"
            className="w-7 h-7 rounded-[7px] flex items-center justify-center hover:bg-[var(--hover)] disabled:opacity-40 shrink-0"
            style={{ color: 'var(--text-3)' }}
          >
            <X size={15} />
          </button>
        </div>

        {/* Body */}
        <div className="p-4 sm:p-5 overflow-y-auto space-y-4 text-[12px]">
          {/* Section 1: Allowed Harnesses & Default Model/Effort/Tier/Permission */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="font-semibold text-[12.5px]">1. 可用 Harness 与默认模型 / 档位</span>
              <div className="flex items-center gap-2">
                {loadingCatalogs && (
                  <span className="inline-flex items-center gap-1 text-[11px]" style={{ color: 'var(--text-3)' }}>
                    <AccentSpinner size={10} stroke={1.6} />
                    <span>同步模型目录…</span>
                  </span>
                )}
                <span className="text-[11px]" style={{ color: 'var(--text-3)' }}>
                  已启用 {allowedAgents.length}/{TEAM_HARNESS_AGENTS.length}
                </span>
              </div>
            </div>
            <div className="text-[11px] leading-relaxed" style={{ color: 'var(--text-3)' }}>
              Lead 与 Worker 仅可自主派生已勾选的 Harness；修改后立即对后续新派生节点生效。
            </div>

            {lastAgentHint && (
              <div
                className="px-2.5 py-1.5 rounded-[7px] text-[11px]"
                style={{ background: 'rgba(233,163,76,0.14)', color: 'var(--warn)' }}
              >
                团队至少需要保留 1 个可用 Harness，无法取消最后一个。
              </div>
            )}

            <div className="space-y-2">
              {TEAM_HARNESS_AGENTS.map((ag) => {
                const enabled = allowedAgents.includes(ag)
                const isOnlyEnabled = enabled && allowedAgents.length === 1
                const sel = modelSelections[ag] || EMPTY_TEAM_MODEL_SELECTION
                const following = followingDefaults[ag] ?? true
                const hasAnyOverride = !following || Boolean(sel.permission)

                return (
                  <div
                    key={ag}
                    className="rounded-[10px] border p-2.5 space-y-2 transition-colors"
                    style={{
                      background: enabled
                        ? 'color-mix(in srgb, var(--accent-soft) 32%, var(--subtle))'
                        : 'var(--subtle)',
                      borderColor: enabled
                        ? 'color-mix(in srgb, var(--accent) 42%, var(--border))'
                        : 'var(--border)'
                    }}
                  >
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <button
                        type="button"
                        disabled={saving || isOnlyEnabled}
                        onClick={() => handleToggleAgent(ag)}
                        title={isOnlyEnabled ? '至少保留 1 个可用 Harness' : enabled ? `禁用 ${ag}` : `启用 ${ag}`}
                        className="inline-flex items-center gap-2 text-left disabled:cursor-not-allowed"
                      >
                        <span
                          className="w-4 h-4 rounded-[4px] border flex items-center justify-center shrink-0 transition-colors"
                          style={{
                            background: enabled ? 'var(--accent)' : 'var(--raised)',
                            borderColor: enabled ? 'var(--accent)' : 'var(--border-strong)',
                            color: 'var(--accent-fg)',
                            opacity: isOnlyEnabled ? 0.7 : 1
                          }}
                        >
                          {enabled && <Check size={11} strokeWidth={2.8} />}
                        </span>
                        <AgentMark agent={ag} size={14} />
                        <span
                          className="font-semibold text-[12px]"
                          style={{ color: enabled ? 'var(--text-1)' : 'var(--text-3)' }}
                        >
                          {ag}
                        </span>
                      </button>

                      <div className="flex items-center gap-2">
                        {enabled && hasAnyOverride && (
                          <button
                            type="button"
                            disabled={saving}
                            onClick={() => {
                              setModelSelections((prev) => ({
                                ...prev,
                                [ag]: { ...EMPTY_TEAM_MODEL_SELECTION }
                              }))
                              setFollowingDefaults((prev) => ({ ...prev, [ag]: true }))
                            }}
                            title="清空该 Harness 的自定义默认设置，恢复跟随宿主默认"
                            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[5px] text-[10.5px] hover:bg-[var(--hover)]"
                            style={{ color: 'var(--text-3)' }}
                          >
                            <RotateCcw size={10} />
                            <span>跟随默认</span>
                          </button>
                        )}
                        <span
                          className="px-1.5 py-0.5 rounded-full text-[10px] font-medium"
                          style={
                            enabled
                              ? { background: 'var(--accent-soft)', color: 'var(--accent)' }
                              : { background: 'var(--raised)', color: 'var(--text-3)' }
                          }
                        >
                          {isOnlyEnabled ? '已启用 · 必留' : enabled ? '已启用' : '未启用'}
                        </span>
                      </div>
                    </div>

                    {enabled && (
                      <div className="pl-6">
                        <TeamModelPickers
                          agent={ag}
                          catalog={catalogs[ag] || null}
                          sel={sel}
                          allowFollowDefault
                          followingDefault={following}
                          showPermission
                          compact
                          disabled={saving}
                          onChange={(nextSel, nextFollow) => {
                            setModelSelections((prev) => ({ ...prev, [ag]: nextSel }))
                            setFollowingDefaults((prev) => ({ ...prev, [ag]: nextFollow }))
                          }}
                        />
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </div>

          {/* Section 2: Max Nodes & Max Depth */}
          <div className="space-y-3 pt-3 border-t" style={{ borderColor: 'var(--border)' }}>
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="font-semibold text-[12.5px]">2. 节点数量上限与最大层级深度</span>
              <span
                className="px-2 py-0.5 rounded-full text-[11px] tabular-nums font-medium"
                style={{ background: 'var(--subtle)', color: 'var(--text-2)' }}
              >
                当前 {team.nodes.length} 个节点 · 配置后{' '}
                {formatTeamNodesBudget(team.nodes.length, unlimitedNodes ? null : parsedFiniteNodes)}
              </span>
            </div>

            <div
              className="p-3 rounded-[10px] border space-y-2.5"
              style={{ background: 'var(--subtle)', borderColor: 'var(--border)' }}
            >
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="font-medium" style={{ color: 'var(--text-1)' }}>
                  Worker 节点总数上限（含 Lead）
                </span>
                <div className="inline-flex p-0.5 rounded-[7px]" style={{ background: 'var(--raised)' }}>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => setUnlimitedNodes(true)}
                    className="px-2.5 py-1 rounded-[5px] text-[11px] font-medium inline-flex items-center gap-1 whitespace-nowrap transition-colors"
                    style={{
                      background: unlimitedNodes ? 'var(--accent)' : 'transparent',
                      color: unlimitedNodes ? 'var(--accent-fg)' : 'var(--text-2)'
                    }}
                  >
                    <InfinityIcon size={12} />
                    <span>无上限（∞）</span>
                  </button>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => {
                      setUnlimitedNodes(false)
                      setFiniteMaxNodesInput(String(parsedFiniteNodes))
                    }}
                    className="px-2.5 py-1 rounded-[5px] text-[11px] font-medium whitespace-nowrap transition-colors"
                    style={{
                      background: !unlimitedNodes ? 'var(--accent)' : 'transparent',
                      color: !unlimitedNodes ? 'var(--accent-fg)' : 'var(--text-2)'
                    }}
                  >
                    有限上限
                  </button>
                </div>
              </div>

              {unlimitedNodes ? (
                <div className="text-[11px]" style={{ color: 'var(--text-3)' }}>
                  不限制协作树节点总数，Lead 与 Worker 可按需持续派生节点（随时可切回有限上限）。
                </div>
              ) : (
                <div className="space-y-2">
                  <div className="flex items-center gap-2 flex-wrap">
                    <label className="inline-flex items-center gap-1.5">
                      <span style={{ color: 'var(--text-2)' }}>上限</span>
                      <input
                        type="number"
                        inputMode="numeric"
                        disabled={saving}
                        min={minFiniteNodes}
                        max={MAX_FINITE_TEAM_NODES}
                        value={finiteMaxNodesInput}
                        onChange={(e) => setFiniteMaxNodesInput(e.target.value)}
                        onBlur={() => setFiniteMaxNodesInput(String(parsedFiniteNodes))}
                        className="w-20 h-7 px-2 rounded-[6px] border bg-transparent text-center font-medium tabular-nums outline-none"
                        style={{ background: 'var(--raised)', borderColor: 'var(--border-strong)' }}
                      />
                      <span style={{ color: 'var(--text-2)' }}>个节点</span>
                    </label>
                    <span className="text-[11px]" style={{ color: 'var(--text-3)' }}>
                      范围 {minFiniteNodes} – {MAX_FINITE_TEAM_NODES}
                    </span>
                  </div>

                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-[11px]" style={{ color: 'var(--text-3)' }}>
                      快捷档位：
                    </span>
                    {TEAM_NODE_PRESETS.map((preset) => {
                      const tooSmall = preset < minFiniteNodes
                      const activePreset = parsedFiniteNodes === preset
                      return (
                        <button
                          key={preset}
                          type="button"
                          disabled={saving || tooSmall}
                          title={tooSmall ? `低于当前节点数（${team.nodes.length}）` : `设为 ${preset} 个节点`}
                          onClick={() => setFiniteMaxNodesInput(String(preset))}
                          className="h-6 px-2 rounded-[6px] border text-[11px] font-medium tabular-nums whitespace-nowrap disabled:opacity-35 transition-colors"
                          style={{
                            background: activePreset ? 'var(--accent)' : 'var(--raised)',
                            borderColor: activePreset ? 'var(--accent)' : 'var(--border-strong)',
                            color: activePreset ? 'var(--accent-fg)' : 'var(--text-1)'
                          }}
                        >
                          {preset}
                        </button>
                      )
                    })}
                  </div>
                </div>
              )}

              <div className="pt-2 border-t flex items-center justify-between gap-2 flex-wrap" style={{ borderColor: 'var(--border)' }}>
                <div>
                  <div className="font-medium" style={{ color: 'var(--text-1)' }}>
                    最大派生深度（maxDepth）
                  </div>
                  <div className="text-[10.5px]" style={{ color: 'var(--text-3)' }}>
                    1 层仅允许 Lead 派发 Worker；2–3 层允许 Worker 递归派生 Sub-agent
                  </div>
                </div>
                <div className="inline-flex items-center gap-1">
                  {TEAM_DEPTH_OPTIONS.map((d) => {
                    const active = maxDepth === d
                    return (
                      <button
                        key={d}
                        type="button"
                        disabled={saving}
                        onClick={() => setMaxDepth(d)}
                        className="h-6 px-2.5 rounded-[6px] border text-[11px] font-medium whitespace-nowrap transition-colors"
                        style={{
                          background: active ? 'var(--accent)' : 'var(--raised)',
                          borderColor: active ? 'var(--accent)' : 'var(--border-strong)',
                          color: active ? 'var(--accent-fg)' : 'var(--text-2)'
                        }}
                      >
                        {d} 层
                      </button>
                    )
                  })}
                </div>
              </div>
            </div>
          </div>

          {error && (
            <div
              role="alert"
              className="px-3 py-2 rounded-[8px] text-[12px]"
              style={{ background: 'var(--error-soft)', color: 'var(--error)' }}
            >
              {error}
            </div>
          )}
        </div>

        {/* Footer */}
        <div
          className="px-4 sm:px-5 py-3 border-t flex items-center justify-end gap-2 shrink-0"
          style={{ borderColor: 'var(--border)', background: 'var(--shelf)' }}
        >
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            className="h-8 px-3 rounded-[7px] border text-[12px] font-medium hover:bg-[var(--hover)] disabled:opacity-40"
            style={{ borderColor: 'var(--border-strong)', color: 'var(--text-2)' }}
          >
            取消
          </button>
          <button
            type="button"
            disabled={saving}
            aria-busy={saving}
            onClick={() => void handleSave()}
            className="h-8 px-4 rounded-[7px] text-[12px] font-semibold inline-flex items-center gap-1.5 disabled:opacity-50"
            style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
          >
            {saving && <AccentSpinner size={11} stroke={1.8} />}
            <span>{saving ? '保存中…' : '保存设置'}</span>
          </button>
        </div>
      </div>
    </div>
  )
}
