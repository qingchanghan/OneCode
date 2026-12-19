import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, resolve } from 'node:path'
import test from 'node:test'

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
  computeTurnTickVisual,
  extractUploadedAttachments,
  extractUserTurnPreview,
  findActiveTurnBlockId,
  getTurnRailDensity,
  parseTeamMessageSource
} = await import('../desktop/src/shared/transcript.ts')

function makeUserBlock(overrides = {}) {
  return {
    kind: 'user',
    id: 10,
    event: {
      kind: 'user',
      text: '',
      truncated: false,
      at: 1700000000000,
      ...(overrides.event || {})
    },
    displayText: '',
    images: [],
    attachments: [],
    questions: null,
    ...overrides
  }
}

test('extractUploadedAttachments extracts attachment rows and strips default placeholder', () => {
  const onlyAttach = extractUploadedAttachments(
    '请查看以下上传的附件：\n[OneCode 附件] design.png (128 KB) -> /tmp/design.png\n[OneCode 附件] spec.md (4 KB) -> /tmp/spec.md'
  )
  assert.equal(onlyAttach.cleanText, '')
  assert.deepEqual(onlyAttach.files, [
    { name: 'design.png', size: '128 KB', path: '/tmp/design.png' },
    { name: 'spec.md', size: '4 KB', path: '/tmp/spec.md' }
  ])

  const withNote = extractUploadedAttachments(
    '请按这个设计图实现：\n[OneCode 附件] mockup.png (240 KB) -> /tmp/mockup.png'
  )
  assert.equal(withNote.cleanText, '请按这个设计图实现：')
  assert.equal(withNote.files.length, 1)
  assert.equal(withNote.files[0].name, 'mockup.png')
})

test('extractUserTurnPreview cleans plain text, markdown, and truncates long summaries', () => {
  const mdBlock = makeUserBlock({
    id: 42,
    displayText: [
      '## 重构 `TranscriptPanel`',
      '- 支持 **右侧横线导航条** 与 [文档链接](https://example.com)',
      '> 保持深浅主题一致',
      '```ts',
      'const x = 1',
      '```'
    ].join('\n')
  })

  const item = extractUserTurnPreview(mdBlock, 3, 120)
  assert.equal(item.blockId, 42)
  assert.equal(item.index, 3)
  assert.equal(item.sourceLabel, undefined)
  assert.equal(item.at, 1700000000000)
  assert.equal(item.preview, '重构 TranscriptPanel 支持 右侧横线导航条 与 文档链接 保持深浅主题一致 const x = 1')

  const longBlock = makeUserBlock({
    id: 43,
    displayText: '这是一段非常长的用户消息内容'.repeat(20)
  })
  const truncated = extractUserTurnPreview(longBlock, 4, 30)
  assert.equal(truncated.preview.length, 30)
  assert.ok(truncated.preview.endsWith('…'))
})

test('extractUserTurnPreview strips OneCode Team wrapper prefixes/footers and exposes sourceLabel', () => {
  const teamDispatch = makeUserBlock({
    id: 77,
    displayText:
      '[OneCode Team · From「Lead」· 第 37 轮]\n请实现右侧用户消息快速跳转横线导航条。\n\n[OneCode Agent Team · 角色: Worker (sidebar-ui-worker)]\n团队名称: OneCode Agent Team'
  })
  const dispatchItem = extractUserTurnPreview(teamDispatch, 2)
  assert.equal(dispatchItem.sourceLabel, 'From Lead · 第 37 轮')
  assert.equal(dispatchItem.preview, '请实现右侧用户消息快速跳转横线导航条。')

  const spacedDispatch = makeUserBlock({
    id: 78,
    displayText:
      '[OneCode Team · From「Lead」 · 第 5 轮]\n修复 3 处体验细节。\n\n[协作提醒: depth=1/2, remainingNodes=4/16]'
  })
  const spacedItem = extractUserTurnPreview(spacedDispatch, 3)
  assert.equal(spacedItem.sourceLabel, 'From Lead · 第 5 轮')
  assert.equal(spacedItem.preview, '修复 3 处体验细节。')

  const subagentDispatch = makeUserBlock({
    id: 79,
    displayText:
      '[OneCode Team · From「sidebar-ui-worker」· Sub-agent 第 2 轮]\n请补充单元测试覆盖 Sub-agent 派发头。'
  })
  const subagentItem = extractUserTurnPreview(subagentDispatch, 4)
  assert.equal(subagentItem.sourceLabel, 'From sidebar-ui-worker · 第 2 轮')
  assert.equal(subagentItem.preview, '请补充单元测试覆盖 Sub-agent 派发头。')

  const leadBrief = makeUserBlock({
    id: 80,
    displayText:
      '[OneCode Agent Team · 角色: Lead]\n说明...\n## 任务目标\n完成侧边栏置顶与归档体验升级'
  })
  const briefItem = extractUserTurnPreview(leadBrief, 1)
  assert.equal(briefItem.sourceLabel, 'Agent Team · Lead')
  assert.equal(briefItem.preview, '完成侧边栏置顶与归档体验升级')
})

