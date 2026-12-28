import assert from 'node:assert/strict'
import test from 'node:test'
import {
  collectTeamWorkerMatcher,
  isSessionArchived,
  isTeamWorkerSession,
  sessionKey
} from '../desktop/src/shared/types.ts'
import {
  createInitialExpandedTeams,
  getTeamLatestReplyMs,
  makeTeamExpandKey,
  makeTeamNodeExpandKey,
  normalizeEpochMs,
  sortAgentTeams,
  toggleTeamExpanded
} from '../desktop/src/renderer/components/sidebarLogic.ts'

// Pure state-transition helpers mirroring workspace.ts & QuickSwitcherModal logic
function applyTogglePin(pins, key) {
  return pins.includes(key) ? pins.filter((k) => k !== key) : [key, ...pins]
}

function applyArchiveSession(settings, session) {
  const k = sessionKey(session)
  return {
    ...settings,
    archived: [k, ...(settings.archived || []).filter((x) => x !== k)],
    unarchived: (settings.unarchived || []).filter((x) => x !== k),
    pins: (settings.pins || []).filter((x) => x !== k),
    unread: (settings.unread || []).filter((x) => x !== k)
  }
}

function applyUnarchiveSession(settings, session) {
  const k = sessionKey(session)
  const prevUnarchived = settings.unarchived || []
  return {
    ...settings,
    archived: (settings.archived || []).filter((x) => x !== k),
    unarchived: session.archived === true
      ? [k, ...prevUnarchived.filter((x) => x !== k)]
      : prevUnarchived
  }
}

function applyToggleArchive(settings, session) {
  const archivedSet = new Set(settings.archived || [])
  const unarchivedSet = new Set(settings.unarchived || [])
  return isSessionArchived(session, archivedSet, unarchivedSet)
    ? applyUnarchiveSession(settings, session)
    : applyArchiveSession(settings, session)
}

function pickInitialSessionKey(sessions, settings, teams) {
  if (!sessions.length) return null
  const archivedSet = new Set(settings.archived || [])
  const unarchivedSet = new Set(settings.unarchived || [])
  const hiddenSet = new Set(settings.hidden || [])
  const workerMatcher = collectTeamWorkerMatcher(teams)
  const preferred = sessions.find(
    (s) =>
      !isSessionArchived(s, archivedSet, unarchivedSet) &&
      !hiddenSet.has(sessionKey(s)) &&
      !isTeamWorkerSession(s, workerMatcher)
  )
  return preferred ? sessionKey(preferred) : sessionKey(sessions[0])
}

function filterQuickSwitcher(sessions, settings, teams, query = '') {
  const pinnedOrder = new Map((settings.pins || []).map((k, i) => [k, i]))
  const archivedSet = new Set(settings.archived || [])
  const unarchivedSet = new Set(settings.unarchived || [])
  const workerMatcher = collectTeamWorkerMatcher(teams)
  const q = query.trim().toLowerCase()
  const nonWorkers = sessions.filter((s) => !isTeamWorkerSession(s, workerMatcher))

  if (!q) {
    const active = nonWorkers.filter((s) => !isSessionArchived(s, archivedSet, unarchivedSet))
    const pinned = active.filter((s) => pinnedOrder.has(sessionKey(s)))
    const rest = active.filter((s) => !pinnedOrder.has(sessionKey(s)))
    pinned.sort((a, b) => (pinnedOrder.get(sessionKey(a)) ?? 0) - (pinnedOrder.get(sessionKey(b)) ?? 0))
    return [...pinned, ...rest]
  }

  const matchesQ = (s) =>
    `${s.title} ${s.project} ${s.host} ${s.agent}`.toLowerCase().includes(q)

  const activePinned = []
  const activeRest = []
  const archivedHits = []
  for (const s of nonWorkers) {
    if (!matchesQ(s)) continue
    if (isSessionArchived(s, archivedSet, unarchivedSet)) {
      archivedHits.push(s)
    } else if (pinnedOrder.has(sessionKey(s))) {
      activePinned.push(s)
    } else {
      activeRest.push(s)
    }
  }
  activePinned.sort((a, b) => (pinnedOrder.get(sessionKey(a)) ?? 0) - (pinnedOrder.get(sessionKey(b)) ?? 0))
  return [...activePinned, ...activeRest, ...archivedHits]
}

