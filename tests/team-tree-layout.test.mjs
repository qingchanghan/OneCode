import assert from 'node:assert/strict'
import test from 'node:test'
import {
  COMPACT_LAYOUT_PRESET,
  COMPACT_ROLE_NODE_HEIGHT,
  DEFAULT_TEAM_WORKER_SPLIT_RATIO,
  MIN_INLINE_TOPOLOGY_HEIGHT,
  OVERLAY_LAYOUT_PRESET,
  canSwitchTeamToUnlimitedTurns,
  clampInlineTopologyHeight,
  clampTeamWorkerSplitRatio,
  computeAdaptiveCompactOptions,
  formatTeamTurnsBudget,
  getTeamAncestorChain,
  inferLegacyNodeRole,
  isGenericSectionHeading,
  isTeamTurnsExhausted,
  layoutTeamTree,
  normalizeEpochMs,
  normalizeNodeRole,
  resolveDefaultTopologyExpanded
} from '../desktop/src/renderer/lib/teamTreeLayout.ts'

function makeNode(id, alias, parentKey, depth, agent = 'Codex', project = '/workspace/OneCode') {
  return {
    sessionKey: `local\u001f${agent}\u001f${id}`,
    host: 'local',
    agent,
    sessionId: id,
    alias,
    parentKey,
    depth,
    project,
    allowSubspawn: depth < 2,
    addedAt: 1000 + depth
  }
}

function assertNoNodeOverlap(nodes) {
  for (let i = 0; i < nodes.length; i++) {
    const a = nodes[i]
    for (let j = i + 1; j < nodes.length; j++) {
      const b = nodes[j]
      const overlapX = a.x < b.x + b.width && a.x + a.width > b.x
      const overlapY = a.y < b.y + b.height && a.y + a.height > b.y
      assert.equal(
        overlapX && overlapY,
        false,
        `Nodes "${a.node.alias}" and "${b.node.alias}" overlap: (${a.x},${a.y},${a.width},${a.height}) vs (${b.x},${b.y},${b.width},${b.height})`
      )
    }
  }
}

test('empty team produces empty layout and zero stats', () => {
  const res = layoutTeamTree({ rootKey: '', nodes: [] })
  assert.deepEqual(res.nodes, [])
  assert.deepEqual(res.edges, [])
  assert.deepEqual(res.flatRows, [])
  assert.equal(res.width, 0)
  assert.equal(res.height, 0)
  assert.equal(res.rootKey, null)
  assert.equal(res.stats.totalNodes, 0)
  assert.equal(res.stats.visibleNodes, 0)
  assert.equal(res.stats.maxDepth, 0)
  assert.equal(res.matchedCount, 0)
  assert.equal(res.activePathNodeKeys.size, 0)
  assert.equal(res.activePathEdgeIds.size, 0)
})

test('single Lead team places root cleanly with zero edges', () => {
  const lead = makeNode('lead-0', 'Lead', null, 0, 'Antigravity')
  const res = layoutTeamTree(
    { rootKey: lead.sessionKey, nodes: [lead] },
    { selectedKey: lead.sessionKey }
  )
  assert.equal(res.nodes.length, 1)
  assert.equal(res.edges.length, 0)
  assert.equal(res.rootKey, lead.sessionKey)
  assert.equal(res.nodes[0].x, COMPACT_LAYOUT_PRESET.padX)
  assert.equal(res.nodes[0].y, COMPACT_LAYOUT_PRESET.padY)
  assert.equal(res.nodes[0].width, COMPACT_LAYOUT_PRESET.leadWidth)
  assert.equal(res.nodes[0].isSelected, true)
  assert.equal(res.nodes[0].onActivePath, true)
  assert.equal(res.width, COMPACT_LAYOUT_PRESET.padX * 2 + COMPACT_LAYOUT_PRESET.leadWidth)
  assert.equal(res.height, COMPACT_LAYOUT_PRESET.padY * 2 + COMPACT_LAYOUT_PRESET.nodeHeight)
  assert.equal(res.stats.maxDepth, 0)
})

test('3-level small team lays out LR columns within 410px width and highlights active ancestor path', () => {
  const lead = makeNode('l0', 'Lead', null, 0, 'Antigravity')
  const w1 = makeNode('w1', 'code-impl', lead.sessionKey, 1, 'Codex')
  const s1 = makeNode('s1', 'bench-verify', w1.sessionKey, 2, 'DeepSeek Harness')
  const s2 = makeNode('s2', 'edge-tests', w1.sessionKey, 2, 'Antigravity')
  const w2 = makeNode('w2', 'ui-review', lead.sessionKey, 1, 'Claude Code')

  const team = { rootKey: lead.sessionKey, nodes: [lead, w1, s1, s2, w2] }
  const res = layoutTeamTree(team, {
    selectedKey: s2.sessionKey,
    runningKeys: new Set([w1.sessionKey, s1.sessionKey]),
    pendingQuestionKeys: new Set([w2.sessionKey])
  })

  assert.equal(res.nodes.length, 5)
  assert.equal(res.edges.length, 4)
  assert.equal(res.stats.maxDepth, 2)
  assert.equal(res.stats.runningCount, 2)
  assert.equal(res.stats.questionCount, 1)
  assert.ok(res.width <= 410, `expected 3-level compact width <= 410, got ${res.width}`)
  assertNoNodeOverlap(res.nodes)

  const byKey = new Map(res.nodes.map((n) => [n.key, n]))
  const nLead = byKey.get(lead.sessionKey)
  const nW1 = byKey.get(w1.sessionKey)
  const nS1 = byKey.get(s1.sessionKey)
  const nS2 = byKey.get(s2.sessionKey)
  const nW2 = byKey.get(w2.sessionKey)

  // Strictly increasing X by depth
  assert.ok(nLead.x < nW1.x)
  assert.ok(nW1.x < nS1.x)
  assert.equal(nS1.x, nS2.x)
  assert.equal(nW1.x, nW2.x)

  // Parent vertically centered between its children
  assert.equal(nW1.y, (nS1.y + nS2.y) / 2)
  assert.equal(nLead.y, (nW1.y + nW2.y) / 2)

  // Cubic Bezier SVG paths
  for (const edge of res.edges) {
    assert.match(edge.path, /^M [\d.]+ [\d.]+ C [\d.]+ [\d.]+, [\d.]+ [\d.]+, [\d.]+ [\d.]+$/)
  }

  // Active ancestor path: Lead -> w1 -> s2 only
  assert.deepEqual(
    Array.from(res.activePathNodeKeys).sort(),
    [lead.sessionKey, w1.sessionKey, s2.sessionKey].sort()
  )
  assert.deepEqual(
    Array.from(res.activePathEdgeIds).sort(),
    [`${lead.sessionKey}->${w1.sessionKey}`, `${w1.sessionKey}->${s2.sessionKey}`].sort()
  )
  assert.equal(nW2.onActivePath, false)
  assert.equal(nS1.onActivePath, false)

  // Ancestor chain helper matches Lead -> w1 -> s2 order
  assert.deepEqual(
    getTeamAncestorChain(team, s2.sessionKey).map((n) => n.sessionKey),
    [lead.sessionKey, w1.sessionKey, s2.sessionKey]
  )
})

