import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

// Resolve extensionless relative TS imports inside desktop/src/shared/ and handle value-less type imports in format.ts
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.[a-zA-Z0-9]+$/.test(specifier) &&
      context.parentURL?.startsWith('file:')
    ) {
      const candidate = resolve(dirname(fileURLToPath(context.parentURL)), `${specifier}.ts`)
      if (existsSync(candidate)) {
        return nextResolve(pathToFileURL(candidate).href, context)
      }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.endsWith('/desktop/src/shared/format.ts')) {
      const raw = readFileSync(fileURLToPath(url), 'utf8').replace(
        "import { Session, folderName, machineLabel } from './types'",
        "import { type Session, folderName, machineLabel } from './types'"
      )
      return { format: 'module-typescript', shortCircuit: true, source: raw }
    }
    return nextLoad(url, context)
  }
})

const {
  buildTranscriptBlocks,
  collectUserTurnNavItems,
  createOptimisticMessage,
  extractLiveStatus,
  reconcileOptimisticMessages
} = await import('../desktop/src/shared/transcript.ts')

function img(name, index = 0, part = 0) {
  return { name, index, part }
}

test('buildTranscriptBlocks renders new-format image-only user turns and collectUserTurnNavItems labels them', () => {
  const events = [
    { kind: 'user', text: '', truncated: false, images: [img('shot-1.png', 0, 0)], at: 1_700_000_001_000 },
    { kind: 'assistant', text: '看到第一张截图了', truncated: false, at: 1_700_000_002_000 },
    {
      kind: 'user',
      text: '',
      truncated: false,
      images: [img('shot-2a.png', 2, 0), img('shot-2b.png', 2, 1)],
      at: 1_700_000_003_000
    },
    { kind: 'assistant', text: '收到两张图片', truncated: false, at: 1_700_000_004_000 }
  ]

  const blocks = buildTranscriptBlocks(events, 0, false)
  assert.deepEqual(
    blocks.map((b) => b.kind),
    ['user', 'assistant', 'user', 'assistant']
  )
  assert.equal(blocks[0].displayText, '')
  assert.equal(blocks[0].images.length, 1)
  assert.equal(blocks[1].isReplyEnd, true)
  assert.equal(blocks[2].displayText, '')
  assert.equal(blocks[2].images.length, 2)
  assert.equal(blocks[3].isReplyEnd, true)
  assert.equal(blocks[3].showByline, true)

  const nav = collectUserTurnNavItems(blocks)
  assert.equal(nav.length, 2)
  assert.equal(nav[0].preview, '[图片]')
  assert.equal(nav[0].at, 1_700_000_001_000)
  assert.equal(nav[1].preview, '[图片 ×2]')
  assert.equal(nav[1].at, 1_700_000_003_000)
})