test('togglePin prepends newly pinned sessions and removes existing pins preserving order', () => {
  const k1 = sessionKey({ host: 'local', agent: 'Codex', id: 's1' })
  const k2 = sessionKey({ host: 'local', agent: 'Codex', id: 's2' })
  const k3 = sessionKey({ host: 'dev-gpu', agent: 'Claude Code', id: 's3' })

  let pins = []
  pins = applyTogglePin(pins, k1)
  assert.deepEqual(pins, [k1])

  pins = applyTogglePin(pins, k2)
  assert.deepEqual(pins, [k2, k1])

  pins = applyTogglePin(pins, k3)
  assert.deepEqual(pins, [k3, k2, k1])

  // Unpin middle item preserves relative order of others
  pins = applyTogglePin(pins, k2)
  assert.deepEqual(pins, [k3, k1])

  // Re-pinning k2 moves it to the front
  pins = applyTogglePin(pins, k2)
  assert.deepEqual(pins, [k2, k3, k1])
})

test('isSessionArchived handles manual archived keys, native Codex archived flag, and unarchived override', () => {
  const regular = { host: 'local', agent: 'DeepSeek Harness', id: 'dsh-1', archived: false }
  const nativeArchived = { host: 'local', agent: 'Codex', id: 'codex-old', archived: true }
  const kReg = sessionKey(regular)
  const kCodex = sessionKey(nativeArchived)

  // Baseline: regular is active, native Codex archived is archived
  assert.equal(isSessionArchived(regular, new Set(), new Set()), false)
  assert.equal(isSessionArchived(nativeArchived, new Set(), new Set()), true)
  assert.equal(isSessionArchived(nativeArchived, new Set()), true)

  // Manual archive marks regular session archived
  assert.equal(isSessionArchived(regular, new Set([kReg]), new Set()), true)

  // Unarchived override makes native Codex archived session active again
  assert.equal(isSessionArchived(nativeArchived, new Set(), new Set([kCodex])), false)

  // Explicit archivedKeys takes precedence if present in both
  assert.equal(isSessionArchived(nativeArchived, new Set([kCodex]), new Set([kCodex])), true)
})

test('isSessionArchived ignores legacy non-boolean dirty s.archived payloads (e.g. old host.mjs { subagent: false })', () => {
  const dirtyAntigravityFalse = {
    host: 'local',
    agent: 'Antigravity',
    id: 'antigravity:conv-1',
    archived: /** @type {any} */ ({ subagent: false })
  }
  const dirtyAntigravityTrue = {
    host: 'remote-gpu',
    agent: 'Antigravity',
    id: 'antigravity:conv-2',
    archived: /** @type {any} */ ({ subagent: true })
  }
  const dirtyTruthyNonBool = {
    host: 'local',
    agent: 'Antigravity',
    id: 'antigravity:conv-3',
    archived: /** @type {any} */ ('true')
  }
  const nativeCodexArchived = {
    host: 'local',
    agent: 'Codex',
    id: 'codex-native-archived',
    archived: true
  }

  // Dirty non-boolean objects/strings must never be treated as archived
  assert.equal(isSessionArchived(dirtyAntigravityFalse, new Set(), new Set()), false)
  assert.equal(isSessionArchived(dirtyAntigravityTrue, new Set(), new Set()), false)
  assert.equal(isSessionArchived(dirtyTruthyNonBool, new Set(), new Set()), false)

  // Strict boolean true is still recognized as archived
  assert.equal(isSessionArchived(nativeCodexArchived, new Set(), new Set()), true)

  // Manual archive & unarchive on dirty Antigravity session works cleanly without polluting unarchived
  const kDirty = sessionKey(dirtyAntigravityFalse)
  let settings = { pins: [], unread: [], archived: [], unarchived: [] }
  settings = applyToggleArchive(settings, dirtyAntigravityFalse)
  assert.deepEqual(settings.archived, [kDirty])
  assert.equal(isSessionArchived(dirtyAntigravityFalse, new Set(settings.archived), new Set(settings.unarchived)), true)

  settings = applyToggleArchive(settings, dirtyAntigravityFalse)
  assert.deepEqual(settings.archived, [])
  assert.deepEqual(settings.unarchived, [])
  assert.equal(isSessionArchived(dirtyAntigravityFalse, new Set(settings.archived), new Set(settings.unarchived)), false)
})