test('25-node large 3-level team has zero overlap and stays <= 410px in compact preset', () => {
  const lead = makeNode('lead', 'Lead', null, 0, 'Antigravity')
  const nodes = [lead]
  const agents = ['Codex', 'DeepSeek Harness', 'Antigravity', 'Claude Code']

  for (let i = 1; i <= 6; i++) {
    const worker = makeNode(`w-${i}`, `worker-${i}`, lead.sessionKey, 1, agents[i % agents.length])
    nodes.push(worker)
    for (let j = 1; j <= 3; j++) {
      const sub = makeNode(`s-${i}-${j}`, `sub-${i}-${j}`, worker.sessionKey, 2, agents[(i + j) % agents.length])
      nodes.push(sub)
    }
  }
  assert.equal(nodes.length, 25)

  const compactRes = layoutTeamTree(
    { rootKey: lead.sessionKey, nodes },
    { selectedKey: nodes[nodes.length - 1].sessionKey }
  )
  assert.equal(compactRes.nodes.length, 25)
  assert.equal(compactRes.edges.length, 24)
  assert.equal(compactRes.stats.totalNodes, 25)
  assert.equal(compactRes.stats.visibleNodes, 25)
  assert.ok(compactRes.width <= 410, `expected compact width <= 410, got ${compactRes.width}`)
  assertNoNodeOverlap(compactRes.nodes)

  const overlayRes = layoutTeamTree(
    { rootKey: lead.sessionKey, nodes },
    { layout: OVERLAY_LAYOUT_PRESET }
  )
  assert.equal(overlayRes.nodes.length, 25)
  assert.equal(overlayRes.nodes[0].height, OVERLAY_LAYOUT_PRESET.nodeHeight)
  assertNoNodeOverlap(overlayRes.nodes)
})

test('adaptive compact layout fits narrow (360px) and standard (420-680px) split panes without horizontal overflow', () => {
  const lead = makeNode('l0', 'Lead', null, 0)
  const w1 = makeNode('w1', 'worker-a', lead.sessionKey, 1)
  const s1 = makeNode('s1', 'sub-a1', w1.sessionKey, 2)
  const team = { rootKey: lead.sessionKey, nodes: [lead, w1, s1] }

  for (const width of [360, 400, 420, 480, 560, 680]) {
    const opts = computeAdaptiveCompactOptions(width, 2)
    const res = layoutTeamTree(team, { layout: opts })
    assert.ok(res.width <= width, `3-level width ${res.width} exceeded container width ${width}`)
    assertNoNodeOverlap(res.nodes)
  }

  for (const width of [360, 460, 620]) {
    const opts = computeAdaptiveCompactOptions(width, 1)
    const res = layoutTeamTree({ rootKey: lead.sessionKey, nodes: [lead, w1] }, { layout: opts })
    assert.ok(res.width <= width, `2-level width ${res.width} exceeded container width ${width}`)
  }
})

test('branch collapse hides descendants and bubbles subtreeTotal / subtreeRunning / subtreeQuestions upward', () => {
  const lead = makeNode('l0', 'Lead', null, 0)
  const w1 = makeNode('w1', 'backend-worker', lead.sessionKey, 1)
  const s1 = makeNode('s1', 'db-migration', w1.sessionKey, 2)
  const s2 = makeNode('s2', 'auth-fix', w1.sessionKey, 2)
  const s3 = makeNode('s3', 'cache-bench', w1.sessionKey, 2)
  const w2 = makeNode('w2', 'docs-worker', lead.sessionKey, 1)

  const team = { rootKey: lead.sessionKey, nodes: [lead, w1, s1, s2, s3, w2] }
  const res = layoutTeamTree(team, {
    selectedKey: s2.sessionKey,
    runningKeys: new Set([s1.sessionKey]),
    pendingQuestionKeys: new Set([s2.sessionKey]),
    collapsedKeys: new Set([w1.sessionKey])
  })

  // s1, s2, s3 hidden while totalNodes stays 6
  assert.equal(res.stats.totalNodes, 6)
  assert.equal(res.stats.visibleNodes, 3)
  assert.equal(res.nodes.length, 3)
  assert.equal(res.edges.length, 2)

  const nW1 = res.nodes.find((n) => n.key === w1.sessionKey)
  assert.equal(nW1.collapsed, true)
  assert.equal(nW1.directChildCount, 3)
  assert.equal(nW1.visibleChildCount, 0)
  assert.equal(nW1.isRunning, false)
  assert.equal(nW1.hasQuestion, false)
  assert.equal(nW1.subtreeTotal, 3)
  assert.equal(nW1.subtreeRunning, 1)
  assert.equal(nW1.subtreeQuestions, 1)
  assert.equal(nW1.onActivePath, true)

  // Incoming edge Lead -> w1 bubbles both running & question status and stays on active path
  const edgeToW1 = res.edges.find((e) => e.toKey === w1.sessionKey)
  assert.equal(edgeToW1.isRunning, true)
  assert.equal(edgeToW1.hasQuestion, true)
  assert.equal(edgeToW1.onActivePath, true)
  assert.ok(res.activePathEdgeIds.has(`${lead.sessionKey}->${w1.sessionKey}`))
})

test('status filter and search preserve ancestor chain and surface collapsed matching descendants', () => {
  const lead = makeNode('l0', 'Lead', null, 0, 'Antigravity')
  const w1 = makeNode('w1', 'api-worker', lead.sessionKey, 1, 'Codex', '/repo/api')
  const s1 = makeNode('s1', 'ws-reconnect', w1.sessionKey, 2, 'DeepSeek Harness', '/repo/api')
  const w2 = makeNode('w2', 'idle-worker', lead.sessionKey, 1, 'Claude Code', '/repo/docs')

  const team = { rootKey: lead.sessionKey, nodes: [lead, w1, s1, w2] }

  const qRes = layoutTeamTree(team, {
    pendingQuestionKeys: new Set([s1.sessionKey]),
    collapsedKeys: new Set([w1.sessionKey]),
    filter: 'question'
  })
  assert.deepEqual(
    qRes.nodes.map((n) => n.key),
    [lead.sessionKey, w1.sessionKey, s1.sessionKey]
  )
  assert.equal(qRes.matchedCount, 1)

  const emptyQRes = layoutTeamTree(team, {
    pendingQuestionKeys: new Set(),
    filter: 'question'
  })
  assert.equal(emptyQRes.matchedCount, 0)

  const searchRes = layoutTeamTree(team, {
    collapsedKeys: new Set([w1.sessionKey]),
    searchQuery: 'reconnect'
  })
  assert.deepEqual(
    searchRes.nodes.map((n) => n.key),
    [lead.sessionKey, w1.sessionKey, s1.sessionKey]
  )
  assert.equal(searchRes.matchedCount, 1)

  // Host matching (including Lead & Workers) and zero-match search
  const remoteLead = { ...lead, host: 'gpu-cluster-01' }
  const hostTeam = { rootKey: remoteLead.sessionKey, nodes: [remoteLead, w1, s1, w2] }
  const hostLeadMatch = layoutTeamTree(hostTeam, { searchQuery: 'gpu-cluster-01' })
  assert.equal(hostLeadMatch.matchedCount, 1)
  assert.deepEqual(hostLeadMatch.nodes.map((n) => n.key), [remoteLead.sessionKey])

  const noMatch = layoutTeamTree(hostTeam, { searchQuery: 'does-not-exist-xyz' })
  assert.equal(noMatch.matchedCount, 0)
})

