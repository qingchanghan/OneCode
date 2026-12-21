export interface RunningTransitionState {
  key: string
  running: boolean
}

export interface RunningTransitionResult {
  shouldRefresh: boolean
  next: RunningTransitionState
}

/**
 * Pure state transition check for refreshing `nativeInfo` when a session finishes a turn.
 * - Triggers a refresh ONLY when the same non-empty session key transitions `running: true -> false`.
 * - Switching to a different session key resets the baseline without firing an extra refresh
 *   (the session-mount effect already loads initial info for the new session).
 */
export function shouldRefreshNativeInfoOnRunningChange(
  prev: RunningTransitionState,
  nextKey: string,
  nextRunning: boolean
): RunningTransitionResult {
  if (!nextKey) {
    return {
      shouldRefresh: false,
      next: { key: '', running: false }
    }
  }
  if (prev.key !== nextKey) {
    return {
      shouldRefresh: false,
      next: { key: nextKey, running: nextRunning }
    }
  }
  return {
    shouldRefresh: prev.running && !nextRunning,
    next: { key: nextKey, running: nextRunning }
  }
}

export interface SessionRequestToken {
  key: string
  seq: number
}

export interface SessionRequestGuard {
  /** Updates the currently active session key and invalidates all earlier in-flight requests. */
  setActiveKey: (key: string) => void
  /** Invalidates all in-flight requests (e.g. on session switch cleanup or component unmount). */
  invalidate: () => void
  /** Starts a tracked request for `key`, superseding any earlier in-flight request for the same session. */
  begin: (key: string) => SessionRequestToken | null
  /** Returns true iff the component is still on `token.key` and no newer request has superseded `token`. */
  isCurrent: (token: SessionRequestToken | null) => boolean
}

/**
 * Tracks active session identity + monotonic request sequence so stale `getInfo` responses
 * (either from a previously viewed session or from a slower earlier request on the same session)
 * are safely discarded instead of overwriting fresher state.
 */
export function createSessionRequestGuard(initialKey = ''): SessionRequestGuard {
  let activeKey = initialKey
  let seq = 0

  return {
    setActiveKey(key: string): void {
      activeKey = key
      seq += 1
    },
    invalidate(): void {
      activeKey = ''
      seq += 1
    },
    begin(key: string): SessionRequestToken | null {
      if (!key || activeKey !== key) return null
      seq += 1
      return { key, seq }
    },
    isCurrent(token: SessionRequestToken | null): boolean {
      return Boolean(token && token.key && activeKey === token.key && seq === token.seq)
    }
  }
}