test('archiveSession / unarchiveSession / toggleArchive keep archived, unarchived, pins, and unread consistent', () => {
  const regular = { host: 'local', agent: 'DeepSeek Harness', id: 's-reg', title: 'Regular', project: '/p', updated: 100 }
  const codexNative = {
    host: 'local',
    agent: 'Codex',
    id: 's-codex',
    title: 'Native Archived',
    project: '/p',
    updated: 90,
    archived: true
  }
  const kReg = sessionKey(regular)
  const kCodex = sessionKey(codexNative)

  let settings = {
    pins: [kReg],
    unread: [kReg, kCodex],
    archived: [],
    unarchived: []
  }

  // Archiving regular removes it from pins and unread, adds to front of archived
  settings = applyToggleArchive(settings, regular)
  assert.deepEqual(settings.archived, [kReg])
  assert.deepEqual(settings.pins, [])
  assert.deepEqual(settings.unread, [kCodex])
  assert.equal(isSessionArchived(regular, new Set(settings.archived), new Set(settings.unarchived)), true)

  // Re-archiving same session does not duplicate
  settings = applyArchiveSession(settings, regular)
  assert.deepEqual(settings.archived, [kReg])

  // Unarchiving regular removes from archived without adding to unarchived
  settings = applyToggleArchive(settings, regular)
  assert.deepEqual(settings.archived, [])
  assert.deepEqual(settings.unarchived, [])
  assert.equal(isSessionArchived(regular, new Set(settings.archived), new Set(settings.unarchived)), false)

  // Toggling native Codex archived session unarchives it via unarchived list
  settings = applyToggleArchive(settings, codexNative)
  assert.deepEqual(settings.archived, [])
  assert.deepEqual(settings.unarchived, [kCodex])
  assert.equal(isSessionArchived(codexNative, new Set(settings.archived), new Set(settings.unarchived)), false)

  // Re-archiving native Codex session clears unarchived and adds to archived
  settings = applyToggleArchive(settings, codexNative)
  assert.deepEqual(settings.archived, [kCodex])
  assert.deepEqual(settings.unarchived, [])
  assert.equal(isSessionArchived(codexNative, new Set(settings.archived), new Set(settings.unarchived)), true)
})

