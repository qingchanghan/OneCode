import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createSessionRequestGuard,
  shouldRefreshNativeInfoOnRunningChange
} from '../desktop/src/renderer/lib/nativeInfoRefresh.ts'

test('shouldRefreshNativeInfoOnRunningChange triggers only on same-session true -> false transitions', () => {
  // Initial mount idle -> stays idle: no extra refresh
  let state = { key: 'local\u001fAntigravity\u001fs1', running: false }
  let res = shouldRefreshNativeInfoOnRunningChange(state, 'local\u001fAntigravity\u001fs1', false)
  assert.equal(res.shouldRefresh, false)
  assert.deepEqual(res.next, { key: 'local\u001fAntigravity\u001fs1', running: false })
  state = res.next

  // Turn starts (false -> true): record running without triggering refresh
  res = shouldRefreshNativeInfoOnRunningChange(state, 'local\u001fAntigravity\u001fs1', true)
  assert.equal(res.shouldRefresh, false)
  assert.deepEqual(res.next, { key: 'local\u001fAntigravity\u001fs1', running: true })
  state = res.next

  // Still running (true -> true): no refresh
  res = shouldRefreshNativeInfoOnRunningChange(state, 'local\u001fAntigravity\u001fs1', true)
  assert.equal(res.shouldRefresh, false)
  state = res.next

  // Turn finishes (true -> false on same session): triggers exactly ONE refresh
  res = shouldRefreshNativeInfoOnRunningChange(state, 'local\u001fAntigravity\u001fs1', false)
  assert.equal(res.shouldRefresh, true)
  assert.deepEqual(res.next, { key: 'local\u001fAntigravity\u001fs1', running: false })
  state = res.next

  // Re-running effect after refresh completes (false -> false): never loops
  res = shouldRefreshNativeInfoOnRunningChange(state, 'local\u001fAntigravity\u001fs1', false)
  assert.equal(res.shouldRefresh, false)
})

test('shouldRefreshNativeInfoOnRunningChange resets baseline on session switch without spurious refresh', () => {
  // Switching away from a running session A to an idle session B must NOT trigger a turn-finish refresh
  const runningA = { key: 'local\u001fAntigravity\u001fsA', running: true }
  const switchedToIdleB = shouldRefreshNativeInfoOnRunningChange(runningA, 'local\u001fAntigravity\u001fsB', false)
  assert.equal(switchedToIdleB.shouldRefresh, false)
  assert.deepEqual(switchedToIdleB.next, { key: 'local\u001fAntigravity\u001fsB', running: false })

  // Switching to an already-running session C records running=true, then triggers when C finishes
  const switchedToRunningC = shouldRefreshNativeInfoOnRunningChange(
    switchedToIdleB.next,
    'local\u001fAntigravity\u001fsC',
    true
  )
  assert.equal(switchedToRunningC.shouldRefresh, false)
  assert.deepEqual(switchedToRunningC.next, { key: 'local\u001fAntigravity\u001fsC', running: true })

  const cFinished = shouldRefreshNativeInfoOnRunningChange(
    switchedToRunningC.next,
    'local\u001fAntigravity\u001fsC',
    false
  )
  assert.equal(cFinished.shouldRefresh, true)
  assert.deepEqual(cFinished.next, { key: 'local\u001fAntigravity\u001fsC', running: false })

  // Clearing key (e.g. WorkerSessionPane with no worker yet) resets cleanly
  const cleared = shouldRefreshNativeInfoOnRunningChange({ key: 'local\u001fCodex\u001fw1', running: true }, '', false)
  assert.equal(cleared.shouldRefresh, false)
  assert.deepEqual(cleared.next, { key: '', running: false })
})

test('createSessionRequestGuard discards stale responses across session switches, out-of-order returns, and unmount', () => {
  const guard = createSessionRequestGuard()

  // Activate session A and start slow initial snapshot request
  guard.setActiveKey('sA')
  const tInitial = guard.begin('sA')
  assert.ok(tInitial)
  assert.equal(guard.isCurrent(tInitial), true)

  // Stale callback targeting another session is rejected before firing
  assert.equal(guard.begin('sOther'), null)

  // Same session finishes a turn and fires a fresher post-turn request before initial resolves
  const tPostTurn = guard.begin('sA')
  assert.ok(tPostTurn)
  assert.equal(guard.isCurrent(tPostTurn), true)
  // Older slow snapshot is superseded and must be discarded even though it is for the same key
  assert.equal(guard.isCurrent(tInitial), false)

  // Switch to session B while sA post-turn request is still in flight
  guard.invalidate()
  guard.setActiveKey('sB')
  assert.equal(guard.isCurrent(tPostTurn), false)

  const tSessionB = guard.begin('sB')
  assert.ok(tSessionB)
  assert.equal(guard.isCurrent(tSessionB), true)

  // Unmount invalidates active request
  guard.invalidate()
  assert.equal(guard.isCurrent(tSessionB), false)
  assert.equal(guard.begin('sB'), null)
})
