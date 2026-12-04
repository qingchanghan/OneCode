import React, { useEffect, useState } from 'react'
import { ArrowUp, Folder, Home, Server, X } from 'lucide-react'
import type { RemoteDirectory } from '@shared/types'
import { AccentSpinner } from './AgentMark'

export const RemoteFolderModal: React.FC<{
  host: string
  initialPath?: string
  onSelect: (path: string) => void
  onClose: () => void
}> = ({ host, initialPath, onSelect, onClose }) => {
  const [target, setTarget] = useState(initialPath || '~')
  const [dir, setDir] = useState<RemoteDirectory | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    let alive = true
    setLoading(true)
    setError('')
    void window.onecode
      .listFolders({ host, path: target })
      .then((res) => {
        if (alive) setDir(res)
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
  }, [host, target])

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-6" onClick={onClose}>
      <div
        className="w-[520px] max-h-[520px] rounded-[14px] border flex flex-col overflow-hidden"
        style={{ background: 'var(--raised)', borderColor: 'var(--border-strong)', boxShadow: 'var(--shadow-float)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-4 py-3 border-b flex items-center gap-2" style={{ borderColor: 'var(--border)' }}>
          <Server size={14} style={{ color: 'var(--accent)' }} />
          <span className="font-semibold text-[13.5px] flex-1">选择远程目录 · {host}</span>
          <button onClick={onClose} style={{ color: 'var(--text-3)' }}>
            <X size={15} />
          </button>
        </div>

        <div className="px-4 py-2 border-b flex items-center gap-2 text-[12px]" style={{ borderColor: 'var(--border)' }}>
          <button
            disabled={loading || !dir || dir.parent === dir.path}
            onClick={() => dir && setTarget(dir.parent)}
            className="w-7 h-7 rounded-[6px] border flex items-center justify-center disabled:opacity-35"
            style={{ borderColor: 'var(--border)' }}
            title="上一级目录"
          >
            <ArrowUp size={13} />
          </button>
          <span className="flex-1 font-mono text-[11.5px] truncate" style={{ color: 'var(--text-2)' }}>
            {dir?.path || target}
          </span>
          <button
            onClick={() => setTarget('~')}
            className="px-2 h-7 rounded-[6px] border inline-flex items-center gap-1 hover:bg-[var(--hover)]"
            style={{ borderColor: 'var(--border)' }}
          >
            <Home size={11.5} />
            <span>主目录</span>
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-2 space-y-0.5 min-h-[220px]">
          {loading ? (
            <div className="py-12 flex items-center justify-center gap-2 text-[12.5px]" style={{ color: 'var(--text-3)' }}>
              <AccentSpinner size={13} />
              <span>读取目录…</span>
            </div>
          ) : error ? (
            <div className="py-10 px-4 text-center text-[12.5px]" style={{ color: 'var(--error)' }}>
              {error}
            </div>
          ) : dir?.folders.length ? (
            dir.folders.map((name) => (
              <button
                key={name}
                onClick={() => setTarget(dir.path === '/' ? `/${name}` : `${dir.path}/${name}`)}
                className="w-full px-3 py-1.5 rounded-[7px] flex items-center gap-2 text-left text-[12.5px] hover:bg-[var(--hover)]"
              >
                <Folder size={13} style={{ color: 'var(--accent)' }} />
                <span className="truncate">{name}</span>
              </button>
            ))
          ) : (
            <div className="py-10 text-center text-[12px]" style={{ color: 'var(--text-3)' }}>
              此目录下没有子文件夹
            </div>
          )}
        </div>

        <div className="px-4 py-3 border-t flex justify-end gap-2" style={{ borderColor: 'var(--border)' }}>
          <button onClick={onClose} className="px-3 h-8 rounded-[7px] text-[12.5px]" style={{ color: 'var(--text-2)' }}>
            取消
          </button>
          <button
            disabled={!dir}
            onClick={() => dir && onSelect(dir.path)}
            className="px-4 h-8 rounded-[7px] text-[12.5px] font-medium disabled:opacity-40"
            style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
          >
            选择此目录
          </button>
        </div>
      </div>
    </div>
  )
}