test('collectTeamWorkerMatcher and isTeamWorkerSession support exact key, host rewrite, and cross-host agent+id fallback', () => {
  const teams = [
    {
      id: 'team-1',
      title: 'OneCode Team',
      host: 'dev-gpu-01',
      rootKey: 'local\u001fAntigravity\u001flead-1',
      status: 'active',
      workerMode: 'auto',
      allowedAgents: ['Codex', 'DeepSeek Harness', 'Antigravity'],
      nodes: [
        {
          sessionKey: 'local\u001fAntigravity\u001flead-1',
          host: 'local',
          agent: 'Antigravity',
          sessionId: 'lead-1',
          alias: 'Lead',
          parentKey: null,
          depth: 0,
          addedAt: 1
        },
        {
          sessionKey: 'local\u001fCodex\u001fworker-1',
          host: 'local',
          agent: 'Codex',
          sessionId: 'worker-1',
          alias: 'state-bridge-worker',
          parentKey: 'local\u001fAntigravity\u001flead-1',
          depth: 1,
          addedAt: 2
        },
        {
          sessionKey: 'local\u001fDeepSeek Harness\u001fsub-2',
          host: 'local',
          agent: 'DeepSeek Harness',
          sessionId: 'sub-2',
          alias: 'nested-verifier',
          parentKey: 'local\u001fCodex\u001fworker-1',
          depth: 2,
          addedAt: 3
        }
      ],
      maxTurns: null,
      usedTurns: 2,
      maxDepth: 2,
      maxNodes: 16,
      allowSubspawn: true,
      questionPolicy: 'parent_first',
      createdAt: 1,
      updatedAt: 2
    }
  ]

  const matcher = collectTeamWorkerMatcher(teams)

  // Lead (depth 0) must NOT be classified as a worker (even across hosts)
  assert.equal(isTeamWorkerSession({ host: 'local', agent: 'Antigravity', id: 'lead-1' }, matcher), false)
  assert.equal(isTeamWorkerSession({ host: 'dev-gpu-01', agent: 'Antigravity', id: 'lead-1' }, matcher), false)

  // 1) Exact sessionKey match (depth 1)
  assert.equal(isTeamWorkerSession({ host: 'local', agent: 'Codex', id: 'worker-1' }, matcher), true)

  // 2) Team host-rewritten key match (`${t.host}\u001f${agent}\u001f${sessionId}`)
  assert.equal(matcher.keys.has('dev-gpu-01\u001fCodex\u001fworker-1'), true)
  assert.equal(isTeamWorkerSession({ host: 'dev-gpu-01', agent: 'Codex', id: 'worker-1' }, matcher), true)

  // 3) Cross-host agent+id fallback (e.g. mobile relay alias differs from SSH host)
  assert.equal(isTeamWorkerSession({ host: 'mac-relay-alias', agent: 'DeepSeek Harness', id: 'sub-2' }, matcher), true)

  // Same sessionId under a different agent must NOT falsely match
  assert.equal(isTeamWorkerSession({ host: 'local', agent: 'Claude Code', id: 'worker-1' }, matcher), false)

  // Unrelated regular session must NOT match
  assert.equal(isTeamWorkerSession({ host: 'local', agent: 'Codex', id: 'regular-99' }, matcher), false)
})

test('initial selection and QuickSwitcher respect pins, archive, hidden, and team worker exclusion', () => {
  const sWorker = { host: 'local', agent: 'Codex', id: 'w1', title: 'Alpha worker', project: '/onecode', updated: 500 }
  const sArchived = { host: 'local', agent: 'Codex', id: 'a1', title: 'Alpha archived', project: '/onecode', updated: 450 }
  const sHidden = { host: 'local', agent: 'Codex', id: 'h1', title: 'Alpha hidden', project: '/onecode', updated: 420 }
  const sActive1 = { host: 'local', agent: 'Codex', id: 'act1', title: 'Alpha recent', project: '/onecode', updated: 400 }
  const sPinnedOld = { host: 'local', agent: 'Codex', id: 'pin1', title: 'Alpha pinned', project: '/onecode', updated: 100 }
  const sPinnedNew = { host: 'local', agent: 'Codex', id: 'pin2', title: 'Beta pinned', project: '/onecode', updated: 200 }

  const sessions = [sWorker, sArchived, sHidden, sActive1, sPinnedNew, sPinnedOld]
  const teams = [
    {
      id: 't1',
      title: 'Team',
      host: 'local',
      rootKey: sessionKey(sActive1),
      status: 'active',
      workerMode: 'auto',
      allowedAgents: ['Codex'],
      nodes: [
        { sessionKey: sessionKey(sActive1), host: 'local', agent: 'Codex', sessionId: 'act1', alias: 'Lead', parentKey: null, depth: 0, addedAt: 1 },
        { sessionKey: sessionKey(sWorker), host: 'local', agent: 'Codex', sessionId: 'w1', alias: 'Worker', parentKey: sessionKey(sActive1), depth: 1, addedAt: 2 }
      ],
      maxTurns: null,
      usedTurns: 0,
      maxDepth: 2,
      maxNodes: 8,
      allowSubspawn: true,
      questionPolicy: 'parent_first',
      createdAt: 1,
      updatedAt: 1
    }
  ]
  const settings = {
    pins: [sessionKey(sPinnedOld), sessionKey(sPinnedNew)],
    archived: [sessionKey(sArchived)],
    unarchived: [],
    hidden: [sessionKey(sHidden)]
  }

  // Initial selection skips worker, archived, and hidden sessions
  assert.equal(pickInitialSessionKey(sessions, settings, teams), sessionKey(sActive1))

  // QuickSwitcher without query: excludes worker & archived; pinned first in pins order
  const emptyQueryList = filterQuickSwitcher(sessions, settings, teams, '')
  assert.deepEqual(
    emptyQueryList.map((s) => s.id),
    ['pin1', 'pin2', 'h1', 'act1']
  )

  // QuickSwitcher with query 'alpha': active matches (pinned first) before archived match, still excluding worker
  const alphaQueryList = filterQuickSwitcher(sessions, settings, teams, 'alpha')
  assert.deepEqual(
    alphaQueryList.map((s) => s.id),
    ['pin1', 'h1', 'act1', 'a1']
  )
})

