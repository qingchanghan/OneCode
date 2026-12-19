import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ChevronRight,
  Folder,
  FolderX,
  GitBranch,
  Maximize2,
  MessageSquare,
  Minimize2,
  Plus,
  RefreshCw,
  Send,
  Trash2,
  X
} from 'lucide-react'
import type { ChangeFile, ChangeIndex, ChangePatch, Session } from '@shared/types'
import {
  formatReviewCommentsPrompt,
  parseUnifiedDiff,
  type DiffRow,
  type InlineReviewComment
} from '@shared/diff'
import { triggerHaptic } from '../../mobile-bridge'
import { useWorkspaceStore } from '../../stores/workspace'
import { AccentSpinner } from '../AgentMark'
import { highlightCodeLines } from '../markdown/shiki'
import { RemoteFolderModal } from '../RemoteFolderModal'
import { InlineCommentBox } from './InlineCommentBox'

interface ChangesPaneProps {
  session: Session
  expanded: boolean
  onToggleExpand: () => void
  onSendCodeComment: (prompt: string) => Promise<void>
  onClose: () => void
}

const CHANGES_FILE_LIST_HEIGHT_KEY = 'onecode.changesFileListHeight'
const DEFAULT_CHANGES_FILE_LIST_MAX_HEIGHT = 210

function readSavedChangesListHeight(): number | null {
  try {
    const raw = window.localStorage.getItem(CHANGES_FILE_LIST_HEIGHT_KEY)
    if (raw !== null) {
      const parsed = Number(raw)
      if (Number.isFinite(parsed) && parsed > 0) return Math.round(parsed)
    }
  } catch {}
  return null
}

function writeSavedChangesListHeight(height: number | null): void {
  try {
    if (height === null) window.localStorage.removeItem(CHANGES_FILE_LIST_HEIGHT_KEY)
    else window.localStorage.setItem(CHANGES_FILE_LIST_HEIGHT_KEY, String(Math.round(height)))
  } catch {}
}

type ChangeScope = 'working' | 'staged' | 'branch'