test('anchorRootTopThreshold keeps small teams and overlay centered, while anchoring large inline trees near top', () => {
  // Small 5-node team (height <= 220): stays centered even with anchorRootTopThreshold=220
  const sLead = makeNode('sl0', 'Lead', null, 0)
  const sw1 = makeNode('sw1', 'w1', sLead.sessionKey, 1)
  const ss1 = makeNode('ss1', 's1', sw1.sessionKey, 2)
  const ss2 = makeNode('ss2', 's2', sw1.sessionKey, 2)
  const sw2 = makeNode('sw2', 'w2', sLead.sessionKey, 1)
  const smallTeam = { rootKey: sLead.sessionKey, nodes: [sLead, sw1, ss1, ss2, sw2] }
  const smallCentered = layoutTeamTree(smallTeam)
  const smallInline = layoutTeamTree(smallTeam, { anchorRootTopThreshold: 220 })
  assert.ok(smallInline.height <= 220)
  assert.equal(
    smallInline.nodes.find((n) => n.key === sLead.sessionKey).y,
    smallCentered.nodes.find((n) => n.key === sLead.sessionKey).y
  )

  // Large 18-node team (height > 220): overlay stays centered, inline anchors Lead near top aligned with first L1
  const lead = makeNode('lg0', 'Lead', null, 0)
  const nodes = [lead]
  const l1Keys = []
  for (let i = 1; i <= 6; i++) {
    const w = makeNode(`lg-w${i}`, `worker-${i}`, lead.sessionKey, 1)
    nodes.push(w)
    l1Keys.push(w.sessionKey)
    for (let j = 1; j <= (i <= 5 ? 2 : 1); j++) {
      nodes.push(makeNode(`lg-s${i}-${j}`, `sub-${i}-${j}`, w.sessionKey, 2))
    }
  }
  const largeTeam = { rootKey: lead.sessionKey, nodes }

  const overlayRes = layoutTeamTree(largeTeam, { layout: OVERLAY_LAYOUT_PRESET })
  const ovByKey = new Map(overlayRes.nodes.map((n) => [n.key, n]))
  assert.equal(
    ovByKey.get(lead.sessionKey).y,
    (ovByKey.get(l1Keys[0]).y + ovByKey.get(l1Keys[l1Keys.length - 1]).y) / 2
  )

  const inlineRes = layoutTeamTree(largeTeam, { anchorRootTopThreshold: 220 })
  assert.ok(inlineRes.height > 220)
  assertNoNodeOverlap(inlineRes.nodes)
  const inByKey = new Map(inlineRes.nodes.map((n) => [n.key, n]))
  const inLead = inByKey.get(lead.sessionKey)
  const inFirstL1 = inByKey.get(l1Keys[0])
  assert.equal(inLead.y, inFirstL1.y)
  assert.ok(inLead.y <= Math.floor(220 * 0.45))
  // Outgoing edges from Lead start from the anchored Lead center
  const leadEdges = inlineRes.edges.filter((e) => e.fromKey === lead.sessionKey)
  assert.equal(leadEdges.length, 6)
  for (const e of leadEdges) {
    assert.equal(e.y1, inLead.y + inLead.height / 2)
  }

  // Extreme heavy first branch (10 L2 children under first L1): Lead clamps to upper viewport <= floor(220 * 0.45)
  const hLead = makeNode('h0', 'Lead', null, 0)
  const hw1 = makeNode('hw1', 'heavy-w1', hLead.sessionKey, 1)
  const heavyNodes = [hLead, hw1]
  for (let j = 1; j <= 10; j++) {
    heavyNodes.push(makeNode(`hs-${j}`, `heavy-sub-${j}`, hw1.sessionKey, 2))
  }
  const heavyRes = layoutTeamTree({ rootKey: hLead.sessionKey, nodes: heavyNodes }, { anchorRootTopThreshold: 220 })
  assertNoNodeOverlap(heavyRes.nodes)
  const hLeadNode = heavyRes.nodes.find((n) => n.key === hLead.sessionKey)
  assert.equal(hLeadNode.y, Math.floor(220 * 0.45))
})

test('smart default expansion policy auto-expands <= 6 nodes and respects saved user preference', () => {
  assert.equal(resolveDefaultTopologyExpanded(1, null), true)
  assert.equal(resolveDefaultTopologyExpanded(6, null), true)
  assert.equal(resolveDefaultTopologyExpanded(7, null), false)
  assert.equal(resolveDefaultTopologyExpanded(23, null), false)
  assert.equal(resolveDefaultTopologyExpanded(23, 'expanded'), true)
  assert.equal(resolveDefaultTopologyExpanded(3, 'collapsed'), false)
})

test('handles orphan nodes, cycles, duplicate keys, and picks latest dispatch per node', () => {
  const lead = makeNode('l0', 'Lead', null, 0)
  const orphan = makeNode('orphan-1', 'orphan-worker', 'missing-parent-key', 1)
  const cycA = makeNode('cyc-a', 'cycle-a', 'local\u001fCodex\u001fcyc-b', 1)
  const cycB = makeNode('cyc-b', 'cycle-b', 'local\u001fCodex\u001fcyc-a', 2)

  const team = {
    rootKey: lead.sessionKey,
    nodes: [lead, orphan, orphan, cycA, cycB],
    dispatches: [
      {
        id: 'd1',
        fromAlias: 'Lead',
        fromKey: lead.sessionKey,
        toAlias: orphan.alias,
        toKey: orphan.sessionKey,
        turn: 1,
        text: 'older',
        status: 'completed',
        replySummary: 'old summary',
        startedAt: 100
      },
      {
        id: 'd2',
        fromAlias: 'Lead',
        fromKey: lead.sessionKey,
        toAlias: orphan.alias,
        toKey: orphan.sessionKey,
        turn: 2,
        text: 'newer',
        status: 'running',
        replySummary: 'latest summary',
        startedAt: 200
      }
    ]
  }

  const res = layoutTeamTree(team)
  assert.equal(res.nodes.length, 4)
  assertNoNodeOverlap(res.nodes)
  const positionedOrphan = res.nodes.find((n) => n.key === orphan.sessionKey)
  assert.equal(positionedOrphan.parentKey, lead.sessionKey)
  assert.equal(positionedOrphan.latestDispatch?.id, 'd2')
  assert.equal(positionedOrphan.latestDispatch?.replySummary, 'latest summary')
})