test('parseTeamMessageSource and extractUserTurnPreview handle single and batched upward member reports cleanly', () => {
  const singleReportRaw =
    '[OneCode Team · From「team-ui-worker」· 成员上报]\n已完成前端向上消息类型与解析适配，全部单测通过。'
  const parsedSingle = parseTeamMessageSource(singleReportRaw)
  assert.equal(parsedSingle.source?.fromAlias, 'team-ui-worker')
  assert.equal(parsedSingle.source?.direction, 'upward')
  assert.equal(parsedSingle.source?.reportSeq, undefined)
  assert.equal(parsedSingle.body, '已完成前端向上消息类型与解析适配，全部单测通过。')

  const singleItem = extractUserTurnPreview(makeUserBlock({ id: 91, displayText: singleReportRaw }), 5)
  assert.equal(singleItem.sourceLabel, 'From team-ui-worker · 成员上报')
  assert.equal(singleItem.preview, '已完成前端向上消息类型与解析适配，全部单测通过。')
  assert.equal(singleItem.preview.includes('[OneCode Team'), false)

  const numberedReportRaw =
    '[OneCode Team · From「orch-ab-worker」· 上报 #3]\n发现并发写入边界，已补充锁保护。\n\n[协作提醒: depth=1/2, remainingNodes=4/16]'
  const parsedNumbered = parseTeamMessageSource(numberedReportRaw)
  assert.equal(parsedNumbered.source?.fromAlias, 'orch-ab-worker')
  assert.equal(parsedNumbered.source?.direction, 'upward')
  assert.equal(parsedNumbered.source?.reportSeq, 3)
  assert.equal(parsedNumbered.body, '发现并发写入边界，已补充锁保护。')

  const numberedItem = extractUserTurnPreview(makeUserBlock({ id: 92, displayText: numberedReportRaw }), 6)
  assert.equal(numberedItem.sourceLabel, 'From orch-ab-worker · 上报 #3')
  assert.equal(numberedItem.preview, '发现并发写入边界，已补充锁保护。')

  const digestRaw =
    '[OneCode Team · 成员上报汇总（2 条）]\n\n1. From「worker-a」: API 联调完成\n2. From「worker-b」: 回归测试全绿'
  const parsedDigest = parseTeamMessageSource(digestRaw)
  assert.equal(parsedDigest.source?.fromAlias, '成员上报汇总（2 条）')
  assert.equal(parsedDigest.source?.direction, 'upward')
  assert.equal(parsedDigest.source?.reportCount, 2)
  assert.equal(parsedDigest.body, '1. From「worker-a」: API 联调完成\n2. From「worker-b」: 回归测试全绿')

  const digestItem = extractUserTurnPreview(makeUserBlock({ id: 93, displayText: digestRaw }), 7)
  assert.equal(digestItem.sourceLabel, '成员上报汇总（2 条）')
  assert.equal(digestItem.preview, 'From「worker-a」: API 联调完成 From「worker-b」: 回归测试全绿')
  assert.equal(digestItem.preview.includes('[OneCode Team'), false)

  // Half-width parentheses variant also parses cleanly
  const halfWidthDigest = parseTeamMessageSource('[OneCode Team · 成员上报汇总(3条)]\n全部节点已完成自检')
  assert.equal(halfWidthDigest.source?.fromAlias, '成员上报汇总（3 条）')
  assert.equal(halfWidthDigest.source?.direction, 'upward')
  assert.equal(halfWidthDigest.source?.reportCount, 3)
  assert.equal(halfWidthDigest.body, '全部节点已完成自检')
})