function makeMockTeam(id, opts = {}) {
  const host = opts.host ?? 'local'
  const rootKey = opts.rootKey ?? `${host}\u001fCodex\u001flead-${id}`
  const workerKey = opts.workerKey ?? `${host}\u001fCodex\u001fworker-${id}`
  return {
    id,
    title: opts.title ?? `Team ${id}`,
    host,
    rootKey,
    status: 'active',
    workerMode: 'auto',
    allowedAgents: ['Codex'],
    nodes: opts.nodes ?? [
      {
        sessionKey: rootKey,
        host,
        agent: 'Codex',
        sessionId: `lead-${id}`,
        alias: 'Lead',
        parentKey: null,
        depth: 0,
        addedAt: opts.createdAt ?? 100
      },
      {
        sessionKey: workerKey,
        host,
        agent: 'Codex',
        sessionId: `worker-${id}`,
        alias: 'Worker',
        parentKey: rootKey,
        depth: 1,
        addedAt: opts.workerAddedAt ?? opts.createdAt ?? 100
      }
    ],
    dispatches: opts.dispatches ?? [],
    maxTurns: null,
    usedTurns: 0,
    maxDepth: 2,
    maxNodes: 8,
    allowSubspawn: true,
    questionPolicy: 'parent_first',
    createdAt: opts.createdAt ?? 100,
    updatedAt: opts.updatedAt ?? 100
  }
}