test('normalizeEpochMs converts seconds to milliseconds and zeroes invalid timestamps', () => {
  assert.equal(normalizeEpochMs(1_700_000_000), 1_700_000_000_000)
  assert.equal(normalizeEpochMs(1_700_000_000_500), 1_700_000_000_500)
  assert.equal(normalizeEpochMs(0), 0)
  assert.equal(normalizeEpochMs(-123), 0)
  assert.equal(normalizeEpochMs(null), 0)
  assert.equal(normalizeEpochMs(undefined), 0)
  assert.equal(normalizeEpochMs(Number.NaN), 0)
  assert.equal(normalizeEpochMs(Number.POSITIVE_INFINITY), 0)
})

test('sorts siblings by running -> pending question -> LRU descending, with L2 bubbling up to L1', () => {
  const lead = { ...makeNode('l0', 'Lead', null, 0), addedAt: 1_700_000_000_000 }
  // wIdleFresh: very recent idle worker
  const wIdleFresh = { ...makeNode('w-fresh', 'idle-fresh', lead.sessionKey, 1), addedAt: 1_700_000_900_000 }
  // wQuestion: older pending-question worker
  const wQuestion = { ...makeNode('w-q', 'need-answer', lead.sessionKey, 1), addedAt: 1_700_000_200_000 }
  // wRunningDirect: older directly running worker
  const wRunningDirect = { ...makeNode('w-run', 'running-l1', lead.sessionKey, 1), addedAt: 1_700_000_300_000 }
  // wRunningSubParent: oldest L1, idle itself, but has a running L2 child with newer timestamp than wRunningDirect
  const wRunningSubParent = { ...makeNode('w-subrun', 'parent-of-running-l2', lead.sessionKey, 1), addedAt: 1_700_000_050_000 }
  const sIdleOld = { ...makeNode('s-old', 'sub-idle-old', wRunningSubParent.sessionKey, 2), addedAt: 1_700_000_060_000 }
  const sQuestion = { ...makeNode('s-q', 'sub-question', wRunningSubParent.sessionKey, 2), addedAt: 1_700_000_070_000 }
  const sRunning = { ...makeNode('s-run', 'sub-running', wRunningSubParent.sessionKey, 2), addedAt: 1_700_000_800_000 }
  const sIdleRecent = { ...makeNode('s-recent', 'sub-idle-recent', wRunningSubParent.sessionKey, 2), addedAt: 1_700_000_700_000 }

  const team = {
    rootKey: lead.sessionKey,
    nodes: [lead, wIdleFresh, wQuestion, wRunningDirect, wRunningSubParent, sIdleOld, sQuestion, sRunning, sIdleRecent]
  }

  const res = layoutTeamTree(team, {
    runningKeys: new Set([wRunningDirect.sessionKey, sRunning.sessionKey]),
    pendingQuestionKeys: new Set([wQuestion.sessionKey, sQuestion.sessionKey])
  })

  // L1 order:
  // 1) wRunningSubParent (running via L2 AND also has pending question via L2! -> running=1, question=1)
  // 2) wRunningDirect (running=1, question=0)
  // 3) wQuestion (running=0, question=1)
  // 4) wIdleFresh (running=0, question=0, newest idle)
  const l1Order = res.nodes.filter((n) => n.depth === 1).map((n) => n.key)
  assert.deepEqual(l1Order, [
    wRunningSubParent.sessionKey,
    wRunningDirect.sessionKey,
    wQuestion.sessionKey,
    wIdleFresh.sessionKey
  ])

  // Visual Y strictly increases top-to-bottom matching the sorted L1 order
  const l1Ys = res.nodes.filter((n) => n.depth === 1).map((n) => n.y)
  for (let i = 1; i < l1Ys.length; i++) {
    assert.ok(l1Ys[i] > l1Ys[i - 1], `expected L1 Y to increase monotonically: ${l1Ys}`)
  }

  // L2 siblings under wRunningSubParent also strictly follow running -> question -> LRU desc
  const l2Order = res.nodes.filter((n) => n.depth === 2).map((n) => n.key)
  assert.deepEqual(l2Order, [
    sRunning.sessionKey,
    sQuestion.sessionKey,
    sIdleRecent.sessionKey,
    sIdleOld.sessionKey
  ])

  // flatRows and stats.*KeysOrdered follow the exact same sorted DFS order
  assert.deepEqual(res.stats.runningKeysOrdered, [sRunning.sessionKey, wRunningDirect.sessionKey])
  assert.deepEqual(res.stats.questionKeysOrdered, [sQuestion.sessionKey, wQuestion.sessionKey])
  assert.deepEqual(
    res.flatRows.map((n) => n.key),
    [
      lead.sessionKey,
      wRunningSubParent.sessionKey,
      sRunning.sessionKey,
      sQuestion.sessionKey,
      sIdleRecent.sessionKey,
      sIdleOld.sessionKey,
      wRunningDirect.sessionKey,
      wQuestion.sessionKey,
      wIdleFresh.sessionKey
    ]
  )
})

test('idle siblings sort by LRU descending across mixed sec/ms timestamps, fromKey/toKey dispatches, L2 bubbling, and addedAt', () => {
  const lead = { ...makeNode('l0', 'Lead', null, 0), addedAt: 1_700_000_000_000 }
  // wAddedOnly: only addedAt = 1700000100s -> 1700000100000ms
  const wAddedOnly = { ...makeNode('w-added', 'added-only', lead.sessionKey, 1), addedAt: 1_700_000_100 }
  // wFromDispatch: active via dispatch.fromKey finishedAt = 1700000400000ms
  const wFromDispatch = { ...makeNode('w-from', 'from-dispatch', lead.sessionKey, 1), addedAt: 1_700_000_010_000 }
  // wSessionSec: active via sessionUpdatedAtByKey in seconds = 1700000500s -> 1700000500000ms
  const wSessionSec = { ...makeNode('w-sec', 'session-sec', lead.sessionKey, 1), addedAt: 1_700_000_020_000 }
  // wSubBubble: old itself (no dispatch with fromKey/toKey on wSubBubble),
  // but its L2 child updated via sessionUpdatedAtByKey at 1700000600000ms -> bubbles up purely via subtreeLastActiveAt!
  const wSubBubble = { ...makeNode('w-bubble', 'bubble-parent', lead.sessionKey, 1), addedAt: 1_700_000_005_000 }
  const sRecentChild = { ...makeNode('s-child', 'recent-child', wSubBubble.sessionKey, 2), addedAt: 1_700_000_006_000 }
  // wToDispatch: active via dispatch.toKey startedAt = 1700000300000ms (no finishedAt)
  const wToDispatch = { ...makeNode('w-to', 'to-dispatch', lead.sessionKey, 1), addedAt: 1_700_000_015_000 }

  const team = {
    rootKey: lead.sessionKey,
    nodes: [lead, wAddedOnly, wFromDispatch, wSessionSec, wSubBubble, sRecentChild, wToDispatch],
    dispatches: [
      {
        id: 'd-from',
        fromAlias: wFromDispatch.alias,
        fromKey: wFromDispatch.sessionKey,
        toAlias: 'someone',
        toKey: 'other-key',
        turn: 1,
        text: 'delegated',
        status: 'completed',
        startedAt: 1_700_000_250_000,
        finishedAt: 1_700_000_400_000
      },
      {
        id: 'd-to',
        fromAlias: 'Lead',
        fromKey: lead.sessionKey,
        toAlias: wToDispatch.alias,
        toKey: wToDispatch.sessionKey,
        turn: 2,
        text: 'started',
        status: 'completed',
        startedAt: 1_700_000_300_000
      }
    ]
  }

  const res = layoutTeamTree(team, {
    sessionUpdatedAtByKey: new Map([
      [wSessionSec.sessionKey, 1_700_000_500], // seconds -> 1_700_000_500_000 ms
      [sRecentChild.sessionKey, 1_700_000_600_000] // ms on L2 child -> bubbles up to wSubBubble
    ])
  })

  const l1Nodes = res.nodes.filter((n) => n.depth === 1)
  assert.deepEqual(
    l1Nodes.map((n) => n.key),
    [
      wSubBubble.sessionKey,    // 1_700_000_600_000 (bubbled strictly from sRecentChild)
      wSessionSec.sessionKey,   // 1_700_000_500_000 (seconds normalized to ms)
      wFromDispatch.sessionKey, // 1_700_000_400_000 (fromKey finishedAt)
      wToDispatch.sessionKey,   // 1_700_000_300_000 (toKey startedAt)
      wAddedOnly.sessionKey     // 1_700_000_100_000 (addedAt seconds normalized to ms)
    ]
  )
  assert.equal(l1Nodes[0].lastActiveAt, 1_700_000_005_000)
  assert.equal(l1Nodes[0].subtreeLastActiveAt, 1_700_000_600_000)
  assert.equal(l1Nodes[1].lastActiveAt, 1_700_000_500_000)
  assert.equal(l1Nodes[4].lastActiveAt, 1_700_000_100_000)
})

