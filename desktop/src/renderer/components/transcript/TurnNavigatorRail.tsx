import React, { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowUp } from 'lucide-react'
import { relativeStamp } from '@shared/format'
import {
  computeTurnTickVisual,
  getTurnRailDensity,
  type UserTurnNavItem
} from '@shared/transcript'

export interface TurnNavigatorRailProps {
  turns: UserTurnNavItem[]
  activeId: number | null
  onJump: (blockId: number) => void
  hasEarlierHistory?: boolean
  loadingOlder?: boolean
  onLoadOlder?: () => void
}

const SCROLL_MASK =
  'linear-gradient(to bottom, transparent 0%, black 14px, black calc(100% - 14px), transparent 100%)'

export const TurnNavigatorRail: React.FC<TurnNavigatorRailProps> = React.memo(({
  turns,
  activeId,
  onJump,
  hasEarlierHistory = false,
  loadingOlder = false,
  onLoadOlder
}) => {
  const trackRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null)
  const [earlierHovered, setEarlierHovered] = useState(false)
  const [tooltipTop, setTooltipTop] = useState(0)

  const density = useMemo(() => getTurnRailDensity(turns.length), [turns.length])
  const isScrollable = density.mode === 'scrollable'

  const activeIndex = useMemo(() => {
    if (activeId === null) return turns.length - 1
    const idx = turns.findIndex((t) => t.blockId === activeId)
    return idx >= 0 ? idx : turns.length - 1
  }, [turns, activeId])

  // Clear stale hover state if turn count shrinks
  useEffect(() => {
    if (hoveredIdx !== null && hoveredIdx >= turns.length) {
      setHoveredIdx(null)
    }
  }, [turns.length, hoveredIdx])

  // Keep active tick smoothly centered whenever the rail overflows and user is not hovering ticks
  useEffect(() => {
    if (activeId === null || hoveredIdx !== null) return
    const container = listRef.current
    if (!container) return
    if (!isScrollable && container.scrollHeight <= container.clientHeight + 2) return
    const el = container.querySelector<HTMLElement>(`[data-rail-id="${activeId}"]`)
    if (!el) return
    const targetTop = el.offsetTop - container.clientHeight / 2 + el.clientHeight / 2
    container.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' })
  }, [activeId, isScrollable, hoveredIdx])

  if (turns.length < 2) return null

  const updateTooltipAnchor = (el: HTMLElement, estimatedCardHeight = 76): void => {
    const track = trackRef.current
    if (!track) return
    const trackRect = track.getBoundingClientRect()
    const elRect = el.getBoundingClientRect()
    const centerY = elRect.top + elRect.height / 2 - trackRect.top
    const half = estimatedCardHeight / 2
    const minTop = -12
    const maxTop = Math.max(minTop, trackRect.height - estimatedCardHeight + 12)
    setTooltipTop(Math.max(minTop, Math.min(maxTop, centerY - half)))
  }

  const hoveredTurn = hoveredIdx !== null ? turns[hoveredIdx] ?? null : null

  return (
    <nav
      aria-label="用户消息快速导航"
      className="absolute right-[10px] top-6 bottom-12 z-20 flex flex-col items-end justify-center pointer-events-none select-none"
    >
      <div
        ref={trackRef}
        className="pointer-events-auto relative flex flex-col items-end"
        onMouseLeave={() => {
          setHoveredIdx(null)
          setEarlierHovered(false)
        }}
      >
        {/* Optional earlier-history indicator when older pages exist */}
        {hasEarlierHistory && (
          <button
            type="button"
            disabled={loadingOlder}
            onClick={() => onLoadOlder?.()}
            onMouseEnter={(e) => {
              setHoveredIdx(null)
              setEarlierHovered(true)
              updateTooltipAnchor(e.currentTarget, 36)
            }}
            onFocus={(e) => {
              setHoveredIdx(null)
              setEarlierHovered(true)
              updateTooltipAnchor(e.currentTarget, 36)
            }}
            onBlur={() => setEarlierHovered(false)}
            aria-label={loadingOlder ? '正在加载更早历史' : '加载更早的消息历史'}
            className="w-[26px] h-[14px] flex items-center justify-end pr-[2px] mb-0.5 cursor-pointer disabled:opacity-50"
          >
            <span
              className="w-[5px] h-[5px] rounded-full transition-all duration-150"
              style={{
                background: earlierHovered ? 'var(--accent)' : 'var(--text-3)',
                opacity: earlierHovered ? 1 : 0.55,
                transform: earlierHovered ? 'scale(1.35)' : undefined
              }}
            />
          </button>
        )}

        {/* Vertical tick rail (always overflow-y-auto to prevent short-viewport overlap with Back-to-Bottom) */}
        <div
          ref={listRef}
          onScroll={() => {
            if (hoveredIdx === null) return
            const hoveredItem = turns[hoveredIdx]
            const container = listRef.current
            if (!hoveredItem || !container) return
            const el = container.querySelector<HTMLElement>(`[data-rail-id="${hoveredItem.blockId}"]`)
            if (el) updateTooltipAnchor(el, 76)
          }}
          className={`flex flex-col items-end max-h-[min(64vh,440px)] overflow-y-auto [&::-webkit-scrollbar]:hidden ${
            isScrollable ? 'py-2' : 'py-0.5'
          }`}
          style={{
            scrollbarWidth: 'none',
            ...(isScrollable
              ? {
                  maskImage: SCROLL_MASK,
                  WebkitMaskImage: SCROLL_MASK
                }
              : undefined)
          }}
        >
          {turns.map((turn, i) => {
            const vis = computeTurnTickVisual(i, turns.length, activeIndex, hoveredIdx, density)
            const bg =
              vis.accentMix === 100
                ? 'var(--accent)'
                : vis.accentMix > 0
                  ? `color-mix(in srgb, var(--accent) ${vis.accentMix}%, var(--text-3))`
                  : 'var(--text-3)'
            return (
              <button
                key={turn.blockId}
                type="button"
                data-rail-id={turn.blockId}
                aria-label={`跳转到第 ${turn.index} 轮：${turn.preview}`}
                aria-current={vis.tier === 'active' ? 'true' : undefined}
                onClick={() => onJump(turn.blockId)}
                onMouseEnter={(e) => {
                  setEarlierHovered(false)
                  setHoveredIdx(i)
                  updateTooltipAnchor(e.currentTarget, 76)
                }}
                onFocus={(e) => {
                  setEarlierHovered(false)
                  setHoveredIdx(i)
                  updateTooltipAnchor(e.currentTarget, 76)
                }}
                onBlur={() => setHoveredIdx((cur) => (cur === i ? null : cur))}
                className="w-[26px] shrink-0 flex items-center justify-end cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent)] rounded-[4px]"
                style={{
                  height: density.slotHeightPx,
                  marginBottom: i < turns.length - 1 ? density.gapPx : 0
                }}
              >
                <span
                  className="block rounded-full transition-all duration-150 ease-out"
                  style={{
                    width: vis.widthPx,
                    height: vis.heightPx,
                    background: bg,
                    opacity: vis.opacity
                  }}
                />
              </button>
            )
          })}
        </div>

        {/* Single-instance floating preview card (left of rail, pointer-events-none so sweeping stays smooth) */}
        {hoveredTurn && (
          <div
            role="tooltip"
            className="pointer-events-none absolute w-[248px] max-w-[min(248px,calc(100vw-88px))] rounded-[10px] border px-3 py-2 text-left transition-[top] duration-75 ease-out"
            style={{
              right: 'calc(100% + 10px)',
              top: tooltipTop,
              background: 'var(--raised)',
              borderColor: 'var(--border-strong)',
              boxShadow: 'var(--shadow-float)'
            }}
          >
            <div className="flex items-center gap-1.5 mb-1 text-[11px] min-w-0">
              <span
                className="font-semibold tabular-nums shrink-0"
                style={{ color: hoveredIdx === activeIndex ? 'var(--accent)' : 'var(--text-2)' }}
              >
                第 {hoveredTurn.index} / {turns.length} 轮
              </span>
              {hoveredTurn.sourceLabel && (
                <span
                  className="px-1.5 py-[1px] rounded-[4px] text-[10px] font-medium truncate"
                  style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                >
                  {hoveredTurn.sourceLabel}
                </span>
              )}
              {hoveredTurn.at ? (
                <span className="ml-auto text-[10.5px] tabular-nums shrink-0" style={{ color: 'var(--text-3)' }}>
                  {relativeStamp(hoveredTurn.at)}
                </span>
              ) : null}
            </div>
            <div
              className="text-[12px] leading-[1.45] line-clamp-2 break-words"
              style={{ color: 'var(--text-1)' }}
            >
              {hoveredTurn.preview}
            </div>
          </div>
        )}

        {earlierHovered && !hoveredTurn && (
          <div
            role="tooltip"
            className="pointer-events-none absolute whitespace-nowrap rounded-[8px] border px-2.5 py-1.5 text-[11.5px] inline-flex items-center gap-1.5"
            style={{
              right: 'calc(100% + 10px)',
              top: tooltipTop,
              background: 'var(--raised)',
              borderColor: 'var(--border-strong)',
              color: 'var(--text-2)',
              boxShadow: 'var(--shadow-float)'
            }}
          >
            <ArrowUp size={11.5} style={{ color: 'var(--accent)' }} />
            <span>{loadingOlder ? '正在加载更早历史…' : '点击加载更早历史消息'}</span>
          </div>
        )}
      </div>
    </nav>
  )
})
