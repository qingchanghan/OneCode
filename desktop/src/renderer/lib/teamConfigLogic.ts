import type { AgentTeam, ModelChoice, NativeInfo, TeamUpdateConfigInput } from '../../shared/types'

export const TEAM_HARNESS_AGENTS = [
  'Antigravity',
  'Codex',
  'DeepSeek Harness',
  'Claude Code'
] as const

export type TeamHarnessAgent = (typeof TEAM_HARNESS_AGENTS)[number]

export const MIN_FINITE_TEAM_NODES = 2
export const MAX_FINITE_TEAM_NODES = 256
export const TEAM_NODE_PRESETS = [16, 32, 64, 128, 256] as const
export const TEAM_DEPTH_OPTIONS = [1, 2, 3] as const

export interface TeamModelSelection {
  provider: string
  model: string
  effort: string
  serviceTier: string
  permission: string
}

export const EMPTY_TEAM_MODEL_SELECTION: TeamModelSelection = {
  provider: '',
  model: '',
  effort: '',
  serviceTier: '',
  permission: ''
}

export interface ResolvedTeamModelDisplay {
  active: ModelChoice | null
  provider: string
  model: string
  effort: string
  tiers: string[]
  tier: string
  permission: string
}

/** Formats node usage as "count / max" or "count / ∞" when unlimited (never renders "null"). */
export function formatTeamNodesBudget(
  nodeCount: number,
  maxNodes: number | null | undefined
): string {
  const safeCount = Number.isFinite(nodeCount) && nodeCount >= 0 ? Math.floor(nodeCount) : 0
  return maxNodes != null ? `${safeCount} / ${maxNodes}` : `${safeCount} / ∞`
}

/**
 * Clamps a finite maxNodes value into [Math.max(2, currentNodeCount), 256],
 * matching backend orch.py `update_config` guardrails.
 */
export function clampFiniteMaxNodes(requested: number, currentNodeCount: number): number {
  const safeNodes = Number.isFinite(currentNodeCount) && currentNodeCount >= 0 ? Math.floor(currentNodeCount) : 0
  const minAllowed = Math.max(MIN_FINITE_TEAM_NODES, safeNodes)
  const fallback = Math.max(minAllowed, 16)
  const raw = Number.isFinite(requested) ? Math.floor(requested) : fallback
  return Math.max(minAllowed, Math.min(MAX_FINITE_TEAM_NODES, raw))
}

/** Clamps maxDepth into [1, 3]. */
export function clampTeamMaxDepth(requested: number): number {
  if (!Number.isFinite(requested)) return 2
  return Math.max(1, Math.min(3, Math.floor(requested)))
}

/** True when a team has a finite maxNodes below 256 and can use quick "+ 扩容". */
export function canExtendTeamNodes(team: Pick<AgentTeam, 'maxNodes'> | null | undefined): boolean {
  return Boolean(team && team.maxNodes != null && team.maxNodes < MAX_FINITE_TEAM_NODES)
}

/** True when a team has a finite maxNodes and has reached or exceeded capacity. */
export function isTeamNodesFull(team: Pick<AgentTeam, 'maxNodes' | 'nodes'> | null | undefined): boolean {
  return Boolean(team && team.maxNodes != null && team.nodes.length >= team.maxNodes)
}

/** Deduplicates & validates allowedAgents against TEAM_HARNESS_AGENTS, falling back to all 4 when empty. */
export function normalizeAllowedAgents(raw: readonly string[] | null | undefined): string[] {
  const supported = new Set<string>(TEAM_HARNESS_AGENTS)
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw || []) {
    if (typeof item !== 'string') continue
    const clean = item.trim()
    if (!clean || !supported.has(clean) || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
  }
  return out.length > 0 ? out : [...TEAM_HARNESS_AGENTS]
}

/**
 * Toggles an agent in allowedAgents while guaranteeing at least 1 Harness remains selected.
 * Returns `blockedLast: true` when attempting to uncheck the sole remaining Harness.
 */
export function toggleAllowedAgent(
  current: readonly string[],
  agent: string
): { next: string[]; blockedLast: boolean } {
  const normalized = normalizeAllowedAgents(current)
  const supported = new Set<string>(TEAM_HARNESS_AGENTS)
  const target = agent.trim()
  if (!supported.has(target)) {
    return { next: normalized, blockedLast: false }
  }
  if (normalized.includes(target)) {
    if (normalized.length <= 1) {
      return { next: normalized, blockedLast: true }
    }
    return { next: normalized.filter((a) => a !== target), blockedLast: false }
  }
  return { next: [...normalized, target], blockedLast: false }
}

