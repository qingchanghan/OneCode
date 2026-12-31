import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import 'katex/dist/katex.min.css'
import { Check, ChevronUp, Copy, ExternalLink, FileCode2, Maximize2, Minimize2, Sparkles } from 'lucide-react'
import type { CodeComment } from '@shared/types'
import { escapeSnakeCase, splitRichSegments, type VisualizeDirective } from '@shared/transcript'
import { AccentSpinner } from '../AgentMark'
import { CodeBlock } from './CodeBlock'
import { MermaidBlock } from './MermaidBlock'
import { classifyMarkdownHref, slugifyHeading } from './markdownLinkLogic'

const remoteImageCache = new Map<string, string>()

const MarkdownImage: React.FC<{
  rawSrc: string
  alt: string
  callbacks?: MarkdownCallbacks
}> = ({ rawSrc, alt, callbacks }) => {
  const isDirect = /^(https?:|data:|blob:)/i.test(rawSrc)
  const cleanPath = useMemo(() => {
    let p = rawSrc.replace(/^<|>$/g, '').trim()
    if (p.startsWith('file://')) p = p.slice('file://'.length)
    try {
      p = decodeURIComponent(p)
    } catch {}
    return p
  }, [rawSrc])

  const cacheKey = `${callbacks?.host || 'local'}\0${callbacks?.projectRoot || ''}\0${cleanPath}`
  const [dataUrl, setDataUrl] = useState<string | null>(() =>
    isDirect ? rawSrc : remoteImageCache.get(cacheKey) || null
  )
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number } | null>(null)

  useEffect(() => {
    if (!ctxMenu) return
    const close = (): void => setCtxMenu(null)
    window.addEventListener('mousedown', close)
    return () => window.removeEventListener('mousedown', close)
  }, [ctxMenu])

  const handleCopyImage = async (e?: React.MouseEvent): Promise<void> => {
    e?.stopPropagation()
    setCtxMenu(null)
    if (!dataUrl) return
    const ok = await window.onecode.copyImage(dataUrl)
    if (ok) {
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    }
  }

  useEffect(() => {
    if (isDirect) {
      setDataUrl(rawSrc)
      setError('')
      return
    }
    const cached = remoteImageCache.get(cacheKey)
    if (cached) {
      setDataUrl(cached)
      setError('')
      return
    }
    if (!cleanPath || !callbacks) {
      setError('无法定位图片路径')
      return
    }
    let alive = true
    setError('')
    void window.onecode
      .readFile({ host: callbacks.host, path: cleanPath, root: callbacks.projectRoot })
      .then((res) => {
        if (!alive) return
        if (res.kind === 'image' && res.data) {
          const uri = `data:${res.mediaType || 'image/png'};base64,${res.data}`
          if (remoteImageCache.size > 120) {
            const first = remoteImageCache.keys().next().value
            if (first) remoteImageCache.delete(first)
          }
          remoteImageCache.set(cacheKey, uri)
          setDataUrl(uri)
        } else {
          setError(`不是支持的图片文件（${cleanPath}）`)
        }
      })
      .catch((err) => {
        if (alive) setError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      alive = false
    }
  }, [isDirect, rawSrc, cleanPath, cacheKey, callbacks])

  return (
    <figure className="my-3">
      {dataUrl ? (
        <div
          className="relative inline-block max-w-full group/img"
          onContextMenu={(e) => {
            e.preventDefault()
            setCtxMenu({ x: e.clientX, y: e.clientY })
          }}
        >
          <img
            src={dataUrl}
            alt={alt}
            onClick={() => callbacks?.onOpenImage(dataUrl, alt)}
            className="max-w-full max-h-[520px] rounded-[10px] border cursor-zoom-in object-contain bg-[var(--raised)] block"
            style={{ borderColor: 'var(--border)' }}
          />
          <button
            type="button"
            onClick={(e) => void handleCopyImage(e)}
            title="复制图片到剪贴板"
            className={`absolute top-2.5 right-2.5 h-[28px] px-2.5 rounded-[7px] border inline-flex items-center gap-1.5 text-[11.5px] font-medium backdrop-blur-md transition-opacity cursor-pointer ${
              copied ? 'opacity-100' : 'opacity-0 group-hover/img:opacity-100 focus:opacity-100'
            }`}
            style={{
              background: 'color-mix(in srgb, var(--raised) 88%, transparent)',
              borderColor: 'var(--border-strong)',
              color: copied ? 'var(--ok)' : 'var(--text-1)',
              boxShadow: 'var(--shadow-float)'
            }}
          >
            {copied ? <Check size={12} /> : <Copy size={12} />}
            <span>{copied ? '已复制' : '复制图片'}</span>
          </button>
          {ctxMenu && (
            <div
              className="fixed w-[144px] rounded-[9px] p-1 z-50 border text-[12.5px]"
              style={{
                left: Math.min(ctxMenu.x, window.innerWidth - 160),
                top: Math.min(ctxMenu.y, window.innerHeight - 110),
                background: 'var(--raised)',
                borderColor: 'var(--border-strong)',
                boxShadow: 'var(--shadow-float)'
              }}
              onMouseDown={(e) => e.stopPropagation()}
            >
              <button
                onClick={() => void handleCopyImage()}
                className="w-full px-2.5 py-1.5 rounded-[6px] flex items-center gap-2 hover:bg-[var(--hover)]"
              >
                <Copy size={13} />
                <span>复制图片</span>
              </button>
              <button
                onClick={() => {
                  setCtxMenu(null)
                  callbacks?.onOpenImage(dataUrl, alt)
                }}
                className="w-full px-2.5 py-1.5 rounded-[6px] flex items-center gap-2 hover:bg-[var(--hover)]"
              >
                <Maximize2 size={13} />
                <span>查看大图</span>
              </button>
            </div>
          )}
        </div>
      ) : error ? (
        <div
          className="px-3.5 py-2.5 rounded-[9px] border text-[12px] font-mono break-all"
          style={{ background: 'var(--subtle)', borderColor: 'var(--border)', color: 'var(--text-3)' }}
        >
          图片无法加载：{error}
        </div>
      ) : (
        <div
          className="h-[92px] rounded-[10px] border flex items-center justify-center gap-2 text-[12px]"
          style={{ background: 'var(--subtle)', borderColor: 'var(--border)', color: 'var(--text-3)' }}
        >
          <AccentSpinner size={12} />
          <span>正在加载图片…</span>
        </div>
      )}
      {alt && (
        <figcaption className="mt-1.5 text-[11.5px]" style={{ color: 'var(--text-3)' }}>
          {alt}
        </figcaption>
      )}
    </figure>
  )
}

