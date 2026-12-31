import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import QRCode from 'qrcode'
import { Bell, Check, Copy, Pin, Plus, RefreshCw, Search, Server, Trash2, X } from 'lucide-react'
import {
  collectTeamWorkerMatcher,
  folderName,
  isSessionArchived,
  isTeamWorkerSession,
  machineLabel,
  sessionKey
} from '@shared/types'
import { matchesSessionQuery, relativeStamp, shortTitle } from '@shared/format'
import { isMobileShell } from '../mobile-bridge'
import { useWorkspaceStore } from '../stores/workspace'
import { AccentSpinner, AgentMark } from './AgentMark'

function detectProviderLabel(raw: string): string {
  const u = raw.trim().toLowerCase()
  if (u.includes('api.day.app') || u.includes('bark')) return 'Bark'
  if (u.includes('qyapi.weixin.qq.com')) return '企业微信'
  if (u.includes('sctapi.ftqq.com') || u.includes('sc.ftqq.com')) return 'Server酱 · 个人微信'
  if (u.includes('pushplus.plus')) return 'PushPlus · 个人微信'
  if (u.includes('open.feishu.cn') || u.includes('open.larksuite.com')) return '飞书'
  if (u.includes('oapi.dingtalk.com')) return '钉钉'
  return 'Webhook'
}

export const QuickSwitcherModal: React.FC = () => {
  const quickSwitcherOpen = useWorkspaceStore((s) => s.quickSwitcherOpen)
  if (!quickSwitcherOpen) return null
  return <QuickSwitcherModalInner />
}

const QuickSwitcherModalInner: React.FC = () => {
  const { setQuickSwitcherOpen, sessions, settings, teams, runningKeys, selectSession } = useWorkspaceStore(
    useShallow((s) => ({
      setQuickSwitcherOpen: s.setQuickSwitcherOpen,
      sessions: s.sessions,
      settings: s.settings,
      teams: s.teams,
      runningKeys: s.runningKeys,
      selectSession: s.selectSession
    }))
  )
  const [q, setQ] = useState('')
  const [idx, setIdx] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    setTimeout(() => inputRef.current?.focus(), 20)
  }, [])

  const pinnedOrder = useMemo(
    () => new Map((settings.pins || []).map((k, i) => [k, i])),
    [settings.pins]
  )
  const archivedSet = useMemo(() => new Set(settings.archived || []), [settings.archived])
  const unarchivedSet = useMemo(() => new Set(settings.unarchived || []), [settings.unarchived])
  const workerMatcher = useMemo(() => collectTeamWorkerMatcher(teams), [teams])

  const matches = useMemo(() => {
    const query = q.trim()
    const nonWorkers = sessions.filter((s) => !isTeamWorkerSession(s, workerMatcher))
    if (!query) {
      const active = nonWorkers.filter((s) => !isSessionArchived(s, archivedSet, unarchivedSet))
      const pinned: typeof active = []
      const rest: typeof active = []
      for (const s of active) {
        if (pinnedOrder.has(sessionKey(s))) pinned.push(s)
        else rest.push(s)
      }
      pinned.sort((a, b) => (pinnedOrder.get(sessionKey(a)) ?? 0) - (pinnedOrder.get(sessionKey(b)) ?? 0))
      return [...pinned, ...rest].slice(0, 18)
    }

    const activePinned: typeof nonWorkers = []
    const activeRest: typeof nonWorkers = []
    const archivedHits: typeof nonWorkers = []
    for (const s of nonWorkers) {
      if (!matchesSessionQuery(s, query)) continue
      const k = sessionKey(s)
      if (isSessionArchived(s, archivedSet, unarchivedSet)) {
        archivedHits.push(s)
      } else if (pinnedOrder.has(k)) {
        activePinned.push(s)
      } else {
        activeRest.push(s)
      }
    }
    activePinned.sort((a, b) => (pinnedOrder.get(sessionKey(a)) ?? 0) - (pinnedOrder.get(sessionKey(b)) ?? 0))
    return [...activePinned, ...activeRest, ...archivedHits].slice(0, 18)
  }, [sessions, q, pinnedOrder, archivedSet, unarchivedSet, workerMatcher])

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
            const isPinned = pinnedOrder.has(k)
            const isArchived = isSessionArchived(s, archivedSet, unarchivedSet)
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
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="text-[13px] font-medium truncate">{shortTitle(s)}</span>
                    {isPinned && !isArchived && (
                      <Pin
                        size={11}
                        className="shrink-0 fill-current"
                        style={{ color: 'var(--accent)' }}
                        aria-label="已置顶"
                      />
                    )}
                    {isArchived && (
                      <span
                        className="text-[10px] px-1.5 py-[1px] rounded-[4px] shrink-0 font-medium"
                        style={{ background: 'var(--subtle)', color: 'var(--text-3)' }}
                      >
                        已归档
                      </span>
                    )}
                  </div>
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
  const settingsOpen = useWorkspaceStore((s) => s.settingsOpen)
  if (!settingsOpen) return null
  return <SettingsModalInner />
}

