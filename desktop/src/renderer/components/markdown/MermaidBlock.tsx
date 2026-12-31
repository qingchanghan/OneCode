import React, { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, Code2, Copy, Eye, Image as ImageIcon, Maximize2, Minus, Plus, X } from 'lucide-react'
import { isMobileShell } from '../../mobile-bridge'
import { useWorkspaceStore } from '../../stores/workspace'
import { AccentSpinner } from '../AgentMark'
import { CodeBlock } from './CodeBlock'

function parseSvgSize(svgMarkup: string | null): { w: number; h: number } {
  if (!svgMarkup) return { w: 640, h: 480 }
  const vb = svgMarkup.match(/viewBox="([^"]+)"/)
  if (vb) {
    const nums = vb[1].trim().split(/[\s,]+/).map(Number)
    if (nums.length === 4 && nums[2] > 0 && nums[3] > 0) {
      return { w: nums[2], h: nums[3] }
    }
  }
  const mw = svgMarkup.match(/max-width:\s*([0-9.]+)px/)
  const w = mw ? Number(mw[1]) : 640
  return { w: Number.isFinite(w) && w > 0 ? w : 640, h: 480 }
}

type MermaidAPI = typeof import('mermaid').default

let mermaidLoader: Promise<MermaidAPI> | null = null
function getMermaid(): Promise<MermaidAPI> {
  if (!mermaidLoader) {
    mermaidLoader = import('mermaid').then((m) => m.default)
  }
  return mermaidLoader
}

let renderQueue: Promise<unknown> = Promise.resolve()
let renderSeq = 0
const svgCache = new Map<string, string>()

function mermaidThemeConfig(dark: boolean, htmlLabels: boolean) {
  return {
    startOnLoad: false,
    securityLevel: 'loose' as const,
    suppressErrorRendering: true,
    theme: 'base' as const,
    fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Helvetica Neue", sans-serif',
    flowchart: {
      htmlLabels,
      curve: 'basis' as const,
      padding: 14,
      nodeSpacing: 36,
      rankSpacing: 44,
      useMaxWidth: true
    },
    sequence: {
      useMaxWidth: true,
      actorFontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif',
      messageFontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif'
    },
    themeVariables: dark
      ? {
          darkMode: true,
          background: '#14151A',
          primaryColor: '#1E2130',
          primaryTextColor: '#E8EAEE',
          primaryBorderColor: '#4B5588',
          secondaryColor: '#1A1C24',
          secondaryTextColor: '#D6DAE2',
          secondaryBorderColor: '#363A4A',
          tertiaryColor: '#181A22',
          tertiaryTextColor: '#C5CAD5',
          tertiaryBorderColor: '#2E3240',
          lineColor: '#7E87A8',
          textColor: '#E8EAEE',
          mainBkg: '#1E2130',
          nodeBorder: '#4B5588',
          clusterBkg: '#181A23',
          clusterBorder: '#353A4E',
          edgeLabelBackground: '#181A22',
          actorBkg: '#1E2130',
          actorBorder: '#4B5588',
          actorTextColor: '#E8EAEE',
          signalColor: '#9AA3C2',
          signalTextColor: '#E8EAEE',
          labelBoxBkgColor: '#1A1C24',
          labelBoxBorderColor: '#353A4E',
          labelTextColor: '#E8EAEE',
          fontSize: '13px'
        }
      : {
          darkMode: false,
          background: '#FFFFFF',
          primaryColor: '#F3F5FC',
          primaryTextColor: '#17191F',
          primaryBorderColor: '#8A96D6',
          secondaryColor: '#F6F7FA',
          secondaryTextColor: '#232630',
          secondaryBorderColor: '#D2D7E4',
          tertiaryColor: '#FAFBFC',
          tertiaryTextColor: '#2B2F3A',
          tertiaryBorderColor: '#DCE0EB',
          lineColor: '#6E7794',
          textColor: '#17191F',
          mainBkg: '#F3F5FC',
          nodeBorder: '#8A96D6',
          clusterBkg: '#F8F9FC',
          clusterBorder: '#D0D6E6',
          edgeLabelBackground: '#FFFFFF',
          actorBkg: '#F3F5FC',
          actorBorder: '#8A96D6',
          actorTextColor: '#17191F',
          signalColor: '#5B6482',
          signalTextColor: '#17191F',
          labelBoxBkgColor: '#F6F7FA',
          labelBoxBorderColor: '#D0D6E6',
          labelTextColor: '#17191F',
          fontSize: '13px'
        }
  }
}

