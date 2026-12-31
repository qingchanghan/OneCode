import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronRight,
  ClipboardCopy,
  Code2,
  Copy,
  CornerLeftUp,
  Download,
  ExternalLink,
  Eye,
  FileCode2,
  FileText,
  Folder,
  FolderOpen,
  GitBranch,
  Info,
  Maximize2,
  Minimize2,
  Plus,
  RefreshCw,
  WrapText,
  X
} from 'lucide-react'
import type {
  FilePreviewTarget,
  HtmlPreviewSession,
  RemoteDirEntry,
  RemoteFilePayload
} from '@shared/types'
import { formatReviewCommentsPrompt } from '@shared/diff'
import {
  getTabScrollTop,
  setTabScrollTop,
  type FileTabViewState
} from '../../lib/fileTabsLogic'
import { computeCodeVirtualWindow } from '../../lib/perfLogic'
import { isMobileShell, triggerHaptic } from '../../mobile-bridge'
import { useWorkspaceStore } from '../../stores/workspace'
import { AccentSpinner } from '../AgentMark'
import { MarkdownView, type MarkdownCallbacks } from '../markdown/MarkdownView'
import { resolvePosixPath } from '../markdown/markdownLinkLogic'
import { highlightCodeLines } from '../markdown/shiki'
import { InlineCommentBox } from './InlineCommentBox'
import {
  buildReloadablePreviewUrl,
  detectHtmlPreviewRuntime,
  getHtmlIframeSandbox,
  getInitialHtmlViewMode,
  isHtmlFilePath,
  isSafeLoopbackPreviewUrl,
  shouldShowPwaCspHint,
  type HtmlViewMode
} from './htmlPreviewLogic'
import {
  executeCopyFileContent,
  getCopyContentCapability
} from './filePreviewCopyLogic'

