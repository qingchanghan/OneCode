import React, { useEffect, useRef } from 'react'
import { triggerHaptic } from '../mobile-bridge'

const EDGE_ZONE_PX = 38
const PARALLAX_PCT = 26
const MAX_SCRIM = 0.28
const SPRING_CURVE = 'cubic-bezier(0.32, 0.72, 0, 1)'

interface MobileNavStackProps {
  /** Whether the detail screen (chat / new-chat) is currently pushed on top of the root list. */
  showDetail: boolean
  /** True when a nested full-screen sheet (e.g. mobile Git Changes / File Preview / Inspector) is open above detail. */
  blockEdgeBack?: boolean
  onPop: () => void
  root: React.ReactNode
  detail: React.ReactNode
}

/**
 * Apple UINavigationController-style 2-layer interactive navigation stack for iOS & PWA:
 * - Keeps the root Sidebar permanently mounted underneath (preserves exact scroll position).
 * - Smooth GPU-composited parallax push/pop transitions (`cubic-bezier(0.32, 0.72, 0, 1)`).
 * - 120Hz finger-tracking left-edge swipe-back (`x <= 38px`) with velocity flick + haptic feedback.
 */
export const MobileNavStack: React.FC<MobileNavStackProps> = ({
  showDetail,
  blockEdgeBack = false,
  onPop,
  root,
  detail
}) => {
  const containerRef = useRef<HTMLDivElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const scrimRef = useRef<HTMLDivElement>(null)
  const detailRef = useRef<HTMLDivElement>(null)

  const propsRef = useRef({ showDetail, blockEdgeBack, onPop })
  propsRef.current = { showDetail, blockEdgeBack, onPop }

  const poppingRef = useRef(false)

  // Synchronize resting layer transforms whenever `showDetail` changes
  useEffect(() => {
    const rootEl = rootRef.current
    const scrimEl = scrimRef.current
    const detailEl = detailRef.current
    if (!rootEl || !scrimEl || !detailEl) return
    poppingRef.current = false

    const trans = `transform 280ms ${SPRING_CURVE}`
    rootEl.style.transition = trans
    detailEl.style.transition = trans
    scrimEl.style.transition = `opacity 280ms ${SPRING_CURVE}`

    if (showDetail) {
      rootEl.style.transform = `translate3d(-${PARALLAX_PCT}%, 0, 0)`
      scrimEl.style.opacity = String(MAX_SCRIM)
      detailEl.style.transform = 'translate3d(0, 0, 0)'
      detailEl.style.pointerEvents = 'auto'
    } else {
      rootEl.style.transform = 'translate3d(0, 0, 0)'
      scrimEl.style.opacity = '0'
      detailEl.style.transform = 'translate3d(100%, 0, 0)'
      detailEl.style.pointerEvents = 'none'
    }
  }, [showDetail])

  // Native non-passive touch listeners so edge drag runs at 120Hz with zero React re-renders
  useEffect(() => {
    const el = containerRef.current
    if (!el) return

    let tracking = false
    let engaged = false
    let startX = 0
    let startY = 0
    let lastX = 0
    let lastTime = 0
    let vx = 0
    let width = window.innerWidth || 390

    const onStart = (e: TouchEvent): void => {
      const { showDetail: active, blockEdgeBack: blocked } = propsRef.current
      if (!active || blocked || poppingRef.current || e.touches.length !== 1) return
      const t = e.touches[0]
      if (t.clientX > EDGE_ZONE_PX) return
      tracking = true
      engaged = false
      startX = lastX = t.clientX
      startY = t.clientY
      lastTime = performance.now()
      vx = 0
      width = el.clientWidth || window.innerWidth || 390
    }

    const onMove = (e: TouchEvent): void => {
      if (!tracking || e.touches.length !== 1) return
      const t = e.touches[0]
      const dx = t.clientX - startX
      const dy = t.clientY - startY

      if (!engaged) {
        if (Math.hypot(dx, dy) < 8) return
        if (dx > 0 && dx > Math.abs(dy) * 1.15) {
          engaged = true
          // Dismiss iOS software keyboard smoothly when starting back swipe
          const active = document.activeElement as HTMLElement | null
          if (active && typeof active.blur === 'function') active.blur()
          if (rootRef.current) rootRef.current.style.transition = 'none'
          if (detailRef.current) detailRef.current.style.transition = 'none'
          if (scrimRef.current) scrimRef.current.style.transition = 'none'
        } else {
          tracking = false
          return
        }
      }

      e.preventDefault()
      const now = performance.now()
      const dt = Math.max(1, now - lastTime)
      const instVx = (t.clientX - lastX) / dt
      vx = vx * 0.6 + instVx * 0.4
      lastX = t.clientX
      lastTime = now

      const clampedDx = Math.max(0, Math.min(width, dx))
      const progress = clampedDx / width

      if (detailRef.current) detailRef.current.style.transform = `translate3d(${clampedDx}px, 0, 0)`
      if (rootRef.current) rootRef.current.style.transform = `translate3d(${-PARALLAX_PCT * (1 - progress)}%, 0, 0)`
      if (scrimRef.current) scrimRef.current.style.opacity = String(MAX_SCRIM * (1 - progress))
    }

    const onEnd = (): void => {
      if (!tracking) return
      const wasEngaged = engaged
      tracking = false
      engaged = false
      if (!wasEngaged) return

      const dx = Math.max(0, lastX - startX)
      const shouldPop = dx > width * 0.28 || (vx > 0.35 && dx > 38)

      const dur = shouldPop ? 220 : 240
      const trans = `transform ${dur}ms ${SPRING_CURVE}`
      if (rootRef.current) rootRef.current.style.transition = trans
      if (detailRef.current) detailRef.current.style.transition = trans
      if (scrimRef.current) scrimRef.current.style.transition = `opacity ${dur}ms ${SPRING_CURVE}`

      if (shouldPop) {
        poppingRef.current = true
        triggerHaptic('light')
        if (detailRef.current) detailRef.current.style.transform = 'translate3d(100%, 0, 0)'
        if (rootRef.current) rootRef.current.style.transform = 'translate3d(0, 0, 0)'
        if (scrimRef.current) scrimRef.current.style.opacity = '0'
        window.setTimeout(() => {
          poppingRef.current = false
          propsRef.current.onPop()
        }, dur)
      } else {
        if (detailRef.current) detailRef.current.style.transform = 'translate3d(0, 0, 0)'
        if (rootRef.current) rootRef.current.style.transform = `translate3d(-${PARALLAX_PCT}%, 0, 0)`
        if (scrimRef.current) scrimRef.current.style.opacity = String(MAX_SCRIM)
      }
    }

    el.addEventListener('touchstart', onStart, { passive: true, capture: true })
    el.addEventListener('touchmove', onMove, { passive: false, capture: true })
    el.addEventListener('touchend', onEnd, { passive: true, capture: true })
    el.addEventListener('touchcancel', onEnd, { passive: true, capture: true })
    return () => {
      el.removeEventListener('touchstart', onStart, { capture: true })
      el.removeEventListener('touchmove', onMove, { capture: true })
      el.removeEventListener('touchend', onEnd, { capture: true })
      el.removeEventListener('touchcancel', onEnd, { capture: true })
    }
  }, [])

  return (
    <div
      ref={containerRef}
      className="w-full h-full relative overflow-hidden"
      style={{ background: 'var(--canvas)', color: 'var(--text-1)' }}
    >
      {/* Root layer (Sidebar session list — stays mounted so scroll position never resets) */}
      <div
        ref={rootRef}
        className="absolute inset-0 w-full h-full"
        style={{
          willChange: 'transform',
          transform: showDetail ? `translate3d(-${PARALLAX_PCT}%, 0, 0)` : 'translate3d(0, 0, 0)'
        }}
      >
        {root}
        <div
          ref={scrimRef}
          className="absolute inset-0 pointer-events-none"
          style={{ background: '#000', opacity: showDetail ? MAX_SCRIM : 0 }}
        />
      </div>

      {/* Pushed detail layer (ConversationWorkspace / NewChatPage) */}
      <div
        ref={detailRef}
        className="absolute inset-0 w-full h-full flex flex-col"
        style={{
          background: 'var(--canvas)',
          willChange: 'transform',
          transform: showDetail ? 'translate3d(0, 0, 0)' : 'translate3d(100%, 0, 0)',
          pointerEvents: showDetail ? 'auto' : 'none',
          boxShadow: showDetail ? '-12px 0 32px rgba(0, 0, 0, 0.34)' : 'none'
        }}
      >
        {detail}
      </div>
    </div>
  )
}