function renderMermaidSerialized(code: string, dark: boolean, htmlLabels = true): Promise<string> {
  const cacheKey = `${dark ? 'd' : 'l'}:${htmlLabels ? 'h' : 's'}\0${code}`
  const hit = svgCache.get(cacheKey)
  if (hit) return Promise.resolve(hit)

  const task = renderQueue.then(async () => {
    const again = svgCache.get(cacheKey)
    if (again) return again
    const mermaid = await getMermaid()
    mermaid.initialize(mermaidThemeConfig(dark, htmlLabels))
    const id = `onecode-mmd-${++renderSeq}`
    try {
      const { svg } = await mermaid.render(id, code)
      if (svgCache.size > 120) {
        const first = svgCache.keys().next().value
        if (first) svgCache.delete(first)
      }
      svgCache.set(cacheKey, svg)
      return svg
    } finally {
      // Remove any stray hidden render container mermaid may leave on failure
      document.getElementById(`d${id}`)?.remove()
    }
  })

  renderQueue = task.catch(() => {})
  return task
}

async function svgToPngDataUrl(svgMarkup: string, bg: string): Promise<string | null> {
  const parser = new DOMParser()
  const doc = parser.parseFromString(svgMarkup, 'image/svg+xml')
  const svgEl = doc.querySelector('svg')
  if (!svgEl) return null

  const vb = svgEl.getAttribute('viewBox')?.split(/[\s,]+/).map(Number)
  let width = Number(svgEl.getAttribute('width')?.replace(/px$/, '')) || (vb && vb.length === 4 ? vb[2] : 900)
  let height = Number(svgEl.getAttribute('height')?.replace(/px$/, '')) || (vb && vb.length === 4 ? vb[3] : 500)
  if (!Number.isFinite(width) || width <= 0) width = 900
  if (!Number.isFinite(height) || height <= 0) height = 500

  svgEl.setAttribute('width', String(width))
  svgEl.setAttribute('height', String(height))
  svgEl.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
  const serialized = new XMLSerializer().serializeToString(svgEl)
  const blobUrl = URL.createObjectURL(new Blob([serialized], { type: 'image/svg+xml;charset=utf-8' }))

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      el.onload = () => resolve(el)
      el.onerror = () => reject(new Error('SVG rasterize failed'))
      el.src = blobUrl
    })
    const scale = 2
    const pad = 24
    const canvas = document.createElement('canvas')
    canvas.width = Math.round((width + pad * 2) * scale)
    canvas.height = Math.round((height + pad * 2) * scale)
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    ctx.scale(scale, scale)
    ctx.fillStyle = bg
    ctx.fillRect(0, 0, width + pad * 2, height + pad * 2)
    ctx.drawImage(img, pad, pad, width, height)
    return canvas.toDataURL('image/png')
  } finally {
    URL.revokeObjectURL(blobUrl)
  }
}