function formatSize(n?: number | null): string {
  if (n == null || n < 0) return ''
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

function parentPath(p: string): string {
  const clean = p.replace(/\/+$/, '')
  if (!clean || clean === '/') return '/'
  const idx = clean.lastIndexOf('/')
  return idx <= 0 ? '/' : clean.slice(0, idx)
}

interface FilePreviewPaneProps {
  target: FilePreviewTarget
  tabId?: string
  jumpSeq?: number
  savedViewState?: FileTabViewState
  onSaveViewState?: (tabId: string, patch: Partial<FileTabViewState>) => void
  onDetectDirectory?: (tabId: string, isDirectory: boolean) => void
  onOpenFileInNewTab?: (target: FilePreviewTarget) => void
  embeddedInDock?: boolean
  expanded: boolean
  onToggleExpand: () => void
  onSwitchChanges: () => void
  onNavigatePath: (nextPath: string, opts?: { isDirectory?: boolean }) => void
  onSelectComment: (idx: number) => void
  onSendCodeComment: (prompt: string) => Promise<void>
  onClose: () => void
}

const CODE_VIRTUALIZE_THRESHOLD = 400
const CODE_LINE_HEIGHT_PX = 19.2
const CODE_VIRTUAL_OVERSCAN = 40

function resolveInitialRenderMd(line: number | null | undefined, saved?: FileTabViewState): boolean {
  if (line != null) return false
  if (typeof saved?.renderMd === 'boolean') return saved.renderMd
  return true
}

function resolveInitialHtmlMode(line: number | null | undefined, saved?: FileTabViewState): HtmlViewMode {
  if (line != null) return 'source'
  if (saved?.htmlViewMode === 'preview' || saved?.htmlViewMode === 'source') return saved.htmlViewMode
  return getInitialHtmlViewMode(line)
}

export const FilePreviewPane: React.FC<FilePreviewPaneProps> = ({
  target,
  tabId,
  jumpSeq = 0,
  savedViewState,
  onSaveViewState,
  onDetectDirectory,
  onOpenFileInNewTab,
  embeddedInDock = false,
  expanded,
  onToggleExpand,
  onSwitchChanges,
  onNavigatePath,
  onSelectComment,
  onSendCodeComment,
  onClose
}) => {
  const dark = useWorkspaceStore((s) => s.dark)
  const openFilePreviewFromStore = useWorkspaceStore((s) => s.openFilePreview)
  const mobile = isMobileShell()
  const runtime = detectHtmlPreviewRuntime({
    mobile,
    hasWebkitBridge: Boolean(typeof window !== 'undefined' && window.webkit?.messageHandlers?.onecode)
  })
  const [payload, setPayload] = useState<RemoteFilePayload | null>(null)
  const [commentRange, setCommentRange] = useState<{ start: number; end: number } | null>(null)
  const [sendingComment, setSendingComment] = useState(false)
  const [sentNote, setSentNote] = useState('')
  const [tokenLines, setTokenLines] = useState<Array<Array<{ content: string; color?: string }>> | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [renderMd, setRenderMd] = useState(() => resolveInitialRenderMd(target.line, savedViewState))
  const [htmlViewMode, setHtmlViewMode] = useState<HtmlViewMode>(() =>
    resolveInitialHtmlMode(target.line, savedViewState)
  )
  const [htmlSession, setHtmlSession] = useState<HtmlPreviewSession | null>(null)
  const [htmlDoc, setHtmlDoc] = useState<string | null>(null)
  const [htmlDocPath, setHtmlDocPath] = useState<string | null>(null)
  const [htmlDocSize, setHtmlDocSize] = useState<number | null>(null)
  const [htmlLoading, setHtmlLoading] = useState(false)
  const [htmlError, setHtmlError] = useState('')
  const [htmlReloadNonce, setHtmlReloadNonce] = useState(0)
  const [htmlFetchTick, setHtmlFetchTick] = useState(0)
  const [sourceRefreshTick, setSourceRefreshTick] = useState(0)
  const [iframeLoaded, setIframeLoaded] = useState(false)
  const [pwaCspHintDismissed, setPwaCspHintDismissed] = useState(false)
  const [wrap, setWrap] = useState(() => Boolean(savedViewState?.wrap))
  const [copied, setCopied] = useState(false)
  const [copyContentState, setCopyContentState] = useState<
    | { status: 'idle' }
    | { status: 'copying' }
    | { status: 'copied'; label: string; truncated?: boolean }
    | { status: 'error'; message: string }
  >({ status: 'idle' })
  const [downloadingPath, setDownloadingPath] = useState<string | null>(null)
  const [downloadBanner, setDownloadBanner] = useState<{ ok: boolean; text: string; savePath?: string } | null>(null)
  const [editingPath, setEditingPath] = useState(false)
  const [pathDraft, setPathDraft] = useState('')
  const [pdfUrl, setPdfUrl] = useState<string | null>(null)
  const [lightbox, setLightbox] = useState<{ src: string; alt: string } | null>(null)
  const [lightboxCopied, setLightboxCopied] = useState(false)
  const codeBoxRef = useRef<HTMLDivElement>(null)
  const [codePaneWidth, setCodePaneWidth] = useState<number>(460)
  const [codePaneHeight, setCodePaneHeight] = useState<number>(600)
  const [virtualScrollTop, setVirtualScrollTop] = useState<number>(0)
  const htmlReqSeqRef = useRef(0)
  const fileReqSeqRef = useRef(0)
  const copyContentSeqRef = useRef(0)
  const copyContentTimerRef = useRef<number | null>(null)
  const copyPathTimerRef = useRef<number | null>(null)
  const virtualScrollRafRef = useRef<number | null>(null)
  const latestScrollTopRef = useRef(getTabScrollTop(tabId))
  const activeTabIdRef = useRef<string | undefined>(tabId)
  const onSaveViewStateRef = useRef(onSaveViewState)
  const onDetectDirectoryRef = useRef(onDetectDirectory)
  const savedViewStateRef = useRef(savedViewState)
  const restoredScrollKeyRef = useRef<string | null>(null)

  onSaveViewStateRef.current = onSaveViewState
  onDetectDirectoryRef.current = onDetectDirectory
  savedViewStateRef.current = savedViewState

  useEffect(() => {
    if (payload?.kind !== 'pdf' || !payload.data) {
      setPdfUrl(null)
      return
    }
    const bin = atob(payload.data)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }))
    setPdfUrl(url)
    return () => {
      URL.revokeObjectURL(url)
    }
  }, [payload?.kind, payload?.data])

  useEffect(() => {
    const el = codeBoxRef.current
    if (!el) return
    const update = (): void => {
      if (el.clientWidth > 0) setCodePaneWidth(el.clientWidth)
      if (el.clientHeight > 0) setCodePaneHeight(el.clientHeight)
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [loading, payload?.path])

  const targetIsHtml = isHtmlFilePath(target.path)
  const isDir = payload?.kind === 'dir' || payload?.kind === 'directory'
  const resolvedPath = htmlSession?.resolvedPath || htmlDocPath || payload?.path || target.path
  const displayName = resolvedPath.split('/').pop() || resolvedPath
  const isMd = /\.(md|markdown)$/i.test(resolvedPath)
  const isHtml = !isDir && (targetIsHtml || isHtmlFilePath(resolvedPath))
  const ext = resolvedPath.split('.').pop()?.toLowerCase() || ''
  const showingRenderedPreview = (isMd && renderMd) || (isHtml && htmlViewMode === 'preview')
  const displaySize = htmlDocSize ?? payload?.size
  const allCodeLines = useMemo(
    () => (payload?.kind === 'text' && !showingRenderedPreview ? (payload.text || '').split('\n') : []),
    [payload?.kind, payload?.text, showingRenderedPreview]
  )
  const shouldVirtualizeCode =
    payload?.kind === 'text' &&
    !showingRenderedPreview &&
    !wrap &&
    allCodeLines.length > CODE_VIRTUALIZE_THRESHOLD

  useEffect(() => {
    let alive = true
    if (payload?.kind !== 'text' || !payload.text || showingRenderedPreview) {
      setTokenLines(null)
      return
    }
    void highlightCodeLines(payload.text, ext, dark).then((lines) => {
      if (alive) setTokenLines(lines)
    })
    return () => {
      alive = false
    }
  }, [payload?.text, payload?.kind, ext, dark, showingRenderedPreview])

  // Flush scrollTop of previous tab to non-reactive module cache when switching tabs, and restore view state
  useEffect(() => {
    const prevTabId = activeTabIdRef.current
    if (prevTabId && prevTabId !== tabId) {
      setTabScrollTop(prevTabId, latestScrollTopRef.current)
    }
    activeTabIdRef.current = tabId
    const nextSavedTop = getTabScrollTop(tabId)
    latestScrollTopRef.current = nextSavedTop
    setVirtualScrollTop(nextSavedTop)
    restoredScrollKeyRef.current = null

    setRenderMd(resolveInitialRenderMd(target.line, savedViewStateRef.current))
    setHtmlViewMode(resolveInitialHtmlMode(target.line, savedViewStateRef.current))
    setWrap(Boolean(savedViewStateRef.current?.wrap))
    setCommentRange(null)
    setPwaCspHintDismissed(false)
    setLightbox(null)
    setLightboxCopied(false)
    copyContentSeqRef.current += 1
    if (copyContentTimerRef.current !== null) {
      window.clearTimeout(copyContentTimerRef.current)
      copyContentTimerRef.current = null
    }
    setCopyContentState({ status: 'idle' })
  }, [tabId, target.host, target.path, target.root, target.line, jumpSeq])

  useEffect(() => {
    return () => {
      if (virtualScrollRafRef.current !== null) {
        cancelAnimationFrame(virtualScrollRafRef.current)
        virtualScrollRafRef.current = null
      }
      if (activeTabIdRef.current) {
        setTabScrollTop(activeTabIdRef.current, latestScrollTopRef.current)
      }
      copyContentSeqRef.current += 1
      if (copyContentTimerRef.current !== null) {
        window.clearTimeout(copyContentTimerRef.current)
        copyContentTimerRef.current = null
      }
      if (copyPathTimerRef.current !== null) {
        window.clearTimeout(copyPathTimerRef.current)
        copyPathTimerRef.current = null
      }
    }
  }, [])

  // Load source/metadata via readFile (with request sequence guard against rapid file switching)
  useEffect(() => {
    const seq = ++fileReqSeqRef.current
    const currentTabId = tabId
    let alive = true
    setLoading(true)
    setError('')
    setPayload(null)
    void window.onecode
      .readFile({ host: target.host, path: target.path, root: target.root })
      .then((res) => {
        if (alive && fileReqSeqRef.current === seq) {
          setPayload(res)
          if (currentTabId && onDetectDirectoryRef.current) {
            onDetectDirectoryRef.current(currentTabId, res.kind === 'dir' || res.kind === 'directory')
          }
        }
      })
      .catch((err) => {
        if (alive && fileReqSeqRef.current === seq) {
          setError(err instanceof Error ? err.message : String(err))
        }
      })
      .finally(() => {
        if (alive && fileReqSeqRef.current === seq) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [tabId, target.host, target.path, target.root, sourceRefreshTick])

  // Load HTML preview independently of readFile (avoids 512 KB truncation blocking large 5~20 MB reports)
  useEffect(() => {
    const seq = ++htmlReqSeqRef.current
    let alive = true
    if (!targetIsHtml) {
      setHtmlSession(null)
      setHtmlDoc(null)
      setHtmlDocPath(null)
      setHtmlDocSize(null)
      setHtmlError('')
      setHtmlLoading(false)
      setIframeLoaded(false)
      setHtmlReloadNonce(0)
      return
    }

    setHtmlLoading(true)
    setHtmlError('')
    setHtmlSession(null)
    setHtmlDoc(null)
    setHtmlDocPath(null)
    setHtmlDocSize(null)
    setIframeLoaded(false)
    setHtmlReloadNonce(0)

    const loadHtmlPreview = async (): Promise<void> => {
      const req = { host: target.host, path: target.path, root: target.root }
      if (runtime === 'desktop' && typeof window.onecode.createHtmlPreview === 'function') {
        try {
          const session = await window.onecode.createHtmlPreview(req)
          if (!alive || htmlReqSeqRef.current !== seq) return
          if (session && isSafeLoopbackPreviewUrl(session.url)) {
            setHtmlSession(session)
            setHtmlDocPath(session.resolvedPath || null)
            setHtmlLoading(false)
            return
          }
        } catch (err) {
          if (!alive || htmlReqSeqRef.current !== seq) return
          // Fall through to readHtmlFile (srcDoc fallback) if proxy creation failed
          const proxyErr = err instanceof Error ? err.message : String(err)
          if (typeof window.onecode.readHtmlFile !== 'function') {
            setHtmlError(proxyErr)
            setHtmlLoading(false)
            return
          }
        }
      }

      if (typeof window.onecode.readHtmlFile === 'function') {
        try {
          const res = await window.onecode.readHtmlFile(req)
          if (!alive || htmlReqSeqRef.current !== seq) return
          if (res?.ok && typeof res.html === 'string') {
            setHtmlDoc(res.html)
            setHtmlDocPath(res.path || null)
            setHtmlDocSize(typeof res.size === 'number' ? res.size : null)
            setHtmlLoading(false)
            return
          }
          setHtmlError(res?.error || '无法读取 HTML 文件内容')
        } catch (err) {
          if (!alive || htmlReqSeqRef.current !== seq) return
          setHtmlError(err instanceof Error ? err.message : String(err))
        } finally {
          if (alive && htmlReqSeqRef.current === seq) setHtmlLoading(false)
        }
      } else if (alive && htmlReqSeqRef.current === seq) {
        setHtmlError('当前环境暂不支持 HTML 预览')
        setHtmlLoading(false)
      }
    }

    void loadHtmlPreview()
    return () => {
      alive = false
    }
  }, [target.host, target.path, target.root, targetIsHtml, htmlFetchTick, runtime])

  // Jump to requested line when opening with target.line or re-clicking link (jumpSeq)
  useEffect(() => {
    if (!target.line || loading || showingRenderedPreview) return
    const container = codeBoxRef.current
    if (!container) return
    if (shouldVirtualizeCode) {
      const approxTop = Math.max(0, (target.line - 1) * CODE_LINE_HEIGHT_PX - container.clientHeight / 2 + 8)
      container.scrollTop = approxTop
      latestScrollTopRef.current = approxTop
      setVirtualScrollTop(approxTop)
      if (tabId) setTabScrollTop(tabId, approxTop)
      const raf = requestAnimationFrame(() => {
        const el = codeBoxRef.current?.querySelector(`[data-line="${target.line}"]`)
        if (el) el.scrollIntoView({ block: 'center' })
      })
      return () => cancelAnimationFrame(raf)
    }
    const el = container.querySelector(`[data-line="${target.line}"]`)
    if (el) el.scrollIntoView({ block: 'center' })
    return undefined
  }, [target.line, jumpSeq, loading, showingRenderedPreview, payload?.path, shouldVirtualizeCode, tabId])

  // Restore saved scrollTop from non-reactive cache when returning to a tab without target.line
  useEffect(() => {
    if (target.line != null || loading || !payload) return
    const restoreKey = `${tabId || ''}:${target.host}:${target.path}:${target.root || ''}`
    if (restoredScrollKeyRef.current === restoreKey) return
    restoredScrollKeyRef.current = restoreKey
    const savedTop = getTabScrollTop(tabId)
    const raf = requestAnimationFrame(() => {
      if (codeBoxRef.current) {
        codeBoxRef.current.scrollTop = savedTop > 0 ? savedTop : 0
        latestScrollTopRef.current = codeBoxRef.current.scrollTop
        if (shouldVirtualizeCode) setVirtualScrollTop(codeBoxRef.current.scrollTop)
      }
    })
    return () => cancelAnimationFrame(raf)
  }, [tabId, target.host, target.path, target.root, target.line, loading, payload, shouldVirtualizeCode])

  useEffect(() => {
    if (!lightbox) return
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        setLightbox(null)
        setLightboxCopied(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [lightbox])

  const currentDir = useMemo(() => parentPath(resolvedPath), [resolvedPath])

  const markdownCallbacks = useMemo<MarkdownCallbacks>(
    () => ({
      host: target.host,
      projectRoot: currentDir,
      onOpenFile: (filePath, line, endLine, comments, activeIdx) => {
        const nextPath = resolvePosixPath(currentDir, filePath)
        const nextTarget: FilePreviewTarget = {
          host: target.host,
          path: nextPath,
          root: target.root || currentDir,
          line: line ?? null,
          endLine: endLine ?? null,
          comments,
          activeCommentIndex: activeIdx
        }
        if (onOpenFileInNewTab) {
          onOpenFileInNewTab(nextTarget)
        } else {
          openFilePreviewFromStore(nextTarget)
        }
      },
      onOpenImage: (src, alt) => {
        setLightboxCopied(false)
        setLightbox({ src, alt })
      }
    }),
    [target.host, target.root, currentDir, onOpenFileInNewTab, openFilePreviewFromStore]
  )

  const activeComment =
    target.comments && target.activeCommentIndex != null ? target.comments[target.activeCommentIndex] : null

  const copyPath = (): void => {
    void window.onecode.copyText(resolvedPath)
    setCopied(true)
    if (copyPathTimerRef.current !== null) window.clearTimeout(copyPathTimerRef.current)
    copyPathTimerRef.current = window.setTimeout(() => {
      copyPathTimerRef.current = null
      setCopied(false)
    }, 1200)
  }

  const hasValidProxyUrl = Boolean(htmlSession && isSafeLoopbackPreviewUrl(htmlSession.url))
  const proxyPreviewUrl =
    hasValidProxyUrl && htmlSession ? buildReloadablePreviewUrl(htmlSession.url, htmlReloadNonce) : null
  const effectiveHtmlDoc =
    htmlDoc ?? (payload?.kind === 'text' && typeof payload.text === 'string' ? payload.text : null)

  const copyContentCapability = getCopyContentCapability({
    payload,
    isHtml,
    hasHtmlPreviewSource: Boolean(htmlDoc !== null || hasValidProxyUrl),
    hasCopyImage: typeof window !== 'undefined' && typeof window.onecode?.copyImage === 'function'
  })

  const handleCopyContent = async (): Promise<void> => {
    if (!copyContentCapability || copyContentState.status === 'copying') return
    const seq = ++copyContentSeqRef.current
    if (copyContentTimerRef.current !== null) {
      window.clearTimeout(copyContentTimerRef.current)
      copyContentTimerRef.current = null
    }
    setCopyContentState({ status: 'copying' })

    const writeText = async (text: string): Promise<boolean> => {
      try {
        if (typeof window.onecode?.copyText === 'function') {
          const ok = await window.onecode.copyText(text)
          if (ok !== false) return true
        }
      } catch {}
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(text)
          return true
        }
      } catch {}
      return false
    }

    const writeImage =
      typeof window.onecode?.copyImage === 'function'
        ? async (dataUrl: string): Promise<boolean> => {
            try {
              return Boolean(await window.onecode.copyImage(dataUrl))
            } catch {
              return false
            }
          }
        : undefined

    const readFullText =
      typeof window.onecode?.readHtmlFile === 'function'
        ? () => window.onecode.readHtmlFile({ host: target.host, path: target.path, root: target.root })
        : undefined

    const outcome = await executeCopyFileContent({
      mode: copyContentCapability.mode,
      payload,
      htmlDoc,
      readFullText,
      writeText,
      writeImage
    })

    if (copyContentSeqRef.current !== seq) return

    if (outcome.ok) {
      triggerHaptic('success')
      setCopyContentState({
        status: 'copied',
        label: outcome.label,
        truncated: outcome.truncated
      })
      copyContentTimerRef.current = window.setTimeout(() => {
        copyContentTimerRef.current = null
        setCopyContentState({ status: 'idle' })
      }, 1800)
    } else {
      const msg = outcome.error || '复制失败'
      setCopyContentState({ status: 'error', message: msg })
      copyContentTimerRef.current = window.setTimeout(() => {
        copyContentTimerRef.current = null
        setCopyContentState({ status: 'idle' })
      }, 2800)
    }
  }

  const handleRefresh = (): void => {
    triggerHaptic('light')
    if (isHtml && htmlViewMode === 'preview') {
      if (proxyPreviewUrl) {
        setIframeLoaded(false)
        setHtmlReloadNonce(Date.now())
      } else {
        setHtmlFetchTick((n) => n + 1)
      }
    } else {
      setSourceRefreshTick((n) => n + 1)
    }
  }

  const triggerDownload = async (filePath: string): Promise<void> => {
    if (downloadingPath) return
    setDownloadingPath(filePath)
    setDownloadBanner(null)
    try {
      const res = await window.onecode.downloadFile({
        host: target.host,
        path: filePath,
        root: target.root
      })
      if (res.saved) {
        triggerHaptic('success')
        setDownloadBanner({
          ok: true,
          text: res.savePath ? `已保存：${res.savePath}` : '已开始下载',
          savePath: res.savePath
        })
      }
    } catch (err) {
      setDownloadBanner({
        ok: false,
        text: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setDownloadingPath(null)
    }
  }

  const dirItems: RemoteDirEntry[] =
    payload?.items && payload.items.length > 0
      ? payload.items
      : (payload?.entries || []).map((e) => ({
          name: e.replace(/\/$/, ''),
          isDir: e.endsWith('/')
        }))

  return (
    <div
      className={`h-full flex flex-col ${embeddedInDock ? '' : 'border-l'}`}
      style={{ background: 'var(--canvas)', borderColor: 'var(--border)' }}
    >
      {/* Top bar */}
      <div
        className={`${embeddedInDock ? 'h-[38px]' : 'h-[46px]'} px-3 border-b flex items-center gap-1.5 shrink-0`}
        style={{ background: 'var(--shelf)', borderColor: 'var(--border)' }}
      >
        <button
          onClick={onSwitchChanges}
          className="px-2 h-6 rounded-[6px] inline-flex items-center gap-1 text-[11.5px] whitespace-nowrap hover:bg-[var(--hover)] shrink-0"
          style={{ color: 'var(--text-2)', background: 'var(--subtle)' }}
          title="切回 Git 变更"
        >
          <GitBranch size={11.5} className="shrink-0" />
          <span>变更</span>
        </button>
        <span className="text-[12.5px] font-semibold truncate flex-1 min-w-0 pl-1">{displayName}</span>
        {payload?.kind === 'text' && isMd && (
          <button
            onClick={() => {
              setRenderMd((v) => {
                const next = !v
                if (tabId) onSaveViewState?.(tabId, { renderMd: next })
                return next
              })
            }}
            className="px-2 h-6 rounded-[6px] inline-flex items-center gap-1 text-[11px] font-medium whitespace-nowrap shrink-0"
            style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
          >
            {renderMd ? <Code2 size={11} className="shrink-0" /> : <Eye size={11} className="shrink-0" />}
            <span>{renderMd ? '源码' : '预览'}</span>
          </button>
        )}
        {isHtml && (
          <button
            onClick={() => {
              triggerHaptic('light')
              setHtmlViewMode((m) => {
                const next: HtmlViewMode = m === 'preview' ? 'source' : 'preview'
                if (tabId) onSaveViewState?.(tabId, { htmlViewMode: next })
                return next
              })
            }}
            title={htmlViewMode === 'preview' ? '查看 HTML 源码' : '切换到 HTML 渲染预览'}
            className="px-2 h-6 rounded-[6px] inline-flex items-center gap-1 text-[11px] font-medium whitespace-nowrap shrink-0"
            style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
          >
            {htmlViewMode === 'preview' ? <Code2 size={11} className="shrink-0" /> : <Eye size={11} className="shrink-0" />}
            <span>{htmlViewMode === 'preview' ? '源码' : '预览'}</span>
          </button>
        )}
        {isHtml && hasValidProxyUrl && htmlSession && (
          <button
            onClick={() => void window.onecode.openExternal(htmlSession.url)}
            title="在浏览器中打开（支持完整交互与相对资源）"
            aria-label="在浏览器中打开"
            className="px-2 h-6 rounded-[6px] inline-flex items-center gap-1 text-[11px] font-medium whitespace-nowrap hover:bg-[var(--hover)] shrink-0"
            style={{ background: 'var(--subtle)', color: 'var(--text-1)' }}
          >
            <ExternalLink size={11} className="shrink-0" />
            <span>浏览器打开</span>
          </button>
        )}
        <button
          onClick={handleRefresh}
          title={
            isHtml && htmlViewMode === 'preview'
              ? '刷新 HTML 预览（跳过远端缓存）'
              : isDir
                ? '刷新目录列表'
                : '重新读取文件内容'
          }
          aria-label="刷新"
          className="w-7 h-7 rounded-[6px] flex items-center justify-center hover:bg-[var(--hover)] shrink-0"
          style={{ color: 'var(--text-2)' }}
        >
          <RefreshCw
            size={13}
            className={
              (isHtml && htmlViewMode === 'preview'
                ? htmlLoading || (Boolean(proxyPreviewUrl) && !iframeLoaded)
                : loading)
                ? 'animate-spin'
                : undefined
            }
          />
        </button>
        {copyContentCapability && (
          <button
            type="button"
            disabled={copyContentState.status === 'copying'}
            onClick={() => void handleCopyContent()}
            title={
              copyContentState.status === 'error'
                ? `复制失败：${copyContentState.message}`
                : copyContentState.status === 'copied' && copyContentState.truncated
                  ? '文件超过 8 MB，已复制当前已加载的前 512 KB 内容'
                  : copyContentCapability.title
            }
            aria-label={copyContentCapability.label}
            className="px-2 h-6 rounded-[6px] inline-flex items-center gap-1 text-[11px] font-medium whitespace-nowrap hover:bg-[var(--hover)] disabled:opacity-60 shrink-0 transition-colors"
            style={
              copyContentState.status === 'copied'
                ? { background: 'var(--ok-soft)', color: 'var(--ok)' }
                : copyContentState.status === 'error'
                  ? { background: 'var(--error-soft)', color: 'var(--error)' }
                  : { background: 'var(--subtle)', color: 'var(--text-1)' }
            }
          >
            {copyContentState.status === 'copying' ? (
              <AccentSpinner size={11} />
            ) : copyContentState.status === 'copied' ? (
              <Check size={11.5} className="shrink-0" />
            ) : (
              <ClipboardCopy size={11.5} className="shrink-0" />
            )}
            <span>
              {copyContentState.status === 'copying'
                ? '复制中…'
                : copyContentState.status === 'copied'
                  ? copyContentState.label
                  : copyContentState.status === 'error'
                    ? '复制失败'
                    : copyContentCapability.label}
            </span>
          </button>
        )}
        {(payload || htmlSession || htmlDoc !== null) && !isDir && (
          <button
            disabled={downloadingPath !== null}
            onClick={() => void triggerDownload(resolvedPath)}
            title={target.host === 'local' ? '另存为副本' : `从 ${target.host} 下载到本地`}
            className="px-2 h-6 rounded-[6px] inline-flex items-center gap-1 text-[11px] font-medium whitespace-nowrap hover:bg-[var(--hover)] disabled:opacity-50 shrink-0"
            style={{ background: 'var(--subtle)', color: 'var(--text-1)' }}
          >
            <Download size={11.5} className="shrink-0" />
            <span>{downloadingPath === resolvedPath ? '下载中…' : '下载'}</span>
          </button>
        )}
        {payload?.kind === 'text' && !showingRenderedPreview && (
          <button
            onClick={() => {
              setWrap((v) => {
                const next = !v
                if (tabId) onSaveViewState?.(tabId, { wrap: next })
                return next
              })
            }}
            title={wrap ? '取消换行' : '自动换行'}
            className="w-7 h-7 rounded-[6px] flex items-center justify-center hover:bg-[var(--hover)] shrink-0"
            style={{ color: wrap ? 'var(--accent)' : 'var(--text-2)' }}
          >
            <WrapText size={13} />
          </button>
        )}
        <button onClick={copyPath} title="复制路径" className="w-7 h-7 rounded-[6px] flex items-center justify-center hover:bg-[var(--hover)] shrink-0" style={{ color: copied ? 'var(--ok)' : 'var(--text-2)' }}>
          {copied ? <Check size={13} /> : <Copy size={13} />}
        </button>
        {target.host === 'local' && !mobile && (
          <button onClick={() => void window.onecode.openFinder(resolvedPath)} title="在访达中显示" className="w-7 h-7 rounded-[6px] flex items-center justify-center hover:bg-[var(--hover)] shrink-0" style={{ color: 'var(--text-2)' }}>
            <FolderOpen size={13} />
          </button>
        )}
        {!embeddedInDock && (
          <>
            <button onClick={onToggleExpand} className="w-7 h-7 rounded-[6px] flex items-center justify-center hover:bg-[var(--hover)] shrink-0" style={{ color: 'var(--text-2)' }}>
              {expanded ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
            </button>
            <button onClick={onClose} className="w-7 h-7 rounded-[6px] flex items-center justify-center hover:bg-[var(--hover)] shrink-0" style={{ color: 'var(--text-2)' }}>
              <X size={14} />
            </button>
          </>
        )}
      </div>

      {/* Interactive Path subtitle (click to jump to any remote path, or go up parent folder) */}
      <div className="px-2.5 py-1.5 border-b flex items-center gap-1.5 text-[11px] font-mono shrink-0" style={{ borderColor: 'var(--border)', color: 'var(--text-3)' }}>
        <button
          onClick={() => onNavigatePath(parentPath(resolvedPath), { isDirectory: true })}
          title="打开上一级目录"
          className="w-5 h-5 rounded flex items-center justify-center hover:bg-[var(--hover)] shrink-0"
          style={{ color: 'var(--text-2)' }}
        >
          <CornerLeftUp size={12} />
        </button>
        {editingPath ? (
          <form
            className="flex-1 min-w-0 flex items-center gap-1"
            onSubmit={(e) => {
              e.preventDefault()
              const next = pathDraft.trim()
              setEditingPath(false)
              if (next && next !== resolvedPath) onNavigatePath(next)
            }}
          >
            <input
              autoFocus
              value={pathDraft}
              onChange={(e) => setPathDraft(e.target.value)}
              onBlur={() => setEditingPath(false)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setEditingPath(false)
              }}
              placeholder="输入或粘贴远程文件路径/目录后回车…"
              className="flex-1 min-w-0 px-1.5 py-0.5 rounded border bg-transparent outline-none text-[11px]"
              style={{ borderColor: 'var(--accent)', color: 'var(--text-1)' }}
            />
          </form>
        ) : (
          <button
            type="button"
            onClick={() => {
              setPathDraft(resolvedPath)
              setEditingPath(true)
            }}
            title="点击输入或跳转任意远程路径"
            className="flex-1 min-w-0 text-left truncate hover:underline cursor-text"
          >
            {resolvedPath}
          </button>
        )}
        {displaySize != null && !isDir && (
          <span className="shrink-0 tabular-nums opacity-75">{formatSize(displaySize)}</span>
        )}
        {target.host !== 'local' && (
          <span className="px-1.5 py-0.5 rounded-[4px] shrink-0" style={{ background: 'var(--subtle)' }}>
            {target.host}
          </span>
        )}
      </div>

      {/* Copy content error toast */}
      {copyContentState.status === 'error' && (
        <div
          className="px-3.5 py-1.5 border-b flex items-center gap-2 text-[11.5px] shrink-0"
          style={{
            borderColor: 'var(--border)',
            background: 'var(--error-soft)',
            color: 'var(--error)'
          }}
        >
          <span className="flex-1 truncate">复制内容失败：{copyContentState.message}</span>
          <button
            type="button"
            onClick={() => setCopyContentState({ status: 'idle' })}
            aria-label="关闭复制失败提示"
            style={{ color: 'inherit' }}
          >
            <X size={12} />
          </button>
        </div>
      )}

      {/* Download status toast */}
      {downloadBanner && (
        <div
          className="px-3.5 py-1.5 border-b flex items-center gap-2 text-[11.5px] shrink-0"
          style={{
            borderColor: 'var(--border)',
            background: downloadBanner.ok ? 'var(--ok-soft)' : 'var(--error-soft)',
            color: downloadBanner.ok ? 'var(--ok)' : 'var(--error)'
          }}
        >
          <span className="flex-1 truncate">{downloadBanner.text}</span>
          {downloadBanner.ok && downloadBanner.savePath && !mobile && (
            <button
              onClick={() => void window.onecode.openFinder(downloadBanner.savePath!)}
              className="px-2 py-0.5 rounded-[5px] font-medium hover:underline shrink-0"
              style={{ background: 'var(--raised)', color: 'var(--text-1)' }}
            >
              在访达中显示
            </button>
          )}
          <button onClick={() => setDownloadBanner(null)} style={{ color: 'inherit' }}>
            <X size={12} />
          </button>
        </div>
      )}

      {/* Docked Codex review callout when opened from a CodeCommentsCard */}
      {activeComment && target.comments && target.activeCommentIndex != null && (
        <div className="px-3.5 py-2.5 border-b space-y-1 shrink-0" style={{ background: 'var(--accent-soft)', borderColor: 'var(--border)' }}>
          <div className="flex items-center gap-2 text-[12px] font-semibold">
            <span className="flex-1 truncate">{activeComment.title}</span>
            <span className="text-[11px] tabular-nums" style={{ color: 'var(--text-2)' }}>
              {target.activeCommentIndex + 1}/{target.comments.length}
            </span>
            <button
              disabled={target.activeCommentIndex <= 0}
              onClick={() => onSelectComment(target.activeCommentIndex! - 1)}
              className="w-5 h-5 rounded hover:bg-[var(--hover)] flex items-center justify-center disabled:opacity-30"
            >
              <ArrowUp size={12} />
            </button>
            <button
              disabled={target.activeCommentIndex >= target.comments.length - 1}
              onClick={() => onSelectComment(target.activeCommentIndex! + 1)}
              className="w-5 h-5 rounded hover:bg-[var(--hover)] flex items-center justify-center disabled:opacity-30"
            >
              <ArrowDown size={12} />
            </button>
          </div>
          {activeComment.body && (
            <div className="text-[12px] leading-relaxed" style={{ color: 'var(--text-2)' }}>
              {activeComment.body}
            </div>
          )}
        </div>
      )}

      {/* Body */}
      <div
        ref={codeBoxRef}
        onScroll={(e) => {
          const top = e.currentTarget.scrollTop
          latestScrollTopRef.current = top
          if (tabId) setTabScrollTop(tabId, top)
          if (shouldVirtualizeCode && virtualScrollRafRef.current === null) {
            virtualScrollRafRef.current = requestAnimationFrame(() => {
              virtualScrollRafRef.current = null
              setVirtualScrollTop(latestScrollTopRef.current)
            })
          }
        }}
        className="flex-1 min-h-0 overflow-auto"
      >
        {isHtml && htmlViewMode === 'preview' ? (
          htmlLoading && !proxyPreviewUrl && effectiveHtmlDoc === null ? (
            <div className="py-16 flex items-center justify-center gap-2 text-[12.5px]" style={{ color: 'var(--text-3)' }}>
              <AccentSpinner size={13} />
              <span>正在加载 HTML 预览…</span>
            </div>
          ) : proxyPreviewUrl && htmlSession ? (
            <div className="relative w-full h-full flex flex-col bg-white">
              {!iframeLoaded && (
                <div
                  className="absolute inset-0 z-10 flex items-center justify-center gap-2 text-[12.5px]"
                  style={{ background: 'var(--canvas)', color: 'var(--text-3)' }}
                >
                  <AccentSpinner size={13} />
                  <span>正在渲染 HTML 页面…</span>
                </div>
              )}
              <iframe
                key={`${htmlSession.previewId}:${htmlReloadNonce}`}
                src={proxyPreviewUrl}
                sandbox={getHtmlIframeSandbox('proxy-url')}
                title={displayName}
                onLoad={() => setIframeLoaded(true)}
                onError={() => setIframeLoaded(true)}
                className="w-full flex-1 border-0 block bg-white"
              />
            </div>
          ) : effectiveHtmlDoc !== null ? (
            <div className="w-full h-full flex flex-col bg-white">
              {shouldShowPwaCspHint(runtime, 'srcdoc') && !pwaCspHintDismissed && (
                <div
                  className="px-3 py-1.5 border-b flex items-center gap-2 text-[11.5px] shrink-0"
                  style={{
                    background: 'var(--shelf)',
                    borderColor: 'var(--border)',
                    color: 'var(--text-2)'
                  }}
                >
                  <Info size={12.5} className="shrink-0" style={{ color: 'var(--accent)' }} />
                  <span className="flex-1 min-w-0 leading-snug">
                    网页端受安全策略限制可能拦截内联脚本；如需完整交互，可下载后用浏览器打开。
                  </span>
                  <button
                    type="button"
                    disabled={downloadingPath !== null}
                    onClick={() => void triggerDownload(resolvedPath)}
                    className="px-2 h-5 rounded-[5px] text-[11px] font-medium whitespace-nowrap shrink-0 hover:bg-[var(--hover)]"
                    style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                  >
                    下载
                  </button>
                  <button
                    type="button"
                    onClick={() => setPwaCspHintDismissed(true)}
                    aria-label="关闭提示"
                    className="w-5 h-5 rounded flex items-center justify-center hover:bg-[var(--hover)] shrink-0"
                    style={{ color: 'var(--text-3)' }}
                  >
                    <X size={11.5} />
                  </button>
                </div>
              )}
              <iframe
                key={`srcdoc:${resolvedPath}:${htmlFetchTick}`}
                srcDoc={effectiveHtmlDoc}
                sandbox={getHtmlIframeSandbox('srcdoc')}
                title={displayName}
                className="w-full flex-1 border-0 block bg-white"
              />
            </div>
          ) : (
            <div className="py-16 px-6 text-center space-y-3 text-[12.5px]" style={{ color: 'var(--text-2)' }}>
              <div>{htmlError || error || 'HTML 预览加载失败'}</div>
              <div className="flex items-center justify-center gap-2">
                <button
                  onClick={() => setHtmlFetchTick((n) => n + 1)}
                  className="px-3 h-7 rounded-[7px] text-[12px] font-medium inline-flex items-center gap-1.5"
                  style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
                >
                  <RefreshCw size={12} />
                  <span>重试</span>
                </button>
                <button
                  onClick={() => setHtmlViewMode('source')}
                  className="px-3 h-7 rounded-[7px] border text-[12px] inline-flex items-center gap-1.5 hover:bg-[var(--hover)]"
                  style={{ borderColor: 'var(--border-strong)', color: 'var(--text-1)' }}
                >
                  <Code2 size={12} />
                  <span>查看源码</span>
                </button>
              </div>
            </div>
          )
        ) : loading ? (
          <div className="py-16 flex items-center justify-center gap-2 text-[12.5px]" style={{ color: 'var(--text-3)' }}>
            <AccentSpinner size={13} />
            <span>正在读取文件…</span>
          </div>
        ) : error ? (
          <div className="py-16 px-6 text-center space-y-2 text-[12.5px]" style={{ color: 'var(--text-2)' }}>
            <div>{error}</div>
            <button
              onClick={copyPath}
              className="px-3 h-7 rounded-[7px] border text-[12px]"
              style={{ borderColor: 'var(--border-strong)' }}
            >
              复制路径
            </button>
          </div>
        ) : payload?.kind === 'image' && payload.data ? (
          <div className="p-4 flex justify-center">
            <img src={`data:${payload.mediaType || 'image/png'};base64,${payload.data}`} alt={displayName} className="max-w-full rounded-[8px]" />
          </div>
        ) : payload?.kind === 'pdf' && pdfUrl ? (
          <div className="w-full h-full flex flex-col">
            <iframe
              src={`${pdfUrl}#navpanes=0&view=FitH`}
              title={displayName}
              className="w-full flex-1 border-0"
              style={{ minHeight: '100%', background: 'var(--canvas)' }}
            />
          </div>
        ) : payload?.kind === 'text' ? (
          isMd && renderMd ? (
            <div className="p-5 text-[13.5px]">
              <MarkdownView text={payload.text || ''} callbacks={markdownCallbacks} />
            </div>
          ) : (
            <div className="py-2 font-mono text-[12px] leading-[1.6]">
              {sentNote && (
                <div className="mx-3 mb-2 px-3 py-1.5 rounded-[8px] font-sans text-[12px]" style={{ background: 'var(--ok-soft)', color: 'var(--ok)' }}>
                  {sentNote}
                </div>
              )}
              {isHtml && payload.truncated && (
                <div
                  className="mx-3 mb-2 px-3 py-1.5 rounded-[8px] border font-sans text-[11.5px] flex items-center gap-2"
                  style={{ background: 'var(--shelf)', borderColor: 'var(--border)', color: 'var(--text-2)' }}
                >
                  <Info size={12} className="shrink-0" style={{ color: 'var(--accent)' }} />
                  <span className="flex-1">
                    文件较大，源码视图仅展示前 512 KB；可切换「预览」{hasValidProxyUrl ? '或「在浏览器中打开」' : ''}查看完整页面。
                  </span>
                </div>
              )}
              {(() => {
                const allLines = allCodeLines
                const relPath =
                  target.root && resolvedPath.startsWith(target.root.replace(/\/+$/, '') + '/')
                    ? resolvedPath.slice(target.root.replace(/\/+$/, '').length + 1)
                    : resolvedPath
                const win = shouldVirtualizeCode
                  ? computeCodeVirtualWindow({
                      totalLines: allLines.length,
                      scrollTop: virtualScrollTop,
                      viewportHeight: codePaneHeight,
                      lineHeightPx: CODE_LINE_HEIGHT_PX,
                      overscan: CODE_VIRTUAL_OVERSCAN
                    })
                  : { startIdx: 0, endIdx: allLines.length, topSpacerPx: 0, bottomSpacerPx: 0 }
                const slice = allLines.slice(win.startIdx, win.endIdx)
                return (
                  <>
                    {win.topSpacerPx > 0 && <div style={{ height: win.topSpacerPx }} aria-hidden="true" />}
                    {slice.map((line, offset) => {
                      const i = win.startIdx + offset
                      const lineNo = i + 1
                      const startL = target.line ?? -1
                      const endL = target.endLine ?? startL
                      const isHighlighted = startL > 0 && lineNo >= startL && lineNo <= endL
                      const inCommentSel = commentRange !== null && lineNo >= commentRange.start && lineNo <= commentRange.end
                      const showBoxHere = commentRange !== null && lineNo === commentRange.end

                      const snippet = showBoxHere
                        ? allLines
                            .slice(
                              Math.max(0, commentRange.start - (commentRange.start === commentRange.end ? 2 : 1)),
                              Math.min(allLines.length, commentRange.end + (commentRange.start === commentRange.end ? 2 : 0))
                            )
                            .map((l, idx) => {
                              const num = Math.max(1, commentRange.start - (commentRange.start === commentRange.end ? 1 : 0)) + idx
                              return `${String(num).padStart(4)} | ${l}`
                            })
                            .join('\n')
                        : ''

                      return (
                        <React.Fragment key={lineNo}>
                          <div
                            data-line={lineNo}
                            onClick={(e) => {
                              triggerHaptic('light')
                              setCommentRange((prev) =>
                                e.shiftKey && prev
                                  ? { start: Math.min(prev.start, lineNo), end: Math.max(prev.end, lineNo) }
                                  : { start: lineNo, end: lineNo }
                              )
                            }}
                            className={`flex px-2 group/line cursor-pointer hover:bg-[var(--hover)]/60 ${wrap ? 'whitespace-pre-wrap break-all' : 'whitespace-pre'}`}
                            style={{
                              height: shouldVirtualizeCode ? CODE_LINE_HEIGHT_PX : undefined,
                              background: inCommentSel || isHighlighted ? 'var(--accent-soft)' : undefined,
                              borderLeft: inCommentSel || isHighlighted ? '3px solid var(--accent)' : '3px solid transparent'
                            }}
                          >
                            <span className="w-[20px] shrink-0 flex items-center justify-center select-none">
                              <span
                                className={`w-[15px] h-[15px] rounded-[4px] flex items-center justify-center transition-opacity ${
                                  inCommentSel ? 'opacity-100' : 'opacity-0 group-hover/line:opacity-100'
                                }`}
                                style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
                              >
                                <Plus size={10.5} strokeWidth={2.5} />
                              </span>
                            </span>
                            <span className="w-9 pr-3 text-right select-none shrink-0 tabular-nums" style={{ color: 'var(--text-3)' }}>
                              {lineNo}
                            </span>
                            <span className="flex-1">
                              {tokenLines?.[i] ? (
                                tokenLines[i].length > 0 ? (
                                  tokenLines[i].map((tok, ti) => (
                                    <span key={ti} style={{ color: tok.color }}>
                                      {tok.content}
                                    </span>
                                  ))
                                ) : (
                                  ' '
                                )
                              ) : (
                                line || ' '
                              )}
                            </span>
                          </div>
                          {showBoxHere && commentRange && (
                            <InlineCommentBox
                              file={relPath}
                              startLine={commentRange.start}
                              endLine={commentRange.end}
                              snippetPreview={snippet}
                              sending={sendingComment}
                              containerWidth={codePaneWidth}
                              onSendNow={(txt) => {
                                setSendingComment(true)
                                const prompt = formatReviewCommentsPrompt([
                                  {
                                    id: String(Date.now()),
                                    file: relPath,
                                    startLine: commentRange.start,
                                    endLine: commentRange.end,
                                    snippet,
                                    lang: ext || '',
                                    comment: txt
                                  }
                                ])
                                void onSendCodeComment(prompt)
                                  .then(() => {
                                    triggerHaptic('success')
                                    setCommentRange(null)
                                    setSentNote('已将代码行与评论发给 Agent')
                                    setTimeout(() => setSentNote(''), 2600)
                                  })
                                  .catch((err) => {
                                    setSentNote(err instanceof Error ? err.message : String(err))
                                  })
                                  .finally(() => setSendingComment(false))
                              }}
                              onCancel={() => setCommentRange(null)}
                            />
                          )}
                        </React.Fragment>
                      )
                    })}
                    {win.bottomSpacerPx > 0 && <div style={{ height: win.bottomSpacerPx }} aria-hidden="true" />}
                  </>
                )
              })()}
            </div>
          )
        ) : isDir ? (
          <div className="p-2 space-y-0.5">
            {dirItems.length === 0 ? (
              <div className="py-16 text-center text-[12.5px]" style={{ color: 'var(--text-3)' }}>
                空目录
              </div>
            ) : (
              dirItems.map((entry) => {
                const full = `${resolvedPath.replace(/\/+$/, '')}/${entry.name}`
                const isCode = /\.(py|ts|tsx|js|jsx|html?|css|cu|c|cc|cpp|h|rs|go|sh|json|yaml|yml|md|toml|sql)$/i.test(entry.name)
                return (
                  <div
                    key={entry.name}
                    className="group flex items-center gap-2 px-2.5 py-1.5 rounded-[8px] hover:bg-[var(--hover)] transition-colors"
                  >
                    <button
                      type="button"
                      onClick={() => {
                        if (entry.isDir) {
                          onNavigatePath(full, { isDirectory: true })
                        } else if (onOpenFileInNewTab) {
                          onOpenFileInNewTab({
                            host: target.host,
                            path: full,
                            root: target.root
                          })
                        } else {
                          onNavigatePath(full, { isDirectory: false })
                        }
                      }}
                      className="flex-1 min-w-0 flex items-center gap-2 text-left text-[12.5px]"
                    >
                      {entry.isDir ? (
                        <Folder size={14} className="shrink-0" style={{ color: 'var(--accent)' }} />
                      ) : isCode ? (
                        <FileCode2 size={14} className="shrink-0" style={{ color: 'var(--text-2)' }} />
                      ) : (
                        <FileText size={14} className="shrink-0" style={{ color: 'var(--text-3)' }} />
                      )}
                      <span className="truncate font-medium" style={{ color: 'var(--text-1)' }}>
                        {entry.name}
                      </span>
                      {entry.isDir && <ChevronRight size={12} className="shrink-0 opacity-40" />}
                    </button>
                    {!entry.isDir && entry.size != null && (
                      <span className="text-[11px] tabular-nums shrink-0" style={{ color: 'var(--text-3)' }}>
                        {formatSize(entry.size)}
                      </span>
                    )}
                    {!entry.isDir && (
                      <button
                        type="button"
                        disabled={downloadingPath !== null}
                        onClick={() => void triggerDownload(full)}
                        title={`下载 ${entry.name}`}
                        className="w-6 h-6 rounded-[6px] flex items-center justify-center opacity-60 sm:opacity-0 sm:group-hover:opacity-100 hover:bg-[var(--subtle)] shrink-0 transition-opacity"
                        style={{ color: 'var(--accent)' }}
                      >
                        <Download size={12} />
                      </button>
                    )}
                  </div>
                )
              })
            )}
          </div>
        ) : payload?.kind === 'binary' ? (
          <div className="py-16 px-6 flex flex-col items-center gap-3 text-center">
            <FileText size={32} style={{ color: 'var(--text-3)' }} />
            <div className="space-y-1">
              <div className="text-[13.5px] font-semibold">{displayName}</div>
              <div className="text-[12px]" style={{ color: 'var(--text-3)' }}>
                二进制文件{payload.size != null ? ` · ${formatSize(payload.size)}` : ''}，可直接下载到本地查看
              </div>
            </div>
            <button
              disabled={downloadingPath !== null}
              onClick={() => void triggerDownload(resolvedPath)}
              className="px-4 h-8 rounded-[9px] inline-flex items-center gap-1.5 text-[12.5px] font-medium disabled:opacity-50"
              style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
            >
              <Download size={13} />
              <span>{downloadingPath === resolvedPath ? '正在下载…' : '下载到本地'}</span>
            </button>
          </div>
        ) : (
          <div className="py-16 text-center text-[12.5px]" style={{ color: 'var(--text-3)' }}>
            不支持预览此文件类型（{payload?.kind}）
          </div>
        )}
      </div>

      {/* Image Lightbox Modal */}
      {lightbox && (
        <div
          data-no-swipe-back="true"
          className="fixed inset-0 z-50 bg-black/75 flex flex-col items-center justify-center p-8"
          onClick={() => {
            setLightbox(null)
            setLightboxCopied(false)
          }}
        >
          <div
            className="max-w-[92vw] max-h-[86vh] flex flex-col items-center gap-3"
            onClick={(e) => e.stopPropagation()}
          >
            <img
              src={lightbox.src}
              alt={lightbox.alt}
              className="max-w-full max-h-[80vh] rounded-[10px] object-contain shadow-2xl"
            />
            <div className="flex items-center gap-3 text-[12.5px] text-white/80">
              {lightbox.alt && <span className="max-w-[50vw] truncate">{lightbox.alt}</span>}
              <button
                type="button"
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
                type="button"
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
}
