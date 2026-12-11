import type { CodeComment, Event, ImageReference } from './types'
import { compactDuration } from './format'

export interface QuestionReply {
  question: string
  answer: string
}

export interface BackgroundNotice {
  job: string
  detail: string
  status: string
  exitCode?: number
}

export interface VisualizeDirective {
  title: string
  path: string
  mode: string
}

export function isCompactionEvent(e: Event): boolean {
  if (e.activityType === 'compaction') return true
  if (e.kind !== 'user') return false
  const t = (e.text || '').trim()
  return (
    t.startsWith('This is an automatically generated checkpoint') ||
    t.startsWith('<compacted-summary>') ||
    t === '</compacted-summary>' ||
    t.startsWith('## Primary Request and Intent')
  )
}

export function isContextWrapper(e: Event): boolean {
  if (e.kind === 'activity') return true
  if (e.kind !== 'user') return false
  const t = (e.text || '').trim()
  if (!t) return !(e.images && e.images.length > 0)
  return (
    t.startsWith('Current runtime context.') ||
    t.startsWith('Time sampled while preparing') ||
    t.startsWith('The approval policy changed') ||
    t.startsWith('This is an automatically generated checkpoint') ||
    t.startsWith('<compacted-summary>') ||
    t === '</compacted-summary>' ||
    t.startsWith('## Primary Request and Intent') ||
    t.startsWith('<system-reminder>') ||
    t.startsWith('<environment_context>') ||
    t.startsWith('<user_instructions>') ||
    t.startsWith('<permissions instructions>') ||
    t.startsWith('# AGENTS.md instructions') ||
    t.startsWith('## Skill:') ||
    t.startsWith('<goal_round>')
  )
}

export function parseGoalRound(e: Event): string | null {
  if (e.kind !== 'user') return null
  const t = (e.text || '').trim()
  if (!t.startsWith('<goal_round>') || !t.endsWith('</goal_round>')) return null
  const line = t.split('\n').find((l) => l.startsWith('Round:'))
  return line ? `第 ${line.replace('Round:', '').trim()} 轮` : '自动推进'
}

export function parseQuestionReplies(e: Event): QuestionReply[] | null {
  if (e.kind !== 'user') return null
  const t = (e.text || '').trim()
  const open = '<send_user_message_question_reply>'
  const close = '</send_user_message_question_reply>'
  if (!t.startsWith(open) || !t.endsWith(close)) return null
  try {
    const arr = JSON.parse(t.slice(open.length, -close.length)) as Array<{ question?: string; answer?: string }>
    const pairs = arr
      .filter((r) => r.question && r.question.trim())
      .map((r) => ({ question: r.question!.trim(), answer: (r.answer || '').trim() }))
    return pairs.length ? pairs : null
  } catch {
    return null
  }
}

export function parseBackgroundNotice(e: Event): BackgroundNotice | null {
  if (e.kind !== 'user') return null
  const t = (e.text || '').trim()
  const m = t.match(/^background job\s+(\S+)\s+\(([\s\S]+?)\)\s+finished\s+\[status:\s*([^,\]]+)(?:,\s*exit code:\s*(-?\d+))?\]/)
  if (!m) return null
  return {
    job: m[1],
    detail: m[2].replace(/\s+/g, ' ').slice(0, 140),
    status: m[3].trim(),
    exitCode: m[4] !== undefined ? Number(m[4]) : undefined
  }
}

export interface TeamSourceTag {
  fromAlias: string
  turn?: number
  isLeadBrief?: boolean
}