export interface MarkdownCallbacks {
  host: string
  projectRoot: string
  onOpenFile: (path: string, line?: number, endLine?: number, comments?: CodeComment[], idx?: number) => void
  onOpenImage: (src: string, alt: string) => void
}

function extractPlainText(node: React.ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(extractPlainText).join('')
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return extractPlainText(node.props.children)
  }
  return ''
}

function looksLikeNumericCell(text: string): boolean {
  const cleaned = text
    .replace(/\*\*/g, '')
    .replace(/tok\/s|GiB|MiB|KiB|GB|MB|KB|ms|μs|us|ns/gi, '')
    .replace(/[≈~,%¥$€×xX秒分行个次条步轮\s]/g, '')
    .trim()
  if (!cleaned) return false
  return /^[+-]?\d+(\.\d+)?([/→-][+-]?\d+(\.\d+)?)?$/.test(cleaned)
}

function gradeBadgeColor(raw: string): string | null {
  const t = raw.replace(/\*\*/g, '').trim().toUpperCase()
  if (['P0', 'BLOCKING', 'FAIL', '失败', 'ERROR', 'CRITICAL'].includes(t)) return 'var(--error)'
  if (['P1', 'HIGH', 'WARN', '警告'].includes(t)) return 'var(--warn)'
  if (['PASS', 'OK', '通过', '完成'].includes(t)) return 'var(--ok)'
  return null
}

