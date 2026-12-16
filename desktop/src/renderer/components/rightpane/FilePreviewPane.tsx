import React, { useEffect, useRef, useState } from 'react'
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronRight,
  Code2,
  Copy,
  CornerLeftUp,
  Download,
  Eye,
  FileCode2,
  FileText,
  Folder,
  FolderOpen,
  GitBranch,
  Maximize2,
  Minimize2,
  Plus,
  WrapText,
  X
} from 'lucide-react'
import type { FilePreviewTarget, RemoteDirEntry, RemoteFilePayload } from '@shared/types'
import { formatReviewCommentsPrompt } from '@shared/diff'
import { isMobileShell, triggerHaptic } from '../../mobile-bridge'
import { useWorkspaceStore } from '../../stores/workspace'
import { AccentSpinner } from '../AgentMark'
import { MarkdownView } from '../markdown/MarkdownView'
import { highlightCodeLines } from '../markdown/shiki'
import { InlineCommentBox } from './InlineCommentBox'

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
  expanded: boolean
  onToggleExpand: () => void
  onSwitchChanges: () => void
  onNavigatePath: (nextPath: string) => void
  onSelectComment: (idx: number) => void
  onSendCodeComment: (prompt: string) => Promise<void>
  onClose: () => void
}

export const FilePreviewPane: React.FC<FilePreviewPaneProps> = ({
  target,
  expanded,
  onToggleExpand,
  onSwitchChanges,
  onNavigatePath,
  onSelectComment,
  onSendCodeComment,
  onClose
}) => {
  const dark = useWorkspaceStore((s) => s.dark)
  const mobile = isMobileShell()
  const [payload, setPayload] = useState<RemoteFilePayload | null>(null)
  const [commentRange, setCommentRange] = useState<{ start: number; end: number } | null>(null)
  const [sendingComment, setSendingComment] = useState(false)
  const [sentNote, setSentNote] = useState('')
  const [tokenLines, setTokenLines] = useState<Array<Array<{ content: string; color?: string }>> | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [renderMd, setRenderMd] = useState(target.line == null)
  const [wrap, setWrap] = useState(false)
  const [copied, setCopied] = useState(false)
  const [downloadingPath, setDownloadingPath] = useState<string | null>(null)
  const [downloadBanner, setDownloadBanner] = useState<{ ok: boolean; text: string; savePath?: string } | null>(null)
  const [editingPath, setEditingPath] = useState(false)
  const [pathDraft, setPathDraft] = useState('')
  const [pdfUrl, setPdfUrl] = useState<string | null>(null)
  const codeBoxRef = useRef<HTMLDivElement>(null)
  const [codePaneWidth, setCodePaneWidth] = useState<number>(460)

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
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [loading, payload?.path])

  const resolvedPath = payload?.path || target.path
  const displayName = resolvedPath.split('/').pop() || resolvedPath
  const isMd = /\.(md|markdown)$/i.test(resolvedPath)
  const ext = resolvedPath.split('.').pop()?.toLowerCase() || ''

  useEffect(() => {
    let alive = true
    if (payload?.kind !== 'text' || !payload.text || (isMd && renderMd)) {
      setTokenLines(null)
      return
    }
    void highlightCodeLines(payload.text, ext, dark).then((lines) => {
      if (alive) setTokenLines(lines)
    })
    return () => {
      alive = false
    }
  }, [payload?.text, payload?.kind, ext, dark, isMd, renderMd])

  useEffect(() => {
    setRenderMd(target.line == null)
    let alive = true
    setLoading(true)
    setError('')
    void window.onecode
      .readFile({ host: target.host, path: target.path, root: target.root })
      .then((res) => {
        if (alive) setPayload(res)
      })
      .catch((err) => {
        if (alive) setError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [target.host, target.path, target.root, target.line])

  useEffect(() => {
    if (!target.line || loading || (isMd && renderMd)) return
    const el = codeBoxRef.current?.querySelector(`[data-line="${target.line}"]`)
    if (el) el.scrollIntoView({ block: 'center' })
  }, [target.line, loading, isMd, renderMd, payload?.path])

  const activeComment =
    target.comments && target.activeCommentIndex != null ? target.comments[target.activeCommentIndex] : null

  const copyPath = (): void => {
    void window.onecode.copyText(resolvedPath)
    setCopied(true)
    setTimeout(() => setCopied(false), 1200)
  }

  const isDir = payload?.kind === 'dir' || payload?.kind === 'directory'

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
    <div className="h-full flex flex-col border-l" style={{ background: 'var(--canvas)', borderColor: 'var(--border)' }}>
      {/* Top bar */}
      <div className="h-[46px] px-3 border-b flex items-center gap-1.5 shrink-0" style={{ background: 'var(--shelf)', borderColor: 'var(--border)' }}>
        <button
          onClick={onSwitchChanges}
          className="px-2 h-6 rounded-[6px] inline-flex items-center gap-1 text-[11.5px] hover:bg-[var(--hover)] shrink-0"
          style={{ color: 'var(--text-2)', background: 'var(--subtle)' }}
          title="切回 Git 变更"
        >
          <GitBranch size={11.5} />
          <span>变更</span>
        </button>
        <span className="text-[13px] font-semibold truncate flex-1 pl-1">{displayName}</span>
        {payload?.kind === 'text' && isMd && (
          <button
            onClick={() => setRenderMd((v) => !v)}
            className="px-2 h-6 rounded-[6px] inline-flex items-center gap-1 text-[11px] font-medium shrink-0"
            style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
          >
            {renderMd ? <Code2 size={11} /> : <Eye size={11} />}
            <span>{renderMd ? '源码' : '预览'}</span>
          </button>
        )}
        {payload && !isDir && (
          <button
            disabled={downloadingPath !== null}
            onClick={() => void triggerDownload(resolvedPath)}
            title={target.host === 'local' ? '另存为副本' : `从 ${target.host} 下载到本地`}
            className="px-2 h-6 rounded-[6px] inline-flex items-center gap-1 text-[11px] font-medium hover:bg-[var(--hover)] disabled:opacity-50 shrink-0"
            style={{ background: 'var(--subtle)', color: 'var(--text-1)' }}
          >
            <Download size={11.5} />
            <span>{downloadingPath === resolvedPath ? '下载中…' : '下载'}</span>
          </button>
        )}
        {payload?.kind === 'text' && (!isMd || !renderMd) && (
          <button
            onClick={() => setWrap((v) => !v)}
            title={wrap ? '取消换行' : '自动换行'}
            className="w-7 h-7 rounded-[6px] flex items-center justify-center hover:bg-[var(--hover)]"
            style={{ color: wrap ? 'var(--accent)' : 'var(--text-2)' }}
          >
            <WrapText size={13} />
          </button>
        )}
        <button onClick={copyPath} title="复制路径" className="w-7 h-7 rounded-[6px] flex items-center justify-center hover:bg-[var(--hover)]" style={{ color: copied ? 'var(--ok)' : 'var(--text-2)' }}>
          {copied ? <Check size={13} /> : <Copy size={13} />}
        </button>
        {target.host === 'local' && (
          <button onClick={() => void window.onecode.openFinder(resolvedPath)} title="在访达中显示" className="w-7 h-7 rounded-[6px] flex items-center justify-center hover:bg-[var(--hover)]" style={{ color: 'var(--text-2)' }}>
            <FolderOpen size={13} />
          </button>
        )}
        <button onClick={onToggleExpand} className="w-7 h-7 rounded-[6px] flex items-center justify-center hover:bg-[var(--hover)]" style={{ color: 'var(--text-2)' }}>
          {expanded ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
        </button>
        <button onClick={onClose} className="w-7 h-7 rounded-[6px] flex items-center justify-center hover:bg-[var(--hover)]" style={{ color: 'var(--text-2)' }}>
          <X size={14} />
        </button>
      </div>

      {/* Interactive Path subtitle (click to jump to any remote path, or go up parent folder) */}
      <div className="px-2.5 py-1.5 border-b flex items-center gap-1.5 text-[11px] font-mono shrink-0" style={{ borderColor: 'var(--border)', color: 'var(--text-3)' }}>
        <button
          onClick={() => onNavigatePath(parentPath(resolvedPath))}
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
        {payload?.size != null && !isDir && (
          <span className="shrink-0 tabular-nums opacity-75">{formatSize(payload.size)}</span>
        )}
        {target.host !== 'local' && (
          <span className="px-1.5 py-0.5 rounded-[4px] shrink-0" style={{ background: 'var(--subtle)' }}>
            {target.host}
          </span>
        )}
      </div>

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
      <div ref={codeBoxRef} className="flex-1 overflow-auto">
        {loading ? (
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
              <MarkdownView text={payload.text || ''} />
            </div>
          ) : (
            <div className="py-2 font-mono text-[12px] leading-[1.6]">
              {sentNote && (
                <div className="mx-3 mb-2 px-3 py-1.5 rounded-[8px] font-sans text-[12px]" style={{ background: 'var(--ok-soft)', color: 'var(--ok)' }}>
                  {sentNote}
                </div>
              )}
              {(() => {
                const allLines = (payload.text || '').split('\n')
                const relPath =
                  target.root && resolvedPath.startsWith(target.root.replace(/\/+$/, '') + '/')
                    ? resolvedPath.slice(target.root.replace(/\/+$/, '').length + 1)
                    : resolvedPath
                return allLines.map((line, i) => {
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
                })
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
                const isCode = /\.(py|ts|tsx|js|jsx|cu|c|cc|cpp|h|rs|go|sh|json|yaml|yml|md|toml|sql)$/i.test(entry.name)
                return (
                  <div
                    key={entry.name}
                    className="group flex items-center gap-2 px-2.5 py-1.5 rounded-[8px] hover:bg-[var(--hover)] transition-colors"
                  >
                    <button
                      type="button"
                      onClick={() => onNavigatePath(full)}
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
    </div>
  )
}