/**
 * Orders all 4 Harness choices for "+ Worker": enabled team Harnesses first (preserving their order),
 * followed by remaining Harnesses marked `enabled: false`.
 */
export function orderWorkerAgentChoices(
  allowedAgents: readonly string[] | null | undefined
): Array<{ agent: string; enabled: boolean }> {
  const enabledList = normalizeAllowedAgents(allowedAgents)
  const enabledSet = new Set(enabledList)
  const rest = TEAM_HARNESS_AGENTS.filter((ag) => !enabledSet.has(ag))
  return [
    ...enabledList.map((agent) => ({ agent, enabled: true })),
    ...rest.map((agent) => ({ agent, enabled: false }))
  ]
}

/** Converts persisted workerModelDefaults[agent] record into a UI TeamModelSelection. */
export function modelSelectionFromOptions(opts: Record<string, string> | null | undefined): TeamModelSelection {
  if (!opts || typeof opts !== 'object') return { ...EMPTY_TEAM_MODEL_SELECTION }
  return {
    provider: typeof opts.provider === 'string' ? opts.provider.trim() : '',
    model: typeof opts.model === 'string' ? opts.model.trim() : '',
    effort: typeof opts.effort === 'string' ? opts.effort.trim() : '',
    serviceTier: typeof opts.serviceTier === 'string' ? opts.serviceTier.trim() : '',
    permission: typeof opts.permission === 'string' ? opts.permission.trim() : ''
  }
}

/** Returns true when a persisted options object contains any explicit model/effort/tier setting. */
export function hasExplicitModelOverride(opts: Record<string, string> | null | undefined): boolean {
  if (!opts || typeof opts !== 'object') return false
  return Boolean(
    (typeof opts.model === 'string' && opts.model.trim()) ||
      (typeof opts.effort === 'string' && opts.effort.trim()) ||
      (typeof opts.serviceTier === 'string' && opts.serviceTier.trim())
  )
}

/** Sanitizes a single Harness options map (trims keys/values, strips empty values). */
export function sanitizeWorkerModelOptions(
  opts: Record<string, string> | null | undefined
): Record<string, string> {
  if (!opts || typeof opts !== 'object') return {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(opts)) {
    const key = k.trim()
    const val = typeof v === 'string' ? v.trim() : ''
    if (key && val) out[key] = val
  }
  return out
}

/**
 * Resolves displayed model / provider / effort / serviceTier / permission values against a host catalog.
 * Shared WYSIWYG logic across NewTeamModal, TeamSettingsModal, and "+ Worker".
 */