function deltaTextColor(raw: string): string | null {
  const t = raw.replace(/\*\*/g, '').trim()
  if (/^\+\d/.test(t)) return 'var(--ok)'
  if (/^-\d/.test(t)) return 'var(--error)'
  return null
}

const CodeCommentsCard: React.FC<{
  comments: CodeComment[]
  onOpen: (comments: CodeComment[], idx: number) => void
}> = ({ comments, onOpen }) => {
  const sevStyle = (p?: number | null): { label: string; color: string; bg: string } | null => {
    if (p === 0) return { label: 'P0', color: 'var(--error)', bg: 'var(--error-soft)' }
    if (p === 1) return { label: 'P1', color: 'var(--warn)', bg: 'rgba(233,163,76,0.16)' }
    if (p === 2) return { label: 'P2', color: 'var(--accent)', bg: 'var(--accent-soft)' }
    if (p === 3) return { label: 'P3', color: 'var(--text-2)', bg: 'var(--subtle)' }
    return null
  }
  return (
    <div
      className="my-3 rounded-[11px] border overflow-hidden divide-y"
      style={{ background: 'var(--raised)', borderColor: 'var(--border)' }}
    >
      <div className="px-3.5 py-2 flex items-center gap-2 text-[12px] font-semibold" style={{ color: 'var(--text-2)', background: 'var(--subtle)' }}>
        <FileCode2 size={13} style={{ color: 'var(--accent)' }} />
        <span>代码审查意见（{comments.length} 条）</span>
      </div>
      {comments.map((c, idx) => {
        const sev = sevStyle(c.priority)
        const base = c.file.split('/').pop() || c.file
        const loc = c.end > c.start ? `${base}:${c.start}–${c.end}` : `${base}:${c.start}`
        return (
          <div key={idx} className="px-3.5 py-3 space-y-1.5" style={{ borderColor: 'var(--border)' }}>
            <div className="flex items-start gap-2">
              {sev && (
                <span
                  className="px-1.5 py-0.5 rounded-[4px] text-[10.5px] font-semibold shrink-0 mt-0.5"
                  style={{ color: sev.color, background: sev.bg }}
                >
                  {sev.label}
                </span>
              )}
              <button
                onClick={() => onOpen(comments, idx)}
                className="text-left text-[13.5px] font-semibold hover:underline flex-1"
                style={{ color: 'var(--text-1)' }}
              >
                {c.title.replace(/^\[P\d\]\s*/i, '')}
              </button>
              <button
                onClick={() => onOpen(comments, idx)}
                className="inline-flex items-center gap-1 px-2 h-[22px] rounded-[5px] text-[11px] font-mono shrink-0"
                style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
              >
                <FileCode2 size={11} />
                <span>{loc}</span>
              </button>
            </div>
            {c.body && (
              <div className="text-[12.5px] leading-relaxed whitespace-pre-wrap" style={{ color: 'var(--text-2)' }}>
                {c.body}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

const VisualizeCard: React.FC<{
  viz: VisualizeDirective
  host: string
  onOpenSource: (path: string) => void
}> = ({ viz, host, onOpenSource }) => {
  const [html, setHtml] = useState<string | null>(null)
  const [collapsed, setCollapsed] = useState(false)

  useEffect(() => {
    let alive = true
    if (host === 'local') {
      void window.onecode.readLocalFile(viz.path).then((content) => {
        if (alive) setHtml(content)
      })
    }
    return () => {
      alive = false
    }
  }, [viz.path, host])

  const wrappedDoc = useMemo(() => {
    if (!html) return ''
    if (/<html[\s>]/i.test(html)) return html
    return `<!doctype html><html style="color-scheme:light dark"><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><style>html,body{margin:0;padding:12px;background:Canvas;color:CanvasText;font-family:-apple-system,BlinkMacSystemFont,sans-serif}</style></head><body>${html}</body></html>`
  }, [html])

  return (
    <div
      className="my-3 rounded-[12px] border overflow-hidden"
      style={{
        background: 'var(--raised)',
        borderColor: 'var(--border)',
        marginLeft: viz.mode === 'wide' && !collapsed && html ? 'calc(-1 * min(160px, 12vw))' : undefined,
        marginRight: viz.mode === 'wide' && !collapsed && html ? 'calc(-1 * min(160px, 12vw))' : undefined
      }}
    >
      <div className="px-3.5 py-2 flex items-center gap-2 border-b" style={{ borderColor: 'var(--border)' }}>
        <Sparkles size={13} style={{ color: 'var(--accent)' }} />
        <span className="text-[13px] font-semibold truncate flex-1">{viz.title}</span>
        {host === 'local' && (
          <button
            onClick={() => void window.onecode.openFinder(viz.path)}
            className="px-2 h-[22px] rounded-[5px] text-[11px] inline-flex items-center gap-1"
            style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
          >
            <span>访达定位</span>
            <ExternalLink size={10} />
          </button>
        )}
        <button
          onClick={() => onOpenSource(viz.path)}
          className="px-2 h-[22px] rounded-[5px] text-[11.5px] hover:bg-[var(--hover)]"
          style={{ color: 'var(--text-2)' }}
        >
          源码
        </button>
        {html && (
          <button
            onClick={() => setCollapsed((v) => !v)}
            className="w-6 h-6 rounded flex items-center justify-center hover:bg-[var(--hover)]"
            style={{ color: 'var(--text-3)' }}
          >
            <ChevronUp size={13} className="transition-transform" style={{ transform: collapsed ? 'rotate(180deg)' : undefined }} />
          </button>
        )}
      </div>
      {!collapsed && html ? (
        <iframe
          sandbox="allow-scripts"
          srcDoc={wrappedDoc}
          className="w-full h-[460px] border-0 block"
          title={viz.title}
        />
      ) : (
        <div className="px-3.5 py-2 text-[11.5px] font-mono truncate" style={{ color: 'var(--text-3)' }}>
          {viz.path}
        </div>
      )}
    </div>
  )
}

const StickyTable: React.FC<{ children?: React.ReactNode; isStreaming?: boolean }> = React.memo(({ children, isStreaming = false }) => {
  const [wide, setWide] = useState(false)
  const [overflows, setOverflows] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)
  const tableRef = useRef<HTMLTableElement>(null)

  useLayoutEffect(() => {
    if (isStreaming) return
    const table = tableRef.current
    const scroller = scrollRef.current
    if (!table || !scroller) return

    // Align entire columns uniformly (header + every body cell, including bold/code cells)
    const headCells = Array.from(table.querySelectorAll('thead tr:first-child th')) as HTMLElement[]
    const bodyRows = Array.from(table.querySelectorAll('tbody tr')) as HTMLTableRowElement[]
    const colCount = Math.max(headCells.length, ...bodyRows.map((r) => r.cells.length))

    for (let c = 1; c < colCount; c++) {
      let total = 0
      let numeric = 0
      for (const row of bodyRows) {
        const cell = row.cells[c]
        if (!cell) continue
        const txt = (cell.textContent || '').trim()
        if (!txt || txt === '-' || txt === '—' || txt === 'N/A') continue
        total++
        if (looksLikeNumericCell(txt)) numeric++
      }
      const alignRight = total > 0 && numeric / total >= 0.6
      const th = headCells[c]
      if (th && !th.dataset.explicitAlign) {
        th.style.textAlign = alignRight ? 'right' : 'left'
      }
      for (const row of bodyRows) {
        const td = row.cells[c] as HTMLElement | undefined
        if (!td || td.dataset.explicitAlign) continue
        td.style.textAlign = alignRight ? 'right' : 'left'
        if (alignRight) {
          td.style.fontVariantNumeric = 'tabular-nums'
          td.style.whiteSpace = 'nowrap'
        } else {
          td.style.fontVariantNumeric = ''
          td.style.whiteSpace = ''
        }
      }
    }

    const checkOverflow = (): void => {
      setOverflows(scroller.scrollWidth > scroller.clientWidth + 6)
    }
    checkOverflow()
    const ro = new ResizeObserver(checkOverflow)
    ro.observe(scroller)
    return () => ro.disconnect()
  }, [children, wide, isStreaming])

  return (
    <div
      className="my-3.5 relative rounded-[10px] border overflow-hidden transition-[margin] duration-150"
      style={{
        borderColor: 'var(--border)',
        background: 'var(--canvas)',
        marginLeft: wide ? 'calc(-1 * min(200px, 16vw))' : undefined,
        marginRight: wide ? 'calc(-1 * min(200px, 16vw))' : undefined
      }}
    >
      {(overflows || wide) && (
        <button
          onClick={() => setWide((v) => !v)}
          title={wide ? '恢复正文列宽' : '展开至宽屏'}
          className="absolute right-1.5 top-1.5 z-20 w-6 h-6 rounded-[5px] border flex items-center justify-center opacity-75 hover:opacity-100"
          style={{ background: 'var(--raised)', borderColor: 'var(--border)', color: 'var(--text-2)' }}
        >
          {wide ? <Minimize2 size={11} /> : <Maximize2 size={11} />}
        </button>
      )}
      <div ref={scrollRef} className="overflow-x-auto">
        <table ref={tableRef} className="w-full border-collapse text-[12.5px] leading-[1.55] onecode-table">
          {children}
        </table>
      </div>
    </div>
  )
})

/** Converts inline `<br>` / `<br/>` HTML nodes into MDAST `break` nodes AFTER GFM parses table rows cleanly. */
function remarkBrTag() {
  return (tree: unknown) => {
    const walk = (node: Record<string, unknown>): void => {
      const children = node.children
      if (!Array.isArray(children)) return
      for (let i = 0; i < children.length; i++) {
        const child = children[i] as Record<string, unknown>
        if (child.type === 'html' && typeof child.value === 'string' && /^<br\s*\/?>$/i.test(child.value.trim())) {
          children[i] = { type: 'break' }
        } else {
          walk(child)
        }
      }
    }
    walk(tree as Record<string, unknown>)
  }
}

export const MarkdownView: React.FC<{
  text: string
  callbacks?: MarkdownCallbacks
  className?: string
  isStreaming?: boolean
}> = React.memo(({ text, callbacks, className = '', isStreaming = false }) => {
  const containerRef = useRef<HTMLDivElement>(null)
  const segments = useMemo(
    () =>
      splitRichSegments(text).map((seg) =>
        seg.kind === 'markdown' ? { ...seg, safeMd: escapeSnakeCase(seg.text) } : seg
      ),
    [text]
  )
  const headingSlugCounts = new Map<string, number>()

  const getHeadingDataAttrs = (children: React.ReactNode): { 'data-heading-slug'?: string; 'data-heading-base-slug'?: string } => {
    const baseSlug = slugifyHeading(extractPlainText(children))
    if (!baseSlug) return {}
    const count = headingSlugCounts.get(baseSlug) || 0
    headingSlugCounts.set(baseSlug, count + 1)
    const uniqueSlug = count > 0 ? `${baseSlug}-${count}` : baseSlug
    return {
      'data-heading-slug': uniqueSlug,
      'data-heading-base-slug': baseSlug
    }
  }

  const scrollToHeadingAnchor = (rawAnchor: string, normalizedAnchor: string): void => {
    const root = containerRef.current
    if (!root) return
    const headings = Array.from(root.querySelectorAll<HTMLElement>('[data-heading-slug]'))
    if (!headings.length) return
    const rawLower = rawAnchor.trim().toLowerCase()
    const match =
      headings.find((el) => el.dataset.headingSlug === rawLower) ||
      (normalizedAnchor ? headings.find((el) => el.dataset.headingSlug === normalizedAnchor) : undefined) ||
      (normalizedAnchor ? headings.find((el) => el.dataset.headingBaseSlug === normalizedAnchor) : undefined) ||
      (normalizedAnchor ? headings.find((el) => slugifyHeading(el.textContent || '') === normalizedAnchor) : undefined)
    if (match) {
      match.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
  }

  return (
    <div ref={containerRef} className={`onecode-md space-y-2.5 break-words ${className}`}>
      {segments.map((seg, idx) => {
        if (seg.kind === 'codeComments') {
          return (
            <CodeCommentsCard
              key={idx}
              comments={seg.comments}
              onOpen={(comments, i) => {
                const c = comments[i]
                callbacks?.onOpenFile(c.file, c.start, c.end, comments, i)
              }}
            />
          )
        }
        if (seg.kind === 'visualize') {
          return (
            <VisualizeCard
              key={idx}
              viz={seg.viz}
              host={callbacks?.host || 'local'}
              onOpenSource={(p) => callbacks?.onOpenFile(p)}
            />
          )
        }
        return (
          <ReactMarkdown
            key={idx}
            urlTransform={(u) => u}
            remarkPlugins={[remarkGfm, remarkMath, remarkBrTag]}
            rehypePlugins={[[rehypeKatex, { strict: false, throwOnError: false }]]}
            components={{
              h1: ({ children }) => (
                <h1 {...getHeadingDataAttrs(children)} className="text-[1.42em] font-semibold mt-5 mb-2 leading-snug scroll-mt-3">
                  {children}
                </h1>
              ),
              h2: ({ children }) => (
                <h2 {...getHeadingDataAttrs(children)} className="text-[1.26em] font-semibold mt-4 mb-1.5 leading-snug scroll-mt-3">
                  {children}
                </h2>
              ),
              h3: ({ children }) => (
                <h3 {...getHeadingDataAttrs(children)} className="text-[1.15em] font-semibold mt-3.5 mb-1 leading-snug scroll-mt-3">
                  {children}
                </h3>
              ),
              h4: ({ children }) => (
                <h4 {...getHeadingDataAttrs(children)} className="text-[1.06em] font-semibold mt-3 mb-1 leading-snug scroll-mt-3">
                  {children}
                </h4>
              ),
              h5: ({ children }) => (
                <h5 {...getHeadingDataAttrs(children)} className="text-[1.0em] font-semibold mt-2.5 mb-1 leading-snug scroll-mt-3">
                  {children}
                </h5>
              ),
              h6: ({ children }) => (
                <h6 {...getHeadingDataAttrs(children)} className="text-[0.95em] font-semibold mt-2 mb-1 leading-snug scroll-mt-3" style={{ color: 'var(--text-2)' }}>
                  {children}
                </h6>
              ),
              p: ({ children }) => <p className="leading-[1.72] my-2">{children}</p>,
              ul: ({ children }) => <ul className="list-disc pl-5 my-2 space-y-1.5 leading-[1.7]">{children}</ul>,
              ol: ({ children }) => <ol className="list-decimal pl-5 my-2 space-y-1.5 leading-[1.7]">{children}</ol>,
              li: ({ children }) => <li className="pl-0.5">{children}</li>,
              hr: () => <hr className="my-4 border-0 border-t" style={{ borderColor: 'var(--border)' }} />,
              blockquote: ({ children }) => (
                <blockquote
                  className="my-2.5 pl-3.5 border-l-[3px]"
                  style={{ borderColor: 'var(--border-strong)', color: 'var(--text-2)' }}
                >
                  {children}
                </blockquote>
              ),
              a: ({ href, children }) => {
                const rawHref = href || ''
                const parsed = classifyMarkdownHref(rawHref)
                if (parsed?.kind === 'anchor') {
                  return (
                    <a
                      href={rawHref}
                      onClick={(e) => {
                        e.preventDefault()
                        scrollToHeadingAnchor(parsed.anchor, parsed.normalizedAnchor)
                      }}
                      className="underline decoration-1 underline-offset-2 hover:opacity-80 cursor-pointer"
                      style={{ color: 'var(--accent)' }}
                    >
                      {children}
                    </a>
                  )
                }
                if (parsed?.kind === 'file' && callbacks) {
                  return (
                    <button
                      type="button"
                      onClick={() => callbacks.onOpenFile(parsed.path, parsed.line, parsed.endLine)}
                      className="inline-flex items-center gap-1 px-1.5 py-[1px] mx-[1px] rounded-[5px] text-[0.92em] align-baseline hover:brightness-110 transition cursor-pointer"
                      style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                    >
                      <FileCode2 size={11.5} className="shrink-0" />
                      <span>{children}</span>
                    </button>
                  )
                }
                if (parsed?.kind === 'external') {
                  return (
                    <a
                      href={parsed.url}
                      onClick={(e) => {
                        e.preventDefault()
                        void window.onecode.openExternal(parsed.url)
                      }}
                      className="underline decoration-1 underline-offset-2 hover:opacity-80"
                      style={{ color: 'var(--accent)' }}
                    >
                      {children}
                    </a>
                  )
                }
                return (
                  <span className="underline decoration-1 underline-offset-2 opacity-75" style={{ color: 'var(--accent)' }}>
                    {children}
                  </span>
                )
              },
              img: ({ src, alt }) => (
                <MarkdownImage rawSrc={src || ''} alt={alt || ''} callbacks={callbacks} />
              ),
              pre: ({ children }) => <>{children}</>,
              code: ({ className: codeClass, children }) => {
                const match = /language-([^\s]+)/.exec(codeClass || '')
                const raw = String(children).replace(/\n$/, '')
                const isBlock = Boolean(match) || raw.includes('\n')
                if (isBlock) {
                  const lang = match?.[1] || ''
                  if (lang.toLowerCase() === 'mermaid') {
                    return <MermaidBlock code={raw} isStreaming={isStreaming} />
                  }
                  return <CodeBlock language={lang} code={raw} isStreaming={isStreaming} />
                }
                // Clickable inline URL inside code
                if (/^https?:\/\/\S+$/.test(raw)) {
                  return (
                    <a
                      href={raw}
                      onClick={(e) => {
                        e.preventDefault()
                        void window.onecode.openExternal(raw)
                      }}
                      className="px-1.5 py-[1px] rounded-[5px] font-mono text-[0.9em] underline"
                      style={{ background: 'var(--code-bg)', color: 'var(--accent)' }}
                    >
                      {raw}
                    </a>
                  )
                }
                return (
                  <code
                    className="px-1.5 py-[1.5px] rounded-[5px] font-mono text-[0.9em]"
                    style={{ background: 'var(--code-bg)', color: 'var(--text-1)' }}
                  >
                    {children}
                  </code>
                )
              },
              table: ({ children }) => <StickyTable isStreaming={isStreaming}>{children}</StickyTable>,
              thead: ({ children }) => (
                <thead style={{ background: 'var(--subtle)', color: 'var(--text-2)' }}>{children}</thead>
              ),
              tr: ({ children }) => (
                <tr className="border-b last:border-b-0 even:bg-[var(--hover)]/40" style={{ borderColor: 'var(--border)' }}>
                  {children}
                </tr>
              ),
              th: ({ style, children }) => (
                <th
                  data-explicit-align={style?.textAlign ? '1' : undefined}
                  className="px-3.5 py-2 text-left font-medium whitespace-nowrap first:sticky first:left-0 first:z-10 first:bg-[var(--subtle)] first:border-r"
                  style={{ ...style, borderColor: 'var(--border)' }}
                >
                  {children}
                </th>
              ),
              td: ({ style, children }) => {
                const plain = extractPlainText(children).trim()
                const badge = plain ? gradeBadgeColor(plain) : null
                const delta = plain && !badge ? deltaTextColor(plain) : null
                return (
                  <td
                    data-explicit-align={style?.textAlign ? '1' : undefined}
                    className="px-3.5 py-2 align-top first:sticky first:left-0 first:z-10 first:font-medium first:bg-[var(--canvas)] first:border-r"
                    style={{ ...style, borderColor: 'var(--border)' }}
                  >
                    {badge ? (
                      <span
                        className="inline-block px-1.5 py-0.5 rounded-[4px] text-[11px] font-medium"
                        style={{ color: badge, background: `color-mix(in srgb, ${badge} 15%, transparent)` }}
                      >
                        {children}
                      </span>
                    ) : delta ? (
                      <span className="font-medium tabular-nums" style={{ color: delta }}>
                        {children}
                      </span>
                    ) : (
                      children
                    )}
                  </td>
                )
              }
            }}
          >
            {seg.safeMd}
          </ReactMarkdown>
        )
      })}
    </div>
  )
})