export function parseTeamMessageSource(text: string): { source: TeamSourceTag | null; body: string } {
  const m = text.match(/^\[OneCode Team · From「([^」]+)」(?: · 第 (\d+) 轮)?\]\s*\n?([\s\S]*)$/)
  if (m) {
    const cleanBody = m[3].replace(/\n{1,2}\[OneCode Agent Team · 角色:[\s\S]*$/, '').trim()
    return {
      source: { fromAlias: m[1], turn: m[2] ? Number(m[2]) : undefined },
      body: cleanBody || m[3].trim()
    }
  }
  const leadBrief = text.match(/^\[OneCode Agent Team · 角色: ([^\]]+)\][\s\S]*?## 任务目标\s*\n([\s\S]+)$/)
  if (leadBrief) {
    return {
      source: { fromAlias: `Agent Team · ${leadBrief[1]}`, isLeadBrief: true },
      body: leadBrief[2].trim()
    }
  }
  return { source: null, body: text }
}

export function userDisplayText(e: Event): string {
  const qa = parseQuestionReplies(e)
  if (qa) return qa.map((p) => p.answer).filter(Boolean).join('\n')
  let t = (e.text || '').trim()
  // Strip inline DSH runtime/time-sampled suffixes appended to user messages
  t = t
    .replace(/Current runtime context\.[\s\S]*$/m, '')
    .replace(/Time sampled while preparing turn[\s\S]*$/m, '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/Image "[^"]+" \(sha256:[0-9a-f]+\);[^\n]*(?:\n|$)/g, '')
    .trim()
  return t
}

export function isActivityEvent(e: Event): boolean {
  if (e.activityType === 'compaction') return false
  if (e.kind === 'tool' || e.kind === 'summary' || e.kind === 'activity') return true
  if (e.kind === 'assistant' && e.activityType && e.activityType !== 'commentary') return true
  return false
}

export function activityLabel(e: Event): string {
  const gr = parseGoalRound(e)
  if (gr) return `自动推进 · ${gr}`
  if (e.kind === 'user') {
    const t = (e.text || '').trim()
    if (t.startsWith('Current runtime context')) return '运行环境'
    if (t.startsWith('Time sampled')) return '时间戳'
    if (t.startsWith('This is an automatically generated checkpoint')) return '上下文压缩摘要'
    if (t.startsWith('<system-reminder>')) return '系统提示'
    return '上下文'
  }
  return e.activityType || e.toolName || '过程'
}

export interface ActivityStep {
  id: number
  event: Event
  results: Event[]
  tag: string
  title: string
  isReasoning: boolean
  isEdit: boolean
  isTodo: boolean
  isCommand: boolean
  failed: boolean
  exitCode?: number
  added: number
  removed: number
  durationMs?: number
}

export interface MergedStep {
  id: number
  steps: ActivityStep[]
  primary: ActivityStep
  count: number
  failed: boolean
  added: number
  removed: number
  durationText: string | null
}

export interface ActivityPhase {
  id: number
  heading: ActivityStep | null
  items: MergedStep[]
}

export interface ActivityBlock {
  id: number
  events: Event[]
  steps: ActivityStep[]
  phases: ActivityPhase[]
  summary: string
  durationText: string | null
  failed: boolean
  hasRunning: boolean
}

function classifyStep(id: number, event: Event, results: Event[]): ActivityStep {
  const tool = (event.toolName || '').toLowerCase()
  const isReasoning = event.kind === 'summary'
  const isTodo = tool === 'todo_write' || tool === 'update_plan'
  const isEdit =
    !isReasoning &&
    (tool === 'edit' ||
      tool === 'write' ||
      tool === 'apply_patch' ||
      event.activityType === 'diff' ||
      Boolean(event.diff))
  const isCommand =
    !isReasoning &&
    (tool === 'bash' || tool === 'shell' || tool === 'exec_command' || Boolean(event.command))

  let tag = '工具'
  if (isReasoning) tag = '思考'
  else if (tool === 'request_user_input_async' || tool === 'request_user_input' || tool === 'ask_user_question') tag = '提问'
  else if (isTodo) tag = '任务'
  else if (isEdit) tag = tool === 'write' ? '写入' : '编辑'
  else if (isCommand) tag = '命令'
  else if (tool === 'read' || tool === 'read_image') tag = '读取'
  else if (tool === 'grep' || tool === 'glob' || tool === 'web_search') tag = '搜索'
  else if (tool === 'web_fetch') tag = '抓取'
  else if (tool) tag = tool.slice(0, 8)

  let title = ''
  if (isReasoning) {
    const firstLine = (event.text || '').split('\n').find((l) => l.trim()) || '思考过程'
    title = firstLine.replace(/^\*\*|\*\*$/g, '').replace(/^#+\s*/, '').trim()
  } else if (event.summary) {
    title = event.summary
  } else if (event.subject) {
    title = event.subject.split('/').pop() || event.subject
  } else if (event.command) {
    title = event.command.replace(/\s+/g, ' ').trim().slice(0, 120)
  } else {
    title = (event.text || event.toolName || '执行步骤').split('\n')[0].slice(0, 120)
  }

  let exitCode = event.exitCode ?? undefined
  let failed = exitCode !== undefined && exitCode !== 0
  let added = event.added || 0
  let removed = event.removed || 0
  for (const r of results) {
    if (typeof r.exitCode === 'number' && r.exitCode !== 0) {
      exitCode = r.exitCode
      failed = true
    }
    const m = (r.text || '').match(/\[exit code:\s*(-?\d+)\]/)
    if (m && Number(m[1]) !== 0) {
      exitCode = Number(m[1])
      failed = true
    }
    if (r.added) added += r.added
    if (r.removed) removed += r.removed
  }

  let durationMs: number | undefined
  const endAt = results.length ? results[results.length - 1].at : undefined
  if (event.at && endAt && endAt > event.at) durationMs = endAt - event.at

  return {
    id,
    event,
    results,
    tag,
    title,
    isReasoning,
    isEdit,
    isTodo,
    isCommand,
    failed,
    exitCode,
    added,
    removed,
    durationMs
  }
}

function buildActivityBlock(id: number, events: Event[]): ActivityBlock {
  const steps: ActivityStep[] = []
  let i = 0
  while (i < events.length) {
    const ev = events[i]
    if (ev.activityType === 'clock') {
      i++
      continue
    }
    const results: Event[] = []
    if (ev.kind === 'tool' && ev.activityType !== 'result') {
      while (i + 1 < events.length && events[i + 1].activityType === 'result') {
        i++
        results.push(events[i])
      }
    }
    steps.push(classifyStep(id + i, ev, results))
    i++
  }

  // Group under reasoning headings & merge consecutive same-target steps
  const phases: ActivityPhase[] = []
  let current: { id: number; heading: ActivityStep | null; raw: ActivityStep[] } | null = null
  const flushPhase = (): void => {
    if (!current) return
    const merged: MergedStep[] = []
    for (const s of current.raw) {
      const prev = merged[merged.length - 1]
      if (
        prev &&
        !s.isCommand &&
        prev.primary.tag === s.tag &&
        prev.primary.title === s.title &&
        prev.primary.event.subject === s.event.subject
      ) {
        prev.steps.push(s)
        prev.count++
        prev.failed = prev.failed || s.failed
        prev.added += s.added
        prev.removed += s.removed
      } else {
        const dur = s.durationMs && s.durationMs > 5000 ? compactDuration(s.durationMs) : null
        merged.push({
          id: s.id,
          steps: [s],
          primary: s,
          count: 1,
          failed: s.failed,
          added: s.added,
          removed: s.removed,
          durationText: dur
        })
      }
    }
    phases.push({ id: current.id, heading: current.heading, items: merged })
    current = null
  }

  for (const s of steps) {
    if (s.isReasoning) {
      flushPhase()
      current = { id: s.id, heading: s, raw: [] }
    } else {
      if (!current) current = { id: s.id, heading: null, raw: [] }
      current.raw.push(s)
    }
  }
  flushPhase()

  // Build concise summary ("运行 3 条命令 · 编辑 2 个文件 · 读取 4 个文件")
  const counts = { cmd: 0, edit: 0, read: 0, search: 0, think: 0, fail: 0 }
  const editTargets = new Set<string>()
  const readTargets = new Set<string>()
  for (const s of steps) {
    if (s.failed) counts.fail++
    if (s.isReasoning) counts.think++
    else if (s.isCommand) counts.cmd++
    else if (s.isEdit) {
      counts.edit++
      editTargets.add(s.event.subject || s.title)
    } else if (s.tag === '读取') {
      counts.read++
      readTargets.add(s.event.subject || s.title)
    } else if (s.tag === '搜索') counts.search++
  }
  const parts: string[] = []
  if (counts.cmd) parts.push(`运行 ${counts.cmd} 条命令`)
  if (counts.edit) parts.push(`编辑 ${Math.max(1, editTargets.size)} 个文件`)
  if (counts.read) parts.push(`读取 ${Math.max(1, readTargets.size)} 个文件`)
  if (counts.search) parts.push(`搜索 ${counts.search} 次`)
  if (!parts.length && counts.think) parts.push(`思考 ${counts.think} 次`)
  if (!parts.length) parts.push(`${steps.length} 个步骤`)
  if (counts.fail) parts.push(`${counts.fail} 条失败`)

  const times = events.map((e) => e.at).filter((t): t is number => typeof t === 'number' && t > 0)
  const span = times.length >= 2 ? Math.max(...times) - Math.min(...times) : 0
  const durationText = span >= 100 ? compactDuration(span) : null

  return {
    id,
    events,
    steps,
    phases,
    summary: parts.join(' · '),
    durationText,
    failed: counts.fail > 0,
    hasRunning: false
  }
}

export type TranscriptBlock =
  | {
      kind: 'user'
      id: number
      event: Event
      displayText: string
      images: ImageReference[]
      attachments: Event[]
      questions: QuestionReply[] | null
    }
  | { kind: 'notice'; id: number; notice: BackgroundNotice; at?: number | null }
  | { kind: 'compaction'; id: number; summary: string; at?: number | null }
  | { kind: 'process'; id: number; block: ActivityBlock; showByline: boolean; model?: string | null; isActive: boolean }
  | {
      kind: 'assistant'
      id: number
      event: Event
      showByline: boolean
      model?: string | null
      isReplyEnd: boolean
      durationMs?: number | null
    }

export function buildTranscriptBlocks(events: Event[], start: number, isRunning: boolean): TranscriptBlock[] {
  const blocks: TranscriptBlock[] = []
  let i = 0
  let turnHasByline = false
  let pendingUserImages: ImageReference[] = []
  let pendingContext: Event[] = []

  const attachContextToLastUser = (ev: Event): void => {
    for (let j = blocks.length - 1; j >= 0; j--) {
      if (blocks[j].kind === 'user') {
        ;(blocks[j] as Extract<TranscriptBlock, { kind: 'user' }>).attachments.push(ev)
        return
      }
      if (blocks[j].kind === 'assistant') break
    }
    pendingContext.push(ev)
  }

  while (i < events.length) {
    const ev = events[i]
    const absId = start + i

    // Standalone user image attachment events -> group onto nearest user bubble
    if (ev.kind === 'attachment' && ev.fromUser && ev.images?.length) {
      const prev = blocks[blocks.length - 1]
      if (prev && prev.kind === 'user') {
        prev.images.push(...ev.images)
      } else {
        pendingUserImages.push(...ev.images)
      }
      i++
      continue
    }

    const notice = parseBackgroundNotice(ev)
    if (notice) {
      blocks.push({ kind: 'notice', id: absId, notice, at: ev.at })
      i++
      continue
    }

    // Context compaction checkpoints (merged into one quiet collapsible divider instead of fake user bubbles)
    if (isCompactionEvent(ev)) {
      const parts: string[] = []
      const cleanChunk = (raw: string): string =>
        raw
          .replace(/^This is an automatically generated checkpoint[^\n]*\n*/i, '')
          .replace(/<\/?compacted-summary>/gi, '')
          .trim()
      const first = cleanChunk(ev.text || '')
      if (first) parts.push(first)
      while (i + 1 < events.length && isCompactionEvent(events[i + 1])) {
        i++
        const next = cleanChunk(events[i].text || '')
        if (next) parts.push(next)
      }
      blocks.push({ kind: 'compaction', id: absId, summary: parts.join('\n\n'), at: ev.at })
      i++
      continue
    }

    if (isContextWrapper(ev)) {
      if (ev.activityType !== 'clock') attachContextToLastUser(ev)
      i++
      continue
    }

    if (ev.kind === 'user') {
      const display = userDisplayText(ev)
      const imgs = [...pendingUserImages, ...(ev.images || [])]
      pendingUserImages = []
      const ctx = pendingContext
      pendingContext = []
      const qa = parseQuestionReplies(ev)
      if (!display && !imgs.length && !qa) {
        i++
        continue
      }
      blocks.push({
        kind: 'user',
        id: absId,
        event: ev,
        displayText: display,
        images: imgs,
        attachments: ctx,
        questions: qa
      })
      turnHasByline = false
      i++
      continue
    }

    if (isActivityEvent(ev)) {
      const group: Event[] = [ev]
      const firstModel = ev.model
      while (i + 1 < events.length && isActivityEvent(events[i + 1])) {
        i++
        group.push(events[i])
      }
      const act = buildActivityBlock(absId, group)
      if (act.steps.length > 0) {
        blocks.push({
          kind: 'process',
          id: absId,
          block: act,
          showByline: !turnHasByline,
          model: firstModel,
          isActive: false
        })
        turnHasByline = true
      }
      i++
      continue
    }

    // Assistant reply (or commentary)
    if (ev.kind === 'assistant' || ev.kind === 'attachment') {
      blocks.push({
        kind: 'assistant',
        id: absId,
        event: ev,
        showByline: !turnHasByline,
        model: ev.model,
        isReplyEnd: false,
        durationMs: ev.turnDurationMs
      })
      turnHasByline = true
    }
    i++
  }

  // Mark active process blocks in the currently running turn + mark final reply of each completed turn
  let lastUserIdx = -1
  for (let idx = blocks.length - 1; idx >= 0; idx--) {
    if (blocks[idx].kind === 'user') {
      lastUserIdx = idx
      break
    }
  }
  for (let idx = 0; idx < blocks.length; idx++) {
    const b = blocks[idx]
    if (b.kind === 'process' && isRunning && idx > lastUserIdx) {
      b.isActive = true
    }
    if (b.kind === 'assistant') {
      const next = blocks[idx + 1]
      const isLastBeforeNextUser = !next || next.kind === 'user'
      if (isLastBeforeNextUser && !(isRunning && idx > lastUserIdx)) {
        b.isReplyEnd = true
      }
    }
  }

  return blocks
}

export function extractLiveStatus(
  events: Event[],
  start: number
): { label: string; stepCount: number; startedAt?: number } {
  let tailStart = 0
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]
    if (e.kind === 'user' && !isContextWrapper(e) && !parseBackgroundNotice(e)) {
      tailStart = i + 1
      break
    }
  }
  const tail = events.slice(tailStart)
  const times = tail.map((e) => e.at).filter((t): t is number => typeof t === 'number' && t > 0)
  const startedAt = times.length ? Math.min(...times) : undefined
  const actEvents = tail.filter(isActivityEvent)
  if (!actEvents.length) return { label: '执行中', stepCount: 0, startedAt }
  const block = buildActivityBlock(start + tailStart, actEvents)
  const last = block.steps[block.steps.length - 1]
  if (!last) return { label: '执行中', stepCount: 0, startedAt }
  const short = last.title.slice(0, 42)
  const label = last.isReasoning
    ? `执行中 · ${short}`
    : last.tag === '命令'
      ? `正在运行 ${short}`
      : `正在${last.tag} ${short}`
  return { label, stepCount: block.steps.length, startedAt }
}

/** Auto-closes trailing unclosed fences, inline backticks or bold markers during live streaming. */
export function stabilizeStreamingMarkdown(raw: string): string {
  let text = raw
  const lines = text.split('\n')
  let inFence = false
  for (const line of lines) {
    const t = line.trim()
    if (t.startsWith('```') || t.startsWith('~~~')) inFence = !inFence
  }
  if (inFence) return text + '\n```'
  const last = lines[lines.length - 1] || ''
  const backticks = (last.match(/`/g) || []).length
  if (backticks % 2 === 1) return text + '`'
  const outsideCode = last
    .split('`')
    .filter((_, idx) => idx % 2 === 0)
    .join('')
  const bolds = (outsideCode.match(/\*\*/g) || []).length
  if (bolds % 2 === 1) return text + '**'
  return text
}

/** Splits Codex `::code-comment{...}` and `\uE200visualize\uE202{...}\uE201` blocks out of Markdown prose. */
export type RichSegment =
  | { kind: 'markdown'; text: string }
  | { kind: 'codeComments'; comments: CodeComment[] }
  | { kind: 'visualize'; viz: VisualizeDirective }

function parseOneCodeComment(line: string): CodeComment | null {
  const m = line.trim().match(/^::code-comment\{([\s\S]+)\}$/)
  if (!m) return null
  const attrs = m[1]
  const readStr = (key: string): string | null => {
    const r = new RegExp(`${key}="((?:[^"\\\\]|\\\\.)*)"`)
    const hit = attrs.match(r)
    if (!hit) return null
    try {
      return JSON.parse(`"${hit[1]}"`)
    } catch {
      return hit[1]
    }
  }
  const readNum = (key: string): number | null => {
    const hit = attrs.match(new RegExp(`${key}=(-?\\d+)`))
    return hit ? Number(hit[1]) : null
  }
  const title = readStr('title')
  const file = readStr('file')
  if (!title || !file) return null
  const start = readNum('start') ?? 1
  const end = readNum('end') ?? start
  return {
    title,
    body: readStr('body') || '',
    file,
    start,
    end,
    priority: readNum('priority')
  }
}

function parseOneVisualize(line: string): VisualizeDirective | null {
  const t = line.trim()
  if (!t.startsWith('\uE200visualize\uE202') || !t.endsWith('\uE201')) return null
  try {
    const obj = JSON.parse(t.slice('\uE200visualize\uE202'.length, -1)) as {
      path?: string
      title?: string
      mode?: string
    }
    if (!obj.path) return null
    return {
      path: obj.path,
      title: (obj.title || obj.path.split('/').pop() || '可视化').trim(),
      mode: obj.mode || 'standard'
    }
  } catch {
    return null
  }
}

export function splitRichSegments(raw: string): RichSegment[] {
  const lines = raw.split('\n')
  const out: RichSegment[] = []
  let mdBuf: string[] = []
  let inFence = false

  const flushMd = (): void => {
    const text = mdBuf.join('\n').trim()
    if (text) out.push({ kind: 'markdown', text })
    mdBuf = []
  }

  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence
      mdBuf.push(line)
      i++
      continue
    }
    if (!inFence && trimmed.startsWith('\uE200visualize\uE202')) {
      const viz = parseOneVisualize(trimmed)
      if (viz) {
        flushMd()
        out.push({ kind: 'visualize', viz })
        i++
        continue
      }
    }
    if (!inFence && trimmed.startsWith('::code-comment{')) {
      const first = parseOneCodeComment(trimmed)
      if (first) {
        flushMd()
        const group: CodeComment[] = [first]
        while (i + 1 < lines.length) {
          let nextIdx = i + 1
          while (nextIdx < lines.length && !lines[nextIdx].trim()) nextIdx++
          if (nextIdx >= lines.length) break
          const next = parseOneCodeComment(lines[nextIdx].trim())
          if (!next) break
          group.push(next)
          i = nextIdx
        }
        out.push({ kind: 'codeComments', comments: group })
        i++
        continue
      }
    }
    mdBuf.push(line)
    i++
  }
  flushMd()
  return out
}

/**
 * Normalizes LaTeX `\(...\)` / `\[...\]` delimiters outside code blocks and escapes intra-word
 * underscores (`use_psum_layout`) outside code, links, and LaTeX math spans (`$...$`, `$$...$$`)
 * so remark never italicizes identifiers while preserving math subscripts like `$L_i$`.
 */
export function escapeSnakeCase(text: string): string {
  const lines = text.split('\n')
  let inFence = false
  let inDisplayMath = false
  return lines
    .map((rawLine) => {
      const t = rawLine.trim()
      if (t.startsWith('```') || t.startsWith('~~~')) {
        inFence = !inFence
        return rawLine
      }
      if (inFence) return rawLine
      if (t === '$$') {
        inDisplayMath = !inDisplayMath
        return rawLine
      }
      if (inDisplayMath) return rawLine

      // First normalize \[ ... \] and \( ... \) outside inline backticks
      let line = ''
      let inCodePass = false
      for (let i = 0; i < rawLine.length; i++) {
        const c = rawLine[i]
        if (c === '`') {
          inCodePass = !inCodePass
          line += c
          continue
        }
        if (!inCodePass && c === '\\' && i + 1 < rawLine.length) {
          const next = rawLine[i + 1]
          if (next === '[' || next === ']') {
            line += '$$'
            i++
            continue
          }
          if (next === '(' || next === ')') {
            line += '$'
            i++
            continue
          }
        }
        line += c
      }

      if (!line.includes('_')) return line

      let out = ''
      let inCode = false
      let inUrl = false
      let inMath = false
      for (let i = 0; i < line.length; i++) {
        const c = line[i]
        if (c === '`') {
          inCode = !inCode
          out += c
          continue
        }
        if (!inCode) {
          if (c === '$' && (i === 0 || line[i - 1] !== '\\')) {
            // Handle both $$ and single $
            if (line[i + 1] === '$') {
              inMath = !inMath
              out += '$$'
              i++
              continue
            }
            // Only enter single-$ math when there's a closing unescaped $ later on the line
            if (!inMath) {
              const rest = line.slice(i + 1)
              if (rest.includes('$') && !/^\s/.test(rest)) {
                inMath = true
              }
            } else {
              inMath = false
            }
            out += c
            continue
          }
          if (!inMath) {
            if (c === '(' && i > 0 && line[i - 1] === ']') {
              inUrl = true
              out += c
              continue
            }
            if (inUrl && c === ')') {
              inUrl = false
              out += c
              continue
            }
            if (!inUrl && c === '_' && i > 0 && i + 1 < line.length) {
              if (/[A-Za-z0-9]/.test(line[i - 1]) && /[A-Za-z0-9]/.test(line[i + 1])) {
                out += '\\_'
                continue
              }
            }
          }
        }
        out += c
      }
      return out
    })
    .join('\n')
}
