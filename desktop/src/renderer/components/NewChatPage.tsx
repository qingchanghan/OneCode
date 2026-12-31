import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  CheckCircle2,
  Clock,
  FileCode2,
  FileText,
  Folder,
  Gauge,
  Image as ImageIcon,
  PanelLeft,
  Paperclip,
  Shield,
  Target,
  Trash2,
  X,
  Zap
} from 'lucide-react'
import {
  SUPPORTED_AGENTS,
  folderName,
  machineLabel,
  sessionKey,
  type DraftFile,
  type DraftImage,
  type NativeInfo,
  type PickedAttachments,
  type TurnOptions
} from '@shared/types'
import { effortLabel, shortProjectPath } from '@shared/format'
import { useWorkspaceStore } from '../stores/workspace'
import { AccentSpinner, AgentMark } from './AgentMark'
import { RemoteFolderModal } from './RemoteFolderModal'

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

function isImgFile(f: File): boolean {
  return /^image\/(png|jpeg|jpg|webp|gif)$/i.test(f.type) || /\.(png|jpe?g|webp|gif)$/i.test(f.name)
}

function isCodeFile(name: string): boolean {
  return /\.(py|ts|tsx|js|jsx|cu|c|cc|cpp|h|rs|go|sh|json|yaml|yml|md|tex|sql|toml|patch|diff)$/i.test(name)
}

async function readFileB64(f: File): Promise<{ mime: string; data: string } | null> {
  return new Promise((resolve) => {
    const rd = new FileReader()
    rd.onload = () => {
      const url = String(rd.result || '')
      const comma = url.indexOf(',')
      if (comma < 0) return resolve(null)
      const mime = url.slice(5, comma).split(';')[0] || f.type || 'application/octet-stream'
      resolve({ mime, data: url.slice(comma + 1) })
    }
    rd.onerror = () => resolve(null)
    rd.readAsDataURL(f)
  })
}

