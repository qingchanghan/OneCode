import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowDown, ArrowUp, Check, CheckCircle2, ChevronDown, ChevronRight, Copy, Layers, Paperclip, Search, X } from 'lucide-react'
import { sessionKey, type Event, type History, type ImageReference, type LiveDelta, type Session } from '@shared/types'
import { compactDuration, relativeStamp } from '@shared/format'
import {
  activityLabel,
  buildTranscriptBlocks,
  collectUserTurnNavItems,
  extractLiveStatus,
  extractUploadedAttachments,
  findActiveTurnBlockId,
  parseTeamMessageSource,
  stabilizeStreamingMarkdown,
  type OptimisticMessage,
  type TranscriptBlock
} from '@shared/transcript'
import { useWorkspaceStore } from '../../stores/workspace'
import { AccentSpinner, AgentMark } from '../AgentMark'
import { MarkdownView, type MarkdownCallbacks } from '../markdown/MarkdownView'
import { ActivityBlockView } from './ActivityBlock'
import { TurnNavigatorRail } from './TurnNavigatorRail'
import {
  PROGRAMMATIC_SCROLL_LOCK_MS,
  resolveFollowingOnScroll,
  shouldPinOnContentResize,
  shouldUseSmoothScrollToBottom
} from './transcriptScrollLogic'

