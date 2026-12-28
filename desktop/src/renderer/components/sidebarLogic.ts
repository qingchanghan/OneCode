import type { AgentTeam, Session } from '@shared/types'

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

/** Normalizes epoch timestamps (seconds or milliseconds) into milliseconds. */
export function normalizeEpochMs(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 0
  return raw < 1e12 ? raw * 1000 : raw
}

type TeamDispatchLike = NonNullable<AgentTeam['dispatches']>[number] & {
  completedAt?: number
}

type AgentTeamWithQueue = AgentTeam & {
  upwardQueue?: Array<{ createdAt?: number }>
}

/**
 * Computes the latest reply / interaction timestamp (ms) for an Agent Team:
 * 1. Maximum `session.updated` across the Lead (`team.rootKey`) and all Worker/Sub-agent nodes
 *    (matching the regular "Recent" session list, plus host-rewritten key fallback);
 * 2. Also incorporates `team.dispatches` (`finishedAt` / `completedAt` / `startedAt`) and
 *    pending `upwardQueue` timestamps so recent remote collaboration replies are captured even
 *    before a Worker session appears in the session index;
 * 3. Only falls back to `team.createdAt` / `team.updatedAt` when no member session or dispatch
 *    timestamp exists yet (e.g. a brand-new Team), so pure metadata edits (role/budget changes)
 *    never bump an idle Team above recently active ones.
 */
export function getTeamLatestReplyMs(
  team: AgentTeam,
  sessionByKey?: ReadonlyMap<string, Pick<Session, 'updated'>>
): number {
  let latest = 0
  const consider = (raw: unknown): void => {
    const ms = normalizeEpochMs(raw)
    if (ms > latest) latest = ms
  }

  if (sessionByKey) {
    consider(sessionByKey.get(team.rootKey)?.updated)
    for (const node of team.nodes || []) {
      const direct = sessionByKey.get(node.sessionKey)
      if (direct) {
        consider(direct.updated)
      } else if (node.agent && node.sessionId) {
        const hostKey = `${team.host}\u001f${node.agent}\u001f${node.sessionId}`
        consider(sessionByKey.get(hostKey)?.updated)
      }
    }
  }

  for (const d of (team.dispatches || []) as TeamDispatchLike[]) {
    consider(d.finishedAt)
    consider(d.completedAt)
    consider(d.startedAt)
  }

  const upwardQueue = (team as AgentTeamWithQueue).upwardQueue
  if (Array.isArray(upwardQueue)) {
    for (const item of upwardQueue) {
      consider(item?.createdAt)
    }
  }

  if (latest > 0) return latest
  return Math.max(normalizeEpochMs(team.createdAt), normalizeEpochMs(team.updatedAt))
}

/**
 * Sorts Agent Teams for the sidebar:
 * 1. Pinned teams (whose Lead `rootKey` is in `pinSet`) come before non-pinned teams;
 * 2. Within each group, strictly ordered by latest reply timestamp descending (`getTeamLatestReplyMs`);
 * 3. Ties break by `team.createdAt` descending, then original input index (stable sort).
 */
export function sortAgentTeams(
  teams: readonly AgentTeam[],
  options: {
    pinSet?: ReadonlySet<string>
    sessionByKey?: ReadonlyMap<string, Pick<Session, 'updated'>>
  } = {}
): AgentTeam[] {
  if (teams.length <= 1) return [...teams]
  const pinSet = options.pinSet
  const sessionByKey = options.sessionByKey

  const decorated = teams.map((team, idx) => ({
    team,
    idx,
    pinned: Boolean(pinSet && pinSet.has(team.rootKey)),
    latestReplyMs: getTeamLatestReplyMs(team, sessionByKey),
    createdAtMs: normalizeEpochMs(team.createdAt)
  }))

  decorated.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    if (a.latestReplyMs !== b.latestReplyMs) return b.latestReplyMs - a.latestReplyMs
    if (a.createdAtMs !== b.createdAtMs) return b.createdAtMs - a.createdAtMs
    return a.idx - b.idx
  })

  return decorated.map((d) => d.team)
}
