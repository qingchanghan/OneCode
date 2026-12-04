import React, { useMemo, useState } from 'react'
import { CheckCircle2, Clock, Folder, PanelLeft, Target, Trash2, X } from 'lucide-react'
import { SUPPORTED_AGENTS, folderName, machineLabel, sessionKey } from '@shared/types'
import { shortProjectPath } from '@shared/format'
import { useWorkspaceStore } from '../stores/workspace'
import { AccentSpinner, AgentMark } from './AgentMark'
import { RemoteFolderModal } from './RemoteFolderModal'

export const NewChatPage: React.FC<{ mobile?: boolean }> = ({ mobile = false }) => {
  const {
    settings,
    sessions,
    online,
    selectedKey,
    sidebarVisible,
    inheritedNewFrom,
    updateSettings,
    setSidebarVisible,
    closeNewChat,
    openCreatedSession
  } = useWorkspaceStore()

  const draft = settings.newDraft
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [browsingRemote, setBrowsingRemote] = useState(false)

  const needsMessage = draft.agent === 'Claude Code' || draft.agent === 'Antigravity'
  const hasMessage = Boolean(draft.message.trim())
  const canCreate = !busy && Boolean(draft.project.trim()) && (!needsMessage || hasMessage)

  const setField = (patch: Partial<typeof draft>): void => {
    void updateSettings({ newDraft: { ...draft, ...patch } })
  }

  const recentProjects = useMemo(() => {
    const seen = new Set<string>()
    let mine = sessions.filter((s) => s.host === draft.host && Boolean(s.project))
    const active = sessions.find((s) => sessionKey(s) === selectedKey)
    if (active && active.host === draft.host && active.project) {
      mine = [active, ...mine.filter((s) => s.project !== active.project)]
    }
    const ordered = [...mine.filter((s) => s.agent === draft.agent), ...mine]
    const out: string[] = []
    for (const s of ordered) {
      if (!seen.has(s.project)) {
        seen.add(s.project)
        out.push(s.project)
        if (out.length >= 6) break
      }
    }
    return out
  }, [sessions, draft.host, draft.agent, selectedKey])

  const switchHost = (nextHost: string): void => {
    const active = sessions.find((s) => sessionKey(s) === selectedKey)
    let nextProject = draft.project
    if (active && active.host === nextHost && active.project) {
      nextProject = active.project
    } else {
      const candidate = sessions.find((s) => s.host === nextHost && s.project)
      nextProject = candidate?.project || ''
    }
    setField({ host: nextHost, project: nextProject })
  }

  const chooseFolder = async (): Promise<void> => {
    if (draft.host === 'local') {
      const picked = await window.onecode.pickDirectory(draft.project)
      if (picked) setField({ project: picked })
    } else {
      setBrowsingRemote(true)
    }
  }

  const create = async (): Promise<void> => {
    if (!canCreate) return
    setBusy(true)
    setError('')
    try {
      const cleanPath = draft.project.trim()
      const text = draft.message.trim()
      const created = await window.onecode.createSession({
        host: draft.host,
        agent: draft.agent,
        project: cleanPath,
        text: needsMessage ? text : ''
      })
      if (!needsMessage && text) {
        await window.onecode.sendTurn({
          host: draft.host,
          agent: draft.agent,
          id: created.id,
          op: 'send',
          text
        })
      }
      setField({ message: '' })
      openCreatedSession({
        host: draft.host,
        agent: draft.agent,
        id: created.id,
        project: created.project || cleanPath,
        title: text ? text.slice(0, 80) : '新会话',
        updated: Date.now()
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const targetSummary = `${draft.agent} · ${machineLabel(draft.host)} · ${shortProjectPath(draft.project)}`

  return (
    <div className="flex-1 h-full flex flex-col">
      <header
        className="px-5 border-b flex items-center justify-between shrink-0 app-drag"
        style={{
          borderColor: 'var(--border)',
          minHeight: 52,
          paddingTop: mobile ? 'max(10px, env(safe-area-inset-top))' : 0,
          paddingBottom: mobile ? 8 : 0
        }}
      >
        <div className="flex items-center gap-2">
          {!sidebarVisible && (
            <button
              onClick={() => setSidebarVisible(true)}
              className="ml-[64px] w-7 h-7 rounded-[7px] flex items-center justify-center hover:bg-[var(--hover)] app-no-drag"
              style={{ color: 'var(--text-2)' }}
            >
              <PanelLeft size={15} />
            </button>
          )}
          <span className="text-[14.5px] font-semibold">新会话</span>
        </div>
        <button
          onClick={closeNewChat}
          className="w-7 h-7 rounded-[7px] flex items-center justify-center hover:bg-[var(--hover)] app-no-drag"
          style={{ color: 'var(--text-2)' }}
        >
          <X size={15} />
        </button>
      </header>

      <div className={`flex-1 overflow-y-auto ${mobile ? 'px-4 py-4' : 'px-8 py-5'}`}>
        <div className="max-w-[640px] mx-auto space-y-4" style={mobile ? { paddingBottom: 'max(18px, env(safe-area-inset-bottom))' } : undefined}>
          <div className="space-y-1.5">
            <div className="flex items-center gap-2.5 flex-wrap">
              <h1 className="text-[22px] font-semibold">开始新会话</h1>
              {inheritedNewFrom && (
                <span
                  className="px-2 py-0.5 rounded-[6px] text-[11.5px] font-medium"
                  style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                >
                  ↳ 继承自：{inheritedNewFrom.slice(0, 32)}
                </span>
              )}
              {hasMessage && (
                <button
                  onClick={() => setField({ message: '' })}
                  className="ml-auto inline-flex items-center gap-1 text-[12px] hover:underline"
                  style={{ color: 'var(--text-3)' }}
                >
                  <Trash2 size={12} />
                  <span>丢弃草稿</span>
                </button>
              )}
            </div>
            <p className="text-[13px]" style={{ color: 'var(--text-2)' }}>
              会话由所选机器上的原生 Agent 创建，之后可在 OneCode、手机和原生客户端之间无缝继续。
            </p>
          </div>

          {/* Agent cards */}
          <div className="space-y-2">
            <div className="text-[12px] font-semibold" style={{ color: 'var(--text-2)' }}>
              Agent
            </div>
            <div className={`grid gap-2.5 ${mobile ? 'grid-cols-2' : 'grid-cols-4'}`}>
              {SUPPORTED_AGENTS.map((name) => {
                const on = draft.agent === name
                const hint = name === 'Codex' || name === 'DeepSeek Harness' ? '可发送与引导' : '通过 CLI 发送'
                return (
                  <button
                    key={name}
                    onClick={() => setField({ agent: name })}
                    className="p-3 rounded-[11px] border text-left space-y-2 transition-all"
                    style={{
                      background: on ? 'var(--accent-soft)' : 'var(--raised)',
                      borderColor: on ? 'var(--accent)' : 'var(--border)'
                    }}
                  >
                    <AgentMark agent={name} size={24} />
                    <div>
                      <div className="text-[13px] font-semibold truncate">{name}</div>
                      <div className="text-[11px]" style={{ color: 'var(--text-3)' }}>
                        {hint}
                      </div>
                    </div>
                  </button>
                )
              })}
            </div>
          </div>

          {/* Host pills */}
          <div className="space-y-2">
            <div className="text-[12px] font-semibold" style={{ color: 'var(--text-2)' }}>
              机器
            </div>
            <div className="flex flex-wrap gap-2">
              {settings.hosts.map((h) => {
                const on = draft.host === h
                const isOn = online.includes(h)
                return (
                  <button
                    key={h}
                    onClick={() => switchHost(h)}
                    className="px-3 h-8 rounded-full border inline-flex items-center gap-1.5 text-[12.5px] font-medium"
                    style={{
                      background: on ? 'var(--accent-soft)' : 'var(--raised)',
                      borderColor: on ? 'var(--accent)' : 'var(--border)',
                      color: on ? 'var(--accent)' : 'var(--text-1)'
                    }}
                  >
                    <span className="w-2 h-2 rounded-full" style={{ background: isOn ? 'var(--ok)' : 'var(--text-3)' }} />
                    <span>{machineLabel(h)}</span>
                  </button>
                )
              })}
            </div>
          </div>

          {/* Project directory */}
          <div className="space-y-2">
            <div className="text-[12px] font-semibold" style={{ color: 'var(--text-2)' }}>
              项目目录
            </div>
            <div
              className="h-10 px-3 rounded-[9px] border flex items-center gap-2"
              style={{ background: 'var(--raised)', borderColor: 'var(--border-strong)' }}
            >
              <Folder size={14} style={{ color: 'var(--text-3)' }} />
              <input
                value={draft.project}
                onChange={(e) => setField({ project: e.target.value })}
                placeholder="绝对路径，或 ~/ 开头的路径"
                className="flex-1 bg-transparent outline-none font-mono text-[12.5px]"
              />
              <button
                onClick={() => void chooseFolder()}
                className="px-2.5 h-6 rounded-[6px] border text-[11.5px] hover:bg-[var(--hover)]"
                style={{ borderColor: 'var(--border-strong)' }}
              >
                浏览…
              </button>
            </div>
            {recentProjects.length > 0 && (
              <div className="space-y-1 pt-1">
                <div className="text-[11px]" style={{ color: 'var(--text-3)' }}>
                  最近使用
                </div>
                {recentProjects.map((p) => {
                  const sel = draft.project === p
                  return (
                    <button
                      key={p}
                      onClick={() => setField({ project: p })}
                      className="w-full px-2.5 py-1.5 rounded-[7px] flex items-center gap-2 text-left text-[12.5px] hover:bg-[var(--hover)]"
                    >
                      {sel ? (
                        <CheckCircle2 size={13} style={{ color: 'var(--accent)' }} className="shrink-0" />
                      ) : (
                        <Clock size={13} style={{ color: 'var(--text-3)' }} className="shrink-0" />
                      )}
                      <span className="font-medium shrink-0">{folderName(p)}</span>
                      <span className="font-mono text-[11.5px] truncate" style={{ color: 'var(--text-3)' }}>
                        {p}
                      </span>
                    </button>
                  )
                })}
              </div>
            )}
          </div>

          {/* First message */}
          <div className="space-y-2">
            <div className="text-[12px] font-semibold" style={{ color: 'var(--text-2)' }}>
              {needsMessage ? '首条消息' : '首条消息（可选）'}
            </div>
            <textarea
              value={draft.message}
              onChange={(e) => setField({ message: e.target.value })}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && canCreate) {
                  e.preventDefault()
                  void create()
                }
              }}
              rows={3}
              placeholder={
                needsMessage
                  ? `${draft.agent} 会在创建时执行这条消息`
                  : `创建后立即发送给 ${draft.agent}；留空则只创建会话（切换历史会话时草稿会自动保留）`
              }
              className="w-full p-3 rounded-[11px] border bg-transparent outline-none resize-y text-[13.5px] leading-relaxed"
              style={{ background: 'var(--raised)', borderColor: 'var(--border-strong)' }}
            />
          </div>

          {error && (
            <div className="text-[12.5px] px-3 py-2 rounded-[8px]" style={{ background: 'var(--error-soft)', color: 'var(--error)' }}>
              {error}
            </div>
          )}

          {/* Full target summary + submit */}
          <div className="pt-1 flex items-center gap-3">
            <div className="flex-1 min-w-0 flex items-center gap-1.5 text-[11.5px] font-mono truncate" style={{ color: 'var(--text-3)' }} title={draft.project}>
              <Target size={12} className="shrink-0" />
              <span className="truncate">执行目标：{targetSummary}</span>
            </div>
            <button onClick={closeNewChat} className="px-3.5 h-9 rounded-[8px] border text-[13px]" style={{ borderColor: 'var(--border-strong)' }}>
              返回
            </button>
            <button
              disabled={!canCreate}
              onClick={() => void create()}
              className="px-4 h-9 rounded-[8px] text-[13px] font-medium inline-flex items-center gap-2 disabled:opacity-40"
              style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
            >
              {busy && <AccentSpinner size={12} />}
              <span>{hasMessage ? '创建并发送' : '创建会话'}</span>
            </button>
          </div>
        </div>
      </div>

      {browsingRemote && (
        <RemoteFolderModal
          host={draft.host}
          initialPath={draft.project}
          onSelect={(p) => {
            setBrowsingRemote(false)
            setField({ project: p })
          }}
          onClose={() => setBrowsingRemote(false)}
        />
      )}
    </div>
  )
}