test('sortAgentTeams sorts by latest reply across Lead, Workers, and dispatches, and preserves pin priority', () => {
  const teamA = makeMockTeam('alpha', { createdAt: 1_700_000_100_000, updatedAt: 1_700_000_100_000 })
  const teamB = makeMockTeam('beta', { createdAt: 1_700_000_200_000, updatedAt: 1_700_000_200_000 })
  const teamC = makeMockTeam('gamma', { createdAt: 1_700_000_300_000, updatedAt: 1_700_000_300_000 })
  const teamD = makeMockTeam('delta', { host: 'remote-gpu', createdAt: 1_700_000_150_000, updatedAt: 1_700_000_150_000 })

  // 1) Lead latest reply ordering (ms timestamps)
  const sessionByKey = new Map([
    [teamA.rootKey, { updated: 1_700_001_000_000 }],
    [teamB.rootKey, { updated: 1_700_003_000_000 }],
    [teamC.rootKey, { updated: 1_700_002_000_000 }],
    [teamD.rootKey, { updated: 1_700_000_500_000 }]
  ])
  let ordered = sortAgentTeams([teamA, teamB, teamC, teamD], { sessionByKey })
  assert.deepEqual(
    ordered.map((t) => t.id),
    ['beta', 'gamma', 'alpha', 'delta']
  )

  // 2) Worker latest reply promotes its Team to top even when Lead has NOT updated (mixed seconds & ms)
  sessionByKey.set(teamD.nodes[1].sessionKey, { updated: 1_700_005_000 }) // seconds -> 1_700_005_000_000 ms
  assert.equal(getTeamLatestReplyMs(teamD, sessionByKey), 1_700_005_000_000)
  ordered = sortAgentTeams([teamA, teamB, teamC, teamD], { sessionByKey })
  assert.deepEqual(
    ordered.map((t) => t.id),
    ['delta', 'beta', 'gamma', 'alpha']
  )

  // 3) Dispatch completion time promotes Team even if Worker session isn't in sessionByKey yet
  const teamWithDispatch = makeMockTeam('alpha', {
    createdAt: 1_700_000_100_000,
    updatedAt: 1_700_000_100_000,
    dispatches: [
      {
        id: 'd-1',
        fromAlias: 'Lead',
        fromKey: teamA.rootKey,
        toAlias: 'Worker',
        toKey: teamA.nodes[1].sessionKey,
        turn: 1,
        text: 'check',
        status: 'completed',
        startedAt: 1_700_004_000_000,
        finishedAt: 1_700_006_000_000
      }
    ]
  })
  assert.equal(getTeamLatestReplyMs(teamWithDispatch, sessionByKey), 1_700_006_000_000)
  ordered = sortAgentTeams([teamWithDispatch, teamB, teamC, teamD], { sessionByKey })
  assert.deepEqual(
    ordered.map((t) => t.id),
    ['alpha', 'delta', 'beta', 'gamma']
  )

  // 4) Pinned teams always stay ahead of non-pinned teams; within each group, sort by latest reply desc
  const pinSet = new Set([teamC.rootKey, teamB.rootKey])
  ordered = sortAgentTeams([teamWithDispatch, teamB, teamC, teamD], { pinSet, sessionByKey })
  assert.deepEqual(
    ordered.map((t) => t.id),
    ['beta', 'gamma', 'alpha', 'delta']
  )
})