test('buildTranscriptBlocks flushes standalone legacy fromUser attachments at tail, between assistants, and before next text user turn', () => {
  // 1) Standalone attachment at tail (e.g. just sent image-only turn before assistant replies)
  const tailEvents = [
    { kind: 'user', text: '第一轮文本', truncated: false, at: 1_700_000_001_000 },
    { kind: 'assistant', text: '第一轮回复', truncated: false, at: 1_700_000_002_000 },
    { kind: 'attachment', fromUser: true, text: '', truncated: false, images: [img('tail.png', 2, 0)], at: 1_700_000_003_000 }
  ]
  const tailBlocks = buildTranscriptBlocks(tailEvents, 0, true)
  assert.deepEqual(
    tailBlocks.map((b) => b.kind),
    ['user', 'assistant', 'user']
  )
  assert.equal(tailBlocks[1].isReplyEnd, true)
  assert.equal(tailBlocks[2].id, 2)
  assert.equal(tailBlocks[2].images.length, 1)
  assert.equal(tailBlocks[2].event.at, 1_700_000_003_000)

  // 2) Standalone attachment between two assistant replies, followed later by a new text user turn:
  //    - flushed before second assistant -> never misattributed to next text user turn
  //    - first assistant gets isReplyEnd = true, second assistant gets showByline = true (no sticking!)
  const midEvents = [
    { kind: 'user', text: '你好', truncated: false, at: 1_700_000_001_000 },
    { kind: 'assistant', text: '你好！请发图', truncated: false, at: 1_700_000_002_000 },
    {
      kind: 'attachment',
      fromUser: true,
      text: '',
      truncated: false,
      images: [img('bug.png', 2, 0)],
      at: 1_700_000_003_000
    },
    { kind: 'tool', toolName: 'bash', command: 'echo inspect', text: '分析图片', truncated: false, at: 1_700_000_004_000 },
    { kind: 'assistant', text: '已看到报错截图', truncated: false, at: 1_700_000_005_000 },
    { kind: 'user', text: '谢谢，那接下来改哪？', truncated: false, at: 1_700_000_006_000 },
    { kind: 'assistant', text: '改这里', truncated: false, at: 1_700_000_007_000 }
  ]
  const midBlocks = buildTranscriptBlocks(midEvents, 10, false)
  assert.deepEqual(
    midBlocks.map((b) => b.kind),
    ['user', 'assistant', 'user', 'process', 'assistant', 'user', 'assistant']
  )
  // First assistant ends cleanly before the image-only user turn
  assert.equal(midBlocks[1].isReplyEnd, true)
  // Image-only user turn carries bug.png and has exact absId = 10 + 2
  assert.equal(midBlocks[2].id, 12)
  assert.equal(midBlocks[2].displayText, '')
  assert.equal(midBlocks[2].images.map((x) => x.name).join(','), 'bug.png')
  // Next process block resets byline because turnHasByline was reset
  assert.equal(midBlocks[3].showByline, true)
  // Later text user turn does NOT inherit bug.png!
  assert.equal(midBlocks[5].displayText, '谢谢，那接下来改哪？')
  assert.equal(midBlocks[5].images.length, 0)

  const midNav = collectUserTurnNavItems(midBlocks)
  assert.deepEqual(
    midNav.map((n) => n.preview),
    ['你好', '[图片]', '谢谢，那接下来改哪？']
  )

  // 3) Same-turn [attachment(fromUser), user(text)] with no non-user event in between still merges cleanly
  const sameTurnEvents = [
    { kind: 'attachment', fromUser: true, text: '', truncated: false, images: [img('inline.png', 0, 0)], at: 1_700_000_001_000 },
    { kind: 'user', text: '帮我看这张图', truncated: false, at: 1_700_000_001_000 }
  ]
  const sameTurnBlocks = buildTranscriptBlocks(sameTurnEvents, 0, false)
  assert.equal(sameTurnBlocks.length, 1)
  assert.equal(sameTurnBlocks[0].kind, 'user')
  assert.equal(sameTurnBlocks[0].displayText, '帮我看这张图')
  assert.equal(sameTurnBlocks[0].images.length, 1)
})

test('extractLiveStatus treats legacy fromUser image attachment as a turn boundary', () => {
  const events = [
    { kind: 'user', text: '上一轮任务', truncated: false, at: 1_700_000_001_000 },
    { kind: 'tool', toolName: 'bash', command: 'npm test', text: 'old-step', truncated: false, at: 1_700_000_002_000 },
    { kind: 'assistant', text: '上一轮完成', truncated: false, at: 1_700_000_003_000 },
    { kind: 'attachment', fromUser: true, text: '', truncated: false, images: [img('new.png', 3, 0)], at: 1_700_000_004_000 },
    { kind: 'activity', activityType: 'reasoning', text: '正在识别截图细节', truncated: false, at: 1_700_000_005_000 }
  ]

  const live = extractLiveStatus(events, 0)
  assert.equal(live.stepCount, 1)
  assert.equal(live.startedAt, 1_700_000_005_000)
  assert.match(live.label, /正在识别截图细节/)
})