export const MermaidBlock: React.FC<{ code: string; isStreaming?: boolean }> = React.memo(({ code, isStreaming = false }) => {
  const dark = useWorkspaceStore((s) => s.dark)
  const [svg, setSvg] = useState<string | null>(() => svgCache.get(`${dark ? 'd' : 'l'}:h\0${code}`) || null)
  const [error, setError] = useState('')
  const [showSource, setShowSource] = useState(false)
  const [lightboxOpen, setLightboxOpen] = useState(false)
  const [zoom, setZoom] = useState(1)
  const [copiedCode, setCopiedCode] = useState(false)
  const [copiedImg, setCopiedImg] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)
  const mobile = isMobileShell()

  const naturalSize = useMemo(() => parseSvgSize(svg), [svg])
  // Strip Mermaid's inline `style="max-width: ...px"` for Lightbox so explicit width/height scaling always takes effect
  const lightboxSvg = useMemo(
    () => (svg ? svg.replace(/(<svg\b[^>]*?)\sstyle="[^"]*"/i, '$1') : null),
    [svg]
  )

  const computeAutoFitZoom = (): number => {
    const availW = Math.max(320, window.innerWidth - (mobile ? 48 : 160))
    const availH = Math.max(320, window.innerHeight - (mobile ? 140 : 180))
    const fit = Math.min(availW / naturalSize.w, availH / naturalSize.h)
    return Number(Math.max(0.45, Math.min(2.4, fit)).toFixed(2))
  }

  const openLightbox = (): void => {
    if (!svg) return
    setZoom(computeAutoFitZoom())
    setLightboxOpen(true)
  }

  useEffect(() => {
    if (!lightboxOpen) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setLightboxOpen(false)
      else if ((e.metaKey || e.ctrlKey) && (e.key === '=' || e.key === '+')) {
        e.preventDefault()
        setZoom((z) => Math.min(4, Number((z + 0.25).toFixed(2))))
      } else if ((e.metaKey || e.ctrlKey) && e.key === '-') {
        e.preventDefault()
        setZoom((z) => Math.max(0.35, Number((z - 0.2).toFixed(2))))
      } else if ((e.metaKey || e.ctrlKey) && e.key === '0') {
        e.preventDefault()
        setZoom(computeAutoFitZoom())
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [lightboxOpen, naturalSize])

  useEffect(() => {
    return window.onecode.onTourCommand(({ cmd, arg }) => {
      if (cmd === 'mermaidZoom' && svg) {
        const parsed = arg ? Number(arg) : NaN
        setZoom(Number.isFinite(parsed) && parsed > 0 ? parsed : computeAutoFitZoom())
        setLightboxOpen(true)
      }
    })
  }, [svg, naturalSize])

  useEffect(() => {
    if (isStreaming) return
    let alive = true
    const trimmed = code.trim()
    if (!trimmed) return
    const cached = svgCache.get(`${dark ? 'd' : 'l'}:h\0${trimmed}`)
    if (cached) {
      setSvg(cached)
      setError('')
      return
    }
    // Slight debounce so mid-stream incomplete Mermaid blocks don't flash errors on every token
    const timer = setTimeout(() => {
      void renderMermaidSerialized(trimmed, dark, true)
        .then((rendered) => {
          if (!alive) return
          setSvg(rendered)
          setError('')
        })
        .catch((err) => {
          if (!alive) return
          setError(err instanceof Error ? err.message : String(err))
        })
    }, 120)
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [code, dark, isStreaming])

  const copySource = (): void => {
    void window.onecode.copyText(code)
    setCopiedCode(true)
    setTimeout(() => setCopiedCode(false), 1400)
  }

  const copyAsImage = async (): Promise<void> => {
    try {
      // Render with htmlLabels=false so SVG has zero <foreignObject> and never taints Canvas 2D
      const cleanSvg = await renderMermaidSerialized(code.trim(), dark, false)
      const png = await svgToPngDataUrl(cleanSvg, dark ? '#14151A' : '#FFFFFF')
      if (png && (await window.onecode.copyImage(png))) {
        setCopiedImg(true)
        setTimeout(() => setCopiedImg(false), 1500)
      }
    } catch {
      // Fallback: copy Mermaid source text
      copySource()
    }
  }

  if (isStreaming || showSource || (error && !svg)) {
    return (
      <div className="my-3">
        <div
          className="rounded-[10px] border overflow-hidden"
          style={{ borderColor: 'var(--border)', background: 'var(--code-bg)' }}
        >
          <div
            className="h-[34px] px-3 flex items-center gap-2 border-b text-[11.5px]"
            style={{ borderColor: 'var(--border)', background: 'var(--subtle)', color: 'var(--text-3)' }}
          >
            <span className="font-mono font-medium" style={{ color: 'var(--text-2)' }}>
              mermaid
            </span>
            {isStreaming ? (
              <span className="truncate text-[11px]" style={{ color: 'var(--text-3)' }}>
                （输出中，完成后自动渲染图表…）
              </span>
            ) : error && !svg ? (
              <span className="truncate text-[11px]" style={{ color: 'var(--text-3)' }}>
                （暂无法解析，已显示源码）
              </span>
            ) : null}
            <div className="flex-1" />
            {svg && !isStreaming && (
              <button
                onClick={() => setShowSource(false)}
                className="px-2 h-6 rounded-[5px] inline-flex items-center gap-1 hover:bg-[var(--hover)]"
                style={{ color: 'var(--accent)' }}
              >
                <Eye size={11.5} />
                <span>查看图表</span>
              </button>
            )}
            <button
              onClick={copySource}
              className="px-2 h-6 rounded-[5px] inline-flex items-center gap-1 hover:bg-[var(--hover)]"
            >
              {copiedCode ? <Check size={11.5} style={{ color: 'var(--ok)' }} /> : <Copy size={11.5} />}
              <span>{copiedCode ? '已复制' : '复制'}</span>
            </button>
          </div>
          <div className="[&>div]:my-0 [&>div]:border-0 [&>div]:rounded-none">
            <CodeBlock code={code} language="mermaid" isStreaming={isStreaming} />
          </div>
        </div>
      </div>
    )
  }

  return (
    <>
      <div
        className="my-3 rounded-[10px] border overflow-hidden"
        style={{ borderColor: 'var(--border)', background: 'var(--raised)' }}
      >
        {/* Header bar */}
        <div
          className="h-[34px] px-3 flex items-center gap-1.5 border-b text-[11.5px]"
          style={{ borderColor: 'var(--border)', background: 'var(--subtle)', color: 'var(--text-3)' }}
        >
          <span className="font-mono font-medium" style={{ color: 'var(--text-2)' }}>
            mermaid
          </span>
          <div className="flex-1" />
          <button
            onClick={() => setShowSource(true)}
            className="px-2 h-6 rounded-[5px] inline-flex items-center gap-1 hover:bg-[var(--hover)]"
            title="切换查看 Mermaid 源码"
          >
            <Code2 size={11.5} />
            <span>源码</span>
          </button>
          <button
            onClick={openLightbox}
            disabled={!svg}
            className="px-2 h-6 rounded-[5px] inline-flex items-center gap-1 hover:bg-[var(--hover)] disabled:opacity-40"
            title="全屏放大查看"
          >
            <Maximize2 size={11.5} />
            <span>放大</span>
          </button>
          <button
            onClick={() => void copyAsImage()}
            disabled={!svg}
            className="px-2 h-6 rounded-[5px] inline-flex items-center gap-1 hover:bg-[var(--hover)] disabled:opacity-40"
            title="将渲染后的图表复制为高清图片"
          >
            {copiedImg ? <Check size={11.5} style={{ color: 'var(--ok)' }} /> : <ImageIcon size={11.5} />}
            <span>{copiedImg ? '已复制图片' : '复制图片'}</span>
          </button>
          <button
            onClick={copySource}
            className="px-2 h-6 rounded-[5px] inline-flex items-center gap-1 hover:bg-[var(--hover)]"
            title="复制 Mermaid 代码"
          >
            {copiedCode ? <Check size={11.5} style={{ color: 'var(--ok)' }} /> : <Copy size={11.5} />}
            <span>{copiedCode ? '已复制' : '复制'}</span>
          </button>
        </div>

        {/* Rendered SVG surface */}
        <div
          ref={containerRef}
          onClick={openLightbox}
          className="p-4 overflow-x-auto flex justify-center cursor-zoom-in"
          style={{ background: dark ? '#14151A' : '#FFFFFF' }}
        >
          {svg ? (
            <div
              className="onecode-mermaid max-w-full [&>svg]:max-w-full [&>svg]:h-auto [&>svg]:block"
              dangerouslySetInnerHTML={{ __html: svg }}
            />
          ) : (
            <div className="py-6 inline-flex items-center gap-2 text-[12px]" style={{ color: 'var(--text-3)' }}>
              <AccentSpinner size={12} />
              <span>正在渲染 Mermaid 图表…</span>
            </div>
          )}
        </div>
      </div>

      {/* Interactive zoomable Lightbox rendered via Portal directly on document.body */}
      {lightboxOpen &&
        svg &&
        createPortal(
          <div
            className="fixed inset-0 z-[9999] bg-black/82 backdrop-blur-sm flex flex-col no-drag"
            onClick={() => setLightboxOpen(false)}
          >
            {/* Top toolbar clears macOS traffic lights (88px left) and iOS Safe Area; explicitly no-drag */}
            <div
              className={`h-[48px] pr-4 flex items-center gap-2 border-b border-white/10 text-white/90 text-[12.5px] shrink-0 select-none no-drag ${
                mobile ? 'pl-4' : 'pl-[88px]'
              }`}
              style={{
                paddingTop: mobile ? 'var(--sat)' : undefined,
                height: mobile ? 'calc(48px + var(--sat))' : 48,
                background: 'rgba(14, 15, 20, 0.78)'
              }}
              onClick={(e) => e.stopPropagation()}
            >
              <span className="font-mono font-medium truncate">Mermaid 图表预览</span>
              <div className="flex-1" />
              <button
                type="button"
                onClick={() => setZoom((z) => Math.max(0.35, Number((z - 0.25).toFixed(2))))}
                className="w-7 h-7 rounded-[6px] bg-white/10 hover:bg-white/25 flex items-center justify-center shrink-0 cursor-pointer no-drag"
                title="缩小（⌘-）"
              >
                <Minus size={13} />
              </button>
              <button
                type="button"
                onClick={() => setZoom(computeAutoFitZoom())}
                className="px-2.5 h-7 rounded-[6px] bg-white/10 hover:bg-white/25 tabular-nums text-[12px] shrink-0 cursor-pointer no-drag"
                title="适应窗口（⌘0）"
              >
                {Math.round(zoom * 100)}%
              </button>
              <button
                type="button"
                onClick={() => setZoom((z) => Math.min(4, Number((z + 0.25).toFixed(2))))}
                className="w-7 h-7 rounded-[6px] bg-white/10 hover:bg-white/25 flex items-center justify-center shrink-0 cursor-pointer no-drag"
                title="放大（⌘+）"
              >
                <Plus size={13} />
              </button>
              <button
                type="button"
                onClick={() => void copyAsImage()}
                className="px-3 h-7 rounded-[6px] bg-white/15 hover:bg-white/25 inline-flex items-center gap-1.5 shrink-0 whitespace-nowrap cursor-pointer no-drag"
              >
                {copiedImg ? <Check size={12} /> : <ImageIcon size={12} />}
                <span>{copiedImg ? '已复制图片' : '复制图片'}</span>
              </button>
              <button
                type="button"
                onClick={() => setLightboxOpen(false)}
                className="w-7 h-7 rounded-[6px] bg-white/15 hover:bg-white/25 flex items-center justify-center shrink-0 cursor-pointer no-drag"
                title="关闭（Esc）"
              >
                <X size={14} />
              </button>
            </div>

            {/* True-vector responsive SVG scaling (overrides Mermaid inline max-width so +/- genuinely scales crisp vector) */}
            <div
              className="flex-1 overflow-auto p-6"
              onClick={() => setLightboxOpen(false)}
              onWheel={(e) => {
                if (e.metaKey || e.ctrlKey) {
                  e.preventDefault()
                  const delta = e.deltaY < 0 ? 0.15 : -0.15
                  setZoom((z) => Math.max(0.4, Math.min(3.5, Number((z + delta).toFixed(2)))))
                }
              }}
            >
              <div className="min-w-full min-h-full flex items-center justify-center">
                <div
                  onClick={(e) => e.stopPropagation()}
                  className="rounded-[14px] p-6 border shadow-2xl shrink-0"
                  style={{
                    background: dark ? '#14151A' : '#FFFFFF',
                    borderColor: 'var(--border-strong)'
                  }}
                >
                  <div
                    className="[&>svg]:w-full [&>svg]:h-full [&>svg]:max-w-none [&>svg]:block"
                    style={{
                      width: Math.round(naturalSize.w * zoom),
                      height: Math.round(naturalSize.h * zoom)
                    }}
                    dangerouslySetInnerHTML={{ __html: lightboxSvg || svg }}
                  />
                </div>
              </div>
            </div>
          </div>,
          document.body
        )}
    </>
  )
})
