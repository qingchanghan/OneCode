export const FOLLOW_BOTTOM_THRESHOLD_PX = 90
export const SMOOTH_SCROLL_MIN_DISTANCE_PX = 120
export const PROGRAMMATIC_SCROLL_LOCK_MS = 650

export interface ScrollMetrics {
  scrollHeight: number
  scrollTop: number
  clientHeight: number
}

/** Non-negative pixel distance from the bottom edge of the scroll viewport to the bottom of content. */
export function getDistanceToBottom(metrics: ScrollMetrics): number {
  return Math.max(0, metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight)
}

/** Returns true when the scroll container is within `thresholdPx` of the bottom. */
export function isNearBottom(
  metrics: ScrollMetrics,
  thresholdPx = FOLLOW_BOTTOM_THRESHOLD_PX
): boolean {
  return getDistanceToBottom(metrics) < thresholdPx
}

/**
 * Computes the next `following` state on a container `scroll` event.
 * While a programmatic scroll-to-bottom lock is active (`nowMs < programmaticLockUntilMs`),
 * intermediate scroll events during smooth gliding or post-send layout settling keep
 * `following = true` instead of prematurely disengaging auto-follow.
 */
export function resolveFollowingOnScroll(params: {
  metrics: ScrollMetrics
  nowMs: number
  programmaticLockUntilMs: number
  thresholdPx?: number
}): boolean {
  const { metrics, nowMs, programmaticLockUntilMs, thresholdPx = FOLLOW_BOTTOM_THRESHOLD_PX } = params
  if (isNearBottom(metrics, thresholdPx)) return true
  if (nowMs < programmaticLockUntilMs) return true
  return false
}

/**
 * Uses smooth scrolling when the reader is noticeably scrolled up, and instant snapping
 * when already near the bottom so rapid messages never lag or jitter.
 */
export function shouldUseSmoothScrollToBottom(
  metrics: ScrollMetrics,
  minSmoothDistancePx = SMOOTH_SCROLL_MIN_DISTANCE_PX
): boolean {
  return getDistanceToBottom(metrics) > minSmoothDistancePx
}

/**
 * Returns true when content height growth (optimistic image decode, async thumbnail load,
 * Markdown highlight, LiveStatusBar mount) should re-pin the scroll viewport to the bottom.
 * Never steals scroll when the user scrolled up to read history or while prepending older history.
 */
export function shouldPinOnContentResize(params: {
  following: boolean
  hasPrependAnchor: boolean
}): boolean {
  return params.following && !params.hasPrependAnchor
}
