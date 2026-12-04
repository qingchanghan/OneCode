import React, { useEffect, useState } from 'react'
import {
  AlertTriangle,
  ChevronRight,
  Folder,
  FolderX,
  GitBranch,
  Maximize2,
  Minimize2,
  RefreshCw,
  X
} from 'lucide-react'
import type { ChangeFile, ChangeIndex, ChangePatch, Session } from '@shared/types'
import { AccentSpinner } from '../AgentMark'
import { RemoteFolderModal } from '../RemoteFolderModal'

interface ChangesPaneProps {
  session: Session
  expanded: boolean
  onToggleExpand: () => void
  onClose: () => void
}

type ChangeScope = 'working' | 'staged' | 'branch'

export const ChangesPane: React.FC<ChangesPaneProps> = ({ session, expanded, onToggleExpand, onClose }) => {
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
        <div className="flex-1 min-h-0 flex flex-col">
          {/* File list summary */}
          <div className="px-3 py-1.5 border-b flex items-center justify-between text-[11.5px]" style={{ borderColor: 'var(--border)', color: 'var(--text-3)' }}>
            <span>{index.files.length} 个文件</span>
            <span className="font-mono tabular-nums space-x-1.5">
              <span style={{ color: 'var(--ok)' }}>+{totalAdded}</span>
              <span style={{ color: 'var(--error)' }}>-{totalRemoved}</span>
            </span>
          </div>

          <div className="max-h-[210px] overflow-y-auto border-b p-1.5 space-y-0.5 shrink-0" style={{ borderColor: 'var(--border)' }}>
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

          {/* Diff content */}
          <div className="flex-1 overflow-auto p-3 font-mono text-[11.5px] leading-[1.55]" style={{ background: 'var(--canvas)' }}>
            {loadingPatch ? (
              <div className="py-10 flex items-center justify-center gap-2 font-sans text-[12px]" style={{ color: 'var(--text-3)' }}>
                <AccentSpinner size={12} />
                <span>加载差异…</span>
              </div>
            ) : patch ? (
              <div className="min-w-max">
                {patch.patch.split('\n').map((line, i) => {
                  const isAdd = line.startsWith('+') && !line.startsWith('+++')
                  const isDel = line.startsWith('-') && !line.startsWith('---')
                  const isHunk = line.startsWith('@@')
                  return (
                    <div
                      key={i}
                      className="px-2 whitespace-pre"
                      style={{
                        background: isAdd
                          ? 'var(--ok-soft)'
                          : isDel
                            ? 'var(--error-soft)'
                            : isHunk
                              ? 'var(--accent-soft)'
                              : undefined,
                        color: isAdd
                          ? 'var(--ok)'
                          : isDel
                            ? 'var(--error)'
                            : isHunk
                              ? 'var(--accent)'
                              : 'var(--text-1)'
                      }}
                    >
                      {line || ' '}
                    </div>
                  )
                })}
                {patch.truncated && (
                  <div className="mt-2 font-sans text-[11.5px]" style={{ color: 'var(--text-3)' }}>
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