const SettingsModalInner: React.FC = () => {
  const { setSettingsOpen, settings, online, updateSettings, removeHost, setAddHostOpen } = useWorkspaceStore(
    useShallow((s) => ({
      setSettingsOpen: s.setSettingsOpen,
      settings: s.settings,
      online: s.online,
      updateSettings: s.updateSettings,
      removeHost: s.removeHost,
      setAddHostOpen: s.setAddHostOpen
    }))
  )
  const [syncMsg, setSyncMsg] = useState('')
  const [syncingHost, setSyncingHost] = useState<string | null>(null)
  const [webhookText, setWebhookText] = useState(() => (settings.notifyWebhooks || []).join('\n'))
  const [testingNotify, setTestingNotify] = useState(false)
  const [testResult, setTestResult] = useState('')
  const mobile = isMobileShell()

  const saveWebhooks = (raw: string): string[] => {
    const urls = raw
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => /^https?:\/\//i.test(l))
    void updateSettings({ notifyWebhooks: urls })
    return urls
  }

  const runNotifyTest = async (): Promise<void> => {
    setTestingNotify(true)
    setTestResult('')
    saveWebhooks(webhookText)
    try {
      const res = await window.onecode.testNotification()
      const parts: string[] = []
      if (res.localShown) parts.push('本机系统通知已发送')
      for (const w of res.webhooks || []) {
        parts.push(w.ok ? `${w.provider} 推送成功` : `${w.provider} 失败（${w.error || '请检查链接'}）`)
      }
      setTestResult(parts.join(' · ') || '已触发测试')
    } catch (err) {
      setTestResult(err instanceof Error ? err.message : String(err))
    } finally {
      setTestingNotify(false)
    }
  }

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

          {/* Layout & Notification toggles */}
          <div className="space-y-3 pt-2 border-t" style={{ borderColor: 'var(--border)' }}>
            {!mobile && (
              <label className="flex items-center justify-between cursor-pointer">
                <div>
                  <div className="font-medium">宽屏排版</div>
                  <div className="text-[11.5px]" style={{ color: 'var(--text-3)' }}>将正文阅读区从 780px 展开至 1160px</div>
                </div>
                <input
                  type="checkbox"
                  checked={settings.wideReading}
                  onChange={(e) => void updateSettings({ wideReading: e.target.checked })}
                  className="w-4 h-4 accent-[var(--accent)]"
                />
              </label>
            )}

            <div className="pt-1 flex items-center justify-between">
              <div className="inline-flex items-center gap-1.5 font-semibold text-[12.5px]" style={{ color: 'var(--text-2)' }}>
                <Bell size={13} style={{ color: 'var(--accent)' }} />
                <span>通知与推送</span>
              </div>
              <button
                disabled={testingNotify}
                onClick={() => void runNotifyTest()}
                className="px-2.5 h-6 rounded-[6px] border text-[11.5px] font-medium hover:bg-[var(--hover)] disabled:opacity-50"
                style={{ borderColor: 'var(--border-strong)', color: 'var(--accent)' }}
              >
                {testingNotify ? '发送中…' : '发送测试通知'}
              </button>
            </div>

            {(
              [
                ['notifyReplies', '新回复完成时通知', '后台会话或窗口未聚焦时收到新回复立即提醒', true],
                ['notifyQuestions', '收到 Agent 提问时通知', 'Codex / DeepSeek Harness 等待你确认或回答时强提醒', true],
                ['notifyPreview', '通知附带标题与正文摘要', '关闭后仅提示有新消息，隐藏正文内容保护隐私', true],
                ['notifySound', '通知提示音', '弹出系统通知时播放提示音', true],
                ...(!mobile ? ([['dockBadge', 'Dock 图标角标', '在程序坞图标右上角展示待回答 / 回复中数量', true]] as const) : [])
              ] as Array<[keyof typeof settings, string, string, boolean]>
            ).map(([field, title, desc, fallback]) => (
              <label key={field} className="flex items-center justify-between cursor-pointer">
                <div className="pr-3">
                  <div className="font-medium">{title}</div>
                  <div className="text-[11.5px]" style={{ color: 'var(--text-3)' }}>{desc}</div>
                </div>
                <input
                  type="checkbox"
                  checked={(settings[field] as boolean | undefined) ?? fallback}
                  onChange={(e) => void updateSettings({ [field]: e.target.checked })}
                  className="w-4 h-4 accent-[var(--accent)] shrink-0"
                />
              </label>
            ))}

            {!mobile && (
              <div className="space-y-1.5 pt-1">
                <div className="font-medium text-[12.5px]">微信 / Bark / Webhook 远程推送（每行 1 个链接）</div>
                <div className="text-[11px] leading-relaxed" style={{ color: 'var(--text-3)' }}>
                  自动识别：<b>Server酱</b> / <b>PushPlus</b>（直推个人微信）、<b>企业微信群机器人</b>、<b>Bark</b>（iPhone 锁屏秒推并支持点击直跳 OneCode）、飞书、钉钉或通用 Webhook。
                </div>
                <textarea
                  rows={2}
                  value={webhookText}
                  onChange={(e) => setWebhookText(e.target.value)}
                  onBlur={() => saveWebhooks(webhookText)}
                  placeholder="https://sctapi.ftqq.com/xxx.send  或  https://api.day.app/你的Key/"
                  className="w-full p-2.5 rounded-[8px] border bg-transparent font-mono text-[11.5px] outline-none resize-y"
                  style={{ borderColor: 'var(--border-strong)', background: 'var(--subtle)' }}
                />
                {webhookText
                  .split('\n')
                  .map((l) => l.trim())
                  .filter((l) => /^https?:\/\//i.test(l)).length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {webhookText
                      .split('\n')
                      .map((l) => l.trim())
                      .filter((l) => /^https?:\/\//i.test(l))
                      .map((u, i) => (
                        <span
                          key={i}
                          className="px-2 py-0.5 rounded-full text-[11px] font-medium"
                          style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                        >
                          ✓ {detectProviderLabel(u)}
                        </span>
                      ))}
                  </div>
                )}
              </div>
            )}

            {testResult && (
              <div className="text-[11.5px] px-2.5 py-1.5 rounded-[7px]" style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}>
                {testResult}
              </div>
            )}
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
  const addHostOpen = useWorkspaceStore((s) => s.addHostOpen)
  if (!addHostOpen) return null
  return <AddHostModalInner />
}

