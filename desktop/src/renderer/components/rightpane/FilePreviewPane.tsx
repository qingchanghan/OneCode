import React, { useEffect, useRef, useState } from 'react'
import {
  ArrowDown,
  ArrowUp,
  Check,
  Code2,
  Copy,
  Eye,
  FolderOpen,
  GitBranch,
  Maximize2,
  Minimize2,
  WrapText,
  X
} from 'lucide-react'
import type { FilePreviewTarget, RemoteFilePayload } from '@shared/types'
import { useWorkspaceStore } from '../../stores/workspace'
import { AccentSpinner } from '../AgentMark'
import { MarkdownView } from '../markdown/MarkdownView'
import { highlightCodeLines } from '../markdown/shiki'

interface FilePreviewPaneProps {
  target: FilePreviewTarget
  expanded: boolean
  onToggleExpand: () => void
  onSwitchChanges: () => void
  onSelectComment: (idx: number) => void
  onClose: () => void
}

export const FilePreviewPane: React.FC<FilePreviewPaneProps> = ({
  target,
  expanded,
  onToggleExpand,
  onSwitchChanges,
  onSelectComment,
  onClose
}) => {
  const dark = useWorkspaceStore((s) => s.dark)
  const [payload, setPayload] = useState<RemoteFilePayload | null>(null)
  const [tokenLines, setTokenLines] = useState<Array<Array<{ content: string; color?: string }>> | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [renderMd, setRenderMd] = useState(target.line == null)
  const [wrap, setWrap] = useState(false)
  const [copied, setCopied] = useState(false)
  const codeBoxRef = useRef<HTMLDivElement>(null)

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

      {/* Path subtitle */}
      <div className="px-3.5 py-1.5 border-b flex items-center justify-between text-[11px] font-mono shrink-0" style={{ borderColor: 'var(--border)', color: 'var(--text-3)' }}>
        <span className="truncate">{resolvedPath}</span>
        {target.host !== 'local' && (
          <span className="ml-2 px-1.5 py-0.5 rounded-[4px] shrink-0" style={{ background: 'var(--subtle)' }}>
            {target.host}
          </span>
        )}
      </div>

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
        ) : payload?.kind === 'text' ? (
          isMd && renderMd ? (
            <div className="p-5 text-[13.5px]">
              <MarkdownView text={payload.text || ''} />
            </div>
          ) : (
            <div className="py-2 font-mono text-[12px] leading-[1.6]">
              {(payload.text || '').split('\n').map((line, i) => {
                const lineNo = i + 1
                const startL = target.line ?? -1
                const endL = target.endLine ?? startL
                const isHighlighted = startL > 0 && lineNo >= startL && lineNo <= endL
                return (
                  <div
                    key={lineNo}
                    data-line={lineNo}
                    className={`flex px-3 ${wrap ? 'whitespace-pre-wrap break-all' : 'whitespace-pre'}`}
                    style={{
                      background: isHighlighted ? 'var(--accent-soft)' : undefined,
                      borderLeft: isHighlighted ? '3px solid var(--accent)' : '3px solid transparent'
                    }}
                  >
                    <span className="w-10 pr-3 text-right select-none shrink-0 tabular-nums" style={{ color: 'var(--text-3)' }}>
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
                )
              })}
            </div>
          )
        ) : (
          <div className="py-16 text-center text-[12.5px]" style={{ color: 'var(--text-3)' }}>
            不支持预览此文件类型（{payload?.kind}）
          </div>
        )}
      </div>
    </div>
  )
}