test('changing selectedKey never reorders nodes and equal timestamps preserve original insertion order', () => {
  const lead = { ...makeNode('l0', 'Lead', null, 0), addedAt: 1_700_000_000_000 }
  const wA = { ...makeNode('w-a', 'alpha', lead.sessionKey, 1), addedAt: 1_700_000_100_000 }
  const wB = { ...makeNode('w-b', 'beta', lead.sessionKey, 1), addedAt: 1_700_000_100_000 }
  const wC = { ...makeNode('w-c', 'gamma', lead.sessionKey, 1), addedAt: 1_700_000_100_000 }
  const team = { rootKey: lead.sessionKey, nodes: [lead, wA, wB, wC] }

  const selA = layoutTeamTree(team, { selectedKey: wA.sessionKey })
  const selC = layoutTeamTree(team, { selectedKey: wC.sessionKey })
  const selNone = layoutTeamTree(team, { selectedKey: null })

  const expected = [lead.sessionKey, wA.sessionKey, wB.sessionKey, wC.sessionKey]
  assert.deepEqual(selA.nodes.map((n) => n.key), expected)
  assert.deepEqual(selC.nodes.map((n) => n.key), expected)
  assert.deepEqual(selNone.nodes.map((n) => n.key), expected)
  assert.deepEqual(
    selA.nodes.map((n) => n.y),
    selC.nodes.map((n) => n.y)
  )
})

test('clampTeamWorkerSplitRatio enforces >=300px guardrails on both sides and handles narrow/invalid inputs', () => {
  // Standard 1000px split container: minWorker=300 (0.3), minLead=300 (maxWorker=700 -> 0.7)
  assert.equal(clampTeamWorkerSplitRatio(0.46, 1000), 0.46)
  assert.equal(clampTeamWorkerSplitRatio(0.1, 1000), 0.3)
  assert.equal(clampTeamWorkerSplitRatio(0.95, 1000), 0.7)

  // Very wide 2000px container respects [0.2, 0.8] ratio ceiling
  assert.equal(clampTeamWorkerSplitRatio(0.05, 2000), 0.2)
  assert.equal(clampTeamWorkerSplitRatio(0.95, 2000), 0.8)

  // Narrow container (<= 600px) falls back gracefully to [0.35, 0.65] so neither pane disappears
  assert.equal(clampTeamWorkerSplitRatio(0.05, 520), 0.35)
  assert.equal(clampTeamWorkerSplitRatio(0.95, 520), 0.65)
  assert.equal(clampTeamWorkerSplitRatio(0.46, 520), 0.46)

  // Non-finite ratio falls back to default 0.46
  assert.equal(clampTeamWorkerSplitRatio(Number.NaN, 1000), DEFAULT_TEAM_WORKER_SPLIT_RATIO)
  assert.equal(clampTeamWorkerSplitRatio(Number.POSITIVE_INFINITY, 0), DEFAULT_TEAM_WORKER_SPLIT_RATIO)
})

test('clampInlineTopologyHeight respects min 96px, 65% cap, and 180px remaining transcript budget', () => {
  // 800px tall Worker pane, 62px header chrome:
  // 65% = 520, remaining budget = 800 - 62 - 180 = 558 -> maxAllowed = 520
  assert.equal(clampInlineTopologyHeight(40, 800, 62), MIN_INLINE_TOPOLOGY_HEIGHT)
  assert.equal(clampInlineTopologyHeight(320, 800, 62), 320)
  assert.equal(clampInlineTopologyHeight(700, 800, 62), 520)

  // Shorter 500px pane, 62px header chrome:
  // 65% = 325, remaining budget = 500 - 62 - 180 = 258 -> maxAllowed = 258 (guarantees >=180px below)
  assert.equal(clampInlineTopologyHeight(400, 500, 62), 258)

  // Very short 300px pane: never drops below minHeight (96px)
  assert.equal(clampInlineTopologyHeight(200, 300, 62), MIN_INLINE_TOPOLOGY_HEIGHT)

  // Unmeasured paneHeight (0): falls back cleanly into [96, 520]
  assert.equal(clampInlineTopologyHeight(40, 0, 62), MIN_INLINE_TOPOLOGY_HEIGHT)
  assert.equal(clampInlineTopologyHeight(260, 0, 62), 260)
  assert.equal(clampInlineTopologyHeight(900, 0, 62), 520)
})