export function resolveDisplayedModelSelection(
  sel: TeamModelSelection,
  catalog: NativeInfo | null | undefined
): ResolvedTeamModelDisplay {
  const permission = sel.permission.trim()
  if (!catalog || catalog.models.length === 0) {
    return {
      active: null,
      provider: sel.provider.trim(),
      model: sel.model.trim(),
      effort: sel.effort.trim(),
      tiers: [],
      tier: sel.serviceTier.trim() || '__standard',
      permission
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

  return { active, provider, model, effort, tiers, tier, permission }
}

/**
 * Resolves concrete WYSIWYG options for spawning/creating a node or saving explicit model config.
 */
export function resolveExplicitModelOptions(
  sel: TeamModelSelection,
  catalog: NativeInfo | null | undefined
): Record<string, string> | undefined {
  const resolved = resolveDisplayedModelSelection(sel, catalog)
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
  if (resolved.permission) {
    out.permission = resolved.permission
  }
  return Object.keys(out).length ? out : undefined
}

/**
 * Resolves a single Harness's entry for `TeamUpdateConfigInput.workerModelDefaults`.
 * When `followingDefault` is true, omits model/effort/tier so selecting "跟随默认" emits `{}` (or permission-only if set),
 * instructing the backend to clear previously stored model defaults.
 */
export function resolveConfigModelOptions(
  sel: TeamModelSelection,
  catalog: NativeInfo | null | undefined,
  followingDefault: boolean
): Record<string, string> {
  if (followingDefault) {
    const perm = sel.permission.trim()
    return perm ? { permission: perm } : {}
  }
  // If user saved a custom model that isn't in the current catalog (or catalog hasn't loaded), preserve raw selection cleanly.
  if (sel.model.trim() && (!catalog || !catalog.models.some((m) => m.model === sel.model.trim()))) {
    const out: Record<string, string> = { model: sel.model.trim() }
    if (sel.provider.trim()) out.provider = sel.provider.trim()
    if (sel.effort.trim()) out.effort = sel.effort.trim()
    if (sel.serviceTier.trim() && sel.serviceTier.trim() !== '__standard') {
      out.serviceTier = sel.serviceTier.trim()
    }
    if (sel.permission.trim()) out.permission = sel.permission.trim()
    return out
  }
  return resolveExplicitModelOptions(sel, catalog) || {}
}

export interface BuildTeamConfigUpdateParams {
  host: string
  teamId: string
  currentNodeCount: number
  existingDefaults?: Record<string, Record<string, string>> | null
  allowedAgents: readonly string[]
  modelSelections: Readonly<Record<string, TeamModelSelection>>
  followingDefaults: Readonly<Record<string, boolean>>
  catalogs: Readonly<Record<string, NativeInfo | null | undefined>>
  unlimitedNodes: boolean
  finiteMaxNodes: number
  maxDepth: number
}

/**
 * Builds a clean `TeamUpdateConfigInput` payload for `window.onecode.updateTeamConfig`.
 * Explicitly sends `{}` for any Harness whose saved default was cleared back to "跟随默认".
 */
export function buildUpdateTeamConfigPayload(params: BuildTeamConfigUpdateParams): TeamUpdateConfigInput {
  const allowedAgents = normalizeAllowedAgents(params.allowedAgents)
  const allowedSet = new Set(allowedAgents)
  const workerModelDefaults: Record<string, Record<string, string>> = {}

  for (const ag of TEAM_HARNESS_AGENTS) {
    const hadSaved = Boolean(
      params.existingDefaults &&
        params.existingDefaults[ag] &&
        Object.keys(sanitizeWorkerModelOptions(params.existingDefaults[ag])).length > 0
    )
    if (!allowedSet.has(ag)) {
      // Preserve previously saved defaults for unchecked agents (don't unexpectedly wipe unless user edited them)
      continue
    }
    const sel = params.modelSelections[ag] || EMPTY_TEAM_MODEL_SELECTION
    const follow = params.followingDefaults[ag] ?? !hasExplicitModelOverride(params.existingDefaults?.[ag])
    const resolved = resolveConfigModelOptions(sel, params.catalogs[ag], follow)
    if (Object.keys(resolved).length > 0) {
      workerModelDefaults[ag] = resolved
    } else if (hadSaved) {
      // Explicit `{}` signals backend _sanitize_worker_model_defaults to clear saved override
      workerModelDefaults[ag] = {}
    }
  }

  return {
    host: params.host,
    teamId: params.teamId,
    allowedAgents,
    workerModelDefaults,
    ...(params.unlimitedNodes
      ? { unlimitedNodes: true, maxNodes: null }
      : { unlimitedNodes: false, maxNodes: clampFiniteMaxNodes(params.finiteMaxNodes, params.currentNodeCount) }),
    maxDepth: clampTeamMaxDepth(params.maxDepth)
  }
}

/**
 * Builds the `updateTeamConfig` payload needed when "+ Worker" chooses a Harness not yet in `team.allowedAgents`
 * and the user keeps "同时将该 Harness 加入团队允许列表" checked. Returns null when no config sync is required.
 */
export function buildAddWorkerAllowSyncPayload(
  team: Pick<AgentTeam, 'host' | 'id' | 'allowedAgents'>,
  chosenAgent: string,
  chosenOptions: Record<string, string> | null | undefined,
  syncToTeam: boolean
): TeamUpdateConfigInput | null {
  if (!syncToTeam) return null
  const agent = chosenAgent.trim()
  const supported = new Set<string>(TEAM_HARNESS_AGENTS)
  if (!supported.has(agent)) return null
  const currentAllowed = normalizeAllowedAgents(team.allowedAgents)
  if (currentAllowed.includes(agent)) return null

  const cleanedOpts = sanitizeWorkerModelOptions(chosenOptions)
  const payload: TeamUpdateConfigInput = {
    host: team.host,
    teamId: team.id,
    allowedAgents: [...currentAllowed, agent]
  }
  if (Object.keys(cleanedOpts).length > 0) {
    payload.workerModelDefaults = { [agent]: cleanedOpts }
  }
  return payload
}