test('optimistic image-only message deduplication clears exactly once recorded (both new user and legacy attachment formats)', () => {
  const baseHistory = {
    start: 0,
    items: [
      { kind: 'user', text: '旧图', truncated: false, images: [img('old.png', 0, 0)], at: 1_700_000_000_000 },
      { kind: 'assistant', text: '看到了', truncated: false, at: 1_700_000_001_000 }
    ]
  }

  // Send pure-image message #1 at t = 1_700_000_100_000
  const opt1 = createOptimisticMessage(
    { text: '', images: [{ name: 'p1.png', mediaType: 'image/png', data: 'AAAA' }] },
    baseHistory,
    [],
    1_700_000_100_000
  )
  // Send pure-image message #2 before #1 lands in history
  const opt2 = createOptimisticMessage(
    { text: '', images: [{ name: 'p2.png', mediaType: 'image/png', data: 'BBBB' }] },
    baseHistory,
    [opt1],
    1_700_000_101_000
  )

  // Before history updates, neither is cleared (and same array reference returned)
  const pending = [opt1, opt2]
  const unchanged = reconcileOptimisticMessages(pending, baseHistory)
  assert.equal(unchanged, pending)

  // After #1 lands (new format: kind='user', text='', images=[...], even with clock skew / no `at`)
  const afterOne = {
    start: 0,
    items: [
      ...baseHistory.items,
      { kind: 'user', text: '', truncated: false, images: [img('p1.png', 2, 0)], at: null }
    ]
  }
  const rem1 = reconcileOptimisticMessages(pending, afterOne)
  assert.deepEqual(
    rem1.map((m) => m.id),
    [opt2.id]
  )

  // After #2 lands (legacy format: kind='attachment', fromUser=true, images=[...])
  const afterTwo = {
    start: 0,
    items: [
      ...afterOne.items,
      { kind: 'assistant', text: '收到图1', truncated: false, at: 1_700_000_102_000 },
      { kind: 'attachment', fromUser: true, text: '', truncated: false, images: [img('p2.png', 4, 0)], at: 1_700_000_103_000 }
    ]
  }
  const rem2 = reconcileOptimisticMessages(rem1, afterTwo)
  assert.equal(rem2.length, 0)

  // Rolling pagination window (start advances so totalImageTurns stays constant, but block.id >= baselineEndIndex)
  const pagedBase = {
    start: 10,
    items: [
      { kind: 'user', text: '', truncated: false, images: [img('old-paged.png', 10, 0)], at: 1_700_000_000_000 },
      { kind: 'assistant', text: 'ok', truncated: false, at: 1_700_000_001_000 }
    ]
  }
  const optPaged = createOptimisticMessage(
    { text: '', images: [{ name: 'p3.png', mediaType: 'image/png', data: 'CCCC' }] },
    pagedBase,
    [],
    1_700_000_200_000
  )
  const pagedNext = {
    start: 11,
    items: [
      { kind: 'assistant', text: 'ok', truncated: false, at: 1_700_000_001_000 },
      { kind: 'user', text: '', truncated: false, images: [img('p3.png', 12, 0)], at: 1_700_000_201_000 }
    ]
  }
  assert.equal(reconcileOptimisticMessages([optPaged], pagedNext).length, 0)

  // Text optimistic message still reconciles against recorded user text and native queue
  const optText = createOptimisticMessage({ text: '请帮我查一下日志' }, baseHistory, [], 1_700_000_300_000)
  assert.equal(reconcileOptimisticMessages([optText], baseHistory, []).length, 1)
  assert.equal(reconcileOptimisticMessages([optText], baseHistory, [{ text: '请帮我查一下日志' }]).length, 0)
})

test('TranscriptPanel UserBubble renders timestamp row even for image-only messages without text', () => {
  const src = readFileSync(
    new URL('../desktop/src/renderer/components/transcript/TranscriptPanel.tsx', import.meta.url),
    'utf8'
  )
  assert.match(src, /\{\(shown \|\| Boolean\(block\.event\.at\)\) && \(/)
  assert.match(src, /\{shown && \(\s*<button\s+onClick=\{copyUserText\}/)
})
