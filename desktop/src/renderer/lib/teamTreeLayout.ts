import type { AgentTeam, TeamDispatch, TeamNode } from '../../shared/types'

export type TopologyFilter = 'all' | 'running' | 'question'

export const TOPOLOGY_STORAGE_KEY = 'onecode.teamTopologyMode'
export const TEAM_WORKER_SPLIT_STORAGE_KEY = 'onecode.teamWorkerSplitRatio'
export const TEAM_TOPOLOGY_HEIGHT_STORAGE_KEY = 'onecode.teamTopologyHeight'
export const SMALL_TEAM_AUTO_EXPAND_LIMIT = 6
export const DEFAULT_TEAM_WORKER_SPLIT_RATIO = 0.46
export const DEFAULT_INLINE_TOPOLOGY_MAX_HEIGHT = 220
export const MIN_INLINE_TOPOLOGY_HEIGHT = 96
export const MIN_WORKER_PANE_REMAINING_HEIGHT = 180
export const MIN_TEAM_SPLIT_PANE_WIDTH = 300

export interface TreeLayoutOptions {
  /** Column width for L0 Lead node (px) */
  leadWidth?: number
  /** Column width for L1+ Worker/Sub-agent nodes (px) */
  nodeWidth?: number
  /** Card height for each node (px) */
  nodeHeight?: number
  /** Horizontal gap between adjacent depth columns (px) */
  colGap?: number
  /** Vertical gap between adjacent leaf rows (px) */
  rowGap?: number
  /** Outer horizontal canvas padding (px) */
  padX?: number
  /** Outer vertical canvas padding (px) */
  padY?: number
}

export const COMPACT_ROLE_NODE_HEIGHT = 40

/**
 * Default inline compact preset:
 * 3-level width = 10*2 + 74 + 20 + 138 + 20 + 138 = 410px (fits typical 420-680px split pane with zero horizontal scroll).
 */
export const COMPACT_LAYOUT_PRESET: Required<TreeLayoutOptions> = {
  leadWidth: 74,
  nodeWidth: 138,
  nodeHeight: 28,
  colGap: 20,
  rowGap: 6,
  padX: 10,
  padY: 8
}

/** Spacious overlay preset for 12-25+ node inspection with role + project/latest dispatch preview. */
export const OVERLAY_LAYOUT_PRESET: Required<TreeLayoutOptions> = {
  leadWidth: 120,
  nodeWidth: 210,
  nodeHeight: 66,
  colGap: 36,
  rowGap: 10,
  padX: 20,
  padY: 16
}

export interface SubtreeSummary {
  /** Number of descendant nodes strictly below this node in the full tree */
  subtreeTotal: number
  /** Number of running descendants strictly below this node in the full tree */
  subtreeRunning: number
  /** Number of pending-question descendants strictly below this node in the full tree */
  subtreeQuestions: number
  /** Max normalized epoch ms activity timestamp across this node and all its descendants */
  subtreeLastActiveAt: number
}

export interface PositionedTreeNode extends SubtreeSummary {
  node: TeamNode
  key: string
  parentKey: string | null
  /** Effective tree depth from root (0 for Lead, 1 for Worker, 2 for L2 Sub-agent, ...) */
  depth: number
  /** Direct children count in full unfiltered tree */
  directChildCount: number
  /** Direct children count currently rendered */
  visibleChildCount: number
  /** Whether this branch is currently collapsed */
  collapsed: boolean
  /** Whether this node itself is running */
  isRunning: boolean
  /** Whether this node itself has a pending question */
  hasQuestion: boolean
  /** Whether this node is currently selected */
  isSelected: boolean
  /** Whether this node lies on the ancestor chain from Lead to selectedKey */
  onActivePath: boolean
  /** Latest recorded dispatch targeting this node */
  latestDispatch: TeamDispatch | null
  /** Trimmed single-line responsibility description for this node (explicit or inferred; empty if none) */
  role: string
  /** True when `role` was automatically inferred for a legacy node without an explicit saved role */
  roleInferred: boolean
  /** Normalized epoch ms of this node's own most recent activity */
  lastActiveAt: number
  x: number
  y: number
  width: number
  height: number
}

export interface TreeEdge {
  id: string
  fromKey: string
  toKey: string
  x1: number
  y1: number
  x2: number
  y2: number
  /** SVG cubic Bezier path string */
  path: string
  /** True if target node (or its collapsed subtree) is actively running */
  isRunning: boolean
  /** True if target node (or its collapsed subtree) has a pending question */
  hasQuestion: boolean
  /** True if this edge lies along the Lead -> selectedKey chain */
  onActivePath: boolean
}

export interface TeamTreeStats {
  totalNodes: number
  visibleNodes: number
  maxDepth: number
  runningCount: number
  questionCount: number
  runningKeysOrdered: string[]
  questionKeysOrdered: string[]
}

export interface TeamTreeLayoutParams {
  selectedKey?: string | null
  runningKeys?: ReadonlySet<string>
  pendingQuestionKeys?: ReadonlySet<string>
  collapsedKeys?: ReadonlySet<string>
  filter?: TopologyFilter
  searchQuery?: string
  layout?: TreeLayoutOptions
  /**
   * Optional per-node latest session/transition activity timestamps (seconds or ms; normalized via normalizeEpochMs).
   * Used together with team.dispatches and node.addedAt for LRU recency sorting.
   */
  sessionUpdatedAtByKey?: ReadonlyMap<string, number> | Readonly<Record<string, number>>
  /**
   * Optional per-node workspace session titles used as a secondary fallback to infer a concise
   * responsibility for legacy nodes without a saved `role` and whose dispatch history was truncated.
   */
  sessionTitleByKey?: ReadonlyMap<string, string> | Readonly<Record<string, string>>
  /**
   * When set and computed tree height exceeds this threshold (e.g. inline max-h-[220px]),
   * anchor L0 Lead near the top (aligned with the first visible L1 branch, clamped into the upper viewport)
   * instead of vertically centered mid-tree.
   */
  anchorRootTopThreshold?: number
}

