import assert from 'node:assert/strict'
import test from 'node:test'
import {
  EMPTY_TEAM_MODEL_SELECTION,
  MAX_FINITE_TEAM_NODES,
  MIN_FINITE_TEAM_NODES,
  TEAM_HARNESS_AGENTS,
  buildAddWorkerAllowSyncPayload,
  buildUpdateTeamConfigPayload,
  canExtendTeamNodes,
  clampFiniteMaxNodes,
  clampTeamMaxDepth,
  formatTeamNodesBudget,
  hasExplicitModelOverride,
  isTeamNodesFull,
  modelSelectionFromOptions,
  normalizeAllowedAgents,
  orderWorkerAgentChoices,
  resolveConfigModelOptions,
  resolveExplicitModelOptions,
  sanitizeWorkerModelOptions,
  toggleAllowedAgent
} from '../desktop/src/renderer/lib/teamConfigLogic.ts'

test('formatTeamNodesBudget and node capacity helpers handle finite, unlimited (null), and 256 cap cleanly', () => {
  // Never renders "4/null"
  assert.equal(formatTeamNodesBudget(4, null), '4 / ∞')
  assert.equal(formatTeamNodesBudget(4, undefined), '4 / ∞')
  assert.equal(formatTeamNodesBudget(4, 16), '4 / 16')
  assert.equal(formatTeamNodesBudget(-3, 256), '0 / 256')

  // Clamp finite maxNodes into [Math.max(2, currentNodeCount), 256]
  assert.equal(clampFiniteMaxNodes(1, 0), MIN_FINITE_TEAM_NODES)
  assert.equal(clampFiniteMaxNodes(5, 12), 12)
  assert.equal(clampFiniteMaxNodes(64, 12), 64)
  assert.equal(clampFiniteMaxNodes(999, 12), MAX_FINITE_TEAM_NODES)
  assert.equal(clampFiniteMaxNodes(Number.NaN, 20), 20)
  assert.equal(clampFiniteMaxNodes(Number.NaN, 3), 16)

  // Clamp maxDepth into [1, 3]
  assert.equal(clampTeamMaxDepth(0), 1)
  assert.equal(clampTeamMaxDepth(2), 2)
  assert.equal(clampTeamMaxDepth(5), 3)
  assert.equal(clampTeamMaxDepth(Number.NaN), 2)

  // "+ 扩容" visibility: only finite < 256 (upgraded from legacy 64 cap)
  assert.equal(canExtendTeamNodes({ maxNodes: 16 }), true)
  assert.equal(canExtendTeamNodes({ maxNodes: 64 }), true)
  assert.equal(canExtendTeamNodes({ maxNodes: 255 }), true)
  assert.equal(canExtendTeamNodes({ maxNodes: 256 }), false)
  assert.equal(canExtendTeamNodes({ maxNodes: null }), false)
  assert.equal(canExtendTeamNodes(null), false)

  // Capacity full check
  const dummyNodes = Array.from({ length: 16 }, (_, i) => ({ sessionKey: `k${i}` }))
  assert.equal(isTeamNodesFull({ maxNodes: 16, nodes: dummyNodes }), true)
  assert.equal(isTeamNodesFull({ maxNodes: 24, nodes: dummyNodes }), false)
  assert.equal(isTeamNodesFull({ maxNodes: null, nodes: dummyNodes }), false)
})

test('allowedAgents normalization, non-empty toggle guardrail, and "+ Worker" ordering', () => {
  assert.deepEqual(normalizeAllowedAgents([]), [...TEAM_HARNESS_AGENTS])
  assert.deepEqual(normalizeAllowedAgents(['Codex', 'Codex', 'UnknownAgent', ' Antigravity ']), [
    'Codex',
    'Antigravity'
  ])

  // Cannot uncheck the last remaining Harness
  const blocked = toggleAllowedAgent(['Antigravity'], 'Antigravity')
  assert.equal(blocked.blockedLast, true)
  assert.deepEqual(blocked.next, ['Antigravity'])

  // Can add a Harness and remove another while >=1 remains
  const added = toggleAllowedAgent(['Antigravity'], 'Codex')
  assert.equal(added.blockedLast, false)
  assert.deepEqual(added.next, ['Antigravity', 'Codex'])

  const removed = toggleAllowedAgent(added.next, 'Antigravity')
  assert.equal(removed.blockedLast, false)
  assert.deepEqual(removed.next, ['Codex'])

  // "+ Worker" lists all 4 Harnesses with currently allowed ones first
  const ordered = orderWorkerAgentChoices(['DeepSeek Harness', 'Antigravity'])
  assert.deepEqual(ordered, [
    { agent: 'DeepSeek Harness', enabled: true },
    { agent: 'Antigravity', enabled: true },
    { agent: 'Codex', enabled: false },
    { agent: 'Claude Code', enabled: false }
  ])
})