test('upward dispatches boost reporting Worker in LRU order without overwriting Lead or parent latestDispatch', () => {
  const lead = { ...makeNode('l0', 'Lead', null, 0), addedAt: 1_700_000_000_000 }
  const wRecentDownward = { ...makeNode('w-down', 'downward-worker', lead.sessionKey, 1), addedAt: 1_700_000_200_000 }
  const wUpwardReporter = { ...makeNode('w-up', 'upward-reporter', lead.sessionKey, 1), addedAt: 1_700_000_050_000 }
  const sUpwardChild = { ...makeNode('s-up', 'sub-reporter', wRecentDownward.sessionKey, 2), addedAt: 1_700_000_060_000 }

  const team = {
    rootKey: lead.sessionKey,
    nodes: [lead, wRecentDownward, wUpwardReporter, sUpwardChild],
    dispatches: [
      {
        id: 'd-down-1',
        fromAlias: 'Lead',
        fromKey: lead.sessionKey,
        toAlias: wRecentDownward.alias,
        toKey: wRecentDownward.sessionKey,
        turn: 1,
        direction: 'downward',
        text: 'implement core feature',
        status: 'completed',
        replySummary: 'core feature done',
        startedAt: 1_700_000_250_000,
        finishedAt: 1_700_000_300_000
      },
      {
        id: 'd-up-sub',
        fromAlias: sUpwardChild.alias,
        fromKey: sUpwardChild.sessionKey,
        toAlias: wRecentDownward.alias,
        toKey: wRecentDownward.sessionKey,
        turn: 2,
        direction: 'upward',
        text: 'subagent async progress report',
        status: 'delivered',
        startedAt: 1_700_000_350_000,
        finishedAt: 1_700_000_400_000
      },
      {
        id: 'd-up-worker',
        fromAlias: wUpwardReporter.alias,
        fromKey: wUpwardReporter.sessionKey,
        toAlias: 'Lead',
        toKey: lead.sessionKey,
        turn: 3,
        direction: 'upward',
        text: 'worker async report to lead',
        status: 'queued',
        startedAt: 1_700_000_500_000
      }
    ]
  }

  const res = layoutTeamTree(team)
  const byKey = new Map(res.nodes.map((n) => [n.key, n]))

  // wUpwardReporter (500s) floats above wRecentDownward (400s via child's upward report)
  const l1Keys = res.nodes.filter((n) => n.depth === 1).map((n) => n.key)
  assert.deepEqual(l1Keys, [wUpwardReporter.sessionKey, wRecentDownward.sessionKey])

  // Lead's latestDispatch is NOT polluted by wUpwardReporter's upward report
  assert.equal(byKey.get(lead.sessionKey).latestDispatch, null)
  assert.equal(byKey.get(lead.sessionKey).lastActiveAt, 1_700_000_500_000)

  // wRecentDownward retains its downward latestDispatch rather than being overwritten by subagent upward report
  assert.equal(byKey.get(wRecentDownward.sessionKey).latestDispatch?.id, 'd-down-1')
  assert.equal(byKey.get(wRecentDownward.sessionKey).subtreeLastActiveAt, 1_700_000_400_000)
  assert.equal(byKey.get(wUpwardReporter.sessionKey).lastActiveAt, 1_700_000_500_000)
})

test('node role adapts inline card height, trims whitespace, avoids overlap, and supports searchQuery matching', () => {
  assert.equal(normalizeNodeRole('  树形拓扑图与交互组件  '), '树形拓扑图与交互组件')
  assert.equal(normalizeNodeRole('   '), '')
  assert.equal(normalizeNodeRole(undefined), '')

  // Whitespace-only role is treated as unset -> keeps ultra-compact 28px height
  const leadBlank = { ...makeNode('l0', 'Lead', null, 0), role: '   ' }
  const wBlank = makeNode('w1', 'worker-1', leadBlank.sessionKey, 1)
  const noRoleRes = layoutTeamTree({ rootKey: leadBlank.sessionKey, nodes: [leadBlank, wBlank] })
  assert.equal(noRoleRes.hasAnyRole, false)
  assert.equal(noRoleRes.nodes[0].height, COMPACT_LAYOUT_PRESET.nodeHeight)
  assert.equal(noRoleRes.nodes[0].role, '')

  // Mixed team where some nodes carry role -> auto-expands inline card height to COMPACT_ROLE_NODE_HEIGHT (40px)
  const lead = { ...makeNode('rl0', 'Lead', null, 0), role: '  主控调度与验收  ' }
  const w1 = { ...makeNode('rw1', 'ui-worker', lead.sessionKey, 1), role: '树形拓扑图与分屏交互' }
  const s1 = { ...makeNode('rs1', 'svg-sub', w1.sessionKey, 2), role: 'LR 贝塞尔连线算法' }
  const w2 = makeNode('rw2', 'misc-worker', lead.sessionKey, 1) // no role
  const team = { rootKey: lead.sessionKey, nodes: [lead, w1, s1, w2] }

  const withRoleRes = layoutTeamTree(team)
  assert.equal(withRoleRes.hasAnyRole, true)
  assert.equal(withRoleRes.nodes[0].height, COMPACT_ROLE_NODE_HEIGHT)
  assertNoNodeOverlap(withRoleRes.nodes)

  const byKey = new Map(withRoleRes.nodes.map((n) => [n.key, n]))
  assert.equal(byKey.get(lead.sessionKey).role, '主控调度与验收')
  assert.equal(byKey.get(w1.sessionKey).role, '树形拓扑图与分屏交互')
  assert.equal(byKey.get(w2.sessionKey).role, '')

  // Adaptive compact helper also propagates hasRoles -> COMPACT_ROLE_NODE_HEIGHT while staying within width
  const adaptiveRoleOpts = computeAdaptiveCompactOptions(460, 2, true)
  assert.equal(adaptiveRoleOpts.nodeHeight, COMPACT_ROLE_NODE_HEIGHT)
  const adaptiveRes = layoutTeamTree(team, { layout: adaptiveRoleOpts })
  assert.ok(adaptiveRes.width <= 460)
  assertNoNodeOverlap(adaptiveRes.nodes)

  // searchQuery matches role keywords even inside collapsed branches and keeps ancestor chain connected
  const roleSearch = layoutTeamTree(team, {
    collapsedKeys: new Set([w1.sessionKey]),
    searchQuery: '贝塞尔连线'
  })
  assert.equal(roleSearch.matchedCount, 1)
  assert.deepEqual(
    roleSearch.nodes.map((n) => n.key),
    [lead.sessionKey, w1.sessionKey, s1.sessionKey]
  )

  // Overlay layout accommodates 3-line role cards with zero overlap
  const overlayRoleRes = layoutTeamTree(team, { layout: OVERLAY_LAYOUT_PRESET })
  assert.equal(overlayRoleRes.nodes[0].height, OVERLAY_LAYOUT_PRESET.nodeHeight)
  assertNoNodeOverlap(overlayRoleRes.nodes)
})