/**
 * Interactive left-edge swipe-back wrapper for nested full-screen mobile sheets
 * (e.g. Git Changes / File Preview / Session Inspector pushed over a mobile conversation).
 */
export const MobileSwipeBackSheet: React.FC<{
  onClose: () => void
  children: React.ReactNode
  style?: React.CSSProperties
  className?: string
}> = ({ onClose, children, style, className = '' }) => {
  const sheetRef = useRef<HTMLDivElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    const el = sheetRef.current
    if (!el) return

    // Slide in cleanly on mount
    el.style.transform = 'translate3d(100%, 0, 0)'
    el.style.transition = `transform 260ms ${SPRING_CURVE}`
    requestAnimationFrame(() => {
      if (sheetRef.current) sheetRef.current.style.transform = 'translate3d(0, 0, 0)'
    })

    let tracking = false
    let engaged = false
    let startX = 0
    let startY = 0
    let lastX = 0
    let lastTime = 0
    let vx = 0
    let width = window.innerWidth || 390

    const onStart = (e: TouchEvent): void => {
      if (e.touches.length !== 1) return
      const t = e.touches[0]
      if (t.clientX > EDGE_ZONE_PX) return
      tracking = true
      engaged = false
      startX = lastX = t.clientX
      startY = t.clientY
      lastTime = performance.now()
      vx = 0
      width = el.clientWidth || window.innerWidth || 390
    }

    const onMove = (e: TouchEvent): void => {
      if (!tracking || e.touches.length !== 1) return
      const t = e.touches[0]
      const dx = t.clientX - startX
      const dy = t.clientY - startY
      if (!engaged) {
        if (Math.hypot(dx, dy) < 8) return
        if (dx > 0 && dx > Math.abs(dy) * 1.15) {
          engaged = true
          el.style.transition = 'none'
        } else {
          tracking = false
          return
        }
      }
      e.preventDefault()
      e.stopPropagation()
      const now = performance.now()
      const dt = Math.max(1, now - lastTime)
      vx = vx * 0.6 + ((t.clientX - lastX) / dt) * 0.4
      lastX = t.clientX
      lastTime = now
      el.style.transform = `translate3d(${Math.max(0, Math.min(width, dx))}px, 0, 0)`
    }

    const onEnd = (): void => {
      if (!tracking) return
      const wasEngaged = engaged
      tracking = false
      engaged = false
      if (!wasEngaged) return
      const dx = Math.max(0, lastX - startX)
      const shouldClose = dx > width * 0.28 || (vx > 0.35 && dx > 38)
      el.style.transition = `transform 220ms ${SPRING_CURVE}`
      if (shouldClose) {
        triggerHaptic('light')
        el.style.transform = 'translate3d(100%, 0, 0)'
        window.setTimeout(() => onCloseRef.current(), 220)
      } else {
        el.style.transform = 'translate3d(0, 0, 0)'
      }
    }

    el.addEventListener('touchstart', onStart, { passive: true, capture: true })
    el.addEventListener('touchmove', onMove, { passive: false, capture: true })
    el.addEventListener('touchend', onEnd, { passive: true, capture: true })
    el.addEventListener('touchcancel', onEnd, { passive: true, capture: true })
    return () => {
      el.removeEventListener('touchstart', onStart, { capture: true })
      el.removeEventListener('touchmove', onMove, { capture: true })
      el.removeEventListener('touchend', onEnd, { capture: true })
      el.removeEventListener('touchcancel', onEnd, { capture: true })
    }
  }, [])

  return (
    <div
      ref={sheetRef}
      className={className}
      style={{
        ...style,
        willChange: 'transform',
        boxShadow: '-12px 0 32px rgba(0, 0, 0, 0.34)'
      }}
    >
      {children}
    </div>
  )
}
