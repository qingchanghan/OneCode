import type { AgentTeam, TeamDispatch, TeamNode } from '../../shared/types'

export type TopologyFilter = 'all' | 'running' | 'question'

export const TOPOLOGY_STORAGE_KEY = 'onecode.teamTopologyMode'
export const SMALL_TEAM_AUTO_EXPAND_LIMIT = 6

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

/** Spacious overlay preset for 12-25+ node inspection with project + latest dispatch preview. */
export const OVERLAY_LAYOUT_PRESET: Required<TreeLayoutOptions> = {
  leadWidth: 116,
  nodeWidth: 204,
  nodeHeight: 54,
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
  maxDepth: number
): Required<TreeLayoutOptions> {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) {
    return { ...COMPACT_LAYOUT_PRESET }
  }
  const available = Math.max(336, Math.floor(containerWidth - 12))
  if (maxDepth <= 1) {
    const padX = 10
    const leadWidth = 76
    const colGap = 24
    const nodeWidth = clamp(available - padX * 2 - leadWidth - colGap, 140, 220)
    return {
      ...COMPACT_LAYOUT_PRESET,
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
      padX,
      colGap,
      leadWidth,
      nodeWidth
    }
  }
  return { ...COMPACT_LAYOUT_PRESET }
}

interface NormalizedTree {
  rootKey: string | null
  byKey: Map<string, TeamNode>
  childrenByKey: Map<string, string[]>
  parentByKey: Map<string, string | null>
  depthByKey: Map<string, number>
  dfsOrder: string[]
  maxDepth: number
}

function normalizeTeamTree(team: Pick<AgentTeam, 'rootKey' | 'nodes'>): NormalizedTree {
  const rawNodes = Array.isArray(team.nodes) ? team.nodes : []
  const byKey = new Map<string, TeamNode>()
  const orderedKeys: string[] = []
  for (const n of rawNodes) {
    if (!n || !n.sessionKey || byKey.has(n.sessionKey)) continue
    byKey.set(n.sessionKey, n)
    orderedKeys.push(n.sessionKey)
  }

  if (orderedKeys.length === 0) {
    return {
      rootKey: null,
      byKey,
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
  team: Pick<AgentTeam, 'rootKey' | 'nodes' | 'dispatches'>,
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
    anchorRootTopThreshold
  } = params

  const cfg: Required<TreeLayoutOptions> = {
    ...COMPACT_LAYOUT_PRESET,
    ...layoutOverrides
  }

  const tree = normalizeTeamTree(team)
  if (!tree.rootKey) {
    return {
      nodes: [],
      edges: [],
      width: 0,
      height: 0,
      rootKey: null,
      matchedCount: 0,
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

  // Index latest dispatch per target sessionKey (O(D))
  const latestDispatchByKey = new Map<string, TeamDispatch>()
  for (const d of team.dispatches || []) {
    if (!d || !d.toKey) continue
    const prev = latestDispatchByKey.get(d.toKey)
    if (!prev || d.startedAt >= prev.startedAt) {
      latestDispatchByKey.set(d.toKey, d)
    }
  }

  // Full-tree bottom-up subtree summary (O(N))
  const subtreeMap = new Map<string, SubtreeSummary>()
  const runningKeysOrdered: string[] = []
  const questionKeysOrdered: string[] = []
  for (const k of tree.dfsOrder) {
    if (runningKeys.has(k)) runningKeysOrdered.push(k)
    if (pendingQuestionKeys.has(k)) questionKeysOrdered.push(k)
  }

  // Post-order traversal via reverse DFS order (since parents always precede children in pre-order)
  for (let i = tree.dfsOrder.length - 1; i >= 0; i--) {
    const k = tree.dfsOrder[i]
    const kids = tree.childrenByKey.get(k) || []
    let subtreeTotal = 0
    let subtreeRunning = 0
    let subtreeQuestions = 0
    for (const ck of kids) {
      const cSum = subtreeMap.get(ck) || { subtreeTotal: 0, subtreeRunning: 0, subtreeQuestions: 0 }
      subtreeTotal += 1 + cSum.subtreeTotal
      subtreeRunning += (runningKeys.has(ck) ? 1 : 0) + cSum.subtreeRunning
      subtreeQuestions += (pendingQuestionKeys.has(ck) ? 1 : 0) + cSum.subtreeQuestions
    }
    subtreeMap.set(k, { subtreeTotal, subtreeRunning, subtreeQuestions })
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
      const hay = `${n.alias} ${n.agent} ${n.host} ${n.project || ''}`.toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  }

  const keepKey = new Set<string>()
  let matchedCount = 0
  if (!filteringActive) {
    for (const k of tree.dfsOrder) keepKey.add(k)
    matchedCount = tree.dfsOrder.length
  } else {
    for (let i = tree.dfsOrder.length - 1; i >= 0; i--) {
      const k = tree.dfsOrder[i]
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
    const sub = subtreeMap.get(k) || { subtreeTotal: 0, subtreeRunning: 0, subtreeQuestions: 0 }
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
      subtreeTotal: sub.subtreeTotal,
      subtreeRunning: sub.subtreeRunning,
      subtreeQuestions: sub.subtreeQuestions,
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