export const ChangesPane: React.FC<ChangesPaneProps> = ({
  session,
  expanded,
  onToggleExpand,
  onSendCodeComment,
  onClose
}) => {
  const dark = useWorkspaceStore((s) => s.dark)
  const [scope, setScope] = useState<ChangeScope>('working')
  const [base, setBase] = useState('')
  const [contextLines, setContextLines] = useState(3)
  const [relocatedPath, setRelocatedPath] = useState<string | null>(null)
  const [remotePickerOpen, setRemotePickerOpen] = useState(false)
  const [index, setIndex] = useState<ChangeIndex | null>(null)
  const [loading, setLoading] = useState(true)
  const [issue, setIssue] = useState('')
  const [selectedFile, setSelectedFile] = useState<string | null>(null)
  const [patch, setPatch] = useState<ChangePatch | null>(null)
  const [loadingPatch, setLoadingPatch] = useState(false)
  const [autoFallbackDone, setAutoFallbackDone] = useState(false)
  const [seq, setSeq] = useState(0)
  const [fileListHeight, setFileListHeight] = useState<number | null>(() => readSavedChangesListHeight())
  const [resizingFileList, setResizingFileList] = useState(false)
  const changesSplitRef = useRef<HTMLDivElement>(null)
  const fileListRef = useRef<HTMLDivElement>(null)
  const fileListDragCleanupRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    return () => {
      fileListDragCleanupRef.current?.()
    }
  }, [])

  const startFileListResize = (e: React.MouseEvent): void => {
    e.preventDefault()
    fileListDragCleanupRef.current?.()
    const startY = e.clientY
    const startH =
      fileListRef.current?.getBoundingClientRect().height || DEFAULT_CHANGES_FILE_LIST_MAX_HEIGHT
    setResizingFileList(true)
    const prevCursor = document.body.style.cursor
    const prevSelect = document.body.style.userSelect
    document.body.style.cursor = 'row-resize'
    document.body.style.userSelect = 'none'
    const clampListH = (h: number): number => {
      const totalH = changesSplitRef.current?.clientHeight || 0
      const maxH = totalH > 0 ? Math.max(80, Math.min(Math.floor(totalH * 0.65), totalH - 180)) : 460
      return Math.round(Math.max(80, Math.min(maxH, h)))
    }
    let latestH = clampListH(startH)

    const onMove = (ev: MouseEvent): void => {
      const nextH = clampListH(startH + (ev.clientY - startY))
      latestH = nextH
      setFileListHeight(nextH)
    }

    const cleanup = (): void => {
      setResizingFileList(false)
      document.body.style.cursor = prevCursor
      document.body.style.userSelect = prevSelect
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      if (fileListDragCleanupRef.current === cleanup) fileListDragCleanupRef.current = null
    }

    const onUp = (): void => {
      cleanup()
      writeSavedChangesListHeight(latestH)
    }

    fileListDragCleanupRef.current = cleanup
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  // Inline code review commenting (single line or Shift+click multi-line range)
  const [commentAnchor, setCommentAnchor] = useState<{ startIdx: number; endIdx: number } | null>(null)
  const [stagedComments, setStagedComments] = useState<InlineReviewComment[]>([])
  const [sendingComment, setSendingComment] = useState(false)
  const [commentFeedback, setCommentFeedback] = useState('')
  const diffScrollRef = useRef<HTMLDivElement>(null)
  const [diffPaneWidth, setDiffPaneWidth] = useState<number>(460)

  useEffect(() => {
    const el = diffScrollRef.current
    if (!el) return
    const update = (): void => {
      if (el.clientWidth > 0) setDiffPaneWidth(el.clientWidth)
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [loading, index, selectedFile])

  const diffRows = useMemo(() => (patch ? parseUnifiedDiff(patch.patch) : []), [patch])

  // Syntax-highlight all code rows with Shiki while preserving green/red diff backgrounds
  const [tokenMap, setTokenMap] = useState<Map<number, Array<{ content: string; color?: string }>> | null>(null)
  useEffect(() => {
    setTokenMap(null)
    if (!diffRows.length || !selectedFile) return
    const ext = selectedFile.includes('.') ? selectedFile.split('.').pop() || '' : ''
    const codeRows = diffRows.filter((r) => r.kind === 'add' || r.kind === 'del' || r.kind === 'ctx')
    if (!codeRows.length || codeRows.length > 4000) return
    const stripped = codeRows.map((r) => (r.text.length > 0 ? r.text.slice(1) : ''))
    let alive = true
    void highlightCodeLines(stripped.join('\n'), ext, dark).then((lines) => {
      if (!alive || !lines) return
      const map = new Map<number, Array<{ content: string; color?: string }>>()
      for (let i = 0; i < codeRows.length && i < lines.length; i++) {
        map.set(codeRows[i].idx, lines[i])
      }
      setTokenMap(map)
    })
    return () => {
      alive = false
    }
  }, [diffRows, selectedFile, dark])

  useEffect(() => {
    setCommentAnchor(null)
  }, [selectedFile, scope, base])

  useEffect(() => {
    return window.onecode.onTourCommand(({ cmd }) => {
      if (cmd === 'demoComment' && diffRows.length > 0) {
        const hit = diffRows.find((r) => r.kind === 'add' || r.kind === 'del' || r.kind === 'ctx')
        if (hit) setCommentAnchor({ startIdx: hit.idx, endIdx: hit.idx })
      }
    })
  }, [diffRows])

  const activeProject = relocatedPath ?? session.project

  useEffect(() => {
    setRelocatedPath(null)
    setScope('working')
    setBase('')
    setSelectedFile(null)
    setPatch(null)
    setAutoFallbackDone(false)
  }, [session.host, session.agent, session.id])

  useEffect(() => {
    let alive = true
    setLoading(true)
    setIssue('')
    void (async () => {
      try {
        const res = (await window.onecode.getChanges({
          host: session.host,
          path: activeProject,
          scope,
          base: scope === 'branch' && base ? base : undefined
        })) as ChangeIndex
        if (!alive) return
        // Auto-fallback to branch diff when working tree has no real tracked changes
        const noRealWorking =
          !res.errorKind && (res.files.length === 0 || res.files.every((f) => f.path.endsWith('/')))
        if (scope === 'working' && noRealWorking && !autoFallbackDone && res.base) {
          setAutoFallbackDone(true)
          const branchRes = (await window.onecode.getChanges({
            host: session.host,
            path: activeProject,
            scope: 'branch',
            base: res.base
          })) as ChangeIndex
          if (!alive) return
          if (!branchRes.errorKind && branchRes.files.length > 0) {
            setScope('branch')
            setBase(branchRes.base || res.base)
            setIndex(branchRes)
            setSelectedFile(branchRes.files[0]?.path || null)
            setLoading(false)
            return
          }
        }
        setIndex(res)
        if (!base && res.base) setBase(res.base)
        setSelectedFile((prev) =>
          prev && res.files.some((f) => f.path === prev) ? prev : res.files[0]?.path || null
        )
      } catch (err) {
        if (alive) setIssue(err instanceof Error ? err.message : String(err))
      } finally {
        if (alive) setLoading(false)
      }
    })()
    return () => {
      alive = false
    }
  }, [session.host, activeProject, scope, base, seq])

  useEffect(() => {
    if (!selectedFile || !index || index.errorKind) {
      setPatch(null)
      return
    }
    let alive = true
    setLoadingPatch(true)
    void window.onecode
      .getChanges({
        host: session.host,
        path: activeProject,
        scope,
        base: scope === 'branch' && base ? base : undefined,
        file: selectedFile,
        context: contextLines
      })
      .then((res) => {
        if (alive) setPatch(res as ChangePatch)
      })
      .catch((err) => {
        if (alive) setPatch({ patch: err instanceof Error ? err.message : String(err), truncated: false })
      })
      .finally(() => {
        if (alive) setLoadingPatch(false)
      })
    return () => {
      alive = false
    }
  }, [session.host, activeProject, scope, base, selectedFile, contextLines, index])

  const relocate = async (): Promise<void> => {
    if (session.host === 'local') {
      const picked = await window.onecode.pickDirectory(activeProject)
      if (picked) {
        setRelocatedPath(picked)
        setScope('working')
        setAutoFallbackDone(false)
        setSeq((n) => n + 1)
      }
    } else {
      setRemotePickerOpen(true)
    }
  }

  const totalAdded = (index?.files || []).reduce((a, f) => a + (f.added || 0), 0)
  const totalRemoved = (index?.files || []).reduce((a, f) => a + (f.removed || 0), 0)

  const handleRowCommentClick = (row: DiffRow, shiftKey: boolean): void => {
    if (row.kind === 'meta' || row.kind === 'hunk') return
    triggerHaptic('light')
    setCommentAnchor((prev) => {
      if (shiftKey && prev) {
        return { startIdx: Math.min(prev.startIdx, row.idx), endIdx: Math.max(prev.endIdx, row.idx) }
      }
      return { startIdx: row.idx, endIdx: row.idx }
    })
  }

  const buildCommentFromAnchor = (commentText: string): InlineReviewComment | null => {
    if (!commentAnchor || !selectedFile) return null
    const slice = diffRows.filter(
      (r) => r.idx >= commentAnchor.startIdx && r.idx <= commentAnchor.endIdx && r.kind !== 'meta' && r.kind !== 'hunk'
    )
    if (!slice.length) return null
    const allDel = slice.every((r) => r.kind === 'del')
    const nums = slice.map((r) => (allDel ? r.oldLine : r.newLine ?? r.oldLine)).filter((n): n is number => n !== null)
    const startLine = nums.length ? Math.min(...nums) : 1
    const endLine = nums.length ? Math.max(...nums) : startLine

    // Include +/- 2 surrounding context lines when commenting on a single line so LLM gets crisp context
    const ctxStart = Math.max(0, commentAnchor.startIdx - (slice.length === 1 ? 2 : 0))
    const ctxEnd = Math.min(diffRows.length - 1, commentAnchor.endIdx + (slice.length === 1 ? 2 : 0))
    const snippetLines = diffRows
      .slice(ctxStart, ctxEnd + 1)
      .filter((r) => r.kind !== 'meta' && r.kind !== 'hunk')
      .map((r) => {
        const ln = r.newLine ?? r.oldLine ?? ''
        const mark = r.kind === 'add' ? '+' : r.kind === 'del' ? '-' : ' '
        const body = r.kind === 'add' || r.kind === 'del' || r.kind === 'ctx' ? r.text.slice(1) : r.text
        return `${mark}${String(ln).padStart(4)} | ${body}`
      })

    return {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      file: selectedFile,
      startLine,
      endLine,
      side: allDel ? 'old' : 'new',
      snippet: snippetLines.join('\n'),
      lang: 'diff',
      comment: commentText
    }
  }

  const dispatchComments = async (list: InlineReviewComment[], clearStaged = false): Promise<void> => {
    if (!list.length || sendingComment) return
    setSendingComment(true)
    setCommentFeedback('')
    try {
      await onSendCodeComment(formatReviewCommentsPrompt(list))
      triggerHaptic('success')
      setCommentAnchor(null)
      if (clearStaged) setStagedComments([])
      setCommentFeedback(`已将 ${list.length} 条代码审查意见发给 ${session.agent}`)
      setTimeout(() => setCommentFeedback(''), 3000)
    } catch (err) {
      setCommentFeedback(err instanceof Error ? err.message : String(err))
    } finally {
      setSendingComment(false)
    }
  }

  const renderErrorState = (kind: string, message: string, checkedPath: string): React.ReactNode => (
    <div className="flex-1 flex flex-col items-center justify-center px-6 text-center gap-2.5">
      {kind === 'missing' ? (
        <FolderX size={26} style={{ color: 'var(--text-3)' }} />
      ) : kind === 'not_git' ? (
        <Folder size={26} style={{ color: 'var(--text-3)' }} />
      ) : (
        <AlertTriangle size={26} style={{ color: 'var(--warn)' }} />
      )}
      <div className="text-[13px] font-medium">{message}</div>
      {checkedPath && (
        <div className="text-[11px] font-mono break-all select-text" style={{ color: 'var(--text-3)' }}>
          {checkedPath}
        </div>
      )}
      <div className="flex items-center gap-2 pt-1">
        {kind === 'missing' ? (
          <>
            <button
              onClick={() => void relocate()}
              className="px-3 h-7 rounded-[7px] border text-[12px] hover:bg-[var(--hover)]"
              style={{ borderColor: 'var(--border-strong)' }}
            >
              重新定位目录…
            </button>
            {checkedPath && (
              <button
                onClick={() => void window.onecode.copyText(checkedPath)}
                className="px-3 h-7 rounded-[7px] border text-[12px] hover:bg-[var(--hover)]"
                style={{ borderColor: 'var(--border-strong)' }}
              >
                复制路径
              </button>
            )}
          </>
        ) : kind === 'not_git' ? (
          <>
            {session.host === 'local' && checkedPath && (
              <button
                onClick={() => void window.onecode.openFinder(checkedPath)}
                className="px-3 h-7 rounded-[7px] border text-[12px] hover:bg-[var(--hover)]"
                style={{ borderColor: 'var(--border-strong)' }}
              >
                在访达中打开
              </button>
            )}
            <button
              onClick={() => void relocate()}
              className="px-3 h-7 rounded-[7px] border text-[12px] hover:bg-[var(--hover)]"
              style={{ borderColor: 'var(--border-strong)' }}
            >
              选择其他目录…
            </button>
          </>
        ) : (
          <>
            <button
              onClick={() => setSeq((n) => n + 1)}
              className="px-3 h-7 rounded-[7px] border text-[12px] hover:bg-[var(--hover)]"
              style={{ borderColor: 'var(--border-strong)' }}
            >
              重试
            </button>
            <button
              onClick={() => void relocate()}
              className="px-3 h-7 rounded-[7px] border text-[12px] hover:bg-[var(--hover)]"
              style={{ borderColor: 'var(--border-strong)' }}
            >
              重新定位目录…
            </button>
          </>
        )}
      </div>
    </div>
  )

  return (
    <div className="h-full flex flex-col border-l" style={{ background: 'var(--shelf)', borderColor: 'var(--border)' }}>
      {/* Header */}
      <div className="h-[46px] px-3.5 border-b flex items-center gap-2 shrink-0" style={{ borderColor: 'var(--border)' }}>
        <GitBranch size={14} style={{ color: 'var(--accent)' }} />
        <span className="text-[13px] font-semibold">变更</span>
        {index?.branch && (
          <span className="text-[11.5px] font-mono truncate px-1.5 py-0.5 rounded-[5px]" style={{ background: 'var(--subtle)', color: 'var(--text-2)' }}>
            {index.branch}
          </span>
        )}
        <div className="flex-1" />
        <button onClick={() => setSeq((n) => n + 1)} title="刷新" className="w-7 h-7 rounded-[6px] flex items-center justify-center hover:bg-[var(--hover)]" style={{ color: 'var(--text-2)' }}>
          <RefreshCw size={13} />
        </button>
        <button onClick={onToggleExpand} title={expanded ? '恢复侧栏宽度' : '展开全宽'} className="w-7 h-7 rounded-[6px] flex items-center justify-center hover:bg-[var(--hover)]" style={{ color: 'var(--text-2)' }}>
          {expanded ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
        </button>
        <button onClick={onClose} title="关闭" className="w-7 h-7 rounded-[6px] flex items-center justify-center hover:bg-[var(--hover)]" style={{ color: 'var(--text-2)' }}>
          <X size={14} />
        </button>
      </div>

      {/* Scope & base bar */}
      <div className="px-3 py-2 border-b flex items-center gap-2 text-[12px] shrink-0" style={{ borderColor: 'var(--border)' }}>
        <select
          value={scope}
          onChange={(e) => {
            setAutoFallbackDone(true)
            setScope(e.target.value as ChangeScope)
          }}
          className="h-7 px-2 rounded-[6px] border bg-transparent outline-none"
          style={{ borderColor: 'var(--border-strong)', background: 'var(--raised)' }}
        >
          <option value="working">工作区</option>
          <option value="staged">暂存区</option>
          <option value="branch">分支对比</option>
        </select>

        {scope === 'branch' && index?.bases && index.bases.length > 0 && (
          <select
            value={base}
            onChange={(e) => setBase(e.target.value)}
            className="h-7 px-2 rounded-[6px] border bg-transparent outline-none max-w-[140px] font-mono text-[11px]"
            style={{ borderColor: 'var(--border-strong)', background: 'var(--raised)' }}
          >
            {index.bases.map((b) => (
              <option key={b} value={b}>
                {b.replace(/^refs\/(heads|remotes)\//, '')}
              </option>
            ))}
          </select>
        )}

        <div className="flex-1" />
        <select
          value={contextLines}
          onChange={(e) => setContextLines(Number(e.target.value))}
          className="h-7 px-1.5 rounded-[6px] border bg-transparent outline-none text-[11px]"
          style={{ borderColor: 'var(--border)' }}
        >
          <option value={3}>上下文 3 行</option>
          <option value={20}>上下文 20 行</option>
          <option value={10000}>完整文件</option>
        </select>
      </div>

      {loading ? (
        <div className="flex-1 flex items-center justify-center gap-2 text-[12.5px]" style={{ color: 'var(--text-3)' }}>
          <AccentSpinner size={13} />
          <span>读取 Git 变更…</span>
        </div>
      ) : issue ? (
        renderErrorState('git_error', issue, activeProject)
      ) : index?.errorKind ? (
        renderErrorState(index.errorKind, index.note || '无法读取此工作区', index.checkedPath || activeProject)
      ) : !index || index.files.length === 0 ? (
        <div className="flex-1 flex flex-col items-center justify-center px-6 text-center gap-2 text-[12.5px]" style={{ color: 'var(--text-3)' }}>
          <div>{index?.note || '当前范围没有文件变更'}</div>
        </div>
      ) : (
        <div ref={changesSplitRef} className="flex-1 min-h-0 flex flex-col">
          {/* File list summary */}
          <div className="px-3 py-1.5 border-b flex items-center justify-between text-[11.5px]" style={{ borderColor: 'var(--border)', color: 'var(--text-3)' }}>
            <span>{index.files.length} 个文件</span>
            <span className="font-mono tabular-nums space-x-1.5">
              <span style={{ color: 'var(--ok)' }}>+{totalAdded}</span>
              <span style={{ color: 'var(--error)' }}>-{totalRemoved}</span>
            </span>
          </div>

          <div className="relative shrink-0">
            <div
              ref={fileListRef}
              className="overflow-y-auto border-b p-1.5 space-y-0.5"
              style={{
                borderColor: 'var(--border)',
                ...(fileListHeight !== null
                  ? { height: fileListHeight, maxHeight: '65%' }
                  : { maxHeight: DEFAULT_CHANGES_FILE_LIST_MAX_HEIGHT })
              }}
            >
              {index.files.map((f: ChangeFile) => {
                const active = f.path === selectedFile
                return (
                  <button
                    key={f.path}
                    onClick={() => setSelectedFile(f.path)}
                    className="w-full px-2 py-1 rounded-[6px] flex items-center gap-2 text-left text-[12px] hover:bg-[var(--hover)]"
                    style={{ background: active ? 'var(--selected)' : undefined }}
                  >
                    <ChevronRight size={11} style={{ color: 'var(--text-3)' }} className="shrink-0" />
                    <span className="font-mono truncate flex-1">{f.path}</span>
                    {f.untracked ? (
                      <span className="text-[10.5px] px-1 rounded" style={{ color: 'var(--ok)', background: 'var(--ok-soft)' }}>
                        U
                      </span>
                    ) : (
                      <span className="text-[11px] font-mono tabular-nums shrink-0 space-x-1">
                        {f.added != null && f.added > 0 && <span style={{ color: 'var(--ok)' }}>+{f.added}</span>}
                        {f.removed != null && f.removed > 0 && <span style={{ color: 'var(--error)' }}>-{f.removed}</span>}
                      </span>
                    )}
                  </button>
                )
              })}
            </div>
            <div
              onMouseDown={startFileListResize}
              onDoubleClick={() => {
                setFileListHeight(null)
                writeSavedChangesListHeight(null)
              }}
              title="拖动调整高度，双击重置"
              className="absolute left-0 right-0 bottom-0 h-[6px] -mb-[3px] z-20 cursor-row-resize group flex items-center select-none"
            >
              <div
                className="h-[2px] w-full transition-colors group-hover:bg-[var(--accent)]/50"
                style={{
                  background: resizingFileList ? 'var(--accent)' : undefined
                }}
              />
            </div>
          </div>

          {/* Staged batch comments bar or send confirmation toast */}
          {(stagedComments.length > 0 || commentFeedback) && (
            <div
              className="px-3 py-1.5 border-b flex items-center gap-2 text-[11.5px] shrink-0"
              style={{
                borderColor: 'var(--border)',
                background: stagedComments.length > 0 ? 'var(--accent-soft)' : 'var(--ok-soft)',
                color: stagedComments.length > 0 ? 'var(--accent)' : 'var(--ok)'
              }}
            >
              {stagedComments.length > 0 ? (
                <>
                  <MessageSquare size={12} className="shrink-0" />
                  <span className="font-medium flex-1 truncate">
                    已暂存 {stagedComments.length} 条代码评论
                  </span>
                  <button
                    onClick={() => setStagedComments([])}
                    title="清空暂存评论"
                    className="p-1 rounded hover:bg-black/10"
                  >
                    <Trash2 size={11.5} />
                  </button>
                  <button
                    disabled={sendingComment}
                    onClick={() => void dispatchComments(stagedComments, true)}
                    className="px-2.5 h-6 rounded-[6px] font-medium inline-flex items-center gap-1"
                    style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
                  >
                    {sendingComment ? <AccentSpinner size={10} /> : <Send size={10.5} />}
                    <span>发送全部</span>
                  </button>
                </>
              ) : (
                <span className="truncate flex-1">{commentFeedback}</span>
              )}
            </div>
          )}

          {/* Diff content with line numbers & hover/click inline + Comment */}
          <div ref={diffScrollRef} className="flex-1 overflow-auto py-2 font-mono text-[11.5px] leading-[1.58]" style={{ background: 'var(--canvas)' }}>
            {loadingPatch ? (
              <div className="py-10 flex items-center justify-center gap-2 font-sans text-[12px]" style={{ color: 'var(--text-3)' }}>
                <AccentSpinner size={12} />
                <span>加载差异…</span>
              </div>
            ) : patch ? (
              <div className="min-w-max">
                {diffRows.map((row) => {
                  const isAdd = row.kind === 'add'
                  const isDel = row.kind === 'del'
                  const isHunk = row.kind === 'hunk'
                  const commentable = row.kind === 'add' || row.kind === 'del' || row.kind === 'ctx'
                  const inSelection =
                    commentAnchor !== null && row.idx >= commentAnchor.startIdx && row.idx <= commentAnchor.endIdx
                  const showBoxHere = commentAnchor !== null && row.idx === commentAnchor.endIdx
                  const stagedOnLine = selectedFile
                    ? stagedComments.filter(
                        (c) =>
                          c.file === selectedFile &&
                          ((row.newLine != null && row.newLine >= c.startLine && row.newLine <= c.endLine && c.side !== 'old') ||
                            (row.oldLine != null && row.oldLine >= c.startLine && row.oldLine <= c.endLine && c.side === 'old'))
                      )
                    : []

                  const anchorMeta = showBoxHere ? buildCommentFromAnchor('') : null

                  return (
                    <React.Fragment key={row.idx}>
                      <div
                        onClick={(e) => commentable && handleRowCommentClick(row, e.shiftKey)}
                        className={`flex items-stretch px-2 group/line ${commentable ? 'cursor-pointer hover:brightness-110' : ''}`}
                        style={{
                          background: inSelection
                            ? 'var(--accent-soft)'
                            : isAdd
                              ? 'var(--ok-soft)'
                              : isDel
                                ? 'var(--error-soft)'
                                : isHunk
                                  ? 'color-mix(in srgb, var(--accent-soft) 65%, transparent)'
                                  : undefined,
                          borderLeft: inSelection
                            ? '2px solid var(--accent)'
                            : isAdd
                              ? '2px solid color-mix(in srgb, var(--ok) 65%, transparent)'
                              : isDel
                                ? '2px solid color-mix(in srgb, var(--error) 65%, transparent)'
                                : '2px solid transparent'
                        }}
                      >
                        {/* Gutter + comment trigger */}
                        <span className="w-[22px] shrink-0 flex items-center justify-center select-none">
                          {commentable && (
                            <button
                              type="button"
                              title="对此行添加审查评论并直接发送给 Agent（Shift+点击选多行）"
                              onClick={(e) => {
                                e.stopPropagation()
                                handleRowCommentClick(row, e.shiftKey)
                              }}
                              className={`w-[16px] h-[16px] rounded-[4px] flex items-center justify-center transition-opacity ${
                                inSelection || stagedOnLine.length > 0
                                  ? 'opacity-100'
                                  : 'opacity-0 group-hover/line:opacity-100'
                              }`}
                              style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
                            >
                              <Plus size={11} strokeWidth={2.5} />
                            </button>
                          )}
                        </span>
                        {/* Old / New line numbers + dedicated +/- marker column */}
                        {commentable && (
                          <>
                            <span className="w-8 pr-1.5 text-right select-none shrink-0 tabular-nums opacity-55" style={{ color: 'var(--text-3)' }}>
                              {row.oldLine ?? ''}
                            </span>
                            <span className="w-8 pr-2 text-right select-none shrink-0 tabular-nums opacity-75" style={{ color: 'var(--text-3)' }}>
                              {row.newLine ?? ''}
                            </span>
                            <span
                              className="w-4 text-center select-none shrink-0 font-semibold mr-1"
                              style={{ color: isAdd ? 'var(--ok)' : isDel ? 'var(--error)' : 'var(--text-3)' }}
                            >
                              {isAdd ? '+' : isDel ? '−' : ' '}
                            </span>
                          </>
                        )}
                        <span
                          className="whitespace-pre flex-1 pr-3"
                          style={{
                            color: isHunk ? 'var(--accent)' : row.kind === 'meta' ? 'var(--text-3)' : 'var(--text-1)'
                          }}
                        >
                          {commentable ? (
                            (() => {
                              const toks = tokenMap?.get(row.idx)
                              if (toks) {
                                return toks.length > 0
                                  ? toks.map((tok, ti) => (
                                      <span key={ti} style={{ color: tok.color }}>
                                        {tok.content}
                                      </span>
                                    ))
                                  : ' '
                              }
                              return row.text.length > 0 ? row.text.slice(1) || ' ' : ' '
                            })()
                          ) : (
                            row.text || ' '
                          )}
                        </span>
                      </div>

                      {/* Staged comment pill inline */}
                      {stagedOnLine.map((sc) =>
                        (sc.side === 'old' ? row.oldLine : row.newLine) === sc.endLine ? (
                          <div
                            key={sc.id}
                            className="mx-3 my-1 px-2.5 py-1.5 rounded-[8px] border flex items-center gap-2 font-sans text-[12px]"
                            style={{ background: 'var(--raised)', borderColor: 'var(--accent)', color: 'var(--text-1)' }}
                          >
                            <MessageSquare size={11.5} style={{ color: 'var(--accent)' }} className="shrink-0" />
                            <span className="flex-1 truncate">{sc.comment}</span>
                            <button
                              onClick={() => setStagedComments((prev) => prev.filter((x) => x.id !== sc.id))}
                              style={{ color: 'var(--text-3)' }}
                            >
                              <X size={12} />
                            </button>
                          </div>
                        ) : null
                      )}

                      {/* Inline comment composer right below active line */}
                      {showBoxHere && anchorMeta && (
                        <InlineCommentBox
                          file={anchorMeta.file}
                          startLine={anchorMeta.startLine}
                          endLine={anchorMeta.endLine}
                          side={anchorMeta.side}
                          snippetPreview={anchorMeta.snippet}
                          sending={sendingComment}
                          containerWidth={diffPaneWidth}
                          onSendNow={(txt) => {
                            const built = buildCommentFromAnchor(txt)
                            if (built) void dispatchComments([built], false)
                          }}
                          onStage={(txt) => {
                            const built = buildCommentFromAnchor(txt)
                            if (built) {
                              setStagedComments((prev) => [...prev, built])
                              setCommentAnchor(null)
                            }
                          }}
                          onCancel={() => setCommentAnchor(null)}
                        />
                      )}
                    </React.Fragment>
                  )
                })}
                {patch.truncated && (
                  <div className="mt-2 px-3 font-sans text-[11.5px]" style={{ color: 'var(--text-3)' }}>
                    已显示前 2,000 行差异预览，后续内容已截断
                  </div>
                )}
              </div>
            ) : null}
          </div>
        </div>
      )}

      {remotePickerOpen && (
        <RemoteFolderModal
          host={session.host}
          initialPath={activeProject}
          onSelect={(picked) => {
            setRemotePickerOpen(false)
            setRelocatedPath(picked)
            setScope('working')
            setAutoFallbackDone(false)
            setSeq((n) => n + 1)
          }}
          onClose={() => setRemotePickerOpen(false)}
        />
      )}
    </div>
  )
}