const AddHostModalInner: React.FC = () => {
  const { setAddHostOpen, addHost } = useWorkspaceStore(
    useShallow((s) => ({
      setAddHostOpen: s.setAddHostOpen,
      addHost: s.addHost
    }))
  )
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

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
  const pairingOpen = useWorkspaceStore((s) => s.pairingOpen)
  if (!pairingOpen) return null
  return <PairingModalInner />
}

const PairingModalInner: React.FC = () => {
  const setPairingOpen = useWorkspaceStore((s) => s.setPairingOpen)
  const [pairUrl, setPairUrl] = useState<string | null>(null)
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    setCopied(false)
    void window.onecode
      .getPairUrl()
      .then(async (res) => {
        setPairUrl(res.url)
        if (res.url) {
          const dataUrl = await QRCode.toDataURL(res.url, { width: 220, margin: 2 })
          setQrDataUrl(dataUrl)
        } else {
          setQrDataUrl(null)
        }
      })
      .catch(() => {
        setPairUrl(null)
        setQrDataUrl(null)
      })
  }, [])

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-6" onClick={() => setPairingOpen(false)}>
      <div
        className="w-[460px] rounded-[14px] border p-5 space-y-3.5"
        style={{ background: 'var(--raised)', borderColor: 'var(--border-strong)', boxShadow: 'var(--shadow-float)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <span className="text-[14.5px] font-semibold">连接 iPhone / PWA 手机端</span>
          <button onClick={() => setPairingOpen(false)} style={{ color: 'var(--text-3)' }}>
            <X size={15} />
          </button>
        </div>
        <p className="text-[12.5px] leading-relaxed" style={{ color: 'var(--text-2)' }}>
          使用 iPhone 相机扫码即可在 Safari 打开端到端加密网页版（点击「分享 → 添加到主屏幕」即可像原生 App 一样永久使用），也可复制到原生 iOS App 配对。
        </p>
        {qrDataUrl && pairUrl ? (
          <div className="flex flex-col items-center gap-3 py-2">
            <div className="p-2.5 rounded-[12px] bg-white border" style={{ borderColor: 'var(--border)' }}>
              <img src={qrDataUrl} alt="OneCode 手机配对二维码" className="w-[200px] h-[200px] block" />
            </div>
            <button
              onClick={() => {
                void window.onecode.copyText(pairUrl)
                setCopied(true)
                setTimeout(() => setCopied(false), 2000)
              }}
              className="h-8 px-3.5 rounded-[8px] border inline-flex items-center gap-1.5 text-[12.5px] font-medium hover:bg-[var(--hover)]"
              style={{ borderColor: 'var(--border-strong)', color: copied ? 'var(--ok)' : 'var(--text-1)' }}
            >
              {copied ? <Check size={13} /> : <Copy size={13} />}
              <span>{copied ? '已复制配对链接（含 token 与 key）' : '复制完整配对链接'}</span>
            </button>
          </div>
        ) : (
          <p className="text-[12px] px-3 py-2 rounded-[8px]" style={{ background: 'var(--subtle)', color: 'var(--text-3)' }}>
            本机未检测到保存的配对链接文件（~/Library/Application Support/HarnessDeskHost/pwa-pair.url）。如需同步远端开发机的手机服务，请在「设置 → 开发机与远程主机」点击「同步手机服务」。
          </p>
        )}
        <div className="flex justify-end">
          <button
            onClick={() => setPairingOpen(false)}
            className="px-4 h-8 rounded-[8px] text-[12.5px] font-medium"
            style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
          >
            完成
          </button>
        </div>
      </div>
    </div>
  )
}