function hasMarkdownSyntax(s: string): boolean {
  if (s.includes('```') || s.includes('**') || s.includes('](')) return true
  if ((s.match(/`/g) || []).length >= 2) return true
  return s.split('\n').some((l) => {
    const t = l.trim()
    return (
      t.startsWith('# ') ||
      t.startsWith('## ') ||
      t.startsWith('### ') ||
      t.startsWith('- ') ||
      t.startsWith('* ') ||
      t.startsWith('> ') ||
      (t.startsWith('|') && t.endsWith('|') && t.length >= 5)
    )
  })
}

const SessionThumbnail: React.FC<{
  session: Session
  refImg: ImageReference
  onZoom: (src: string, alt: string) => void
}> = ({ session, refImg, onZoom }) => {
  const [src, setSrc] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    void window.onecode
      .getImage({
        host: session.host,
        agent: session.agent,
        id: session.id,
        index: refImg.index,
        part: refImg.part,
        nativeId: refImg.nativeId
      })
      .then((res) => {
        if (alive && res?.data) setSrc(`data:${res.mediaType || 'image/png'};base64,${res.data}`)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [session.host, session.agent, session.id, refImg.index, refImg.part, refImg.nativeId])

  return (
    <button
      onClick={() => src && onZoom(src, refImg.name)}
      className="w-[72px] h-[72px] rounded-[10px] overflow-hidden border shrink-0 cursor-zoom-in flex items-center justify-center"
      style={{ background: 'var(--raised)', borderColor: 'var(--border)' }}
      title={refImg.name}
    >
      {src ? (
        <img src={src} alt={refImg.name} className="w-full h-full object-cover" />
      ) : (
        <AccentSpinner size={12} />
      )}
    </button>
  )
}

const UserBubble: React.FC<{
  block: Extract<TranscriptBlock, { kind: 'user' }>
  session: Session
  callbacks: MarkdownCallbacks
}> = React.memo(({ block, session, callbacks }) => {
  const [expanded, setExpanded] = useState(false)
  const [ctxOpen, setCtxOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const parsedTeam = parseTeamMessageSource(block.displayText)
  const extracted = extractUploadedAttachments(parsedTeam.body)
  const text = extracted.cleanText
  const uploadedFiles = extracted.files
  const lines = text.split('\n')
  const isLong = lines.length > 10 || text.length > 650
  const shown = expanded || !isLong ? text : lines.slice(0, 6).join('\n').slice(0, 420) + ' …'
  const renderMd = hasMarkdownSyntax(shown)
  const copyUserText = (): void => {
    void window.onecode.copyText(text)
    setCopied(true)
    setTimeout(() => setCopied(false), 1400)
  }

  return (
    <div className="space-y-2.5">
      {block.questions && (
        <div
          className="max-w-[620px] rounded-[12px] border px-3.5 py-2.5 space-y-1.5"
          style={{ background: 'var(--raised)', borderColor: 'var(--border)' }}
        >
          <div className="flex items-center gap-2 text-[12px] font-medium" style={{ color: 'var(--text-2)' }}>
            <AgentMark agent={session.agent} size={14} />
            <span>{session.agent} 提问</span>
            <span
              className="ml-auto px-2 py-0.5 rounded-full text-[10.5px]"
              style={{ background: 'var(--ok-soft)', color: 'var(--ok)' }}
            >
              已回答
            </span>
          </div>
          {block.questions.map((q, i) => (
            <div key={i} className="text-[13px] leading-relaxed">
              {q.question}
            </div>
          ))}
        </div>
      )}

      <div className="group/user flex flex-col items-end gap-1">
        {block.images.length > 0 && (
          <div className="flex flex-wrap justify-end gap-2 max-w-[82%]">
            {block.images.map((img, i) => (
              <SessionThumbnail key={i} session={session} refImg={img} onZoom={callbacks.onOpenImage} />
            ))}
          </div>
        )}
        {uploadedFiles.length > 0 && (
          <div className="flex flex-wrap justify-end gap-1.5 max-w-[82%] pt-0.5">
            {uploadedFiles.map((f, idx) => (
              <button
                key={`${f.path}-${idx}`}
                onClick={() => callbacks.onOpenFile(f.path)}
                title={`点击预览或查看 ${f.path}`}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[9px] border text-[12px] hover:bg-[var(--hover)] transition-colors"
                style={{ background: 'var(--raised)', borderColor: 'var(--border-strong)', color: 'var(--text-1)' }}
              >
                <Paperclip size={12} style={{ color: 'var(--accent)' }} />
                <span className="font-medium max-w-[200px] truncate">{f.name}</span>
                <span className="text-[10.5px] tabular-nums" style={{ color: 'var(--text-3)' }}>
                  {f.size}
                </span>
              </button>
            ))}
          </div>
        )}
        {shown && (
          <div
            className="max-w-[82%] rounded-[16px] text-[1em] leading-[1.65] overflow-hidden"
            style={{
              background: parsedTeam.source ? 'color-mix(in srgb, var(--accent-soft) 55%, var(--user-bubble))' : 'var(--user-bubble)',
              border: parsedTeam.source ? '1px solid color-mix(in srgb, var(--accent) 42%, var(--border))' : undefined,
              color: 'var(--text-1)'
            }}
          >
            {parsedTeam.source && (
              <div
                className="px-3.5 py-1.5 text-[11px] font-semibold flex items-center justify-between gap-2 border-b"
                style={{
                  background: 'color-mix(in srgb, var(--accent-soft) 85%, transparent)',
                  borderColor: 'color-mix(in srgb, var(--accent) 28%, var(--border))',
                  color: 'var(--accent)'
                }}
              >
                <span>
                  {parsedTeam.source.isLeadBrief || parsedTeam.source.reportCount != null
                    ? parsedTeam.source.fromAlias
                    : `From ${parsedTeam.source.fromAlias}`}
                </span>
                {parsedTeam.source.turn != null ? (
                  <span className="tabular-nums opacity-80">第 {parsedTeam.source.turn} 轮</span>
                ) : parsedTeam.source.direction === 'upward' && parsedTeam.source.reportCount == null ? (
                  <span className="tabular-nums opacity-80">
                    {parsedTeam.source.reportSeq != null ? `上报 #${parsedTeam.source.reportSeq}` : '成员上报'}
                  </span>
                ) : null}
              </div>
            )}
            <div className="px-4 py-2.5">
              {renderMd ? (
                <MarkdownView text={shown} callbacks={callbacks} />
              ) : (
                <div className="whitespace-pre-wrap break-words">{shown}</div>
              )}
              {isLong && (
                <button
                  onClick={() => setExpanded((v) => !v)}
                  className="mt-1.5 text-[11.5px] font-medium hover:underline"
                  style={{ color: 'var(--accent)' }}
                >
                  {expanded ? '收起' : `展开全部（共 ${lines.length} 行）`}
                </button>
              )}
            </div>
          </div>
        )}
        {(shown || Boolean(block.event.at)) && (
          <div
            className={`h-[22px] flex items-center justify-end gap-2 text-[11.5px] transition-opacity ${
              copied ? 'opacity-100' : 'opacity-50 sm:opacity-0 sm:group-hover/user:opacity-100'
            }`}
            style={{ color: 'var(--text-3)' }}
          >
            {block.event.at && <span>{relativeStamp(block.event.at)}</span>}
            {shown && (
              <button
                onClick={copyUserText}
                title="复制消息内容"
                className="inline-flex items-center gap-1 px-1.5 h-[22px] rounded-[5px] hover:bg-[var(--hover)]"
                style={{ color: copied ? 'var(--ok)' : 'var(--text-2)' }}
              >
                {copied ? <Check size={11} /> : <Copy size={11} />}
                <span>{copied ? '已复制' : '复制'}</span>
              </button>
            )}
          </div>
        )}
        {block.attachments.length > 0 && (
          <div className="flex flex-col items-end gap-1">
            <button
              onClick={() => setCtxOpen((v) => !v)}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[11px] hover:underline"
              style={{ color: 'var(--text-3)' }}
            >
              <Paperclip size={10} />
              <span>附带：{Array.from(new Set(block.attachments.map(activityLabel))).join(' · ')}</span>
            </button>
            {ctxOpen && (
              <div
                className="max-w-[540px] w-full p-2.5 rounded-[9px] border text-[11px] font-mono space-y-2 max-h-[200px] overflow-y-auto"
                style={{ background: 'var(--raised)', borderColor: 'var(--border)', color: 'var(--text-2)' }}
              >
                {block.attachments.map((a, i) => (
                  <div key={i}>
                    <div className="font-sans font-semibold mb-0.5">{activityLabel(a)}</div>
                    <pre className="m-0 whitespace-pre-wrap break-all">{a.text.slice(0, 2000)}</pre>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
})

const ReplyFooter: React.FC<{ text: string; at?: number | null; durationMs?: number | null }> = React.memo(({
  text,
  at,
  durationMs
}) => {
  const [copied, setCopied] = useState(false)
  const copy = (): void => {
    void window.onecode.copyText(text)
    setCopied(true)
    setTimeout(() => setCopied(false), 1400)
  }
  return (
    <div className="mt-2 h-[22px] flex items-center gap-2 text-[11.5px] opacity-0 group-hover/reply:opacity-100 transition-opacity" style={{ color: 'var(--text-3)' }}>
      <button
        onClick={copy}
        className="inline-flex items-center gap-1 px-1.5 h-[22px] rounded-[5px] hover:bg-[var(--hover)]"
        style={{ color: copied ? 'var(--ok)' : 'var(--text-2)' }}
      >
        {copied ? <Check size={11} /> : <Copy size={11} />}
        <span>{copied ? '已复制' : '复制'}</span>
      </button>
      {at && <span>{relativeStamp(at)}</span>}
      {durationMs && durationMs >= 1000 && <span>· 用时 {compactDuration(durationMs)}</span>}
    </div>
  )
})

const LiveStatusBar: React.FC<{ events: Event[]; start: number }> = React.memo(({ events, start }) => {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [])
  const live = useMemo(() => extractLiveStatus(events, start), [events, start])
  const elapsed = live.startedAt && now - live.startedAt >= 1000 ? compactDuration(now - live.startedAt) : null
  return (
    <div
      className="px-3 py-2 rounded-[9px] border flex items-center gap-2 text-[12.5px]"
      style={{ background: 'var(--raised)', borderColor: 'var(--border)' }}
    >
      <AccentSpinner size={12} stroke={1.7} />
      <span className="font-medium truncate">{live.label}</span>
      {live.stepCount > 0 && (
        <span className="text-[12px] tabular-nums shrink-0" style={{ color: 'var(--text-3)' }}>
          · 第 {live.stepCount} 步
        </span>
      )}
      {elapsed && (
        <span className="text-[12px] font-mono tabular-nums shrink-0" style={{ color: 'var(--text-3)' }}>
          · {elapsed}
        </span>
      )}
    </div>
  )
})

const STREAM_THROTTLE_MS = 60

/**
 * Isolated streaming preview component that subscribes directly to `liveDeltas[sKey]`
 * and coalesces token deltas (~60ms / rAF) so rapid streaming never re-renders the
 * parent TranscriptPanel or historical message blocks.
 */
const StreamingPreview: React.FC<{
  sKey: string
  agent: Session['agent']
  isRunning: boolean
  lastBlockWasUser: boolean
  events: Event[]
  start: number
  callbacks: MarkdownCallbacks
  onContentChange: () => void
}> = React.memo(({ sKey, agent, isRunning, lastBlockWasUser, events, start, callbacks, onContentChange }) => {
  const liveDelta = useWorkspaceStore((s) => s.liveDeltas[sKey] ?? null)
  const [renderedDelta, setRenderedDelta] = useState<LiveDelta | null>(liveDelta)
  const lastEmitRef = useRef(0)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const rafRef = useRef<number | null>(null)
  const latestDeltaRef = useRef<LiveDelta | null>(liveDelta)
  latestDeltaRef.current = liveDelta

  useEffect(() => {
    const cancelPending = (): void => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
    }

    // Immediately clear when inactive / finished, or immediately paint first active chunk
    if (!liveDelta || !liveDelta.active || (!liveDelta.text && !liveDelta.reasoning)) {
      cancelPending()
      lastEmitRef.current = 0
      setRenderedDelta(null)
      return
    }

    const now = Date.now()
    const elapsed = now - lastEmitRef.current
    if (lastEmitRef.current === 0 || elapsed >= STREAM_THROTTLE_MS) {
      cancelPending()
      lastEmitRef.current = now
      setRenderedDelta(liveDelta)
      return
    }

    if (timerRef.current === null && rafRef.current === null) {
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        rafRef.current = requestAnimationFrame(() => {
          rafRef.current = null
          lastEmitRef.current = Date.now()
          setRenderedDelta(latestDeltaRef.current)
        })
      }, Math.max(0, STREAM_THROTTLE_MS - elapsed))
    }

    return undefined
  }, [liveDelta])

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current)
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current)
    }
  }, [])

  const streamingNow = Boolean(
    isRunning && renderedDelta && renderedDelta.active && (renderedDelta.text || renderedDelta.reasoning)
  )

  useEffect(() => {
    if (streamingNow) onContentChange()
  }, [streamingNow, renderedDelta?.text.length, renderedDelta?.reasoning.length, onContentChange])

  if (streamingNow && renderedDelta) {
    return (
      <div className="space-y-2 py-1">
        {(lastBlockWasUser || (!renderedDelta.text && renderedDelta.reasoning)) && (
          <div className="flex items-center gap-2 text-[13px] font-semibold">
            {lastBlockWasUser && (
              <>
                <AgentMark agent={agent} size={16} />
                <span>{agent}</span>
              </>
            )}
            <AccentSpinner size={10.5} stroke={1.6} />
            {!renderedDelta.text && renderedDelta.reasoning && (
              <span className="text-[12px] font-normal" style={{ color: 'var(--text-3)' }}>
                执行中…
              </span>
            )}
          </div>
        )}
        {renderedDelta.reasoning && !renderedDelta.text && (
          <div
            className="pl-3 border-l-2 text-[12.5px] leading-relaxed"
            style={{ borderColor: 'color-mix(in srgb, var(--accent) 45%, transparent)', color: 'var(--text-2)' }}
          >
            <MarkdownView
              text={stabilizeStreamingMarkdown(renderedDelta.reasoning.slice(-420).trim())}
              callbacks={callbacks}
              isStreaming
            />
          </div>
        )}
        {renderedDelta.text && (
          <>
            <MarkdownView
              text={stabilizeStreamingMarkdown(renderedDelta.text)}
              callbacks={callbacks}
              isStreaming
            />
            {!lastBlockWasUser && (
              <div className="flex items-center gap-1.5 text-[11.5px]" style={{ color: 'var(--text-3)' }}>
                <AccentSpinner size={9.5} stroke={1.5} />
                <span>输出中…</span>
              </div>
            )}
          </>
        )}
      </div>
    )
  }

  if (isRunning) {
    return <LiveStatusBar events={events} start={start} />
  }

  return null
})

