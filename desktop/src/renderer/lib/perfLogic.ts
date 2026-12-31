/**
 * Compares an existing Set of string keys against an incoming array of keys without
 * allocating a new Set when the contents are identical.
 */
export function setsHaveSameElements(
  prev: ReadonlySet<string>,
  nextKeys: readonly string[]
): boolean {
  if (nextKeys.length === 0) return prev.size === 0
  // Fast check: every incoming key must exist in prev
  for (let i = 0; i < nextKeys.length; i++) {
    if (!prev.has(nextKeys[i])) return false
  }
  if (nextKeys.length === prev.size) {
    // Check for duplicates only when lengths match (if there are duplicates, unique count < prev.size)
    if (nextKeys.length <= 1) return true
    const seen = new Set<string>()
    for (let i = 0; i < nextKeys.length; i++) seen.add(nextKeys[i])
    return seen.size === prev.size
  }
  // nextKeys.length > prev.size (could still have same unique set if duplicates exist) or < prev.size
  if (nextKeys.length < prev.size) return false
  const seen = new Set<string>()
  for (let i = 0; i < nextKeys.length; i++) seen.add(nextKeys[i])
  return seen.size === prev.size
}

export interface CodeVirtualWindow {
  startIdx: number
  endIdx: number
  topSpacerPx: number
  bottomSpacerPx: number
}

/**
 * Computes the visible line range `[startIdx, endIdx)` with overscan for fixed-height
 * non-wrapped source code rendering in FilePreviewPane.
 */
export function computeCodeVirtualWindow(params: {
  totalLines: number
  scrollTop: number
  viewportHeight: number
  lineHeightPx: number
  overscan?: number
}): CodeVirtualWindow {
  const { totalLines, lineHeightPx, overscan = 40 } = params
  if (totalLines <= 0 || lineHeightPx <= 0) {
    return { startIdx: 0, endIdx: 0, topSpacerPx: 0, bottomSpacerPx: 0 }
  }
  const safeTop = Math.max(0, Number.isFinite(params.scrollTop) ? params.scrollTop : 0)
  const safeViewport = Math.max(lineHeightPx, Number.isFinite(params.viewportHeight) ? params.viewportHeight : 600)
  const firstVisible = Math.floor(safeTop / lineHeightPx)
  const visibleCount = Math.ceil(safeViewport / lineHeightPx)
  const startIdx = Math.max(0, firstVisible - overscan)
  const endIdx = Math.min(totalLines, firstVisible + visibleCount + overscan)
  return {
    startIdx,
    endIdx,
    topSpacerPx: startIdx * lineHeightPx,
    bottomSpacerPx: Math.max(0, (totalLines - endIdx) * lineHeightPx)
  }
}