export interface TeamTreeLayoutResult {
  nodes: PositionedTreeNode[]
  edges: TreeEdge[]
  width: number
  height: number
  rootKey: string | null
  /** Exact count of nodes matching current filter + searchQuery across the full tree (including Lead). */
  matchedCount: number
  /** True when at least one node in the team has a non-empty trimmed role description. */
  hasAnyRole: boolean
  activePathNodeKeys: Set<string>
  activePathEdgeIds: Set<string>
  stats: TeamTreeStats
  /** Visible nodes in DFS hierarchical pre-order (useful for mobile indented tree & keyboard nav) */
  flatRows: PositionedTreeNode[]
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val))
}

/**
 * Normalizes Unix timestamps in either seconds or milliseconds to milliseconds.
 * Invalid, non-finite, or non-positive values return 0.
 */
export function normalizeEpochMs(ts: number | null | undefined): number {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return 0
  return ts < 1e12 ? ts * 1000 : ts
}

/** Trims a node role string; empty or non-string values normalize to empty string. */
export function normalizeNodeRole(role: string | null | undefined): string {
  return typeof role === 'string' ? role.trim() : ''
}

/**
 * Whether an existing Agent Team currently has a finite turn budget and can be switched to unlimited turns.
 * Applies across all statuses (active, paused, exhausted, completed); hidden once maxTurns is null.
 */
export function canSwitchTeamToUnlimitedTurns(
  team: Pick<AgentTeam, 'maxTurns'> | null | undefined
): boolean {
  return Boolean(team && team.maxTurns != null)
}

/**
 * Whether a team has reached or exhausted its finite turn budget.
 */
export function isTeamTurnsExhausted(
  team: Pick<AgentTeam, 'maxTurns' | 'usedTurns' | 'status'> | null | undefined
): boolean {
  if (!team) return false
  if (team.status === 'exhausted') return true
  return team.maxTurns != null && team.usedTurns >= team.maxTurns
}

/**
 * Formats the compact header turn usage display ("used / max" or "used / ∞" when unlimited).
 */
export function formatTeamTurnsBudget(usedTurns: number, maxTurns: number | null | undefined): string {
  const safeUsed = Number.isFinite(usedTurns) && usedTurns >= 0 ? usedTurns : 0
  return maxTurns != null ? `${safeUsed} / ${maxTurns}` : `${safeUsed} / ∞`
}

const MAX_INFERRED_ROLE_LEN = 36

const CN_HEADING_ATOM =
  '(?:(?:你的|当前|本轮|本次|节点|核心|主要|具体|工作|项目|团队|基本|总体|整体|文件|执行)?(?:角色|职责|定位|目标|任务|背景|说明|要求|范围|约束|上下文|边界|分工|概述|简介|摘要)(?:说明|目标|背景|范围|要求|定位|职责|任务|边界|约束|条件|上下文)?)'
const CN_HEADING_CONNECTOR = '(?:\\s*(?:与|和|及|、|&|/|·|\\+|＋)\\s*)'
const CN_GENERIC_HEADING_EXPR = `${CN_HEADING_ATOM}(?:${CN_HEADING_CONNECTOR}${CN_HEADING_ATOM}){0,3}`

const EN_HEADING_ATOM =
  '(?:(?:your|current|core|main|primary|key|node|worker|team|project|brief)\\s+)?(?:roles?|goals?|objectives?|tasks?|mission|background|context|scope|responsibilit(?:y|ies)|overview|summary|description|requirements?|constraints?)(?:\\s+(?:roles?|goals?|objectives?|tasks?|mission|background|context|scope|responsibilit(?:y|ies)|overview|summary|description|requirements?|constraints?))?'
const EN_HEADING_CONNECTOR = '(?:\\s*(?:&|/)\\s*|\\s*,?\\s+and\\s+|\\s*,\\s*)'
const EN_GENERIC_HEADING_EXPR = `${EN_HEADING_ATOM}(?:${EN_HEADING_CONNECTOR}${EN_HEADING_ATOM}){0,3}`

const GENERIC_HEADING_CORE_EXPR = `(?:${CN_GENERIC_HEADING_EXPR}|${EN_GENERIC_HEADING_EXPR})(?:\\s*[（(]\\s*(?:${CN_GENERIC_HEADING_EXPR}|${EN_GENERIC_HEADING_EXPR})\\s*[)）])?`
const GENERIC_HEADING_FULL_RE = new RegExp(`^${GENERIC_HEADING_CORE_EXPR}$`, 'i')
const GENERIC_HEADING_BRACKET_PREFIX_RE = new RegExp(`^【\\s*${GENERIC_HEADING_CORE_EXPR}\\s*】\\s*[:：]?\\s*`, 'i')
const GENERIC_HEADING_COLON_PREFIX_RE = new RegExp(`^${GENERIC_HEADING_CORE_EXPR}\\s*[:：]\\s*`, 'i')

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function stripMarkdownInline(raw: string): string {
  return raw
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/(^|\s)\*([^*\n]+)\*(?=\s|$)/g, '$1$2')
    .replace(/^(?:[*~`]+|_{2,})|(?:[*~`]+|_{2,})$/g, '')
}

export function isGenericSectionHeading(line: string): boolean {
  const normalized = line
    .trim()
    .replace(/[:：]+$/, '')
    .trim()
    .replace(/^[【[]\s*/, '')
    .replace(/\s*[】\]]$/, '')
    .replace(/[:：]+$/, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!normalized) return false
  return GENERIC_HEADING_FULL_RE.test(normalized)
}