test('extractUserTurnPreview falls back cleanly for image-only, attachment-only, question-reply, and empty blocks', () => {
  const oneImg = extractUserTurnPreview(
    makeUserBlock({
      id: 1,
      displayText: '',
      images: [{ name: 'a.png', index: 0, part: 0 }]
    }),
    1
  )
  assert.equal(oneImg.preview, '[图片]')

  const multiImg = extractUserTurnPreview(
    makeUserBlock({
      id: 2,
      displayText: '',
      images: [
        { name: 'a.png', index: 0, part: 0 },
        { name: 'b.png', index: 0, part: 1 },
        { name: 'c.png', index: 0, part: 2 }
      ]
    }),
    2
  )
  assert.equal(multiImg.preview, '[图片 ×3]')

  const singleFile = extractUserTurnPreview(
    makeUserBlock({
      id: 3,
      displayText: '请查看以下上传的附件：\n[OneCode 附件] report.pdf (1.2 MB) -> /tmp/report.pdf'
    }),
    3
  )
  assert.equal(singleFile.preview, '[附件] report.pdf')

  const multiFile = extractUserTurnPreview(
    makeUserBlock({
      id: 4,
      displayText:
        '请查看以下上传的附件：\n[OneCode 附件] a.ts (2 KB) -> /tmp/a.ts\n[OneCode 附件] b.ts (3 KB) -> /tmp/b.ts'
    }),
    4
  )
  assert.equal(multiFile.preview, '[附件 ×2] a.ts')

  const qaFallback = extractUserTurnPreview(
    makeUserBlock({
      id: 5,
      displayText: '',
      questions: [{ question: '选择构建方案？', answer: '使用方案 A' }]
    }),
    5
  )
  assert.equal(qaFallback.preview, '[回答] 使用方案 A')

  const emptyFallback = extractUserTurnPreview(makeUserBlock({ id: 6, displayText: '   ' }), 6)
  assert.equal(emptyFallback.preview, '用户消息')
})

test('collectUserTurnNavItems integrates with buildTranscriptBlocks and ignores non-user/system noise', () => {
  const events = [
    { kind: 'user', text: 'Current runtime context.\nOS: macOS', truncated: false, at: 100 },
    { kind: 'user', text: '第一轮需求：修复侧边栏置顶', truncated: false, at: 200 },
    { kind: 'tool', text: 'read Sidebar.tsx', toolName: 'read', truncated: false, at: 210 },
    { kind: 'assistant', text: '已完成置顶修复', truncated: false, at: 250 },
    { kind: 'user', text: '<compacted-summary>checkpoint</compacted-summary>', truncated: false, at: 260 },
    { kind: 'user', text: 'background job j1 (npm test) finished [status: ok, exit code: 0]', truncated: false, at: 270 },
    { kind: 'user', text: '   ', truncated: false, at: 280 },
    { kind: 'user', text: '第二轮需求：增加归档视图', truncated: false, at: 300 },
    { kind: 'assistant', text: '已完成归档视图', truncated: false, at: 350 }
  ]

  const blocks = buildTranscriptBlocks(events, 50, false)
  const navItems = collectUserTurnNavItems(blocks)
  assert.equal(navItems.length, 2)
  assert.deepEqual(
    navItems.map((n) => ({ blockId: n.blockId, index: n.index, preview: n.preview, at: n.at })),
    [
      { blockId: 51, index: 1, preview: '第一轮需求：修复侧边栏置顶', at: 200 },
      { blockId: 57, index: 2, preview: '第二轮需求：增加归档视图', at: 300 }
    ]
  )
})

test('getTurnRailDensity transitions cleanly across normal, compact, and scrollable tiers', () => {
  assert.deepEqual(getTurnRailDensity(2), {
    mode: 'normal',
    slotHeightPx: 11,
    barHeightPx: 2,
    activeBarHeightPx: 2.5,
    gapPx: 1
  })
  assert.equal(getTurnRailDensity(32).mode, 'normal')

  assert.deepEqual(getTurnRailDensity(33), {
    mode: 'compact',
    slotHeightPx: 7,
    barHeightPx: 1.5,
    activeBarHeightPx: 2.5,
    gapPx: 0
  })
  assert.equal(getTurnRailDensity(64).mode, 'compact')

  assert.deepEqual(getTurnRailDensity(65), {
    mode: 'scrollable',
    slotHeightPx: 7,
    barHeightPx: 1.5,
    activeBarHeightPx: 2.5,
    gapPx: 0
  })
  assert.equal(getTurnRailDensity(200).mode, 'scrollable')
})

