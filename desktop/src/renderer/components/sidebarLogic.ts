import type { AgentTeam, Session } from '@shared/types'

export const MAX_TEAM_LAST_VISITED_ENTRIES = 200

/** Stable unique key for an Agent Team across multiple hosts. */
export function makeTeamVisitKey(team: Pick<AgentTeam, 'host' | 'id'>): string {
  return `${team.host}\u001f${team.id}`
}

/** Expand/collapse key for a Team's Lead row in the sidebar. */
export function makeTeamExpandKey(team: Pick<AgentTeam, 'host' | 'id'>): string {
  return `team:${team.host}\u001f${team.id}`
}

/** Expand/collapse key for a nested Worker branch (depth >= 1 with sub-agents) in the sidebar. */
export function makeTeamNodeExpandKey(team: Pick<AgentTeam, 'host' | 'id'>, sessionKey: string): string {
  return `teamnode:${team.host}\u001f${team.id}:${sessionKey}`
}

/**
 * Always returns an empty Set on cold start so every Agent Team's Worker list
 * starts collapsed by default across desktop, iOS, and PWA.
 */
export function createInitialExpandedTeams(): Set<string> {
  return new Set<string>()
}

/** Pure toggle helper for expanding/collapsing a single Team or nested Worker branch. */
export function toggleTeamExpanded(prev: ReadonlySet<string>, expandKey: string): Set<string> {
  const next = new Set(prev)
  if (next.has(expandKey)) next.delete(expandKey)
  else next.add(expandKey)
  return next
}

/**
 * Sanitizes persisted `teamLastVisitedAt` map from settings JSON, dropping invalid
 * keys or non-positive timestamps and capping to the most recent entries.
 */
export function normalizeTeamLastVisitedAt(
  raw: unknown,
  maxEntries = MAX_TEAM_LAST_VISITED_ENTRIES
): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const entries: Array<[string, number]> = []
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof k === 'string' && k.length > 0 && typeof v === 'number' && Number.isFinite(v) && v > 0) {
      entries.push([k, v])
    }
  }
  if (entries.length > maxEntries) {
    entries.sort((a, b) => b[1] - a[1])
    entries.length = maxEntries
  }
  const out: Record<string, number> = {}
  for (const [k, v] of entries) out[k] = v
  return out
}

/**
 * Records a visit timestamp for a Team and trims oldest entries beyond `maxEntries`
 * so persisted settings stay bounded.
 */
export function recordTeamVisitInMap(
  prev: Readonly<Record<string, number>> | undefined,
  team: Pick<AgentTeam, 'host' | 'id'>,
  nowMs: number,
  maxEntries = MAX_TEAM_LAST_VISITED_ENTRIES
): Record<string, number> {
  const key = makeTeamVisitKey(team)
  const merged: Record<string, number> = { ...(prev || {}), [key]: nowMs }
  return normalizeTeamLastVisitedAt(merged, maxEntries)
}

function normalizeEpochMs(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 0
  return raw < 1e12 ? raw * 1000 : raw
}

/**
 * Computes fallback activity timestamp for historical Teams that have never been visited yet:
 * max across team.updatedAt, team.createdAt, member session updated timestamps, node.addedAt, and dispatch times.
 */
export function getTeamFallbackActivityMs(
  team: AgentTeam,
  sessionByKey?: ReadonlyMap<string, Pick<Session, 'updated'>>
): number {
  let latest = Math.max(normalizeEpochMs(team.updatedAt), normalizeEpochMs(team.createdAt))
  for (const node of team.nodes || []) {
    const nodeAdded = normalizeEpochMs(node.addedAt)
    if (nodeAdded > latest) latest = nodeAdded
    const sess = sessionByKey?.get(node.sessionKey)
    const sessUpdated = normalizeEpochMs(sess?.updated)
    if (sessUpdated > latest) latest = sessUpdated
  }
  for (const d of team.dispatches || []) {
    const fin = normalizeEpochMs(d.finishedAt)
    const start = normalizeEpochMs(d.startedAt)
    if (fin > latest) latest = fin
    if (start > latest) latest = start
  }
  return latest
}

/**
 * Finds the Agent Team that owns a given sessionKey (either Lead rootKey or any Worker/Sub-agent node).
 */
export function findTeamContainingSession(teams: readonly AgentTeam[], key: string | null): AgentTeam | null {
  if (!key) return null
  for (const team of teams) {
    if (team.rootKey === key) return team
    if (team.nodes?.some((n) => n.sessionKey === key)) return team
  }
  return null
}

/**
 * Sorts Agent Teams for the sidebar:
 * 1. Pinned teams (whose Lead `rootKey` is in `pinSet`) come before non-pinned teams;
 * 2. Within each group, visited teams (present in `teamLastVisitedAt`) come before never-visited teams,
 *    ordered by `teamLastVisitedAt` descending (strict LRU, immune to background update jitter);
 * 3. Never-visited historical teams fall back to latest team/member activity timestamp descending;
 * 4. Ties preserve original input order (stable sort).
 */
export function sortAgentTeams(
  teams: readonly AgentTeam[],
  options: {
    teamLastVisitedAt?: Readonly<Record<string, number>>
    pinSet?: ReadonlySet<string>
    sessionByKey?: ReadonlyMap<string, Pick<Session, 'updated'>>
  } = {}
): AgentTeam[] {
  if (teams.length <= 1) return [...teams]
  const visitedMap = options.teamLastVisitedAt || {}
  const pinSet = options.pinSet
  const sessionByKey = options.sessionByKey

  const decorated = teams.map((team, idx) => {
    const vk = makeTeamVisitKey(team)
    const rawVisited = visitedMap[vk]
    const visitedAt = typeof rawVisited === 'number' && Number.isFinite(rawVisited) && rawVisited > 0 ? rawVisited : 0
    const pinned = Boolean(pinSet && pinSet.has(team.rootKey))
    const fallbackActivity = visitedAt > 0 ? 0 : getTeamFallbackActivityMs(team, sessionByKey)
    return { team, idx, pinned, visitedAt, fallbackActivity }
  })

  decorated.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    const aVisited = a.visitedAt > 0
    const bVisited = b.visitedAt > 0
    if (aVisited !== bVisited) return aVisited ? -1 : 1
    if (aVisited && bVisited && a.visitedAt !== b.visitedAt) {
      return b.visitedAt - a.visitedAt
    }
    if (!aVisited && !bVisited && a.fallbackActivity !== b.fallbackActivity) {
      return b.fallbackActivity - a.fallbackActivity
    }
    return a.idx - b.idx
  })

  return decorated.map((d) => d.team)
}