function cleanInferredRoleCandidate(
  raw: string | null | undefined,
  alias: string,
  teamTitle: string,
  fromSessionTitle: boolean
): string {
  if (typeof raw !== 'string') return ''
  let text = raw.trim()
  if (!text) return ''

  // Strip OneCode system wrappers / footers; if a briefing block leads the text, jump to "## 本轮任务" when present
  const teamBlockMatch = text.match(/(?:^|\n)\[OneCode Agent Team\s*·\s*角色:/)
  if (teamBlockMatch && teamBlockMatch.index !== undefined) {
    if (teamBlockMatch.index > 0) {
      text = text.slice(0, teamBlockMatch.index)
    } else {
      const turnMatch = text.match(/(?:^|\n)##\s*本轮任务\s*\n+/)
      text = turnMatch && turnMatch.index !== undefined ? text.slice(turnMatch.index + turnMatch[0].length) : ''
    }
  }
  text = text
    .replace(/\n{1,2}\[协作提醒\s*[:：][\s\S]*$/, '')
    .trim()

  if (!text) return ''

  const aliasLower = alias.trim().toLowerCase()
  const teamTitleLower = teamTitle.trim().toLowerCase()
  const cleanTeamTitle = teamTitle.trim()
  const cleanAlias = alias.trim()
  const teamSuffixRe =
    fromSessionTitle && cleanTeamTitle
      ? new RegExp(`\\s*[·•\\-|–—]\\s*${escapeRegExp(cleanTeamTitle)}\\s*$`, 'i')
      : null
  const aliasPrefixRe =
    fromSessionTitle && cleanAlias ? new RegExp(`^${escapeRegExp(cleanAlias)}\\s*[·•:\\-：]\\s*`, 'i') : null

  let inFence = false
  for (const rawLine of text.split(/\r?\n/)) {
    let s = rawLine.trim()
    if (!s) continue
    if (s.startsWith('```') || s.startsWith('~~~')) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    if (/^[-=_*`~]{3,}$/.test(s)) continue

    // For session titles, strip trailing "· <teamTitle>" and redundant leading "<alias> ·"
    if (teamSuffixRe) s = s.replace(teamSuffixRe, '').trim()
    if (aliasPrefixRe) s = s.replace(aliasPrefixRe, '').trim()

    // Strip leading markdown heading / blockquote / list / numbering markers and inline syntax
    for (let i = 0; i < 3; i++) {
      const prev = s
      s = s
        .replace(/^#{1,6}(?:\s+|(?=[^\d\s]))/, '')
        .replace(/^[>•·]+\s*/, '')
        .replace(/^[-*+]\s+/, '')
        .replace(/^(?:\d+[.)、]|[一二三四五六七八九十]+[、.．]|[（(]\d+[)）])\s*/, '')
        .trim()
      if (s === prev) break
    }
    s = stripMarkdownInline(s).trim()

    // Iteratively peel OneCode wrappers, pure generic section headings, label prefixes, and polite boilerplate
    for (let i = 0; i < 4; i++) {
      const prev = s
      s = s
        .replace(/^(?:\[(?:OneCode(?:\s+Agent)?\s+Team|协作提醒|Worker\s*协作约定)[^\]]*\]\s*)+/i, '')
        .trim()
      s = s.replace(GENERIC_HEADING_BRACKET_PREFIX_RE, '').trim()
      if (!s || isGenericSectionHeading(s)) {
        s = ''
        break
      }
      s = s.replace(GENERIC_HEADING_COLON_PREFIX_RE, '').trim()
      s = s
        .replace(/^(?:你现在是|你是|请你作为|请你担任)[^，,。.\n]{0,48}[，,]\s*(?:主要负责|专门负责|请负责|负责)?\s*/, '')
        .trim()
      s = s
        .replace(
          /^(?:请你现在直接|请你现在|请你负责|请负责|请你帮忙|请你先|请你直接|请你|请帮我|请协助|请直接|请先|麻烦你|帮我|主要负责|专门负责|负责)\s*[:：，,]?\s*/,
          ''
        )
        .trim()
      s = s.replace(/^[:：\-—–·•、，,\s]+/, '').trim()
      if (s === prev) break
    }

    s = s.replace(/\s+/g, ' ').trim()
    if (!s || /^[-=_*#`[\]()（）【】·•.,，。:：;；!?！？]+$/.test(s)) continue
    if (/^新会话\s*[（(]尚无消息[）)]/.test(s)) continue
    if (/^\[OneCode\b/i.test(s)) continue
    if (isGenericSectionHeading(s)) continue

    // Keep the first substantive clause/sentence and clean trailing punctuation
    let first = s.split(/[。！？；;]/, 1)[0].trim() || s
    first = first.replace(/[。！？；;，,：:、\s]+$/, '').trim()
    if (!first || isGenericSectionHeading(first)) continue

    const lower = first.toLowerCase()
    if (lower === 'lead') continue
    if (aliasLower && lower === aliasLower) continue
    if (teamTitleLower && lower === teamTitleLower) continue

    if (first.length > MAX_INFERRED_ROLE_LEN) {
      return first.slice(0, MAX_INFERRED_ROLE_LEN - 1).trimEnd() + '…'
    }
    return first
  }

  return ''
}

/**
 * Resolves a node's display role with graceful legacy fallback:
 * - If `node.role` is an explicit string (including `""` cleared by the user), always respect it as-is.
 * - Only when `node.role == null` (legacy persisted node) and `depth >= 1`, infer a concise <=36 char
 *   summary from the earliest downward dispatch text first, falling back to the session title.
 */
export function inferLegacyNodeRole(
  node: Pick<TeamNode, 'alias' | 'depth' | 'role'>,
  earliestDownwardText?: string | null,
  sessionTitle?: string | null,
  teamTitle?: string | null
): string {
  if (typeof node.role === 'string') {
    return normalizeNodeRole(node.role)
  }
  if ((node.depth ?? 0) < 1) {
    return ''
  }
  const alias = node.alias || ''
  const tTitle = teamTitle || ''
  const fromDispatch = cleanInferredRoleCandidate(earliestDownwardText, alias, tTitle, false)
  if (fromDispatch) return fromDispatch
  const fromTitle = cleanInferredRoleCandidate(sessionTitle, alias, tTitle, true)
  if (fromTitle) return fromTitle
  return ''
}

/**
 * Clamps the Worker split ratio within safe Lead & Worker minimum-width guardrails.
 * Guarantees neither side can ever be dragged to zero, even in narrow containers.
 */
export function clampTeamWorkerSplitRatio(
  ratio: number,
  containerWidth: number,
  options?: {
    minLeadWidth?: number
    minWorkerWidth?: number
    minRatio?: number
    maxRatio?: number
  }
): number {
  const minLeadWidth = options?.minLeadWidth ?? MIN_TEAM_SPLIT_PANE_WIDTH
  const minWorkerWidth = options?.minWorkerWidth ?? MIN_TEAM_SPLIT_PANE_WIDTH
  const minRatio = options?.minRatio ?? 0.2
  const maxRatio = options?.maxRatio ?? 0.8

  const base = Number.isFinite(ratio) ? ratio : DEFAULT_TEAM_WORKER_SPLIT_RATIO
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) {
    return clamp(base, minRatio, maxRatio)
  }

  if (containerWidth <= minLeadWidth + minWorkerWidth) {
    // Narrow fallback: keep both sides safely visible (35%–65%)
    return clamp(base, 0.35, 0.65)
  }

  const effectiveMin = Math.max(minRatio, minWorkerWidth / containerWidth)
  const effectiveMax = Math.min(maxRatio, (containerWidth - minLeadWidth) / containerWidth)
  if (effectiveMin > effectiveMax) {
    return clamp(base, 0.35, 0.65)
  }
  return clamp(base, effectiveMin, effectiveMax)
}

/**
 * Clamps the inline topology tree container height within [minHeight, maxAllowed],
 * capping at both 65% of the Worker pane height and leaving at least 180px for transcript + composer.
 */
export function clampInlineTopologyHeight(
  requestedHeight: number,
  paneHeight: number,
  headerChromeHeight = 62,
  options?: {
    minHeight?: number
    maxPaneFraction?: number
    minRemainingHeight?: number
  }
): number {
  const minHeight = options?.minHeight ?? MIN_INLINE_TOPOLOGY_HEIGHT
  const maxPaneFraction = options?.maxPaneFraction ?? 0.65
  const minRemainingHeight = options?.minRemainingHeight ?? MIN_WORKER_PANE_REMAINING_HEIGHT

  const base = Number.isFinite(requestedHeight) ? requestedHeight : DEFAULT_INLINE_TOPOLOGY_MAX_HEIGHT
  if (!Number.isFinite(paneHeight) || paneHeight <= 0) {
    return Math.round(clamp(base, minHeight, 520))
  }

  const byFraction = Math.floor(paneHeight * maxPaneFraction)
  const byRemaining = Math.floor(paneHeight - Math.max(0, headerChromeHeight) - minRemainingHeight)
  const maxAllowed = Math.max(minHeight, Math.min(byFraction, byRemaining))
  return Math.round(clamp(base, minHeight, maxAllowed))
}

/**
 * Smart default expansion policy:
 * - Respect explicit saved user preference first ('expanded' | 'collapsed')
 * - Otherwise auto-expand small teams (<= 6 nodes) and auto-collapse larger teams (> 6 nodes)
 */
export function resolveDefaultTopologyExpanded(
  nodeCount: number,
  savedPreference: 'expanded' | 'collapsed' | null
): boolean {
  if (savedPreference === 'expanded') return true
  if (savedPreference === 'collapsed') return false
  return nodeCount <= SMALL_TEAM_AUTO_EXPAND_LIMIT
}

/**
 * Compute adaptive inline column sizing so 2-3 level trees stay crisp and avoid horizontal overflow
 * across narrow (360px) and standard (420-680px) split panes.
 */
export function computeAdaptiveCompactOptions(
  containerWidth: number,
  maxDepth: number,
  hasRoles = false
): Required<TreeLayoutOptions> {
  const nodeHeight = hasRoles ? COMPACT_ROLE_NODE_HEIGHT : COMPACT_LAYOUT_PRESET.nodeHeight
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) {
    return { ...COMPACT_LAYOUT_PRESET, nodeHeight }
  }
  const available = Math.max(336, Math.floor(containerWidth - 12))
  if (maxDepth <= 1) {
    const padX = 10
    const leadWidth = 76
    const colGap = 24
    const nodeWidth = clamp(available - padX * 2 - leadWidth - colGap, 140, 220)
    return {
      ...COMPACT_LAYOUT_PRESET,
      nodeHeight,
      padX,
      leadWidth,
      colGap,
      nodeWidth
    }
  }
  if (maxDepth === 2) {
    if (available <= 410) {
      const padX = 8
      const colGap = 14
      const leadWidth = 62
      const nodeWidth = clamp(Math.floor((available - padX * 2 - leadWidth - colGap * 2) / 2), 110, 138)
      return {
        ...COMPACT_LAYOUT_PRESET,
        nodeHeight,
        padX,
        colGap,
        leadWidth,
        nodeWidth
      }
    }
    const padX = 10
    const colGap = 20
    const leadWidth = 74
    const nodeWidth = clamp(Math.floor((available - padX * 2 - leadWidth - colGap * 2) / 2), 138, 168)
    return {
      ...COMPACT_LAYOUT_PRESET,
      nodeHeight,
      padX,
      colGap,
      leadWidth,
      nodeWidth
    }
  }
  return { ...COMPACT_LAYOUT_PRESET, nodeHeight }
}

interface NormalizedTree {
  rootKey: string | null
  byKey: Map<string, TeamNode>
  originalIndexByKey: Map<string, number>
  childrenByKey: Map<string, string[]>
  parentByKey: Map<string, string | null>
  depthByKey: Map<string, number>
  dfsOrder: string[]
  maxDepth: number
}

function normalizeTeamTree(team: Pick<AgentTeam, 'rootKey' | 'nodes'>): NormalizedTree {
  const rawNodes = Array.isArray(team.nodes) ? team.nodes : []
  const byKey = new Map<string, TeamNode>()
  const originalIndexByKey = new Map<string, number>()
  const orderedKeys: string[] = []
  for (const n of rawNodes) {
    if (!n || !n.sessionKey || byKey.has(n.sessionKey)) continue
    byKey.set(n.sessionKey, n)
    originalIndexByKey.set(n.sessionKey, orderedKeys.length)
    orderedKeys.push(n.sessionKey)
  }

  if (orderedKeys.length === 0) {
    return {
      rootKey: null,
      byKey,
      originalIndexByKey,
      childrenByKey: new Map(),
      parentByKey: new Map(),
      depthByKey: new Map(),
      dfsOrder: [],
      maxDepth: 0
    }
  }

  const rootKey =
    (team.rootKey && byKey.has(team.rootKey) ? team.rootKey : null) ||
    orderedKeys.find((k) => (byKey.get(k)?.depth ?? 0) === 0 || !byKey.get(k)?.parentKey) ||
    orderedKeys[0]

  const rawChildren = new Map<string, string[]>()
  for (const k of orderedKeys) rawChildren.set(k, [])

  for (const k of orderedKeys) {
    if (k === rootKey) continue
    const node = byKey.get(k)!
    const pKey = node.parentKey && node.parentKey !== k && byKey.has(node.parentKey) ? node.parentKey : rootKey
    rawChildren.get(pKey)!.push(k)
  }

  // Cycle-safe spanning tree DFS from root; any unreachable cyclic nodes are re-attached to root.
  const childrenByKey = new Map<string, string[]>()
  const parentByKey = new Map<string, string | null>()
  const depthByKey = new Map<string, number>()
  const dfsOrder: string[] = []
  const visited = new Set<string>()
  let maxDepth = 0

  for (const k of orderedKeys) childrenByKey.set(k, [])

  const visit = (k: string, parent: string | null, depth: number): void => {
    visited.add(k)
    parentByKey.set(k, parent)
    depthByKey.set(k, depth)
    if (depth > maxDepth) maxDepth = depth
    dfsOrder.push(k)
    const kids = rawChildren.get(k) || []
    for (const ck of kids) {
      if (visited.has(ck)) continue
      childrenByKey.get(k)!.push(ck)
      visit(ck, k, depth + 1)
    }
  }

  visit(rootKey, null, 0)

  // Attach any detached cycle components directly under root so no node is silently lost.
  for (const k of orderedKeys) {
    if (!visited.has(k)) {
      childrenByKey.get(rootKey)!.push(k)
      visit(k, rootKey, 1)
    }
  }

  return {
    rootKey,
    byKey,
    originalIndexByKey,
    childrenByKey,
    parentByKey,
    depthByKey,
    dfsOrder,
    maxDepth
  }
}

/**
 * Returns the ancestor chain from Lead (root) down to targetKey.
 */
export function getTeamAncestorChain(
  team: Pick<AgentTeam, 'rootKey' | 'nodes'>,
  targetKey: string | null
): TeamNode[] {
  if (!targetKey) return []
  const tree = normalizeTeamTree(team)
  if (!tree.byKey.has(targetKey)) return []
  const chain: TeamNode[] = []
  const seen = new Set<string>()
  let cur: string | null = targetKey
  while (cur && !seen.has(cur)) {
    seen.add(cur)
    const node = tree.byKey.get(cur)
    if (node) chain.unshift(node)
    cur = tree.parentByKey.get(cur) ?? null
  }
  return chain
}

/**
 * O(N) Left-to-Right (LR) layered tree layout with:
 * - Full-tree bottom-up subtree aggregation (running / pending question / total counts)
 * - Single-branch collapse with upward status bubbling
 * - Status / keyword filtering that preserves ancestor connectivity to Lead
 * - Active ancestor path highlighting (nodes + edges)
 * - Guaranteed non-overlapping tidy vertical placement + smooth SVG cubic Bezier paths
 */
export function layoutTeamTree(
  team: Pick<AgentTeam, 'rootKey' | 'nodes' | 'dispatches'> & { title?: string },
  params: TeamTreeLayoutParams = {}
): TeamTreeLayoutResult {
  const {
    selectedKey = null,
    runningKeys = new Set<string>(),
    pendingQuestionKeys = new Set<string>(),
    collapsedKeys = new Set<string>(),
    filter = 'all',
    searchQuery = '',
    layout: layoutOverrides,
    sessionUpdatedAtByKey,
    sessionTitleByKey,
    anchorRootTopThreshold
  } = params

  const tree = normalizeTeamTree(team)
  if (!tree.rootKey) {
    return {
      nodes: [],
      edges: [],
      width: 0,
      height: 0,
      rootKey: null,
      matchedCount: 0,
      hasAnyRole: false,
      activePathNodeKeys: new Set(),
      activePathEdgeIds: new Set(),
      stats: {
        totalNodes: 0,
        visibleNodes: 0,
        maxDepth: 0,
        runningCount: 0,
        questionCount: 0,
        runningKeysOrdered: [],
        questionKeysOrdered: []
      },
      flatRows: []
    }
  }

  // Index latest & earliest downward dispatches per target sessionKey & per-node activity timestamps (O(D))
  // Upward member reports still update LRU activity for both fromKey and toKey, but never overwrite
  // a node's "latest received task" card summary (e.g. Lead card).
  const latestDispatchByKey = new Map<string, TeamDispatch>()
  const downwardDispatchesByKey = new Map<string, TeamDispatch[]>()
  const dispatchActivityByKey = new Map<string, number>()
  for (const d of team.dispatches || []) {
    if (!d) continue
    const startedMs = normalizeEpochMs(d.startedAt)
    const finishedMs = normalizeEpochMs(d.finishedAt)
    const activityMs = Math.max(finishedMs, startedMs)

    if (d.toKey) {
      if (d.direction !== 'upward') {
        const prevLatest = latestDispatchByKey.get(d.toKey)
        if (!prevLatest || startedMs >= normalizeEpochMs(prevLatest.startedAt)) {
          latestDispatchByKey.set(d.toKey, d)
        }
        if (typeof d.text === 'string' && d.text.trim()) {
          let list = downwardDispatchesByKey.get(d.toKey)
          if (!list) {
            list = []
            downwardDispatchesByKey.set(d.toKey, list)
          }
          list.push(d)
        }
      }
      if (activityMs > (dispatchActivityByKey.get(d.toKey) || 0)) {
        dispatchActivityByKey.set(d.toKey, activityMs)
      }
    }
    if (d.fromKey && activityMs > (dispatchActivityByKey.get(d.fromKey) || 0)) {
      dispatchActivityByKey.set(d.fromKey, activityMs)
    }
  }

  const readSessionTitle = (k: string): string => {
    if (!sessionTitleByKey) return ''
    if (sessionTitleByKey instanceof Map) return sessionTitleByKey.get(k) || ''
    return (sessionTitleByKey as Readonly<Record<string, string>>)[k] || ''
  }

  const roleByKey = new Map<string, string>()
  const roleInferredByKey = new Map<string, boolean>()
  let hasAnyRole = false
  for (const k of tree.dfsOrder) {
    const rawNode = tree.byKey.get(k)!
    const effectiveDepth = tree.depthByKey.get(k) ?? rawNode.depth ?? 0
    const hasExplicitRole = typeof rawNode.role === 'string'
    let resolvedRole = ''
    if (hasExplicitRole) {
      resolvedRole = normalizeNodeRole(rawNode.role)
    } else if (effectiveDepth >= 1) {
      const candidates = downwardDispatchesByKey.get(k)
      if (candidates && candidates.length > 0) {
        const sorted =
          candidates.length === 1
            ? candidates
            : [...candidates].sort((a, b) => {
                const sa = normalizeEpochMs(a.startedAt)
                const sb = normalizeEpochMs(b.startedAt)
                if (sa !== sb) {
                  if (sa === 0) return 1
                  if (sb === 0) return -1
                  return sa - sb
                }
                return (a.turn ?? 0) - (b.turn ?? 0)
              })
        for (const d of sorted) {
          const fromDispatch = inferLegacyNodeRole(
            { alias: rawNode.alias, depth: effectiveDepth, role: rawNode.role },
            d.text,
            null,
            team.title
          )
          if (fromDispatch) {
            resolvedRole = fromDispatch
            break
          }
        }
      }
      if (!resolvedRole) {
        resolvedRole = inferLegacyNodeRole(
          { alias: rawNode.alias, depth: effectiveDepth, role: rawNode.role },
          null,
          readSessionTitle(k),
          team.title
        )
      }
    }
    roleByKey.set(k, resolvedRole)
    roleInferredByKey.set(k, !hasExplicitRole && resolvedRole.length > 0)
    if (resolvedRole) hasAnyRole = true
  }

  const cfg: Required<TreeLayoutOptions> = {
    ...COMPACT_LAYOUT_PRESET,
    ...layoutOverrides,
    nodeHeight:
      layoutOverrides?.nodeHeight !== undefined
        ? layoutOverrides.nodeHeight
        : hasAnyRole
          ? COMPACT_ROLE_NODE_HEIGHT
          : COMPACT_LAYOUT_PRESET.nodeHeight
  }

  const readSessionUpdatedAt = (k: string): number => {
    if (!sessionUpdatedAtByKey) return 0
    if (sessionUpdatedAtByKey instanceof Map) {
      return normalizeEpochMs(sessionUpdatedAtByKey.get(k))
    }
    return normalizeEpochMs((sessionUpdatedAtByKey as Readonly<Record<string, number>>)[k])
  }

  const lastActiveAtByKey = new Map<string, number>()
  for (const k of tree.dfsOrder) {
    const node = tree.byKey.get(k)!
    const ts = Math.max(
      dispatchActivityByKey.get(k) || 0,
      readSessionUpdatedAt(k),
      normalizeEpochMs(node.addedAt)
    )
    lastActiveAtByKey.set(k, ts)
  }

  // Full-tree bottom-up subtree summary (O(N)) including upward LRU timestamp bubbling
  const subtreeMap = new Map<string, SubtreeSummary>()
  for (let i = tree.dfsOrder.length - 1; i >= 0; i--) {
    const k = tree.dfsOrder[i]
    const kids = tree.childrenByKey.get(k) || []
    let subtreeTotal = 0
    let subtreeRunning = 0
    let subtreeQuestions = 0
    let subtreeLastActiveAt = lastActiveAtByKey.get(k) || 0
    for (const ck of kids) {
      const cSum = subtreeMap.get(ck) || {
        subtreeTotal: 0,
        subtreeRunning: 0,
        subtreeQuestions: 0,
        subtreeLastActiveAt: 0
      }
      subtreeTotal += 1 + cSum.subtreeTotal
      subtreeRunning += (runningKeys.has(ck) ? 1 : 0) + cSum.subtreeRunning
      subtreeQuestions += (pendingQuestionKeys.has(ck) ? 1 : 0) + cSum.subtreeQuestions
      if (cSum.subtreeLastActiveAt > subtreeLastActiveAt) {
        subtreeLastActiveAt = cSum.subtreeLastActiveAt
      }
    }
    subtreeMap.set(k, { subtreeTotal, subtreeRunning, subtreeQuestions, subtreeLastActiveAt })
  }

  // Sort siblings under every parent:
  // 1) Running branch first (self or descendant running)
  // 2) Pending-question branch next (self or descendant awaiting answer)
  // 3) Most recently active subtree first (LRU descending)
  // 4) Original insertion index ascending (stable tie-breaker; never depends on selectedKey)
  const compareSiblings = (a: string, b: string): number => {
    const aSub = subtreeMap.get(a)!
    const bSub = subtreeMap.get(b)!
    const aRun = runningKeys.has(a) || aSub.subtreeRunning > 0 ? 1 : 0
    const bRun = runningKeys.has(b) || bSub.subtreeRunning > 0 ? 1 : 0
    if (aRun !== bRun) return bRun - aRun

    const aQ = pendingQuestionKeys.has(a) || aSub.subtreeQuestions > 0 ? 1 : 0
    const bQ = pendingQuestionKeys.has(b) || bSub.subtreeQuestions > 0 ? 1 : 0
    if (aQ !== bQ) return bQ - aQ

    if (aSub.subtreeLastActiveAt !== bSub.subtreeLastActiveAt) {
      return bSub.subtreeLastActiveAt - aSub.subtreeLastActiveAt
    }
    return (tree.originalIndexByKey.get(a) ?? 0) - (tree.originalIndexByKey.get(b) ?? 0)
  }

  for (const k of tree.dfsOrder) {
    const kids = tree.childrenByKey.get(k)
    if (kids && kids.length > 1) {
      kids.sort(compareSiblings)
    }
  }

  // Rebuild DFS pre-order from sorted children so stats, flatRows, and visual coordinates stay 100% consistent
  const sortedDfsOrder: string[] = []
  const buildSortedDfs = (k: string): void => {
    sortedDfsOrder.push(k)
    const kids = tree.childrenByKey.get(k) || []
    for (const ck of kids) buildSortedDfs(ck)
  }
  buildSortedDfs(tree.rootKey)

  const runningKeysOrdered: string[] = []
  const questionKeysOrdered: string[] = []
  for (const k of sortedDfsOrder) {
    if (runningKeys.has(k)) runningKeysOrdered.push(k)
    if (pendingQuestionKeys.has(k)) questionKeysOrdered.push(k)
  }

  // Active ancestor chain from root -> selectedKey
  const activePathNodeKeys = new Set<string>()
  if (selectedKey && tree.byKey.has(selectedKey)) {
    let cur: string | null = selectedKey
    const seen = new Set<string>()
    while (cur && !seen.has(cur)) {
      seen.add(cur)
      activePathNodeKeys.add(cur)
      cur = tree.parentByKey.get(cur) ?? null
    }
  }

  // Determine filter/search inclusion (bottom-up so ancestors of matching nodes stay visible)
  const q = searchQuery.trim().toLowerCase()
  const filteringActive = filter !== 'all' || q.length > 0
  const matchesSelf = (k: string): boolean => {
    const n = tree.byKey.get(k)!
    if (filter === 'running' && !runningKeys.has(k)) return false
    if (filter === 'question' && !pendingQuestionKeys.has(k)) return false
    if (q) {
      const hay = `${n.alias} ${roleByKey.get(k) || ''} ${n.agent} ${n.host} ${n.project || ''}`.toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  }

  const keepKey = new Set<string>()
  let matchedCount = 0
  if (!filteringActive) {
    for (const k of sortedDfsOrder) keepKey.add(k)
    matchedCount = sortedDfsOrder.length
  } else {
    for (let i = sortedDfsOrder.length - 1; i >= 0; i--) {
      const k = sortedDfsOrder[i]
      const selfMatched = matchesSelf(k)
      if (selfMatched) matchedCount += 1
      const kids = tree.childrenByKey.get(k) || []
      const anyChildKept = kids.some((ck) => keepKey.has(ck))
      if (selfMatched || anyChildKept) {
        keepKey.add(k)
      }
    }
    // Always keep root anchor so the tree header/canvas stays structurally anchored
    keepKey.add(tree.rootKey)
  }

  // Build visible children lists respecting collapse (auto-bypass collapse when filter/search is active)
  const visibleChildrenMap = new Map<string, string[]>()
  const effectiveCollapsed = new Set<string>()

  const collectVisible = (k: string): void => {
    const allKids = (tree.childrenByKey.get(k) || []).filter((ck) => keepKey.has(ck))
    const isCollapsed = !filteringActive && allKids.length > 0 && collapsedKeys.has(k)
    if (isCollapsed) {
      effectiveCollapsed.add(k)
      visibleChildrenMap.set(k, [])
      return
    }
    visibleChildrenMap.set(k, allKids)
    for (const ck of allKids) {
      collectVisible(ck)
    }
  }
  collectVisible(tree.rootKey)

  // Tidy O(N) LR placement: leaf rows packed sequentially; parents vertically centered on visible children
  const posY = new Map<string, number>()
  const visibleDfsOrder: string[] = []
  let nextLeafRow = 0

  const placeY = (k: string): number => {
    visibleDfsOrder.push(k)
    const kids = visibleChildrenMap.get(k) || []
    if (kids.length === 0) {
      const y = cfg.padY + nextLeafRow * (cfg.nodeHeight + cfg.rowGap)
      nextLeafRow += 1
      posY.set(k, y)
      return y
    }
    const childYs = kids.map((ck) => placeY(ck))
    const y = (childYs[0] + childYs[childYs.length - 1]) / 2
    posY.set(k, y)
    return y
  }
  placeY(tree.rootKey)

  // If the tree exceeds a scrollable inline viewport threshold, anchor L0 Lead near the top
  // (aligned with the first visible L1 branch, clamped into the upper portion of the viewport)
  // so Lead remains immediately visible at scrollTop=0 rather than sitting off-screen mid-tree.
  if (anchorRootTopThreshold && anchorRootTopThreshold > 0) {
    const computedHeight =
      Math.ceil(cfg.padY * 2 + Math.max(1, nextLeafRow) * cfg.nodeHeight + Math.max(0, nextLeafRow - 1) * cfg.rowGap)
    const rootKids = visibleChildrenMap.get(tree.rootKey) || []
    if (computedHeight > anchorRootTopThreshold && rootKids.length > 0) {
      const firstChildY = posY.get(rootKids[0]) ?? cfg.padY
      const maxTopY = Math.max(cfg.padY, Math.floor(anchorRootTopThreshold * 0.45))
      posY.set(tree.rootKey, Math.max(cfg.padY, Math.min(firstChildY, maxTopY)))
    }
  }

  const xForDepth = (depth: number): number => {
    if (depth <= 0) return cfg.padX
    return cfg.padX + cfg.leadWidth + cfg.colGap + (depth - 1) * (cfg.nodeWidth + cfg.colGap)
  }

  const widthForDepth = (depth: number): number => (depth <= 0 ? cfg.leadWidth : cfg.nodeWidth)

  const positionedByKey = new Map<string, PositionedTreeNode>()
  const nodes: PositionedTreeNode[] = []
  let maxRight = 0
  let maxBottom = 0

  for (const k of visibleDfsOrder) {
    const raw = tree.byKey.get(k)!
    const depth = tree.depthByKey.get(k) ?? 0
    const x = xForDepth(depth)
    const y = posY.get(k) ?? cfg.padY
    const w = widthForDepth(depth)
    const h = cfg.nodeHeight
    const sub = subtreeMap.get(k) || {
      subtreeTotal: 0,
      subtreeRunning: 0,
      subtreeQuestions: 0,
      subtreeLastActiveAt: 0
    }
    const directKids = tree.childrenByKey.get(k) || []
    const visibleKids = visibleChildrenMap.get(k) || []

    const positioned: PositionedTreeNode = {
      node: raw,
      key: k,
      parentKey: tree.parentByKey.get(k) ?? null,
      depth,
      directChildCount: directKids.length,
      visibleChildCount: visibleKids.length,
      collapsed: effectiveCollapsed.has(k),
      isRunning: runningKeys.has(k),
      hasQuestion: pendingQuestionKeys.has(k),
      isSelected: k === selectedKey,
      onActivePath: activePathNodeKeys.has(k),
      latestDispatch: latestDispatchByKey.get(k) || null,
      role: roleByKey.get(k) || '',
      roleInferred: roleInferredByKey.get(k) || false,
      lastActiveAt: lastActiveAtByKey.get(k) || 0,
      subtreeTotal: sub.subtreeTotal,
      subtreeRunning: sub.subtreeRunning,
      subtreeQuestions: sub.subtreeQuestions,
      subtreeLastActiveAt: sub.subtreeLastActiveAt,
      x,
      y,
      width: w,
      height: h
    }

    positionedByKey.set(k, positioned)
    nodes.push(positioned)
    if (x + w > maxRight) maxRight = x + w
    if (y + h > maxBottom) maxBottom = y + h
  }

  // Build cubic Bezier edges & activePathEdgeIds
  const edges: TreeEdge[] = []
  const activePathEdgeIds = new Set<string>()

  for (const parent of nodes) {
    const kids = visibleChildrenMap.get(parent.key) || []
    for (const ck of kids) {
      const child = positionedByKey.get(ck)
      if (!child) continue
      const x1 = parent.x + parent.width
      const y1 = parent.y + parent.height / 2
      const x2 = child.x
      const y2 = child.y + child.height / 2
      const dx = Math.max(8, (x2 - x1) * 0.52)
      const path = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`
      const id = `${parent.key}->${child.key}`
      const onActivePath = activePathNodeKeys.has(parent.key) && activePathNodeKeys.has(child.key)
      if (onActivePath) activePathEdgeIds.add(id)
      const edgeRunning = child.isRunning || (child.collapsed && child.subtreeRunning > 0)
      const edgeQuestion = child.hasQuestion || (child.collapsed && child.subtreeQuestions > 0)

      edges.push({
        id,
        fromKey: parent.key,
        toKey: child.key,
        x1,
        y1,
        x2,
        y2,
        path,
        isRunning: edgeRunning,
        hasQuestion: edgeQuestion,
        onActivePath
      })
    }
  }

  return {
    nodes,
    edges,
    width: Math.ceil(maxRight + cfg.padX),
    height: Math.ceil(maxBottom + cfg.padY),
    rootKey: tree.rootKey,
    matchedCount,
    hasAnyRole,
    activePathNodeKeys,
    activePathEdgeIds,
    stats: {
      totalNodes: tree.dfsOrder.length,
      visibleNodes: nodes.length,
      maxDepth: tree.maxDepth,
      runningCount: runningKeysOrdered.length,
      questionCount: questionKeysOrdered.length,
      runningKeysOrdered,
      questionKeysOrdered
    },
    flatRows: nodes
  }
}