test('workerModelDefaults cleaning, WYSIWYG resolution, and buildUpdateTeamConfigPayload clearing', () => {
  assert.deepEqual(
    sanitizeWorkerModelOptions({ ' model ': ' gemini-neon ', effort: 'xhigh', empty: '   ' }),
    { model: 'gemini-neon', effort: 'xhigh' }
  )

  const agCatalog = {
    model: 'gemini-neon',
    effort: 'xhigh',
    models: [
      { model: 'gemini-neon', label: 'Gemini Neon', efforts: ['low', 'high', 'xhigh'], tiers: [], defaultEffort: 'high' }
    ]
  }
  const codexCatalog = {
    model: 'gpt-5.4',
    effort: 'high',
    serviceTier: 'fast',
    models: [
      { model: 'gpt-5.4', label: 'GPT-5.4', efforts: ['medium', 'high', 'xhigh'], tiers: ['fast', 'flex'], defaultEffort: 'high' }
    ]
  }

  // Explicit options resolution (WYSIWYG)
  assert.deepEqual(resolveExplicitModelOptions(EMPTY_TEAM_MODEL_SELECTION, agCatalog), {
    model: 'gemini-neon',
    effort: 'xhigh'
  })
  assert.deepEqual(
    resolveExplicitModelOptions({ ...EMPTY_TEAM_MODEL_SELECTION, serviceTier: 'flex', permission: 'workspace-write' }, codexCatalog),
    {
      model: 'gpt-5.4',
      effort: 'high',
      serviceTier: 'flex',
      permission: 'workspace-write'
    }
  )

  // Following default emits `{}` (or permission-only if set) so backend clears saved model default
  assert.deepEqual(resolveConfigModelOptions(EMPTY_TEAM_MODEL_SELECTION, agCatalog, true), {})
  assert.deepEqual(
    resolveConfigModelOptions({ ...EMPTY_TEAM_MODEL_SELECTION, permission: 'read-only' }, agCatalog, true),
    { permission: 'read-only' }
  )

  // Full TeamSettingsModal payload: unlimitedNodes + cleared Antigravity default + updated Codex default
  const payloadUnlimited = buildUpdateTeamConfigPayload({
    host: 'h20',
    teamId: 'team-1',
    currentNodeCount: 10,
    existingDefaults: {
      Antigravity: { model: 'gemini-neon', effort: 'xhigh' }
    },
    allowedAgents: ['Antigravity', 'Codex'],
    modelSelections: {
      Antigravity: EMPTY_TEAM_MODEL_SELECTION,
      Codex: { provider: '', model: 'gpt-5.4', effort: 'xhigh', serviceTier: 'fast', permission: '' }
    },
    followingDefaults: {
      Antigravity: true,
      Codex: false
    },
    catalogs: {
      Antigravity: agCatalog,
      Codex: codexCatalog
    },
    unlimitedNodes: true,
    finiteMaxNodes: 32,
    maxDepth: 3
  })
  assert.deepEqual(payloadUnlimited, {
    host: 'h20',
    teamId: 'team-1',
    allowedAgents: ['Antigravity', 'Codex'],
    workerModelDefaults: {
      Antigravity: {},
      Codex: { model: 'gpt-5.4', effort: 'xhigh', serviceTier: 'fast' }
    },
    unlimitedNodes: true,
    maxNodes: null,
    maxDepth: 3
  })

  // Finite mode clamps maxNodes to >= currentNodeCount and <= 256
  const payloadFinite = buildUpdateTeamConfigPayload({
    host: 'local',
    teamId: 'team-2',
    currentNodeCount: 25,
    existingDefaults: {},
    allowedAgents: ['Codex'],
    modelSelections: { Codex: modelSelectionFromOptions(undefined) },
    followingDefaults: { Codex: true },
    catalogs: {},
    unlimitedNodes: false,
    finiteMaxNodes: 10,
    maxDepth: 2
  })
  assert.equal(payloadFinite.unlimitedNodes, false)
  assert.equal(payloadFinite.maxNodes, 25)
  assert.equal(payloadFinite.maxDepth, 2)
  assert.equal(hasExplicitModelOverride({ model: 'gpt-5.4' }), true)
  assert.equal(hasExplicitModelOverride({ permission: 'read-only' }), false)
})

test('buildAddWorkerAllowSyncPayload syncs newly chosen non-allowed Harness and selected model options', () => {
  const team = {
    host: 'h20',
    id: 'team-ag',
    allowedAgents: ['Antigravity']
  }

  // Already allowed -> no config sync needed
  assert.equal(
    buildAddWorkerAllowSyncPayload(team, 'Antigravity', { model: 'gemini-neon' }, true),
    null
  )

  // User unchecked sync checkbox -> no config sync
  assert.equal(
    buildAddWorkerAllowSyncPayload(team, 'Codex', { model: 'gpt-5.4', effort: 'high' }, false),
    null
  )

  // Newly chosen non-allowed Harness with sync enabled -> appends to allowedAgents + saves options
  assert.deepEqual(
    buildAddWorkerAllowSyncPayload(team, 'Codex', { model: 'gpt-5.4', effort: 'high', empty: '' }, true),
    {
      host: 'h20',
      teamId: 'team-ag',
      allowedAgents: ['Antigravity', 'Codex'],
      workerModelDefaults: {
        Codex: { model: 'gpt-5.4', effort: 'high' }
      }
    }
  )

  // Newly chosen non-allowed Harness without explicit model options -> omits empty workerModelDefaults
  assert.deepEqual(
    buildAddWorkerAllowSyncPayload(team, 'DeepSeek Harness', undefined, true),
    {
      host: 'h20',
      teamId: 'team-ag',
      allowedAgents: ['Antigravity', 'DeepSeek Harness']
    }
  )
})