export interface TranscriptPanelProps {
  session: Session
  history: History | null
  loading: boolean
  loadingOlder: boolean
  isRunning: boolean
  liveDelta?: LiveDelta | null
  pendingMessages: OptimisticMessage[]
  scrollToBottomToken?: number
  findOpen: boolean
  findQuery: string
  onFindOpenChange: (open: boolean) => void
  onFindQueryChange: (q: string) => void
  onLoadOlder: () => void
  mobile?: boolean
}

const CompactionDivider: React.FC<{ summary: string }> = React.memo(({ summary }) => {
  const [open, setOpen] = useState(false)
  return (
    <div className="my-4">
      <div className="flex items-center gap-3">
        <div className="h-[1px] flex-1" style={{ background: 'var(--border)' }} />
        <button
          onClick={() => summary && setOpen((v) => !v)}
          className="px-2.5 py-1 rounded-full text-[11px] inline-flex items-center gap-1.5 hover:bg-[var(--hover)] transition-colors"
          style={{ color: 'var(--text-3)', background: 'var(--subtle)' }}
        >
          <Layers size={11} />
          <span>上下文已自动压缩</span>
          {summary && (
            <>
              <span style={{ opacity: 0.65 }}>·</span>
              <span>{open ? '收起摘要' : '查看摘要'}</span>
              {open ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
            </>
          )}
        </button>
        <div className="h-[1px] flex-1" style={{ background: 'var(--border)' }} />
      </div>
      {open && summary && (
        <div
          className="mt-2.5 px-4 py-3 rounded-[10px] border text-[12px] max-h-[340px] overflow-y-auto"
          style={{ background: 'var(--subtle)', borderColor: 'var(--border)', color: 'var(--text-2)' }}
        >
          <MarkdownView text={summary} />
        </div>
      )}
    </div>
  )
})

export const TranscriptPanel: React.FC<TranscriptPanelProps> = React.memo(({
  session,
  history,
  loading,
  loadingOlder,
  isRunning,
  pendingMessages,
  scrollToBottomToken = 0,
  findOpen,
  findQuery,
  onFindOpenChange,
  onFindQueryChange,
  onLoadOlder,
  mobile = false
}) => {
  const sKey = sessionKey(session)
  const readingSize = useWorkspaceStore((s) => s.settings.readingSize)
  const wideReading = useWorkspaceStore((s) => s.settings.wideReading)
  const openFilePreview = useWorkspaceStore((s) => s.openFilePreview)

  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const findInputRef = useRef<HTMLInputElement>(null)
  const [following, setFollowing] = useState(true)
  const followingRef = useRef(true)
  const [lightbox, setLightbox] = useState<{ src: string; alt: string } | null>(null)
  const [lightboxCopied, setLightboxCopied] = useState(false)
  const [hitIdx, setHitIdx] = useState(0)
  const [activeTurnId, setActiveTurnId] = useState<number | null>(null)
  const [jumpHighlightId, setJumpHighlightId] = useState<number | null>(null)

  // Seamless scroll-up auto-loading with pixel-exact anchor preservation
  const readyForAutoLoadRef = useRef(false)
  const lastAutoLoadRef = useRef(0)
  const prevStartRef = useRef<number | null>(null)
  const prependAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null)

  // rAF-throttled active user turn tracking + jump lock / pulse cleanup + programmatic scroll-to-bottom settle
  const scrollRafRef = useRef<number | null>(null)
  const jumpLockUntilRef = useRef(0)
  const jumpScrollEndCleanupRef = useRef<(() => void) | null>(null)
  const jumpHighlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const programmaticLockUntilRef = useRef(0)
  const lastProgrammaticScrollAtRef = useRef(0)
  const pendingScrollRafRef = useRef<number | null>(null)
  const bottomScrollCleanupRef = useRef<(() => void) | null>(null)
  const lastHandledScrollTokenRef = useRef(scrollToBottomToken)

  const updateFollowing = useCallback((next: boolean): void => {
    followingRef.current = next
    setFollowing((prev) => (prev === next ? prev : next))
  }, [])

  const events = history?.items || []
  const start = history?.start || 0

  const blocks = useMemo(() => buildTranscriptBlocks(events, start, isRunning), [events, start, isRunning])
  const userTurns = useMemo(() => collectUserTurnNavItems(blocks), [blocks])
  const showTurnRail = !mobile && userTurns.length >= 2

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current)
        scrollRafRef.current = null
      }
      if (jumpScrollEndCleanupRef.current) {
        jumpScrollEndCleanupRef.current()
        jumpScrollEndCleanupRef.current = null
      }
      if (jumpHighlightTimerRef.current) {
        clearTimeout(jumpHighlightTimerRef.current)
        jumpHighlightTimerRef.current = null
      }
      if (bottomScrollCleanupRef.current) {
        bottomScrollCleanupRef.current()
        bottomScrollCleanupRef.current = null
      }
      if (pendingScrollRafRef.current !== null) {
        cancelAnimationFrame(pendingScrollRafRef.current)
        pendingScrollRafRef.current = null
      }
    }
  }, [])

  const syncActiveTurn = useCallback(() => {
    if (!showTurnRail) return
    if (Date.now() < jumpLockUntilRef.current) return
    const container = scrollRef.current
    if (!container) return
    const distToBottom = container.scrollHeight - container.scrollTop - container.clientHeight
    if (distToBottom < 36 && userTurns.length > 0) {
      const lastId = userTurns[userTurns.length - 1].blockId
      setActiveTurnId((prev) => (prev === lastId ? prev : lastId))
      return
    }
    const containerRect = container.getBoundingClientRect()
    const baselineY = container.scrollTop + container.clientHeight * 0.3
    const nodes = container.querySelectorAll<HTMLElement>('[data-user-turn-id]')
    const anchors: Array<{ blockId: number; top: number }> = []
    nodes.forEach((node) => {
      const raw = node.dataset.userTurnId
      if (!raw) return
      const blockId = Number(raw)
      if (!Number.isFinite(blockId)) return
      const top = node.getBoundingClientRect().top - containerRect.top + container.scrollTop
      anchors.push({ blockId, top })
    })
    const nextId = findActiveTurnBlockId(anchors, baselineY)
    if (nextId !== null) {
      setActiveTurnId((prev) => (prev === nextId ? prev : nextId))
    }
  }, [showTurnRail, userTurns])

  const handleJumpToTurn = useCallback((blockId: number) => {
    const container = scrollRef.current
    if (!container) return
    const el = container.querySelector<HTMLElement>(`[data-block-id="${blockId}"]`)
    if (!el) return
    if (jumpScrollEndCleanupRef.current) {
      jumpScrollEndCleanupRef.current()
      jumpScrollEndCleanupRef.current = null
    }
    jumpLockUntilRef.current = Date.now() + 750
    const onScrollEnd = (): void => {
      jumpLockUntilRef.current = 0
      jumpScrollEndCleanupRef.current = null
    }
    if ('onscrollend' in window) {
      container.addEventListener('scrollend', onScrollEnd, { once: true })
      jumpScrollEndCleanupRef.current = () => {
        container.removeEventListener('scrollend', onScrollEnd)
      }
    }
    setActiveTurnId(blockId)
    el.scrollIntoView({ block: 'center', behavior: 'smooth' })
    setJumpHighlightId(blockId)
    if (jumpHighlightTimerRef.current) clearTimeout(jumpHighlightTimerRef.current)
    jumpHighlightTimerRef.current = setTimeout(() => {
      setJumpHighlightId((cur) => (cur === blockId ? null : cur))
      jumpHighlightTimerRef.current = null
    }, 900)
  }, [])

  const matchBlockIds = useMemo(() => {
    const q = findQuery.trim().toLowerCase()
    if (!findOpen || !q) return []
    return blocks
      .filter((b) => {
        if (b.kind === 'user') return b.displayText.toLowerCase().includes(q)
        if (b.kind === 'assistant') return b.event.text.toLowerCase().includes(q)
        return false
      })
      .map((b) => b.id)
  }, [blocks, findOpen, findQuery])

  useEffect(() => {
    if (findOpen) setTimeout(() => findInputRef.current?.focus(), 30)
  }, [findOpen])

  useEffect(() => {
    if (!matchBlockIds.length) return
    const safeIdx = Math.min(hitIdx, matchBlockIds.length - 1)
    const id = matchBlockIds[safeIdx]
    const el = scrollRef.current?.querySelector(`[data-block-id="${id}"]`)
    if (el) el.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [hitIdx, matchBlockIds])

  const scrollToBottom = useCallback((smooth = false): void => {
    const el = scrollRef.current
    if (!el) return
    lastProgrammaticScrollAtRef.current = Date.now()
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' })
  }, [])

  // Coalesce ResizeObserver, streaming growth, and effect-driven bottom pins into a single rAF per frame
  const scheduleScrollToBottom = useCallback((): void => {
    if (pendingScrollRafRef.current !== null) return
    pendingScrollRafRef.current = requestAnimationFrame(() => {
      pendingScrollRafRef.current = null
      if (
        shouldPinOnContentResize({
          following: followingRef.current,
          hasPrependAnchor: Boolean(prependAnchorRef.current)
        })
      ) {
        scrollToBottom(false)
      }
    })
  }, [scrollToBottom])

  const forceScrollToBottom = useCallback((): void => {
    if (bottomScrollCleanupRef.current) {
      bottomScrollCleanupRef.current()
      bottomScrollCleanupRef.current = null
    }
    if (jumpScrollEndCleanupRef.current) {
      jumpScrollEndCleanupRef.current()
      jumpScrollEndCleanupRef.current = null
    }
    jumpLockUntilRef.current = 0
    setJumpHighlightId(null)
    updateFollowing(true)
    programmaticLockUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_LOCK_MS

    let cancelled = false
    let raf1: number | null = null
    let raf2: number | null = null
    let settleTimer: ReturnType<typeof setTimeout> | null = null
    const el = scrollRef.current

    const onScrollEnd = (): void => {
      if (cancelled) return
      if (followingRef.current && scrollRef.current) {
        scrollRef.current.scrollTop = scrollRef.current.scrollHeight
      }
    }

    if (el && 'onscrollend' in window) {
      el.addEventListener('scrollend', onScrollEnd, { once: true })
    }

    raf1 = requestAnimationFrame(() => {
      raf1 = null
      if (cancelled || !followingRef.current) return
      const cur = scrollRef.current
      if (!cur) return
      const useSmooth = shouldUseSmoothScrollToBottom({
        scrollHeight: cur.scrollHeight,
        scrollTop: cur.scrollTop,
        clientHeight: cur.clientHeight
      })
      scrollToBottom(useSmooth)
      raf2 = requestAnimationFrame(() => {
        raf2 = null
        if (cancelled || !followingRef.current || useSmooth) return
        scrollToBottom(false)
      })
    })

    // Final settle pass after smooth glide / image decode / composer collapse finishes
    settleTimer = setTimeout(() => {
      settleTimer = null
      if (cancelled) return
      if (followingRef.current && scrollRef.current && Date.now() <= programmaticLockUntilRef.current + 120) {
        scrollRef.current.scrollTop = scrollRef.current.scrollHeight
      }
    }, 420)

    bottomScrollCleanupRef.current = () => {
      cancelled = true
      if (raf1 !== null) cancelAnimationFrame(raf1)
      if (raf2 !== null) cancelAnimationFrame(raf2)
      if (settleTimer !== null) clearTimeout(settleTimer)
      if (el && 'onscrollend' in window) {
        el.removeEventListener('scrollend', onScrollEnd)
      }
    }
  }, [scrollToBottom, updateFollowing])

  // Triggered whenever the user actively sends a message in THIS transcript pane
  useEffect(() => {
    if (scrollToBottomToken === lastHandledScrollTokenRef.current) return
    lastHandledScrollTokenRef.current = scrollToBottomToken
    if (scrollToBottomToken > 0) {
      forceScrollToBottom()
    }
  }, [scrollToBottomToken, forceScrollToBottom])

  // Keep pinned to bottom when inner content grows (optimistic image decode, async thumbnails, Markdown, streaming)
  useEffect(() => {
    const content = contentRef.current
    if (!content || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      if (
        shouldPinOnContentResize({
          following: followingRef.current,
          hasPrependAnchor: Boolean(prependAnchorRef.current)
        })
      ) {
        scheduleScrollToBottom()
      }
    })
    ro.observe(content)
    return () => ro.disconnect()
  }, [scheduleScrollToBottom])

  const triggerLoadOlder = (): void => {
    const el = scrollRef.current
    if (!el || loadingOlder || loading || start <= 0) return
    const now = Date.now()
    if (now - lastAutoLoadRef.current < 350) return
    lastAutoLoadRef.current = now
    prependAnchorRef.current = { scrollHeight: el.scrollHeight, scrollTop: el.scrollTop }
    onLoadOlder()
  }

  // Pixel-exact scroll anchor restoration synchronously after prepending older messages
  useLayoutEffect(() => {
    const el = scrollRef.current
    const anchor = prependAnchorRef.current
    if (el && anchor && prevStartRef.current !== null && start < prevStartRef.current) {
      const delta = el.scrollHeight - anchor.scrollHeight
      if (delta > 0) {
        el.scrollTop = anchor.scrollTop + delta
      }
      prependAnchorRef.current = null
    }
    prevStartRef.current = start
  }, [start, events.length])

  // Stick to exact bottom when new content arrives and user is following (coalesced on shared rAF)
  useEffect(() => {
    if (following) {
      scheduleScrollToBottom()
    }
  }, [blocks.length, pendingMessages.length, isRunning, following, scheduleScrollToBottom])

  // Initial scroll to bottom when switching sessions (arm upward auto-load only after landing at bottom)
  useEffect(() => {
    if (bottomScrollCleanupRef.current) {
      bottomScrollCleanupRef.current()
      bottomScrollCleanupRef.current = null
    }
    if (pendingScrollRafRef.current !== null) {
      cancelAnimationFrame(pendingScrollRafRef.current)
      pendingScrollRafRef.current = null
    }
    programmaticLockUntilRef.current = 0
    lastHandledScrollTokenRef.current = scrollToBottomToken
    updateFollowing(true)
    setJumpHighlightId(null)
    setActiveTurnId(null)
    jumpLockUntilRef.current = 0
    readyForAutoLoadRef.current = false
    prependAnchorRef.current = null
    prevStartRef.current = null
    const raf = requestAnimationFrame(() => {
      scrollToBottom(false)
      setTimeout(() => {
        readyForAutoLoadRef.current = true
      }, 250)
    })
    return () => cancelAnimationFrame(raf)
  }, [session.host, session.agent, session.id])

  // Keep active turn indicator in sync when user turns load or change
  useEffect(() => {
    if (!showTurnRail) {
      setActiveTurnId(null)
      return
    }
    const raf = requestAnimationFrame(() => syncActiveTurn())
    return () => cancelAnimationFrame(raf)
  }, [showTurnRail, userTurns, syncActiveTurn])

  // Tour helper for verifying upward auto-loading
  useEffect(() => {
    return window.onecode.onTourCommand(({ cmd }) => {
      if (cmd === 'scrollTop' && scrollRef.current) {
        readyForAutoLoadRef.current = true
        scrollRef.current.scrollTop = 10
        scrollRef.current.dispatchEvent(new Event('scroll'))
      }
    })
  }, [])

  const callbacks: MarkdownCallbacks = useMemo(
    () => ({
      host: session.host,
      projectRoot: session.project,
      onOpenFile: (filePath, line, endLine, comments, activeIdx) => {
        openFilePreview({
          host: session.host,
          path: filePath,
          root: session.project,
          line: line ?? null,
          endLine: endLine ?? null,
          comments,
          activeCommentIndex: activeIdx
        })
      },
      onOpenImage: (src, alt) => setLightbox({ src, alt })
    }),
    [session.host, session.project, openFilePreview]
  )

  const lastBlockWasUser = blocks.length === 0 || blocks[blocks.length - 1].kind === 'user'
  const activeHighlightId = matchBlockIds.length ? matchBlockIds[Math.min(hitIdx, matchBlockIds.length - 1)] : null

  return (
    <div className="flex-1 min-h-0 relative flex flex-col">
      {/* In-session Find Bar (⌘F) */}
      {findOpen && (
        <div
          className="px-5 py-2 border-b flex items-center gap-2 text-[12.5px] shrink-0"
          style={{ background: 'var(--shelf)', borderColor: 'var(--border)' }}
        >
          <Search size={13} style={{ color: 'var(--text-3)' }} />
          <input
            ref={findInputRef}
            value={findQuery}
            onChange={(e) => {
              onFindQueryChange(e.target.value)
              setHitIdx(0)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                onFindOpenChange(false)
                onFindQueryChange('')
              } else if (e.key === 'Enter' && matchBlockIds.length) {
                setHitIdx((i) => (e.shiftKey ? (i - 1 + matchBlockIds.length) % matchBlockIds.length : (i + 1) % matchBlockIds.length))
              }
            }}
            placeholder="在当前会话中查找…"
            className="flex-1 bg-transparent outline-none"
          />
          {findQuery.trim() && (
            <span className="text-[11.5px] tabular-nums" style={{ color: 'var(--text-3)' }}>
              {matchBlockIds.length ? `${Math.min(hitIdx, matchBlockIds.length - 1) + 1} / ${matchBlockIds.length}` : '0 处'}
            </span>
          )}
          <button
            disabled={!matchBlockIds.length}
            onClick={() => setHitIdx((i) => (i - 1 + matchBlockIds.length) % matchBlockIds.length)}
            className="w-6 h-6 rounded hover:bg-[var(--hover)] flex items-center justify-center disabled:opacity-30"
          >
            <ArrowUp size={13} />
          </button>
          <button
            disabled={!matchBlockIds.length}
            onClick={() => setHitIdx((i) => (i + 1) % matchBlockIds.length)}
            className="w-6 h-6 rounded hover:bg-[var(--hover)] flex items-center justify-center disabled:opacity-30"
          >
            <ArrowDown size={13} />
          </button>
          <button
            onClick={() => {
              onFindOpenChange(false)
              onFindQueryChange('')
            }}
            className="w-6 h-6 rounded hover:bg-[var(--hover)] flex items-center justify-center"
            style={{ color: 'var(--text-2)' }}
          >
            <X size={13} />
          </button>
        </div>
      )}

      {/* Scrollable transcript viewport + right turn navigator rail & back-to-bottom pill */}
      <div className="flex-1 min-h-0 relative flex flex-col">
        <div
          ref={scrollRef}
          onWheel={() => {
            programmaticLockUntilRef.current = 0
          }}
          onTouchStart={() => {
            programmaticLockUntilRef.current = 0
          }}
          onScroll={(e) => {
            const el = e.currentTarget
            const now = Date.now()
            const nextFollowing = resolveFollowingOnScroll({
              metrics: {
                scrollHeight: el.scrollHeight,
                scrollTop: el.scrollTop,
                clientHeight: el.clientHeight
              },
              nowMs: now,
              programmaticLockUntilMs: programmaticLockUntilRef.current
            })
            updateFollowing(nextFollowing)
            if (
              readyForAutoLoadRef.current &&
              now >= jumpLockUntilRef.current &&
              now >= programmaticLockUntilRef.current &&
              el.scrollTop < 280 &&
              start > 0 &&
              !loadingOlder &&
              !loading
            ) {
              triggerLoadOlder()
            }
            if (showTurnRail) {
              // Skip expensive getBoundingClientRect() scan while programmatically pinning at bottom
              const isProgrammaticFollow =
                nextFollowing &&
                (now < programmaticLockUntilRef.current || now - lastProgrammaticScrollAtRef.current < 160)
              if (isProgrammaticFollow) {
                if (userTurns.length > 0) {
                  const lastId = userTurns[userTurns.length - 1].blockId
                  setActiveTurnId((prev) => (prev === lastId ? prev : lastId))
                }
              } else if (scrollRafRef.current === null) {
                scrollRafRef.current = requestAnimationFrame(() => {
                  scrollRafRef.current = null
                  syncActiveTurn()
                })
              }
            }
          }}
          className={`flex-1 overflow-y-auto pb-3 ${
            mobile ? 'px-4 pt-3.5' : showTurnRail ? 'pl-7 pr-10 pt-6' : 'px-7 pt-6'
          }`}
        >
        <div
          ref={contentRef}
          className="mx-auto space-y-5"
          style={{ maxWidth: wideReading ? 1160 : 780, fontSize: readingSize }}
        >
          {(start > 0 || loadingOlder || (history && history.total > 300)) && (
            <div className="flex items-center justify-center gap-2.5 text-[12px] py-1" style={{ color: 'var(--text-3)' }}>
              {loadingOlder ? (
                <span className="inline-flex items-center gap-1.5" style={{ color: 'var(--accent)' }}>
                  <AccentSpinner size={11} stroke={1.6} />
                  <span>正在加载更早的消息…</span>
                </span>
              ) : start > 0 ? (
                <>
                  <button
                    onClick={triggerLoadOlder}
                    className="inline-flex items-center gap-1 hover:underline"
                    style={{ color: 'var(--accent)' }}
                  >
                    <ArrowUp size={12} />
                    <span>上滑自动加载更早消息</span>
                  </button>
                  <span className="tabular-nums">
                    第 {start + 1}–{start + events.length} 条，共 {history?.total || events.length} 条
                  </span>
                </>
              ) : (
                <span className="tabular-nums">已到会话顶部（共 {history?.total || events.length} 条）</span>
              )}
            </div>
          )}

          {loading && events.length === 0 ? (
            <div className="py-20 flex items-center justify-center gap-2 text-[13px]" style={{ color: 'var(--text-3)' }}>
              <AccentSpinner size={14} />
              <span>正在加载会话…</span>
            </div>
          ) : events.length === 0 ? (
            <div className="py-20 text-center text-[13px]" style={{ color: 'var(--text-3)' }}>
              还没有消息，在下方输入第一条指令开始吧。
            </div>
          ) : (
            blocks.map((block) => {
              const findHighlighted = activeHighlightId === block.id
              const jumpHighlighted = !findHighlighted && jumpHighlightId === block.id
              return (
                <div
                  key={`${block.kind}:${block.id}`}
                  data-block-id={block.id}
                  data-user-turn-id={block.kind === 'user' ? block.id : undefined}
                  style={
                    findHighlighted || jumpHighlighted
                      ? undefined
                      : { contentVisibility: 'auto', containIntrinsicSize: 'auto 120px' }
                  }
                  className={
                    findHighlighted
                      ? 'rounded-[10px] ring-2 ring-amber-400/70 bg-amber-400/10 p-2 -mx-2'
                      : jumpHighlighted
                        ? 'rounded-[12px] ring-2 ring-[var(--accent)]/45 bg-[var(--accent-soft)]/50 p-2 -mx-2 transition-all duration-300'
                        : undefined
                  }
                >
                  {block.kind === 'user' ? (
                    <UserBubble block={block} session={session} callbacks={callbacks} />
                  ) : block.kind === 'compaction' ? (
                    <CompactionDivider summary={block.summary} />
                  ) : block.kind === 'notice' ? (
                    <div
                      className="px-3 py-1.5 rounded-[8px] border flex items-center gap-2 text-[12px]"
                      style={{ background: 'var(--raised)', borderColor: 'var(--border)', color: 'var(--text-2)' }}
                    >
                      <CheckCircle2 size={13} style={{ color: block.notice.exitCode ? 'var(--error)' : 'var(--ok)' }} />
                      <span className="font-medium">后台任务完成</span>
                      <span className="font-mono text-[11px] truncate flex-1" style={{ color: 'var(--text-3)' }}>
                        {block.notice.detail}
                      </span>
                      {block.notice.exitCode !== undefined && (
                        <span className="text-[11px] tabular-nums" style={{ color: 'var(--text-3)' }}>
                          退出码 {block.notice.exitCode}
                        </span>
                      )}
                    </div>
                  ) : block.kind === 'process' ? (
                    <div className="space-y-1.5">
                      {block.showByline && (
                        <div className="flex items-center gap-2 text-[13px] font-semibold">
                          <AgentMark agent={session.agent} size={16} />
                          <span>{session.agent}</span>
                          {block.model && (
                            <span className="text-[11.5px] font-normal" style={{ color: 'var(--text-3)' }}>
                              {block.model}
                            </span>
                          )}
                        </div>
                      )}
                      <ActivityBlockView block={block.block} isActive={block.isActive} callbacks={callbacks} />
                    </div>
                  ) : (
                    <div className="group/reply space-y-1.5">
                      {block.showByline && (
                        <div className="flex items-center gap-2 text-[13px] font-semibold">
                          <AgentMark agent={session.agent} size={16} />
                          <span>{session.agent}</span>
                          {block.model && (
                            <span className="text-[11.5px] font-normal" style={{ color: 'var(--text-3)' }}>
                              {block.model}
                            </span>
                          )}
                        </div>
                      )}
                      <MarkdownView text={block.event.text} callbacks={callbacks} />
                      {block.event.truncated && (
                        <div className="text-[11.5px]" style={{ color: 'var(--text-3)' }}>
                          内容已截断
                        </div>
                      )}
                      {block.isReplyEnd && (
                        <ReplyFooter text={block.event.text} at={block.event.at} durationMs={block.durationMs} />
                      )}
                    </div>
                  )}
                </div>
              )
            })
          )}

          {/* Optimistic pending user bubbles */}
          {pendingMessages.map((msg) => {
            const imgs = msg.images || []
            const hasInlineImgData = imgs.some((im) => Boolean(im.data))
            const fallbackPlaceholder =
              !msg.text && imgs.length > 0
                ? imgs.length === 1
                  ? '[图片]'
                  : `[图片 ×${imgs.length}]`
                : ''
            return (
              <div key={msg.id} className="flex justify-end items-end gap-2">
                <AccentSpinner size={11} className="mb-2 shrink-0" />
                <div className="flex flex-col items-end gap-1.5 max-w-[82%]">
                  {hasInlineImgData && (
                    <div className="flex flex-wrap justify-end gap-2">
                      {imgs
                        .filter((im) => Boolean(im.data))
                        .map((im, idx) => (
                          <img
                            key={`${msg.id}:img:${idx}`}
                            src={`data:${im.mediaType || 'image/png'};base64,${im.data}`}
                            alt={im.name || '图片'}
                            onLoad={() => {
                              if (
                                shouldPinOnContentResize({
                                  following: followingRef.current,
                                  hasPrependAnchor: Boolean(prependAnchorRef.current)
                                })
                              ) {
                                scrollToBottom(false)
                              }
                            }}
                            className="max-w-[220px] max-h-[180px] rounded-[12px] object-cover border opacity-80"
                            style={{ borderColor: 'var(--border)' }}
                          />
                        ))}
                    </div>
                  )}
                  {(msg.text || (!hasInlineImgData && fallbackPlaceholder)) && (
                    <div
                      className="px-4 py-2.5 rounded-[16px] text-[1em] whitespace-pre-wrap opacity-75"
                      style={{ background: 'var(--subtle)', color: 'var(--text-2)' }}
                    >
                      {msg.text || fallbackPlaceholder}
                    </div>
                  )}
                </div>
              </div>
            )
          })}

          {/* Isolated real-time streaming preview + running status bar */}
          <StreamingPreview
            sKey={sKey}
            agent={session.agent}
            isRunning={isRunning}
            lastBlockWasUser={lastBlockWasUser}
            events={events}
            start={start}
            callbacks={callbacks}
            onContentChange={scheduleScrollToBottom}
          />
        </div>
      </div>

        {/* Right-edge user turn navigator rail (desktop only, >= 2 user turns) */}
        {showTurnRail && (
          <TurnNavigatorRail
            turns={userTurns}
            activeId={activeTurnId}
            onJump={handleJumpToTurn}
            hasEarlierHistory={start > 0}
            loadingOlder={loadingOlder}
            onLoadOlder={triggerLoadOlder}
          />
        )}

        {/* Floating "Back to bottom" pill */}
        {!following && events.length > 0 && (
          <button
            onClick={() => {
              forceScrollToBottom()
            }}
            className="absolute right-6 bottom-3 z-20 h-[28px] px-3 rounded-full border inline-flex items-center gap-1.5 text-[12px] font-medium backdrop-blur-md"
            style={{
              background: 'color-mix(in srgb, var(--raised) 88%, transparent)',
              borderColor: 'var(--border-strong)',
              color: 'var(--text-2)',
              boxShadow: 'var(--shadow-float)'
            }}
          >
            <ArrowDown size={12} />
            <span>回到底部</span>
          </button>
        )}
      </div>

      {/* Image Lightbox Modal */}
      {lightbox && (
        <div
          data-no-swipe-back="true"
          className="fixed inset-0 z-50 bg-black/75 flex flex-col items-center justify-center p-8"
          onClick={() => setLightbox(null)}
        >
          <div className="max-w-[92vw] max-h-[86vh] flex flex-col items-center gap-3" onClick={(e) => e.stopPropagation()}>
            <img src={lightbox.src} alt={lightbox.alt} className="max-w-full max-h-[80vh] rounded-[10px] object-contain shadow-2xl" />
            <div className="flex items-center gap-3 text-[12.5px] text-white/80">
              {lightbox.alt && <span className="max-w-[50vw] truncate">{lightbox.alt}</span>}
              <button
                onClick={() => {
                  void window.onecode.copyImage(lightbox.src).then((ok) => {
                    if (ok) {
                      setLightboxCopied(true)
                      setTimeout(() => setLightboxCopied(false), 1500)
                    }
                  })
                }}
                className="px-3 py-1 rounded-[6px] bg-white/15 hover:bg-white/25 text-white inline-flex items-center gap-1.5"
              >
                {lightboxCopied ? <Check size={12} /> : <Copy size={12} />}
                <span>{lightboxCopied ? '已复制图片' : '复制图片'}</span>
              </button>
              <button
                onClick={() => {
                  setLightbox(null)
                  setLightboxCopied(false)
                }}
                className="px-3 py-1 rounded-[6px] bg-white/15 hover:bg-white/25 text-white"
              >
                关闭
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
})
