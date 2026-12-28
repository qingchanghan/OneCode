import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  FOLLOW_BOTTOM_THRESHOLD_PX,
  SMOOTH_SCROLL_MIN_DISTANCE_PX,
  getDistanceToBottom,
  isNearBottom,
  resolveFollowingOnScroll,
  shouldPinOnContentResize,
  shouldUseSmoothScrollToBottom
} from '../desktop/src/renderer/components/transcript/transcriptScrollLogic.ts'

test('getDistanceToBottom and isNearBottom accurately detect bottom proximity', () => {
  assert.equal(getDistanceToBottom({ scrollHeight: 2000, scrollTop: 1400, clientHeight: 600 }), 0)
  assert.equal(getDistanceToBottom({ scrollHeight: 2000, scrollTop: 1450, clientHeight: 600 }), 0)
  assert.equal(getDistanceToBottom({ scrollHeight: 2000, scrollTop: 1320, clientHeight: 600 }), 80)
  assert.equal(isNearBottom({ scrollHeight: 2000, scrollTop: 1320, clientHeight: 600 }), true)
  assert.equal(
    isNearBottom({ scrollHeight: 2000, scrollTop: 1400 - FOLLOW_BOTTOM_THRESHOLD_PX, clientHeight: 600 }),
    false
  )
  assert.equal(isNearBottom({ scrollHeight: 2000, scrollTop: 500, clientHeight: 600 }), false)
})

test('resolveFollowingOnScroll protects auto-follow during programmatic scroll-to-bottom lock and yields when user scrolls up afterward', () => {
  const scrolledUpMetrics = { scrollHeight: 4000, scrollTop: 1000, clientHeight: 600 }
  const nearBottomMetrics = { scrollHeight: 4000, scrollTop: 3360, clientHeight: 600 }

  // During programmatic scroll lock (smooth glide downward after sending), intermediate scroll events stay following=true
  assert.equal(
    resolveFollowingOnScroll({
      metrics: scrolledUpMetrics,
      nowMs: 1000,
      programmaticLockUntilMs: 1650
    }),
    true
  )

  // Once lock expires (or cleared by wheel/touch), scrolled-up reader disengages auto-follow
  assert.equal(
    resolveFollowingOnScroll({
      metrics: scrolledUpMetrics,
      nowMs: 1700,
      programmaticLockUntilMs: 1650
    }),
    false
  )
  assert.equal(
    resolveFollowingOnScroll({
      metrics: scrolledUpMetrics,
      nowMs: 1200,
      programmaticLockUntilMs: 0
    }),
    false
  )

  // Near bottom always engages auto-follow
  assert.equal(
    resolveFollowingOnScroll({
      metrics: nearBottomMetrics,
      nowMs: 5000,
      programmaticLockUntilMs: 0
    }),
    true
  )
})

test('shouldUseSmoothScrollToBottom chooses smooth glide when scrolled up and instant snap when near bottom', () => {
  assert.equal(
    shouldUseSmoothScrollToBottom({
      scrollHeight: 3000,
      scrollTop: 2400 - (SMOOTH_SCROLL_MIN_DISTANCE_PX + 1),
      clientHeight: 600
    }),
    true
  )
  assert.equal(
    shouldUseSmoothScrollToBottom({
      scrollHeight: 3000,
      scrollTop: 2400 - SMOOTH_SCROLL_MIN_DISTANCE_PX,
      clientHeight: 600
    }),
    false
  )
  assert.equal(
    shouldUseSmoothScrollToBottom({ scrollHeight: 3000, scrollTop: 2380, clientHeight: 600 }),
    false
  )
})

test('shouldPinOnContentResize pins only while following and never during history prepend or manual scroll-up', () => {
  assert.equal(shouldPinOnContentResize({ following: true, hasPrependAnchor: false }), true)
  assert.equal(shouldPinOnContentResize({ following: false, hasPrependAnchor: false }), false)
  assert.equal(shouldPinOnContentResize({ following: true, hasPrependAnchor: true }), false)
  assert.equal(shouldPinOnContentResize({ following: false, hasPrependAnchor: true }), false)
})

test('App, WorkerSessionPane, TranscriptPanel, mobile web, and iOS ThreadView wire post-send scroll-to-bottom cleanly', () => {
  const appSrc = readFileSync(new URL('../desktop/src/renderer/App.tsx', import.meta.url), 'utf8')
  const workerSrc = readFileSync(
    new URL('../desktop/src/renderer/components/team/WorkerSessionPane.tsx', import.meta.url),
    'utf8'
  )
  const transcriptSrc = readFileSync(
    new URL('../desktop/src/renderer/components/transcript/TranscriptPanel.tsx', import.meta.url),
    'utf8'
  )
  const mobileWebSrc = readFileSync(new URL('../mobile/web/app.js', import.meta.url), 'utf8')
  const iosThreadSrc = readFileSync(
    new URL('../ios/HarnessDeskPhone/ThreadView.swift', import.meta.url),
    'utf8'
  )

  // Desktop main / Lead pane & Worker split pane each own an isolated scrollToBottomToken
  assert.match(appSrc, /const \[scrollToBottomToken, setScrollToBottomToken\] = useState\(0\)/)
  assert.match(appSrc, /scrollToBottomToken=\{scrollToBottomToken\}/)
  assert.match(appSrc, /onSentOptimistic=\{\(sent, queuedToNextTurn\) => \{\s*setScrollToBottomToken\(\(n\) => n \+ 1\)/)

  assert.match(workerSrc, /const \[scrollToBottomToken, setScrollToBottomToken\] = useState\(0\)/)
  assert.match(workerSrc, /scrollToBottomToken=\{scrollToBottomToken\}/)
  assert.match(workerSrc, /onSentOptimistic=\{\(sent, queued\) => \{\s*setScrollToBottomToken\(\(n\) => n \+ 1\)/)

  // TranscriptPanel observes inner content resizes, handles optimistic img onLoad, and respects programmatic lock
  assert.match(transcriptSrc, /ResizeObserver/)
  assert.match(transcriptSrc, /forceScrollToBottom/)
  assert.match(transcriptSrc, /resolveFollowingOnScroll/)
  assert.match(transcriptSrc, /onWheel=\{\(\) => \{\s*programmaticLockUntilRef\.current = 0/)

  // Mobile web unconditionally scrolls to latest on every accepted send (text, pure image, steer, queue)
  assert.match(mobileWebSrc, /if\(active===s\) forceScrollToLatest\(\)/)
  assert.match(mobileWebSrc, /forceFollowNextRefresh/)

  // Native iOS ThreadView increments scrollToBottomToken on submit and scrolls ScrollViewReader to "end"
  assert.match(iosThreadSrc, /@State private var scrollToBottomToken = 0/)
  assert.match(iosThreadSrc, /\.onChange\(of: scrollToBottomToken\)/)
  assert.match(iosThreadSrc, /scrollToBottomToken \+= 1/)
})