test('computeTurnTickVisual computes active, hovered, neighbor, and recency gradient weights', () => {
  const total = 20
  const activeIdx = 10

  // Active tick
  const active = computeTurnTickVisual(activeIdx, total, activeIdx, null)
  assert.equal(active.tier, 'active')
  assert.equal(active.widthPx, 20)
  assert.equal(active.heightPx, 2.5)
  assert.equal(active.accentMix, 100)
  assert.equal(active.opacity, 1)

  // Hovered overrides active & rest
  const hovered = computeTurnTickVisual(3, total, activeIdx, 3)
  assert.equal(hovered.tier, 'hovered')
  assert.equal(hovered.widthPx, 22)
  assert.equal(hovered.accentMix, 100)
  assert.equal(hovered.opacity, 1)

  const hoveredActive = computeTurnTickVisual(activeIdx, total, activeIdx, activeIdx)
  assert.equal(hoveredActive.tier, 'hovered')
  assert.equal(hoveredActive.widthPx, 22)

  // Neighbors (distance 1 and 2)
  const near1 = computeTurnTickVisual(activeIdx - 1, total, activeIdx, null)
  const near2 = computeTurnTickVisual(activeIdx + 2, total, activeIdx, null)
  assert.equal(near1.tier, 'near')
  assert.equal(near2.tier, 'near')
  assert.ok(near1.widthPx > near2.widthPx)
  assert.ok(near1.accentMix > near2.accentMix)
  assert.ok(near1.opacity > near2.opacity)

  // Recency progression for non-neighbor ticks (older -> newer gets wider & more opaque)
  const oldest = computeTurnTickVisual(0, total, activeIdx, null)
  const midOld = computeTurnTickVisual(5, total, activeIdx, null)
  const newest = computeTurnTickVisual(total - 1, total, activeIdx, null)
  assert.equal(oldest.tier, 'rest')
  assert.equal(oldest.widthPx, 8)
  assert.equal(oldest.opacity, 0.26)
  assert.equal(newest.widthPx, 12)
  assert.equal(newest.opacity, 0.6)
  assert.ok(oldest.widthPx < midOld.widthPx && midOld.widthPx < newest.widthPx)
  assert.ok(oldest.opacity < midOld.opacity && midOld.opacity < newest.opacity)
})

test('findActiveTurnBlockId binary-searches baseline accurately across edge cases and 200 turns', () => {
  assert.equal(findActiveTurnBlockId([], 100), null)

  const anchors = [
    { blockId: 10, top: 100 },
    { blockId: 20, top: 450 },
    { blockId: 30, top: 900 },
    { blockId: 40, top: 1400 }
  ]
  // Above first anchor -> clamp to first
  assert.equal(findActiveTurnBlockId(anchors, 0), 10)
  assert.equal(findActiveTurnBlockId(anchors, 99), 10)
  // Exact boundary hits
  assert.equal(findActiveTurnBlockId(anchors, 100), 10)
  assert.equal(findActiveTurnBlockId(anchors, 450), 20)
  assert.equal(findActiveTurnBlockId(anchors, 900), 30)
  assert.equal(findActiveTurnBlockId(anchors, 1400), 40)
  // In-between positions
  assert.equal(findActiveTurnBlockId(anchors, 449), 10)
  assert.equal(findActiveTurnBlockId(anchors, 620), 20)
  assert.equal(findActiveTurnBlockId(anchors, 1399), 30)
  // Below last anchor
  assert.equal(findActiveTurnBlockId(anchors, 9999), 40)

  // Large 200-turn list
  const many = Array.from({ length: 200 }, (_, i) => ({ blockId: i * 3 + 1, top: i * 250 }))
  assert.equal(findActiveTurnBlockId(many, 125 * 250 + 120), 125 * 3 + 1)
  assert.equal(findActiveTurnBlockId(many, 199 * 250 + 500), 199 * 3 + 1)
})