test('getTeamLatestReplyMs ignores pure metadata edits on teams with replies, falls back on brand-new teams, and handles cross-host/completedAt/tie-breaks', () => {
  // Idle team with an old reply gets a metadata edit (e.g. role change bumps team.updatedAt & node.addedAt)
  const idleEdited = makeMockTeam('idle-edited', {
    createdAt: 1_700_000_100_000,
    updatedAt: 1_700_999_999_000,
    workerAddedAt: 1_700_999_999_000
  })
  const activeTeam = makeMockTeam('active', {
    createdAt: 1_700_000_050_000,
    updatedAt: 1_700_000_050_000
  })
  const sessionByKey = new Map([
    [idleEdited.rootKey, { updated: 1_700_001_000_000 }],
    [activeTeam.rootKey, { updated: 1_700_002_000_000 }]
  ])

  // Pure metadata updatedAt / addedAt must NOT push idleEdited above activeTeam
  assert.equal(getTeamLatestReplyMs(idleEdited, sessionByKey), 1_700_001_000_000)
  const ordered = sortAgentTeams([idleEdited, activeTeam], { sessionByKey })
  assert.deepEqual(
    ordered.map((t) => t.id),
    ['active', 'idle-edited']
  )

  // Brand-new team without indexed sessions or dispatches falls back to createdAt/updatedAt
  const brandNew = makeMockTeam('brand-new', {
    createdAt: 1_700_005_000, // seconds
    updatedAt: 1_700_005_500 // seconds
  })
  assert.equal(normalizeEpochMs(1_700_005_500), 1_700_005_500_000)
  assert.equal(getTeamLatestReplyMs(brandNew, sessionByKey), 1_700_005_500_000)

  // Cross-host worker key fallback + legacy completedAt dispatch field
  const remoteTeam = makeMockTeam('remote', {
    host: 'gpu-01',
    nodes: [
      {
        sessionKey: 'local\u001fCodex\u001flead-r',
        host: 'local',
        agent: 'Codex',
        sessionId: 'lead-r',
        alias: 'Lead',
        parentKey: null,
        depth: 0,
        addedAt: 100
      },
      {
        sessionKey: 'local\u001fCodex\u001fworker-r',
        host: 'local',
        agent: 'Codex',
        sessionId: 'worker-r',
        alias: 'Worker',
        parentKey: 'local\u001fCodex\u001flead-r',
        depth: 1,
        addedAt: 100
      }
    ],
    dispatches: [
      {
        id: 'd-legacy',
        fromAlias: 'Lead',
        fromKey: 'local\u001fCodex\u001flead-r',
        toAlias: 'Worker',
        toKey: 'local\u001fCodex\u001fworker-r',
        turn: 1,
        text: 'go',
        status: 'completed',
        startedAt: 1_700_001_000_000,
        completedAt: 1_700_004_000_000
      }
    ]
  })
  const remoteSessions = new Map([['gpu-01\u001fCodex\u001fworker-r', { updated: 1_700_007_000_000 }]])
  assert.equal(getTeamLatestReplyMs(remoteTeam, remoteSessions), 1_700_007_000_000)
  assert.equal(getTeamLatestReplyMs(remoteTeam, new Map()), 1_700_004_000_000)

  // Tie-break when latestReplyMs is equal: createdAt desc, then original index
  const tieOlder = makeMockTeam('tie-older', { createdAt: 1_700_000_100_000, updatedAt: 1_700_000_100_000 })
  const tieNewer = makeMockTeam('tie-newer', { createdAt: 1_700_000_200_000, updatedAt: 1_700_000_200_000 })
  const tieSameCreated = makeMockTeam('tie-same', { createdAt: 1_700_000_200_000, updatedAt: 1_700_000_200_000 })
  const tieSessions = new Map([
    [tieOlder.rootKey, { updated: 1_700_009_000_000 }],
    [tieNewer.rootKey, { updated: 1_700_009_000_000 }],
    [tieSameCreated.rootKey, { updated: 1_700_009_000_000 }]
  ])
  const tieOrdered = sortAgentTeams([tieOlder, tieNewer, tieSameCreated], { sessionByKey: tieSessions })
  assert.deepEqual(
    tieOrdered.map((t) => t.id),
    ['tie-newer', 'tie-same', 'tie-older']
  )
})

test('Agent Team expansion state initializes empty (all collapsed by default) and toggles per team/node', () => {
  const t1 = makeMockTeam('one')
  const t2 = makeMockTeam('two', { host: 'gpu-1' })
  const k1 = makeTeamExpandKey(t1)
  const k2 = makeTeamExpandKey(t2)
  const kWorkerBranch = makeTeamNodeExpandKey(t1, t1.nodes[1].sessionKey)

  // Fresh cold-start expansion Set is empty => every Team starts collapsed
  const initial = createInitialExpandedTeams()
  assert.equal(initial.size, 0)
  assert.equal(initial.has(k1), false)
  assert.equal(initial.has(k2), false)
  assert.equal(initial.has(kWorkerBranch), false)

  // Expanding Team 1 only expands Team 1 (immutable Set update)
  const expanded1 = toggleTeamExpanded(initial, k1)
  assert.equal(initial.size, 0)
  assert.equal(expanded1.has(k1), true)
  assert.equal(expanded1.has(k2), false)

  // Expanding nested Worker branch inside Team 1 leaves Team 2 collapsed
  const expandedNested = toggleTeamExpanded(expanded1, kWorkerBranch)
  assert.equal(expandedNested.has(k1), true)
  assert.equal(expandedNested.has(kWorkerBranch), true)
  assert.equal(expandedNested.has(k2), false)

  // Toggling Team 1 again collapses it cleanly
  const collapsed1 = toggleTeamExpanded(expandedNested, k1)
  assert.equal(collapsed1.has(k1), false)
  assert.equal(collapsed1.has(kWorkerBranch), true)
})