test('inferLegacyNodeRole and layoutTeamTree infer concise roles from earliest downward dispatch or session title without overriding explicit empty role', () => {
  // 1) Explicit string roles (including "" cleared by user) are NEVER overridden by fallback inference
  assert.equal(
    inferLegacyNodeRole({ alias: 'ui-worker', depth: 1, role: '显式前端职责' }, '请负责重构后端', '旧会话标题', 'OneCode Team'),
    '显式前端职责'
  )
  assert.equal(
    inferLegacyNodeRole({ alias: 'ui-worker', depth: 1, role: '' }, '请负责重构后端', '修复并发锁 · OneCode Team', 'OneCode Team'),
    ''
  )
  assert.equal(
    inferLegacyNodeRole({ alias: 'Lead', depth: 0, role: undefined }, '请负责统筹', '主会话标题', 'OneCode Team'),
    ''
  )

  // 2) Dispatch text cleaning: strips [OneCode Team] wrapper, boilerplate openers, Markdown, and truncates to <=36 chars
  assert.equal(
    inferLegacyNodeRole(
      { alias: 'team-ui-worker', depth: 1 },
      '[OneCode Team · From「Lead」· 第 1 轮]\n你是 OneCode 开发团队的前端协作栏 Worker（team-ui-worker），负责实现 **树形节点图** 与 `SVG` 布局。\n\n[协作提醒: depth=1/2]',
      'team-ui-worker · OneCode Agent Team',
      'OneCode Agent Team'
    ),
    '实现 树形节点图 与 SVG 布局'
  )
  const longInferred = inferLegacyNodeRole(
    { alias: 'w', depth: 1 },
    '请负责重构全量并发调度队列死锁检测超时退避策略以及端到端压测回归验证与文档归档任务',
    null,
    'Team'
  )
  assert.ok(longInferred.length <= 36)
  assert.ok(longInferred.endsWith('…'))

  // 3) Session title fallback: filters placeholder / alias-only / teamTitle-only, strips "· <teamTitle>"
  assert.equal(
    inferLegacyNodeRole({ alias: 'mem-worker', depth: 1 }, null, '修复 GPU 显存泄漏 · dspark refine team', 'dspark refine team'),
    '修复 GPU 显存泄漏'
  )
  assert.equal(
    inferLegacyNodeRole({ alias: 'empty-worker', depth: 1 }, null, '新会话（尚无消息）', 'dspark refine team'),
    ''
  )
  assert.equal(
    inferLegacyNodeRole({ alias: 'team-ui-worker', depth: 1 }, null, 'team-ui-worker · OneCode Agent Team', 'OneCode Agent Team'),
    ''
  )
  assert.equal(
    inferLegacyNodeRole({ alias: 'dspark-worker', depth: 1 }, null, 'dspark refine team', 'dspark refine team'),
    ''
  )

  // 4) Full layoutTeamTree integration on a legacy team (no saved roles except one explicitly cleared "")
  const lead = makeNode('lg-l0', 'Lead', null, 0, 'Antigravity')
  const wFromDispatch = makeNode('lg-w1', 'sched-worker', lead.sessionKey, 1, 'Codex')
  const sFromTitle = makeNode('lg-s1', 'mem-sub', wFromDispatch.sessionKey, 2, 'DeepSeek Harness')
  const wCleared = { ...makeNode('lg-w2', 'cleared-worker', lead.sessionKey, 1, 'Claude Code'), role: '' }
  const wEmptyTitle = makeNode('lg-w3', 'fresh-worker', lead.sessionKey, 1, 'Codex')

  const legacyTeam = {
    rootKey: lead.sessionKey,
    title: 'dspark refine team',
    nodes: [lead, wFromDispatch, sFromTitle, wCleared, wEmptyTitle],
    dispatches: [
      {
        id: 'd-later',
        fromAlias: 'Lead',
        fromKey: lead.sessionKey,
        toAlias: wFromDispatch.alias,
        toKey: wFromDispatch.sessionKey,
        turn: 12,
        direction: 'downward',
        text: '顺手修一下拼写错误',
        status: 'completed',
        startedAt: 1_700_000_500_000
      },
      {
        id: 'd-earliest',
        fromAlias: 'Lead',
        fromKey: lead.sessionKey,
        toAlias: wFromDispatch.alias,
        toKey: wFromDispatch.sessionKey,
        turn: 1,
        direction: 'downward',
        text: '[OneCode Team · From「Lead」· 第 1 轮]\n请负责重构并发调度器与死锁排查。',
        status: 'completed',
        startedAt: 1_700_000_100_000
      },
      {
        id: 'd-upward-earlier',
        fromAlias: wFromDispatch.alias,
        fromKey: wFromDispatch.sessionKey,
        toAlias: 'Lead',
        toKey: lead.sessionKey,
        turn: 0,
        direction: 'upward',
        text: '不应被当作 Lead 下行派发',
        status: 'delivered',
        startedAt: 1_700_000_050_000
      },
      {
        id: 'd-cleared',
        fromAlias: 'Lead',
        fromKey: lead.sessionKey,
        toAlias: wCleared.alias,
        toKey: wCleared.sessionKey,
        turn: 2,
        direction: 'downward',
        text: '请负责历史清理任务',
        status: 'completed',
        startedAt: 1_700_000_200_000
      }
    ]
  }

  const sessionTitleByKey = new Map([
    [sFromTitle.sessionKey, '排查长任务 OOM 显存泄漏 · dspark refine team'],
    [wEmptyTitle.sessionKey, '新会话（尚无消息）']
  ])

  const res = layoutTeamTree(legacyTeam, { sessionTitleByKey })
  assert.equal(res.hasAnyRole, true)
  assert.equal(res.nodes[0].height, COMPACT_ROLE_NODE_HEIGHT)
  assertNoNodeOverlap(res.nodes)

  const byKey = new Map(res.nodes.map((n) => [n.key, n]))
  // Earliest downward dispatch wins over later follow-up dispatch
  assert.equal(byKey.get(wFromDispatch.sessionKey).role, '重构并发调度器与死锁排查')
  assert.equal(byKey.get(wFromDispatch.sessionKey).roleInferred, true)

  // Truncated-dispatch L2 node falls back cleanly to session title with "· teamTitle" stripped
  assert.equal(byKey.get(sFromTitle.sessionKey).role, '排查长任务 OOM 显存泄漏')
  assert.equal(byKey.get(sFromTitle.sessionKey).roleInferred, true)

  // Explicitly cleared role: "" stays empty and is NOT overridden
  assert.equal(byKey.get(wCleared.sessionKey).role, '')
  assert.equal(byKey.get(wCleared.sessionKey).roleInferred, false)

  // Placeholder title "新会话（尚无消息）" is filtered out
  assert.equal(byKey.get(wEmptyTitle.sessionKey).role, '')
  assert.equal(byKey.get(wEmptyTitle.sessionKey).roleInferred, false)

  // searchQuery matches inferred roles (including from sessionTitleByKey inside collapsed branch)
  const searchRes = layoutTeamTree(legacyTeam, {
    sessionTitleByKey,
    collapsedKeys: new Set([wFromDispatch.sessionKey]),
    searchQuery: '显存泄漏'
  })
  assert.equal(searchRes.matchedCount, 1)
  assert.deepEqual(
    searchRes.nodes.map((n) => n.key),
    [lead.sessionKey, wFromDispatch.sessionKey, sFromTitle.sessionKey]
  )
})

