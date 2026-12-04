import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Plus, RefreshCw, Search, Server, Trash2, X } from 'lucide-react'
import { folderName, machineLabel, sessionKey } from '@shared/types'
import { matchesSessionQuery, relativeStamp, shortTitle } from '@shared/format'
import { useWorkspaceStore } from '../stores/workspace'
import { AccentSpinner, AgentMark } from './AgentMark'

export const QuickSwitcherModal: React.FC = () => {
  const { quickSwitcherOpen, setQuickSwitcherOpen, sessions, runningKeys, selectSession } = useWorkspaceStore()
  const [q, setQ] = useState('')
  const [idx, setIdx] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (quickSwitcherOpen) {
      setQ('')
      setIdx(0)
      setTimeout(() => inputRef.current?.focus(), 20)
    }
  }, [quickSwitcherOpen])

  const matches = useMemo(
    () => sessions.filter((s) => matchesSessionQuery(s, q)).slice(0, 18),
    [sessions, q]
  )

  if (!quickSwitcherOpen) return null

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-start justify-center pt-[13vh]" onClick={() => setQuickSwitcherOpen(false)}>
      <div
        className="w-[540px] rounded-[14px] border overflow-hidden"
        style={{ background: 'var(--raised)', borderColor: 'var(--border-strong)', boxShadow: 'var(--shadow-float)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-4 h-12 border-b flex items-center gap-2.5" style={{ borderColor: 'var(--border)' }}>
          <Search size={15} style={{ color: 'var(--text-3)' }} />
          <input
            ref={inputRef}
            value={q}
            onChange={(e) => {
              setQ(e.target.value)
              setIdx(0)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setQuickSwitcherOpen(false)
              else if (e.key === 'ArrowDown') {
                e.preventDefault()
                setIdx((i) => Math.min(matches.length - 1, i + 1))
              } else if (e.key === 'ArrowUp') {
                e.preventDefault()
                setIdx((i) => Math.max(0, i - 1))
              } else if (e.key === 'Enter' && matches[idx]) {
                selectSession(matches[idx])
                setQuickSwitcherOpen(false)
              }
            }}
            placeholder="快速切换会话（标题、项目、机器或 Agent）…"
            className="flex-1 bg-transparent outline-none text-[14px]"
          />
          <span className="text-[11px] px-1.5 py-0.5 rounded" style={{ background: 'var(--subtle)', color: 'var(--text-3)' }}>
            ESC
          </span>
        </div>
        <div className="max-h-[380px] overflow-y-auto p-1.5 space-y-0.5">
          {matches.map((s, i) => {
            const k = sessionKey(s)
            const active = i === idx
            return (
              <button
                key={k}
                onMouseEnter={() => setIdx(i)}
                onClick={() => {
                  selectSession(s)
                  setQuickSwitcherOpen(false)
                }}
                className="w-full px-3 py-2 rounded-[8px] flex items-center gap-2.5 text-left"
                style={{ background: active ? 'var(--selected)' : undefined }}
              >
                <AgentMark agent={s.agent} size={16} />
                <div className="flex-1 min-w-0">
                  <div className="text-[13px] font-medium truncate">{shortTitle(s)}</div>
                  <div className="text-[11px] truncate" style={{ color: 'var(--text-3)' }}>
                    {machineLabel(s.host)} · {folderName(s.project)} · {s.agent}
                  </div>
                </div>
                {runningKeys.has(k) ? (
                  <AccentSpinner size={10} />
                ) : (
                  <span className="text-[11px] tabular-nums" style={{ color: 'var(--text-3)' }}>
                    {relativeStamp(s.updated)}
                  </span>
                )}
              </button>
            )
          })}
          {!matches.length && (
            <div className="py-10 text-center text-[12.5px]" style={{ color: 'var(--text-3)' }}>
              没有匹配的会话
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

export const SettingsModal: React.FC = () => {
  const { settingsOpen, setSettingsOpen, settings, online, updateSettings, removeHost, setAddHostOpen } = useWorkspaceStore()
  const [syncMsg, setSyncMsg] = useState('')
  const [syncingHost, setSyncingHost] = useState<string | null>(null)

  if (!settingsOpen) return null

  const syncHost = async (host: string): Promise<void> => {
    setSyncingHost(host)
    setSyncMsg('')
    try {
      const res = await window.onecode.syncPhoneHost(host)
      setSyncMsg(`${host} 同步完成（更新 ${res.updated.length} 个文件）`)
    } catch (err) {
      setSyncMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setSyncingHost(null)
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-6" onClick={() => setSettingsOpen(false)}>
      <div
        className="w-[520px] rounded-[14px] border overflow-hidden"
        style={{ background: 'var(--raised)', borderColor: 'var(--border-strong)', boxShadow: 'var(--shadow-float)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 py-3.5 border-b flex items-center justify-between" style={{ borderColor: 'var(--border)' }}>
          <span className="text-[14.5px] font-semibold">设置</span>
          <button onClick={() => setSettingsOpen(false)} style={{ color: 'var(--text-3)' }}>
            <X size={16} />
          </button>
        </div>

        <div className="p-5 space-y-5 text-[13px] max-h-[74vh] overflow-y-auto">
          {/* Appearance */}
          <div className="flex items-center justify-between">
            <div>
              <div className="font-medium">外观主题</div>
              <div className="text-[11.5px]" style={{ color: 'var(--text-3)' }}>跟随系统或固定浅色 / 深色</div>
            </div>
            <div className="flex p-0.5 rounded-[8px]" style={{ background: 'var(--subtle)' }}>
              {(
                [
                  ['system', '自动'],
                  ['light', '浅色'],
                  ['dark', '深色']
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  onClick={() => void updateSettings({ appearance: id })}
                  className="px-3 h-7 rounded-[6px] text-[12px] font-medium"
                  style={{
                    background: settings.appearance === id ? 'var(--raised)' : 'transparent',
                    color: settings.appearance === id ? 'var(--text-1)' : 'var(--text-2)'
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {/* Font size */}
          <div className="flex items-center justify-between gap-6">
            <div>
              <div className="font-medium">正文字号（{settings.readingSize} px）</div>
              <div className="text-[11.5px]" style={{ color: 'var(--text-3)' }}>同步应用于对话正文、表格与输入框</div>
            </div>
            <input
              type="range"
              min={12}
              max={17}
              step={0.5}
              value={settings.readingSize}
              onChange={(e) => void updateSettings({ readingSize: Number(e.target.value) })}
              className="w-36 accent-[var(--accent)]"
            />
          </div>

          {/* Toggles */}
          <div className="space-y-3 pt-2 border-t" style={{ borderColor: 'var(--border)' }}>
            {(
              [
                ['wideReading', '宽屏排版', '将正文阅读区从 780px 展开至 1160px'],
                ['notifyReplies', '回复完成通知', '后台会话执行结束时发送 macOS 系统通知'],
                ['dockBadge', 'Dock 图标显示回复中计数', '在程序坞图标右上角展示正在执行的会话数']
              ] as const
            ).map(([field, title, desc]) => (
              <label key={field} className="flex items-center justify-between cursor-pointer">
                <div>
                  <div className="font-medium">{title}</div>
                  <div className="text-[11.5px]" style={{ color: 'var(--text-3)' }}>{desc}</div>
                </div>
                <input
                  type="checkbox"
                  checked={settings[field]}
                  onChange={(e) => void updateSettings({ [field]: e.target.checked })}
                  className="w-4 h-4 accent-[var(--accent)]"
                />
              </label>
            ))}
          </div>

          {/* Hosts */}
          <div className="space-y-2 pt-2 border-t" style={{ borderColor: 'var(--border)' }}>
            <div className="flex items-center justify-between">
              <div className="font-medium">开发机与远程主机</div>
              <button
                onClick={() => {
                  setSettingsOpen(false)
                  setAddHostOpen(true)
                }}
                className="inline-flex items-center gap-1 text-[12px] font-medium"
                style={{ color: 'var(--accent)' }}
              >
                <Plus size={13} />
                <span>添加 SSH 主机</span>
              </button>
            </div>
            <div className="space-y-1.5">
              {settings.hosts.map((h) => (
                <div key={h} className="px-3 py-2 rounded-[9px] flex items-center gap-2" style={{ background: 'var(--subtle)' }}>
                  <span className="w-2 h-2 rounded-full" style={{ background: online.includes(h) ? 'var(--ok)' : 'var(--text-3)' }} />
                  <Server size={13} style={{ color: 'var(--text-2)' }} />
                  <span className="flex-1 font-medium">{machineLabel(h)}</span>
                  {h !== 'local' && (
                    <>
                      <button
                        disabled={syncingHost === h}
                        onClick={() => void syncHost(h)}
                        className="px-2 h-6 rounded-[6px] border text-[11px] inline-flex items-center gap-1 hover:bg-[var(--hover)]"
                        style={{ borderColor: 'var(--border-strong)' }}
                      >
                        <RefreshCw size={10.5} />
                        <span>同步手机服务</span>
                      </button>
                      <button onClick={() => void removeHost(h)} style={{ color: 'var(--text-3)' }}>
                        <Trash2 size={13} />
                      </button>
                    </>
                  )}
                </div>
              ))}
            </div>
            {syncMsg && <div className="text-[11.5px]" style={{ color: 'var(--accent)' }}>{syncMsg}</div>}
          </div>
        </div>
      </div>
    </div>
  )
}

export const AddHostModal: React.FC = () => {
  const { addHostOpen, setAddHostOpen, addHost } = useWorkspaceStore()
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  if (!addHostOpen) return null

  const submit = async (): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      await addHost(name)
      setName('')
      setAddHostOpen(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-6" onClick={() => setAddHostOpen(false)}>
      <div
        className="w-[400px] rounded-[13px] border p-4 space-y-3"
        style={{ background: 'var(--raised)', borderColor: 'var(--border-strong)', boxShadow: 'var(--shadow-float)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="text-[14px] font-semibold">添加 SSH 远程机器</div>
        <div className="text-[12px]" style={{ color: 'var(--text-2)' }}>
          填写 <code className="font-mono">~/.ssh/config</code> 中的主机别名，OneCode 将建立一条保活多路复用长连接。
        </div>
        <input
          autoFocus
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && name.trim()) void submit()
            if (e.key === 'Escape') setAddHostOpen(false)
          }}
          placeholder="例如 dev-gpu-01"
          className="w-full px-3 h-9 rounded-[8px] border bg-transparent font-mono text-[13px] outline-none"
          style={{ borderColor: 'var(--border-strong)' }}
        />
        {error && <div className="text-[12px]" style={{ color: 'var(--error)' }}>{error}</div>}
        <div className="flex justify-end gap-2">
          <button onClick={() => setAddHostOpen(false)} className="px-3 h-8 rounded-[7px] text-[12.5px]" style={{ color: 'var(--text-2)' }}>
            取消
          </button>
          <button
            disabled={busy || !name.trim()}
            onClick={() => void submit()}
            className="px-4 h-8 rounded-[7px] text-[12.5px] font-medium disabled:opacity-40"
            style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
          >
            {busy ? '连接中…' : '添加'}
          </button>
        </div>
      </div>
    </div>
  )
}

export const PairingModal: React.FC = () => {
  const { pairingOpen, setPairingOpen } = useWorkspaceStore()
  if (!pairingOpen) return null
  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-6" onClick={() => setPairingOpen(false)}>
      <div
        className="w-[440px] rounded-[14px] border p-5 space-y-3"
        style={{ background: 'var(--raised)', borderColor: 'var(--border-strong)', boxShadow: 'var(--shadow-float)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <span className="text-[14.5px] font-semibold">连接 iPhone / Android 手机端</span>
          <button onClick={() => setPairingOpen(false)} style={{ color: 'var(--text-3)' }}>
            <X size={15} />
          </button>
        </div>
        <p className="text-[12.5px] leading-relaxed" style={{ color: 'var(--text-2)' }}>
          OneCode 手机端（iOS / Android / 网页端）通过端到端加密中继与开发机通信，兼容现有 <code className="font-mono">mobile/host.py</code> 与已配对设备。如需同步更新远端开发机的手机服务，请在「设置 → 开发机与远程主机」中点击「同步手机服务」。
        </p>
        <div className="flex justify-end">
          <button
            onClick={() => setPairingOpen(false)}
            className="px-4 h-8 rounded-[8px] text-[12.5px] font-medium"
            style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
          >
            知道了
          </button>
        </div>
      </div>
    </div>
  )
}