export const NewChatPage: React.FC<{ mobile?: boolean }> = ({ mobile = false }) => {
  const {
    settings,
    sessions,
    online,
    selectedKey,
    sidebarVisible,
    inheritedNewFrom,
    infoCache,
    storeInfo,
    updateSettings,
    setSidebarVisible,
    closeNewChat,
    openCreatedSession
  } = useWorkspaceStore(
    useShallow((s) => ({
      settings: s.settings,
      sessions: s.sessions,
      online: s.online,
      selectedKey: s.selectedKey,
      sidebarVisible: s.sidebarVisible,
      inheritedNewFrom: s.inheritedNewFrom,
      infoCache: s.infoCache,
      storeInfo: s.storeInfo,
      updateSettings: s.updateSettings,
      setSidebarVisible: s.setSidebarVisible,
      closeNewChat: s.closeNewChat,
      openCreatedSession: s.openCreatedSession
    }))
  )

  const draft = settings.newDraft
  // Keep synchronous local state for inputs so Chinese IME composition is never interrupted by async settings IPC
  const [localProject, setLocalProject] = useState(draft.project)
  const [localMessage, setLocalMessage] = useState(draft.message)
  const composingRef = useRef(false)
  const persistTimerRef = useRef<number | null>(null)
  const draftRef = useRef(draft)
  draftRef.current = draft

  useEffect(() => {
    if (!composingRef.current && !persistTimerRef.current && draft.project !== localProject) {
      setLocalProject(draft.project)
    }
  }, [draft.project])

  useEffect(() => {
    if (!composingRef.current && !persistTimerRef.current && draft.message !== localMessage) {
      setLocalMessage(draft.message)
    }
  }, [draft.message])

  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [browsingRemote, setBrowsingRemote] = useState(false)
  const [attachedImages, setAttachedImages] = useState<DraftImage[]>([])
  const [attachedFiles, setAttachedFiles] = useState<DraftFile[]>([])
  const [dragging, setDragging] = useState(false)

  // Live model / effort / Codex speed tier catalog for (host, agent)
  const [catalog, setCatalog] = useState<NativeInfo | null>(null)
  const [loadingCatalog, setLoadingCatalog] = useState(false)
  const [catalogTick, setCatalogTick] = useState(0)
  const [selectedModel, setSelectedModel] = useState('')
  const [selectedProvider, setSelectedProvider] = useState('')
  const [selectedEffort, setSelectedEffort] = useState('')
  const [selectedTier, setSelectedTier] = useState('')
  const [selectedPermission, setSelectedPermission] = useState<'danger-full-access' | 'workspace-write' | 'read-only' | 'auto'>('danger-full-access')

  const needsMessage = draft.agent === 'Claude Code'
  const supportsModelOptions =
    draft.agent === 'Codex' || draft.agent === 'DeepSeek Harness' || draft.agent === 'Antigravity'
  const hasMessage = Boolean(localMessage.trim()) || attachedImages.length > 0 || attachedFiles.length > 0
  const canCreate = !busy && Boolean(localProject.trim()) && (!needsMessage || hasMessage)

  const applyPicked = (picked: PickedAttachments): void => {
    const now = Date.now()
    if (picked.images.length) {
      setAttachedImages((prev) => {
        const next = [
          ...prev,
          ...picked.images.map((p, i) => ({
            id: `${now}-img-${i}-${Math.random().toString(36).slice(2, 6)}`,
            name: p.name,
            mediaType: p.mediaType,
            data: p.data
          }))
        ]
        if (next.length > 4) {
          setError('最多附带 4 张图片')
          return prev
        }
        return next
      })
    }
    if (picked.files.length) {
      setAttachedFiles((prev) => {
        const next = [
          ...prev,
          ...picked.files.map((f, i) => ({
            id: `${now}-file-${i}-${Math.random().toString(36).slice(2, 6)}`,
            name: f.name,
            mediaType: f.mediaType,
            size: f.size,
            data: f.data
          }))
        ]
        if (next.length > 6) {
          setError('单次最多附带 6 个文件')
          return prev
        }
        return next
      })
    }
    if (picked.skipped.length) setError(`已跳过：${picked.skipped.join('、')}`)
  }

  const handleDomFiles = async (rawFiles: File[]): Promise<void> => {
    const maxBytes = mobile ? 8 * 1024 * 1024 : 20 * 1024 * 1024
    const images: PickedAttachments['images'] = []
    const files: PickedAttachments['files'] = []
    const skipped: string[] = []
    for (const f of rawFiles.slice(0, 8)) {
      if (isImgFile(f)) {
        if (f.size > 6 * 1024 * 1024) {
          skipped.push(`${f.name || '图片'}（超过 6 MB）`)
          continue
        }
        const b64 = await readFileB64(f)
        if (b64) {
          images.push({
            name: f.name || '粘贴的图片.png',
            mediaType: b64.mime === 'image/jpg' ? 'image/jpeg' : b64.mime,
            data: b64.data
          })
        }
      } else {
        if (f.size > maxBytes) {
          skipped.push(`${f.name || '文件'}（超过 ${Math.round(maxBytes / (1024 * 1024))} MB）`)
          continue
        }
        const b64 = await readFileB64(f)
        if (b64) files.push({ name: f.name || 'attachment', mediaType: b64.mime, size: f.size, data: b64.data })
      }
    }
    applyPicked({ images, files, skipped })
  }

  const persistDraftNow = (patch: Partial<typeof draft>): void => {
    if (persistTimerRef.current) {
      window.clearTimeout(persistTimerRef.current)
      persistTimerRef.current = null
    }
    void updateSettings({ newDraft: { ...draftRef.current, ...patch } })
  }

  const schedulePersistDraft = (patch: Partial<typeof draft>): void => {
    if (persistTimerRef.current) window.clearTimeout(persistTimerRef.current)
    persistTimerRef.current = window.setTimeout(() => {
      persistTimerRef.current = null
      void updateSettings({ newDraft: { ...draftRef.current, ...patch } })
    }, 260)
  }

  // Load real model catalog + defaults for the chosen (host, agent)
  useEffect(() => {
    setSelectedModel('')
    setSelectedProvider('')
    setSelectedEffort('')
    setSelectedTier('')
    setSelectedPermission((prev) => (draft.agent !== 'DeepSeek Harness' && prev === 'auto' ? 'danger-full-access' : prev))
    if (!supportsModelOptions) {
      setCatalog(null)
      setLoadingCatalog(false)
      return
    }
    // 1. Show cached catalog immediately if available, then always refresh in background (stale-while-revalidate)
    //    so newly released models (e.g. GPT-6.3-Astra) appear without restarting OneCode.
    const matching = sessions.filter((s) => s.host === draft.host && s.agent === draft.agent)
    let cachedHit: NativeInfo | null = null
    for (const s of matching) {
      const hit = infoCache[sessionKey(s)]
      if (hit && hit.models.length > 0) {
        cachedHit = hit
        break
      }
    }
    if (cachedHit) setCatalog(cachedHit)
    const sample = matching[0]
    if (!sample && draft.agent !== 'Antigravity') {
      if (!cachedHit) setCatalog(null)
      setLoadingCatalog(false)
      return
    }
    let alive = true
    if (!cachedHit) setLoadingCatalog(true)
    void window.onecode
      .getInfo({ host: draft.host, agent: draft.agent, id: sample?.id || '' })
      .then((inf) => {
        if (!alive) return
        if (sample) storeInfo(sessionKey(sample), inf)
        setCatalog(inf)
      })
      .catch(() => {
        if (alive && !cachedHit) setCatalog(null)
      })
      .finally(() => {
        if (alive) setLoadingCatalog(false)
      })
    return () => {
      alive = false
    }
  }, [draft.host, draft.agent, supportsModelOptions, catalogTick])

  // Auto-refresh model catalog when window regains focus if models haven't loaded yet
  // (e.g. user just launched local Antigravity.app / Codex / DSH and switched back to OneCode).
  useEffect(() => {
    if (!supportsModelOptions || (catalog && catalog.models.length > 0)) return
    const onFocus = (): void => setCatalogTick((t) => t + 1)
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [supportsModelOptions, catalog])

  const activeModel = useMemo(() => {
    if (!catalog?.models.length) return null
    if (selectedModel) {
      const hit = catalog.models.find(
        (m) => m.model === selectedModel && (!selectedProvider || m.provider === selectedProvider)
      )
      if (hit) return hit
    }
    return (
      catalog.models.find((m) => m.model === catalog.model && (!catalog.provider || m.provider === catalog.provider)) ||
      catalog.models.find((m) => m.isDefault) ||
      catalog.models[0]
    )
  }, [catalog, selectedModel, selectedProvider])

  const effectiveModel = activeModel?.model || selectedModel || catalog?.model || ''
  const effectiveProvider = activeModel?.provider || selectedProvider || catalog?.provider || ''
  const rawEffort = selectedEffort || catalog?.effort || activeModel?.defaultEffort || ''
  const effectiveEffort =
    activeModel && activeModel.efforts.length > 0
      ? activeModel.efforts.includes(rawEffort)
        ? rawEffort
        : activeModel.defaultEffort || activeModel.efforts[0]
      : selectedEffort || ''
  const availableTiers = activeModel?.tiers || []
  const rawTier = selectedTier || catalog?.serviceTier || '__standard'
  const effectiveTier = rawTier === '__standard' || availableTiers.includes(rawTier) ? rawTier : '__standard'

  const tierLabel = (id: string): string => {
    if (id === '__standard' || id === 'default') return '标准（默认）'
    if (id === 'priority' || id === 'fast') {
      const desc = activeModel?.tierDetails?.find((t) => t.id === id)?.description || ''
      return desc.includes('2x') ? '快速（2x）' : desc.includes('1.5x') ? '快速（1.5x）' : '快速'
    }
    if (id === 'ultrafast') return '超快'
    return activeModel?.tierDetails?.find((t) => t.id === id)?.name || id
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
    let nextProject = localProject
    if (active && active.host === nextHost && active.project) {
      nextProject = active.project
    } else {
      const candidate = sessions.find((s) => s.host === nextHost && s.project)
      nextProject = candidate?.project || ''
    }
    setLocalProject(nextProject)
    persistDraftNow({ host: nextHost, project: nextProject })
  }

  const chooseFolder = async (): Promise<void> => {
    if (draft.host === 'local') {
      const picked = await window.onecode.pickDirectory(localProject)
      if (picked) {
        setLocalProject(picked)
        persistDraftNow({ project: picked })
      }
    } else {
      setBrowsingRemote(true)
    }
  }

  const buildChosenOptions = (): Record<string, string> | undefined => {
    if (!supportsModelOptions) return undefined
    const opts: Record<string, string> = {
      permission: selectedPermission
    }
    if (effectiveModel) {
      opts.model = effectiveModel
      if (effectiveProvider) opts.provider = effectiveProvider
    }
    if (effectiveEffort) opts.effort = effectiveEffort
    if (effectiveTier && effectiveTier !== '__standard') {
      opts.serviceTier = effectiveTier
    } else if (selectedTier) {
      opts.serviceTier = selectedTier
    }
    return opts
  }

  const buildTurnOptions = (): Record<string, string> | undefined => {
    if (!supportsModelOptions) return undefined
    const opts: TurnOptions = {}
    if (effectiveModel) {
      opts.model = effectiveModel
      if (effectiveProvider) opts.provider = effectiveProvider
    }
    if (effectiveEffort) opts.effort = effectiveEffort
    if (effectiveTier && effectiveTier !== '__standard') {
      opts.serviceTier = effectiveTier
    } else if (selectedTier) {
      opts.serviceTier = selectedTier
    }
    if (draft.agent === 'Antigravity') opts.permission = selectedPermission
    const entries = Object.entries(opts).filter(([, v]) => Boolean(v)) as Array<[string, string]>
    return entries.length ? Object.fromEntries(entries) : undefined
  }

  const create = async (): Promise<void> => {
    if (!canCreate) return
    setBusy(true)
    setError('')
    try {
      const cleanPath = localProject.trim()
      const text = localMessage.trim()
      const createOptions = buildChosenOptions()
      const turnOptions = buildTurnOptions()
      const payloadFiles = attachedFiles.length
        ? attachedFiles.map(({ name, mediaType, size, data }) => ({ name, mediaType, size, data }))
        : undefined
      const payloadImages = attachedImages.map(({ name, mediaType, data }) => ({ name, mediaType, data }))
      const created = await window.onecode.createSession({
        host: draft.host,
        agent: draft.agent,
        project: cleanPath,
        text: needsMessage ? text : '',
        files: needsMessage ? payloadFiles : undefined,
        options: createOptions
      })
      if (!needsMessage && (text || payloadImages.length > 0 || (payloadFiles && payloadFiles.length > 0))) {
        await window.onecode.sendTurn({
          host: draft.host,
          agent: draft.agent,
          id: created.id,
          op: 'send',
          text,
          images: payloadImages,
          files: payloadFiles,
          options: turnOptions
        })
      }
      setLocalMessage('')
      setAttachedImages([])
      setAttachedFiles([])
      persistDraftNow({ project: cleanPath, message: '' })
      openCreatedSession({
        host: draft.host,
        agent: draft.agent,
        id: created.id,
        project: created.project || cleanPath,
        title: text ? text.slice(0, 80) : attachedFiles[0]?.name || '新会话',
        updated: Date.now()
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const targetSummary = `${draft.agent} · ${machineLabel(draft.host)} · ${shortProjectPath(localProject)}`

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
                  onClick={() => {
                    setLocalMessage('')
                    persistDraftNow({ message: '' })
                  }}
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

          {/* Agent picker */}
          <div className="space-y-2">
            <div className="text-[12px] font-semibold" style={{ color: 'var(--text-2)' }}>
              Agent
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {SUPPORTED_AGENTS.map((ag) => {
                const selected = draft.agent === ag
                return (
                  <button
                    key={ag}
                    onClick={() => persistDraftNow({ agent: ag })}
                    className="p-2.5 rounded-[10px] border text-left transition-all"
                    style={{
                      background: selected ? 'var(--selected)' : 'var(--raised)',
                      borderColor: selected ? 'var(--accent)' : 'var(--border)'
                    }}
                  >
                    <AgentMark agent={ag} size={18} />
                    <div className="mt-2 text-[12.5px] font-semibold">{ag}</div>
                    <div className="text-[10.5px]" style={{ color: 'var(--text-3)' }}>
                      {ag === 'Codex' || ag === 'DeepSeek Harness' || ag === 'Antigravity' ? '可发送与引导' : '通过 CLI 发送'}
                    </div>
                  </button>
                )
              })}
            </div>
          </div>

          {/* Machine picker */}
          <div className="space-y-2">
            <div className="text-[12px] font-semibold" style={{ color: 'var(--text-2)' }}>
              机器
            </div>
            <div className="flex flex-wrap gap-2">
              {settings.hosts.map((h) => {
                const selected = draft.host === h
                const isUp = online.includes(h)
                return (
                  <button
                    key={h}
                    onClick={() => switchHost(h)}
                    className="h-8 px-3 rounded-full border inline-flex items-center gap-1.5 text-[12.5px] whitespace-nowrap shrink-0 transition-all"
                    style={{
                      background: selected ? 'var(--selected)' : 'var(--raised)',
                      borderColor: selected ? 'var(--accent)' : 'var(--border)'
                    }}
                  >
                    <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: isUp ? 'var(--ok)' : 'var(--text-3)' }} />
                    <span>{machineLabel(h)}</span>
                  </button>
                )
              })}
            </div>
          </div>

          {/* Model, Reasoning Effort, Codex Speed Tier & Permission Mode */}
          {supportsModelOptions && (
            <div className="space-y-2">
              <div className="flex items-center gap-2 text-[12px] font-semibold" style={{ color: 'var(--text-2)' }}>
                <span>模型、权限与参数</span>
                {loadingCatalog && <AccentSpinner size={10} />}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {/* Permission Mode (defaults to Full Access / 完全权限) */}
                <div
                  className="h-8 px-2.5 rounded-[8px] border inline-flex items-center gap-1.5 text-[12.5px] whitespace-nowrap shrink-0 max-w-full"
                  style={{
                    background: selectedPermission === 'danger-full-access' ? 'var(--warn-soft, rgba(233,163,76,0.14))' : 'var(--raised)',
                    borderColor: selectedPermission === 'danger-full-access' ? 'color-mix(in srgb, var(--warn) 45%, transparent)' : 'var(--border-strong)',
                    color: selectedPermission === 'danger-full-access' ? 'var(--warn)' : 'var(--text-1)'
                  }}
                >
                  <Shield size={12} className="shrink-0" />
                  <select
                    value={selectedPermission}
                    onChange={(e) => setSelectedPermission(e.target.value as typeof selectedPermission)}
                    className="bg-transparent font-medium outline-none min-w-0"
                  >
                    <option value="danger-full-access">
                      {draft.agent === 'DeepSeek Harness' ? '完全权限（默认）' : '完全访问（默认）'}
                    </option>
                    <option value="workspace-write">工作区内修改</option>
                    <option value="read-only">仅可查看</option>
                    {draft.agent === 'DeepSeek Harness' && <option value="auto">自动审查（实验）</option>}
                  </select>
                </div>

                {catalog && catalog.models.length > 0 && (
                  <>
                    {/* Model */}
                    <div
                      className="h-8 px-2.5 rounded-[8px] border inline-flex items-center gap-1.5 text-[12.5px] whitespace-nowrap shrink-0 max-w-full"
                      style={{ background: 'var(--raised)', borderColor: 'var(--border-strong)' }}
                    >
                      <span className="text-[11px] whitespace-nowrap shrink-0" style={{ color: 'var(--text-3)' }}>模型</span>
                      <select
                        value={activeModel ? `${activeModel.provider || ''}\u001f${activeModel.model}` : ''}
                        onChange={(e) => {
                          const [prov, mod] = e.target.value.split('\u001f')
                          setSelectedProvider(prov)
                          setSelectedModel(mod)
                          const m = catalog.models.find((x) => x.model === mod && (x.provider || '') === prov)
                          if (m) {
                            const nextEffort =
                              m.efforts.length > 0
                                ? effectiveEffort && m.efforts.includes(effectiveEffort)
                                  ? effectiveEffort
                                  : m.defaultEffort || m.efforts[0] || ''
                                : ''
                            setSelectedEffort(nextEffort)
                            if (effectiveTier !== '__standard' && !m.tiers.includes(effectiveTier)) {
                              setSelectedTier('')
                            }
                          }
                        }}
                        className="bg-transparent font-medium outline-none min-w-0 max-w-[180px] sm:max-w-[200px]"
                      >
                        {catalog.models.map((m) => (
                          <option key={`${m.provider || ''}/${m.model}`} value={`${m.provider || ''}\u001f${m.model}`}>
                            {m.label}
                          </option>
                        ))}
                      </select>
                    </div>

                    {/* Reasoning Effort */}
                    {activeModel && activeModel.efforts.length > 0 && (
                      <div
                        className="h-8 px-2.5 rounded-[8px] border inline-flex items-center gap-1.5 text-[12.5px] whitespace-nowrap shrink-0"
                        style={{ background: 'var(--raised)', borderColor: 'var(--border-strong)' }}
                      >
                        <Gauge size={12} className="shrink-0" style={{ color: 'var(--text-3)' }} />
                        <select
                          value={effectiveEffort}
                          onChange={(e) => setSelectedEffort(e.target.value)}
                          className="bg-transparent font-medium outline-none"
                        >
                          {activeModel.efforts.map((eff) => (
                            <option key={eff} value={eff}>
                              {effortLabel(eff)}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}

                    {/* Codex Speed Tier (标准 / 快速 / 超快) */}
                    {availableTiers.length > 0 && (
                      <div
                        className="h-8 px-2.5 rounded-[8px] border inline-flex items-center gap-1.5 text-[12.5px] whitespace-nowrap shrink-0"
                        style={{
                          background: effectiveTier !== '__standard' ? 'var(--accent-soft)' : 'var(--raised)',
                          borderColor: effectiveTier !== '__standard' ? 'var(--accent)' : 'var(--border-strong)',
                          color: effectiveTier !== '__standard' ? 'var(--accent)' : 'var(--text-1)'
                        }}
                      >
                        <Zap size={12} className="shrink-0" fill={effectiveTier !== '__standard' ? 'currentColor' : 'none'} />
                        <select
                          value={effectiveTier}
                          onChange={(e) => setSelectedTier(e.target.value)}
                          className="bg-transparent font-medium outline-none"
                        >
                          {['__standard', ...availableTiers].map((tid) => (
                            <option key={tid} value={tid}>
                              {tierLabel(tid)}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}
                  </>
                )}
                {!loadingCatalog && (!catalog || catalog.models.length === 0) && (
                  <div
                    className="min-h-8 px-2.5 py-1.5 rounded-[8px] border inline-flex flex-wrap items-center gap-2 text-[12px]"
                    style={{ background: 'var(--subtle)', borderColor: 'var(--border)', color: 'var(--text-2)' }}
                  >
                    <span>
                      {catalog?.notes?.[0] ||
                        (draft.agent === 'Antigravity'
                          ? `${machineLabel(draft.host)}未检测到运行中的 Antigravity 服务，请先启动后点击重试`
                          : `暂未读取到 ${draft.agent} 模型目录`)}
                    </span>
                    <button
                      type="button"
                      onClick={() => setCatalogTick((t) => t + 1)}
                      className="px-2 h-5 rounded-[5px] text-[11px] font-medium whitespace-nowrap shrink-0 hover:bg-[var(--hover)]"
                      style={{ background: 'var(--raised)', color: 'var(--accent)' }}
                    >
                      重新检测
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Project directory */}
          <div className="space-y-2">
            <div className="text-[12px] font-semibold" style={{ color: 'var(--text-2)' }}>
              项目目录
            </div>
            <div
              className="h-9 px-3 rounded-[9px] border flex items-center gap-2"
              style={{ background: 'var(--raised)', borderColor: 'var(--border-strong)' }}
            >
              <Folder size={14} className="shrink-0" style={{ color: 'var(--text-3)' }} />
              <input
                value={localProject}
                onCompositionStart={() => {
                  composingRef.current = true
                }}
                onCompositionEnd={(e) => {
                  composingRef.current = false
                  const val = e.currentTarget.value
                  setLocalProject(val)
                  schedulePersistDraft({ project: val })
                }}
                onChange={(e) => {
                  const val = e.target.value
                  setLocalProject(val)
                  if (!composingRef.current) schedulePersistDraft({ project: val })
                }}
                onBlur={() => persistDraftNow({ project: localProject })}
                placeholder="绝对路径，或 ~/ 开头的路径"
                className="flex-1 min-w-0 bg-transparent outline-none font-mono text-[12.5px]"
              />
              <button
                onClick={() => void chooseFolder()}
                className="px-2.5 h-6 rounded-[6px] border text-[11.5px] whitespace-nowrap shrink-0 hover:bg-[var(--hover)]"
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
                  const sel = localProject === p
                  return (
                    <button
                      key={p}
                      onClick={() => {
                        setLocalProject(p)
                        persistDraftNow({ project: p })
                      }}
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

          {/* First message + images & files (Chinese IME safe + Finder Cmd+V / Drag-Drop!) */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="text-[12px] font-semibold" style={{ color: 'var(--text-2)' }}>
                {needsMessage ? '首条消息' : '首条消息（可选）'}
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                {mobile && !needsMessage && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void window.onecode.pickImages().then((imgs) => {
                        if (imgs.length) applyPicked({ images: imgs, files: [], skipped: [] })
                      })
                    }
                    className="h-6 px-2 rounded-[6px] border inline-flex items-center gap-1 text-[11px] whitespace-nowrap shrink-0 hover:bg-[var(--hover)]"
                    style={{ borderColor: 'var(--border-strong)', color: 'var(--text-2)' }}
                  >
                    <ImageIcon size={11.5} className="shrink-0" />
                    <span>照片</span>
                  </button>
                )}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void window.onecode.pickFiles().then(applyPicked)}
                  title="添加文件或图片（也可直接 ⌘V 粘贴或拖入）"
                  className="h-6 px-2 rounded-[6px] border inline-flex items-center gap-1 text-[11px] whitespace-nowrap shrink-0 hover:bg-[var(--hover)]"
                  style={{ borderColor: 'var(--border-strong)', color: 'var(--text-2)' }}
                >
                  <Paperclip size={11.5} className="shrink-0" />
                  <span>{mobile ? '文件' : '添加图片 / 文件'}</span>
                </button>
              </div>
            </div>

            <div
              onDragOver={(e) => {
                e.preventDefault()
                setDragging(true)
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => {
                e.preventDefault()
                setDragging(false)
                const dropped = Array.from(e.dataTransfer.files)
                if (dropped.length) void handleDomFiles(dropped)
              }}
              className="rounded-[11px] border relative overflow-hidden transition-colors"
              style={{
                background: 'var(--raised)',
                borderColor: dragging ? 'var(--accent)' : 'var(--border-strong)'
              }}
            >
              {dragging && (
                <div
                  className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center gap-2 text-[12.5px] font-medium"
                  style={{
                    background: 'color-mix(in srgb, var(--raised) 88%, var(--accent-soft))',
                    color: 'var(--accent)'
                  }}
                >
                  <Paperclip size={14} />
                  <span>松开以添加图片或文件</span>
                </div>
              )}

              {(attachedImages.length > 0 || attachedFiles.length > 0) && (
                <div className="px-3 pt-2.5 pb-1 flex items-center gap-2 flex-wrap border-b" style={{ borderColor: 'var(--border)' }}>
                  {attachedImages.map((img) => (
                    <div key={img.id} className="relative shrink-0">
                      <img
                        src={`data:${img.mediaType};base64,${img.data}`}
                        alt={img.name}
                        className="w-[52px] h-[52px] rounded-[8px] object-cover border block"
                        style={{ borderColor: 'var(--border)' }}
                      />
                      <button
                        type="button"
                        onClick={() => setAttachedImages((prev) => prev.filter((x) => x.id !== img.id))}
                        className="absolute -top-1.5 -right-1.5 w-4 h-4 rounded-full bg-black/75 text-white flex items-center justify-center hover:bg-black"
                      >
                        <X size={10} />
                      </button>
                    </div>
                  ))}
                  {attachedFiles.map((f) => (
                    <div
                      key={f.id}
                      title={`${f.name} (${formatBytes(f.size)})`}
                      className="inline-flex items-center gap-1.5 pl-2 pr-1 py-1 rounded-[8px] border max-w-[230px]"
                      style={{ background: 'var(--subtle)', borderColor: 'var(--border-strong)' }}
                    >
                      {isCodeFile(f.name) ? (
                        <FileCode2 size={14} className="shrink-0" style={{ color: 'var(--accent)' }} />
                      ) : (
                        <FileText size={14} className="shrink-0" style={{ color: 'var(--accent)' }} />
                      )}
                      <div className="min-w-0 leading-tight">
                        <div className="text-[11.5px] font-medium truncate">{f.name}</div>
                        <div className="text-[10px] tabular-nums" style={{ color: 'var(--text-3)' }}>
                          {formatBytes(f.size)}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => setAttachedFiles((prev) => prev.filter((x) => x.id !== f.id))}
                        className="w-4 h-4 rounded-full flex items-center justify-center hover:bg-[var(--hover)] shrink-0"
                        style={{ color: 'var(--text-3)' }}
                      >
                        <X size={10} />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <textarea
                value={localMessage}
                onCompositionStart={() => {
                  composingRef.current = true
                }}
                onCompositionEnd={(e) => {
                  composingRef.current = false
                  const val = e.currentTarget.value
                  setLocalMessage(val)
                  schedulePersistDraft({ message: val })
                }}
                onChange={(e) => {
                  const val = e.target.value
                  setLocalMessage(val)
                  if (!composingRef.current) schedulePersistDraft({ message: val })
                }}
                onPaste={(e) => {
                  if (window.onecode.hasClipboardFiles?.()) {
                    e.preventDefault()
                    void window.onecode.readClipboardFiles().then(applyPicked)
                    return
                  }
                  const items = Array.from(e.clipboardData?.items || [])
                  const files = items
                    .filter((it) => it.kind === 'file')
                    .map((it) => it.getAsFile())
                    .filter((f): f is File => Boolean(f))
                  if (files.length > 0) {
                    e.preventDefault()
                    void handleDomFiles(files)
                  }
                }}
                onBlur={() => persistDraftNow({ message: localMessage })}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || composingRef.current) return
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && canCreate) {
                    e.preventDefault()
                    void create()
                  }
                }}
                rows={3}
                placeholder={
                  needsMessage
                    ? `${draft.agent} 会在创建时执行这条消息（支持 ⌘V 粘贴或拖入文件）`
                    : `创建后立即发送给 ${draft.agent}（支持 ⌘V 粘贴或拖入图片/文件；留空则只创建会话）`
                }
                className="w-full p-3 bg-transparent outline-none resize-y text-[13.5px] leading-relaxed block"
              />
            </div>
          </div>

          {error && (
            <div className="text-[12.5px] px-3 py-2 rounded-[8px]" style={{ background: 'var(--error-soft)', color: 'var(--error)' }}>
              {error}
            </div>
          )}

          {/* Full target summary + submit */}
          <div className="pt-1 flex flex-wrap items-center gap-x-3 gap-y-2">
            <div className="flex-1 min-w-[160px] flex items-center gap-1.5 text-[11.5px] font-mono truncate" style={{ color: 'var(--text-3)' }} title={localProject}>
              <Target size={12} className="shrink-0" />
              <span className="truncate">执行目标：{targetSummary}</span>
            </div>
            <div className="ml-auto flex items-center gap-2 shrink-0">
              <button
                onClick={closeNewChat}
                className="px-3.5 h-9 rounded-[8px] border text-[13px] whitespace-nowrap shrink-0"
                style={{ borderColor: 'var(--border-strong)' }}
              >
                返回
              </button>
              <button
                disabled={!canCreate}
                onClick={() => void create()}
                className="px-4 h-9 rounded-[8px] text-[13px] font-medium inline-flex items-center gap-2 whitespace-nowrap shrink-0 disabled:opacity-40"
                style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
              >
                {busy && <AccentSpinner size={12} />}
                <span>{hasMessage ? '创建并发送' : '创建会话'}</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      {browsingRemote && (
        <RemoteFolderModal
          host={draft.host}
          initialPath={localProject}
          onSelect={(p) => {
            setBrowsingRemote(false)
            setLocalProject(p)
            persistDraftNow({ project: p })
          }}
          onClose={() => setBrowsingRemote(false)}
        />
      )}
    </div>
  )
}