test('inferLegacyNodeRole skips pure generic Chinese/English section headings and reads next substantive line', () => {
  // Direct generic section heading recognition (single words + connectors, without false positives)
  for (const heading of [
    '角色与目标',
    '任务目标',
    '核心职责',
    '背景与目标',
    '职责与范围',
    '任务背景',
    '角色',
    '职责',
    '定位',
    '目标',
    '任务',
    '背景',
    '说明',
    '要求',
    '范围',
    '约束',
    '上下文',
    '背景、目标与范围',
    '角色和职责',
    '任务及要求',
    '职责 & 约束',
    '【角色与目标】：',
    'Role',
    'Goal',
    'Goals',
    'Objective',
    'Objectives',
    'Task',
    'Tasks',
    'Mission',
    'Background',
    'Context',
    'Scope',
    'Responsibilities',
    'Overview',
    'Role & Goal',
    'Role & Objective',
    'Role and Objectives',
    'Background / Context',
    'Mission, Goals, and Scope',
    'Responsibilities & Scope:'
  ]) {
    assert.equal(isGenericSectionHeading(heading), true, `expected generic heading: ${heading}`)
  }

  for (const substantive of [
    '重构树形节点图布局算法',
    '职责推断逻辑修复',
    '上下文压缩模块优化',
    'Implement task scheduler',
    'Role-based access control',
    'Context window compaction'
  ]) {
    assert.equal(isGenericSectionHeading(substantive), false, `expected substantive text: ${substantive}`)
  }

  // 1) "## 角色与目标\n..." skips heading and extracts substantive sentence below
  assert.equal(
    inferLegacyNodeRole(
      { alias: 'engine-worker', depth: 1 },
      '[OneCode Team · From「Lead」· 第 1 轮]\n## 角色与目标\n你是后端引擎 Worker，负责优化分布式调度器内存与并发锁。同时补齐回归单测。',
      null,
      'OneCode Team'
    ),
    '优化分布式调度器内存与并发锁'
  )

  // 2) "## Role & Objective\n..." skips English heading (with stacked headings / bullets / bold / colons)
  assert.equal(
    inferLegacyNodeRole(
      { alias: 'perf-worker', depth: 1 },
      '## Role & Objective\n### **Background / Context:**\n- Scope:\nOptimize GPU KV-cache eviction',
      null,
      'dspark refine team'
    ),
    'Optimize GPU KV-cache eviction'
  )

  // 3) Multiple stacked Chinese headings (numbered / bold / bracketed) followed by substantive list item
  assert.equal(
    inferLegacyNodeRole(
      { alias: 'ui-worker', depth: 1 },
      '# 1. 任务背景与目标：\n- **核心职责与范围**：\n【约束与要求】\n1. 修复移动端分屏手势冲突与返回栈同步。',
      null,
      'OneCode Team'
    ),
    '修复移动端分屏手势冲突与返回栈同步'
  )

  // 4) Single-line generic heading prefix + colon + real content keeps the content after colon
  assert.equal(
    inferLegacyNodeRole(
      { alias: 'api-worker', depth: 1 },
      '## 角色与目标：负责实现向上异步上报协议与队列去重',
      null,
      'OneCode Team'
    ),
    '实现向上异步上报协议与队列去重'
  )

  // 5) Substantive Markdown heading is NOT skipped
  assert.equal(
    inferLegacyNodeRole(
      { alias: 'graph-worker', depth: 1 },
      '## 重构树形节点图布局算法\n补充详细实现细节。',
      null,
      'OneCode Team'
    ),
    '重构树形节点图布局算法'
  )

  // 6) Generic-only first dispatch falls through to next chronological downward dispatch in layoutTeamTree
  const lead = makeNode('gh-l0', 'Lead', null, 0, 'Antigravity')
  const w1 = makeNode('gh-w1', 'worker-1', lead.sessionKey, 1, 'Codex')
  const w2 = makeNode('gh-w2', 'worker-2', lead.sessionKey, 1, 'Codex')
  const res = layoutTeamTree(
    {
      rootKey: lead.sessionKey,
      title: 'OneCode Team',
      nodes: [lead, w1, w2],
      dispatches: [
        {
          id: 'd-heading-only',
          fromAlias: 'Lead',
          fromKey: lead.sessionKey,
          toAlias: w1.alias,
          toKey: w1.sessionKey,
          turn: 1,
          direction: 'downward',
          text: '## 角色与目标\n### Background & Scope:',
          status: 'completed',
          startedAt: 1_700_000_100_000
        },
        {
          id: 'd-real',
          fromAlias: 'Lead',
          fromKey: lead.sessionKey,
          toAlias: w1.alias,
          toKey: w1.sessionKey,
          turn: 2,
          direction: 'downward',
          text: '## Role & Goal\nRefactor team topology renderer',
          status: 'completed',
          startedAt: 1_700_000_200_000
        },
        {
          id: 'd-heading-only-w2',
          fromAlias: 'Lead',
          fromKey: lead.sessionKey,
          toAlias: w2.alias,
          toKey: w2.sessionKey,
          turn: 1,
          direction: 'downward',
          text: '## 任务目标：',
          status: 'completed',
          startedAt: 1_700_000_150_000
        }
      ]
    },
    {
      sessionTitleByKey: new Map([[w2.sessionKey, '修复 WebSocket 断线重连 · OneCode Team']])
    }
  )
  const byKey = new Map(res.nodes.map((n) => [n.key, n]))
  assert.equal(byKey.get(w1.sessionKey).role, 'Refactor team topology renderer')
  assert.equal(byKey.get(w1.sessionKey).roleInferred, true)
  assert.equal(byKey.get(w2.sessionKey).role, '修复 WebSocket 断线重连')
  assert.equal(byKey.get(w2.sessionKey).roleInferred, true)
})

test('team turn budget helpers detect finite/unlimited eligibility, exhaustion, and formatted header display', () => {
  // Finite maxTurns is always eligible regardless of team status
  for (const status of ['active', 'paused', 'exhausted', 'completed']) {
    assert.equal(canSwitchTeamToUnlimitedTurns({ maxTurns: 30, status }), true)
  }
  assert.equal(canSwitchTeamToUnlimitedTurns({ maxTurns: 0 }), true)

  // Already unlimited (maxTurns === null) or missing team hides the action
  assert.equal(canSwitchTeamToUnlimitedTurns({ maxTurns: null }), false)
  assert.equal(canSwitchTeamToUnlimitedTurns(null), false)
  assert.equal(canSwitchTeamToUnlimitedTurns(undefined), false)

  // Exhaustion detection covers both explicit status="exhausted" and usedTurns >= maxTurns
  assert.equal(isTeamTurnsExhausted({ status: 'exhausted', usedTurns: 10, maxTurns: 20 }), true)
  assert.equal(isTeamTurnsExhausted({ status: 'active', usedTurns: 30, maxTurns: 30 }), true)
  assert.equal(isTeamTurnsExhausted({ status: 'paused', usedTurns: 31, maxTurns: 30 }), true)
  assert.equal(isTeamTurnsExhausted({ status: 'active', usedTurns: 12, maxTurns: 30 }), false)
  assert.equal(isTeamTurnsExhausted({ status: 'active', usedTurns: 999, maxTurns: null }), false)
  assert.equal(isTeamTurnsExhausted(null), false)

  // Header turns budget formatting switches cleanly from finite "used / max" to unlimited "used / ∞"
  assert.equal(formatTeamTurnsBudget(12, 30), '12 / 30')
  assert.equal(formatTeamTurnsBudget(12, null), '12 / ∞')
  assert.equal(formatTeamTurnsBudget(0, undefined), '0 / ∞')
  assert.equal(formatTeamTurnsBudget(-5, null), '0 / ∞')
})
