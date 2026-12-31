import React, { useEffect, useRef, useState } from 'react'
import {
  ArrowUp,
  ChevronDown,
  CornerDownRight,
  Eye,
  FileCode2,
  FileText,
  Gauge,
  Image as ImageIcon,
  Paperclip,
  Pencil,
  Plus,
  Shield,
  Square,
  X,
  Zap
} from 'lucide-react'
import {
  canControlSession,
  canSteerSession,
  sessionKey,
  type DraftFile,
  type DraftImage,
  type NativeInfo,
  type Owner,
  type PendingQuestionBatch,
  type PickedAttachments,
  type QuestionAnswerInput,
  type QueuedMessage,
  type Session,
  type SessionMetrics,
  type TodoTask,
  type TurnOptions
} from '@shared/types'
import { effortLabel } from '@shared/format'
import type { OptimisticMessageInput } from '@shared/transcript'
import { useWorkspaceStore } from '../../stores/workspace'
import { triggerHaptic } from '../../mobile-bridge'
import { AccentSpinner } from '../AgentMark'
import { MarkdownView } from '../markdown/MarkdownView'
import { MarkdownInput, type MarkdownFormatOp, type MarkdownInputHandle } from './MarkdownInput'
import { QuestionDockCard } from './QuestionDockCard'
import { QueuedMessagesDock } from './QueuedMessagesDock'
import { StatusBar } from './StatusBar'
import { TaskDockCard } from './TaskDockCard'

interface ComposerPanelProps {
  session: Session
  owner: Owner | null
  ownerError: string
  info: NativeInfo | null
  todos: TodoTask[]
  pendingQuestions: PendingQuestionBatch[]
  metrics?: SessionMetrics | null
  beforePaging: boolean
  onSentOptimistic: (message: OptimisticMessageInput, queuedToNextTurn: boolean) => void
  onScrollToBottom?: () => void
  onRefreshStatus: () => Promise<void>
  onRefreshHistory: () => Promise<void>
  onRefreshInfo: () => Promise<void>
  mobile?: boolean
  autoFocus?: boolean
}

function formatFileBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function isImageFile(file: File): boolean {
  if (/^image\/(png|jpeg|jpg|webp|gif)$/i.test(file.type)) return true
  return /\.(png|jpe?g|webp|gif)$/i.test(file.name)
}

function isCodeFileName(name: string): boolean {
  return /\.(py|ts|tsx|js|jsx|mjs|cjs|cu|cuh|c|cc|cpp|h|hpp|rs|go|java|swift|sh|json|yaml|yml|toml|sql|md|patch|diff)$/i.test(
    name
  )
}

async function fileToBase64(file: File): Promise<{ mime: string; data: string } | null> {
  return new Promise((resolve) => {
    const reader = new FileReader()
    reader.onload = () => {
      const url = String(reader.result || '')
      const comma = url.indexOf(',')
      if (comma < 0) return resolve(null)
      const head = url.slice(5, comma)
      const mime = head.split(';')[0] || file.type || 'application/octet-stream'
      resolve({ mime, data: url.slice(comma + 1) })
    }
    reader.onerror = () => resolve(null)
    reader.readAsDataURL(file)
  })
}

const EMPTY_IMAGES: DraftImage[] = []
const EMPTY_FILES: DraftFile[] = []

export const ComposerPanel: React.FC<ComposerPanelProps> = ({
  session,
  owner,
  ownerError,
  info,
  todos,
  pendingQuestions,
  metrics,
  beforePaging,
  onSentOptimistic,
  onScrollToBottom,
  onRefreshStatus,
  onRefreshHistory,
  onRefreshInfo,
  mobile = false,
  autoFocus
}) => {
  const key = sessionKey(session)
  const readingSize = useWorkspaceStore((s) => s.settings.readingSize)
  const initialDraft = useWorkspaceStore.getState().drafts[key] || ''
  const images = useWorkspaceStore((s) => s.draftImages[key] ?? EMPTY_IMAGES)
  const attachedFiles = useWorkspaceStore((s) => s.draftFiles[key] ?? EMPTY_FILES)
  const setDraftText = useWorkspaceStore((s) => s.setDraftText)
  const setDraftImages = useWorkspaceStore((s) => s.setDraftImages)
  const setDraftFiles = useWorkspaceStore((s) => s.setDraftFiles)

  const editorRef = useRef<MarkdownInputHandle>(null)
  const draftSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingDraftRef = useRef<{ key: string; text: string } | null>(null)
  const flushDraft = React.useCallback((): void => {
    if (draftSaveTimerRef.current !== null) {
      clearTimeout(draftSaveTimerRef.current)
      draftSaveTimerRef.current = null
    }
    const pending = pendingDraftRef.current
    if (pending) {
      pendingDraftRef.current = null
      setDraftText(pending.key, pending.text)
    }
  }, [setDraftText])
  const scheduleDraftSave = React.useCallback(
    (targetKey: string, text: string): void => {
      pendingDraftRef.current = { key: targetKey, text }
      if (draftSaveTimerRef.current !== null) {
        clearTimeout(draftSaveTimerRef.current)
      }
      draftSaveTimerRef.current = setTimeout(() => {
        draftSaveTimerRef.current = null
        const pending = pendingDraftRef.current
        if (pending) {
          pendingDraftRef.current = null
          setDraftText(pending.key, pending.text)
        }
      }, 250)
    },
    [setDraftText]
  )
  const [hasText, setHasText] = useState(Boolean(initialDraft.trim()))
  const [focused, setFocused] = useState(false)
  const [previewing, setPreviewing] = useState(false)
  const [sending, setSending] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [feedback, setFeedback] = useState<{ text: string; error: boolean } | null>(null)
  const [options, setOptions] = useState<TurnOptions>({})
  const [modelOpen, setModelOpen] = useState(false)
  const [effortOpen, setEffortOpen] = useState(false)
  const [tierOpen, setTierOpen] = useState(false)
  const [permOpen, setPermOpen] = useState(false)
  const [attachMenuOpen, setAttachMenuOpen] = useState(false)
  const [mdMenuOpen, setMdMenuOpen] = useState(false)
  const [popAlign, setPopAlign] = useState<'left' | 'right'>('left')
  const [zoomedImg, setZoomedImg] = useState<DraftImage | null>(null)
  const [dismissedQIds, setDismissedQIds] = useState<Set<string>>(new Set())
  const [answeringQ, setAnsweringQ] = useState(false)
  const [tourQuestion, setTourQuestion] = useState<PendingQuestionBatch | null>(null)

  const popRef = useRef<HTMLDivElement>(null)

  const pickPopoverAlign = (triggerEl: HTMLElement, menuWidth = 256): 'left' | 'right' => {
    const bar = popRef.current
    if (!bar) return 'left'
    const barRect = bar.getBoundingClientRect()
    const btnRect = triggerEl.getBoundingClientRect()
    const spaceRight = barRect.right - btnRect.left
    const spaceLeft = btnRect.right - barRect.left
    return spaceRight < menuWidth && spaceLeft > spaceRight ? 'right' : 'left'
  }

  useEffect(() => {
    const close = (e: MouseEvent): void => {
      if (popRef.current && !popRef.current.contains(e.target as Node)) {
        setModelOpen(false)
        setEffortOpen(false)
        setTierOpen(false)
        setPermOpen(false)
        setAttachMenuOpen(false)
        setMdMenuOpen(false)
      }
    }
    window.addEventListener('mousedown', close)
    return () => window.removeEventListener('mousedown', close)
  }, [])

  useEffect(() => {
    return window.onecode.onTourCommand(({ cmd, arg }) => {
      if (cmd === 'draft') {
        const text = arg.replace(/\\n/g, '\n')
        editorRef.current?.setText(text)
        setDraftText(key, text)
        setHasText(Boolean(text.trim()))
      } else if (cmd === 'previewDraft') {
        setPreviewing((v) => !v)
      } else if (cmd === 'speedMenu') {
        setTierOpen(true)
      } else if (cmd === 'permMenu') {
        setPermOpen(true)
      } else if (cmd === 'demoFiles') {
        setDraftFiles(key, [
          { id: 'demo-1', name: 'dspark_design_review.pdf', mediaType: 'application/pdf', size: 1_420_000, data: 'ZGVtbw==' },
          { id: 'demo-2', name: 'bench_prefill_20k.py', mediaType: 'text/x-python', size: 18_420, data: 'ZGVtbw==' }
        ])
      } else if (cmd === 'demoQuestion') {
        setTourQuestion({
          source: 'codex',
          callId: 'demo_q_1',
          toolName: 'request_user_input_async',
          questions: [
            {
              id: 'q0',
              header: '问题',
              question: '上一轮已释放 shared3。这次需要重新占用它的 8 张卡，反复冷启动 Decode 并采集显存快照。按共享机约定，请确认 shared3 已和同事协调好，可以开始。',
              options: [
                { label: 'shared3 已协调，可以开始' },
                { label: '先查分支和历史日志，等我确认 shared3' }
              ]
            }
          ]
        })
      }
    })
  }, [key, setDraftText])

  // Flush pending debounced draft before switching sessions or unmounting
  useEffect(() => {
    flushDraft()
    const saved = useWorkspaceStore.getState().drafts[key] || ''
    editorRef.current?.setText(saved)
    setHasText(Boolean(saved.trim()))
    setPreviewing(false)
    setFeedback(null)
    setOptions({})
    setDismissedQIds(new Set())
    setTourQuestion(null)
    return () => {
      flushDraft()
    }
  }, [key, flushDraft])

  const canWrite = Boolean(owner && (owner.connected || (owner.canQueue && !session.archived && !session.subagent)))
  const operation: 'send' | 'steer' | 'queue' = !owner?.connected ? 'queue' : owner.running ? 'steer' : 'send'
  const canSend = Boolean(
    owner &&
      !sending &&
      !(owner.running && !canSteerSession(session)) &&
      !(operation === 'steer' && session.agent === 'Codex' && !owner.turn) &&
      (hasText || (owner.connected && (images.length > 0 || attachedFiles.length > 0)))
  )

  const addImages = (more: DraftImage[]): void => {
    const next = [...images, ...more]
    if (next.length > 4) {
      setFeedback({ text: '最多附带 4 张图片', error: true })
      return
    }
    setDraftImages(key, next)
  }

  const addFiles = (more: DraftFile[]): void => {
    const next = [...attachedFiles, ...more]
    if (next.length > 6) {
      setFeedback({ text: '单次最多附带 6 个文件', error: true })
      return
    }
    setDraftFiles(key, next)
  }

  const applyPickedAttachments = (picked: PickedAttachments): void => {
    const now = Date.now()
    if (picked.images.length) {
      addImages(
        picked.images.map((p, i) => ({
          id: `${now}-img-${i}-${Math.random().toString(36).slice(2, 6)}`,
          name: p.name,
          mediaType: p.mediaType,
          data: p.data
        }))
      )
    }
    if (picked.files.length) {
      addFiles(
        picked.files.map((f, i) => ({
          id: `${now}-file-${i}-${Math.random().toString(36).slice(2, 6)}`,
          name: f.name,
          mediaType: f.mediaType,
          size: f.size,
          data: f.data
        }))
      )
    }
    if (picked.skipped.length) {
      setFeedback({ text: `已跳过：${picked.skipped.join('、')}`, error: true })
    }
  }

  const handlePasteFiles = async (rawFiles: File[]): Promise<void> => {
    const maxFileBytes = mobile ? 8 * 1024 * 1024 : 20 * 1024 * 1024
    const nextImgs: DraftImage[] = []
    const nextFiles: DraftFile[] = []
    const skipped: string[] = []
    for (const f of rawFiles.slice(0, 8)) {
      if (isImageFile(f)) {
        if (f.size > 6 * 1024 * 1024) {
          skipped.push(`${f.name || '图片'}（超过 6 MB）`)
          continue
        }
        const b64 = await fileToBase64(f)
        if (b64) {
          nextImgs.push({
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            name: f.name || '粘贴的图片.png',
            mediaType: b64.mime === 'image/jpg' ? 'image/jpeg' : b64.mime,
            data: b64.data
          })
        }
      } else {
        if (f.size > maxFileBytes) {
          skipped.push(`${f.name || '文件'}（超过 ${Math.round(maxFileBytes / (1024 * 1024))} MB）`)
          continue
        }
        const b64 = await fileToBase64(f)
        if (b64) {
          nextFiles.push({
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            name: f.name || 'attachment',
            mediaType: b64.mime,
            size: f.size,
            data: b64.data
          })
        }
      }
    }
    if (nextImgs.length) addImages(nextImgs)
    if (nextFiles.length) addFiles(nextFiles)
    if (skipped.length) setFeedback({ text: `已跳过：${skipped.join('、')}`, error: true })
  }

  const handlePasteClipboardFiles = async (): Promise<void> => {
    try {
      const picked = await window.onecode.readClipboardFiles()
      applyPickedAttachments(picked)
    } catch {}
  }

  const chooseImages = async (): Promise<void> => {
    const picked = await window.onecode.pickImages()
    if (picked.length) {
      addImages(
        picked.map((p, i) => ({
          id: `${Date.now()}-${i}`,
          name: p.name,
          mediaType: p.mediaType,
          data: p.data
        }))
      )
    }
  }

  const chooseFiles = async (): Promise<void> => {
    const picked = await window.onecode.pickFiles()
    applyPickedAttachments(picked)
  }

  const sendMessage = async (op: 'send' | 'steer' | 'queue'): Promise<void> => {
    if (sending) return
    const text = editorRef.current?.getText() ?? useWorkspaceStore.getState().drafts[key] ?? ''
    if (!text.trim() && images.length === 0 && attachedFiles.length === 0) return
    setSending(true)
    setFeedback(null)
    try {
      const opts = op === 'send' && !owner?.running && Object.values(options).some(Boolean) ? options : undefined
      const res = await window.onecode.sendTurn({
        host: session.host,
        agent: session.agent,
        id: session.id,
        op,
        text,
        images: images.map(({ name, mediaType, data }) => ({ name, mediaType, data })),
        files: attachedFiles.length
          ? attachedFiles.map(({ name, mediaType, size, data }) => ({ name, mediaType, size, data }))
          : undefined,
        options: opts ? { ...opts } : undefined,
        expectedTurnId: op === 'steer' ? owner?.turn : undefined
      })
      if (res.accepted) {
        triggerHaptic('success')
        const sentFiles = attachedFiles
        const sentImages = images.map(({ name, mediaType, data }) => ({ name, mediaType, data }))
        setDraftImages(key, [])
        setDraftFiles(key, [])
        editorRef.current?.setText('')
        if (draftSaveTimerRef.current !== null) {
          clearTimeout(draftSaveTimerRef.current)
          draftSaveTimerRef.current = null
        }
        pendingDraftRef.current = null
        setDraftText(key, '')
        setHasText(false)
        setPreviewing(false)
        if (opts) {
          setOptions({})
          await onRefreshInfo()
        }
        // While DSH is actively running, BOTH `steer` (next-step) and `send` (next-turn) live in DSH's `inbox`
        // (rendered cleanly in QueuedMessagesDock) until DSH admits them into the transcript; never duplicate as a pending bubble.
        const heldInDshInbox = session.agent === 'DeepSeek Harness' && Boolean(owner?.running)
        if (op === 'queue') {
          setFeedback({ text: '已加入 Codex 原生队列', error: false })
        } else if (op === 'steer' && !heldInDshInbox) {
          setFeedback({ text: '已送达当前轮', error: false })
        }
        const optimisticText =
          text.trim() ||
          (sentFiles.length ? `已发送 ${sentFiles.length} 个文件：${sentFiles.map((f) => f.name).join('、')}` : '')
        onSentOptimistic(
          { text: optimisticText, images: sentImages.length ? sentImages : undefined },
          heldInDshInbox
        )
        if (heldInDshInbox) await onRefreshStatus()
      } else {
        setFeedback({ text: '原生服务未确认这条消息，请先核对记录', error: true })
      }
    } catch (err) {
      setFeedback({ text: `${err instanceof Error ? err.message : String(err)}`, error: true })
    } finally {
      setSending(false)
    }
  }

  const interrupt = async (): Promise<void> => {
    if (stopping) return
    setStopping(true)
    try {
      await window.onecode.interruptTurn({
        host: session.host,
        agent: session.agent,
        id: session.id,
        expectedTurnId: owner?.turn
      })
      setFeedback({ text: '已请求停止当前轮', error: false })
      await onRefreshStatus()
    } catch (err) {
      setFeedback({ text: err instanceof Error ? err.message : String(err), error: true })
    } finally {
      setStopping(false)
    }
  }

  const mutateQueue = async (item: QueuedMessage, action: 'edit' | 'remove' | 'steer', text = ''): Promise<void> => {
    try {
      await window.onecode.updateQueue({
        host: session.host,
        agent: session.agent,
        id: session.id,
        itemId: item.id,
        queueAction: action,
        text
      })
      setFeedback({
        text: action === 'remove' ? '已删除排队消息' : action === 'steer' ? '已转为引导当前轮' : '已更新排队消息',
        error: false
      })
      await onRefreshStatus()
      if (action === 'steer') {
        onScrollToBottom?.()
        await onRefreshHistory()
      }
    } catch (err) {
      setFeedback({ text: err instanceof Error ? err.message : String(err), error: true })
    }
  }

  const submitQuestionAnswer = async (batch: PendingQuestionBatch, answers: QuestionAnswerInput[]): Promise<void> => {
    if (answeringQ) return
    setAnsweringQ(true)
    setFeedback(null)
    try {
      const res = await window.onecode.answerQuestion({
        host: session.host,
        agent: session.agent,
        id: session.id,
        callId: batch.callId,
        toolName: batch.toolName,
        answers,
        expectedTurnId: owner?.turn
      })
      if (res.accepted) {
        triggerHaptic('success')
        setDismissedQIds((prev) => new Set([...prev, batch.callId]))
        setTourQuestion(null)
        setFeedback({ text: '已提交回答', error: false })
        onScrollToBottom?.()
        await Promise.all([onRefreshStatus(), onRefreshHistory()])
      } else {
        setFeedback({ text: '原生服务未确认回答，请检查会话状态', error: true })
      }
    } catch (err) {
      setFeedback({ text: err instanceof Error ? err.message : String(err), error: true })
    } finally {
      setAnsweringQ(false)
    }
  }

  const activeQuestion =
    tourQuestion ||
    pendingQuestions.find((q) => !dismissedQIds.has(q.callId)) ||
    null

  const activeModel =
    info?.models.find((m) => m.model === (options.model || info.model) && (!options.provider || m.provider === options.provider)) ||
    info?.models.find((m) => m.isDefault) ||
    info?.models[0]
  const rawEffort = options.effort || info?.effort || activeModel?.defaultEffort || ''
  const currentEffort =
    activeModel && activeModel.efforts.length > 0
      ? activeModel.efforts.includes(rawEffort)
        ? rawEffort
        : activeModel.defaultEffort || activeModel.efforts[0]
      : options.effort || info?.effort || ''
  const availableTiers = activeModel?.tiers || []
  const currentTier = options.serviceTier || info?.serviceTier || '__standard'
  const isFastTier = currentTier !== '__standard' && currentTier !== 'default' && availableTiers.includes(currentTier)
  const speedTierMeta = (id: string): { label: string; desc: string } => {
    if (id === '__standard' || id === 'default') return { label: '标准', desc: '默认速度' }
    const detail = activeModel?.tierDetails?.find((t) => t.id === id)
    if (id === 'priority' || id === 'fast') {
      const raw = detail?.description || ''
      const desc = raw.includes('2x')
        ? '2 倍速度，用量更多'
        : raw.includes('1.5x')
          ? '1.5 倍速度，用量更多'
          : raw || '更快速度，用量更多'
      return { label: '快速', desc }
    }
    if (id === 'ultrafast') {
      return { label: '超快', desc: detail?.description || '最快响应，适合低延迟任务' }
    }
    return { label: detail?.name || id, desc: detail?.description || '' }
  }
  const supportsPermissionPicker =
    session.agent === 'Codex' || session.agent === 'DeepSeek Harness' || session.agent === 'Antigravity'
  const currentPermission = (options.permission || info?.permission || '') as
    | 'danger-full-access'
    | 'workspace-write'
    | 'read-only'
    | 'auto'
    | ''
  const permissionItems: Array<{
    id: 'danger-full-access' | 'workspace-write' | 'read-only' | 'auto'
    label: string
    short: string
    desc: string
  }> = [
    {
      id: 'danger-full-access',
      label: session.agent === 'DeepSeek Harness' ? '完全权限' : '完全访问',
      short: session.agent === 'DeepSeek Harness' ? '完全权限' : '完全访问',
      desc: '放行文件读写与终端命令，减少审批打断'
    },
    {
      id: 'workspace-write',
      label: '工作区内修改',
      short: '工作区内',
      desc: '允许修改当前项目目录，越界或敏感操作需确认'
    },
    {
      id: 'read-only',
      label: session.agent === 'Antigravity' ? '审查模式' : '仅可查看',
      short: session.agent === 'Antigravity' ? '审查模式' : '仅可查看',
      desc: '写入文件或执行命令前均需人工确认'
    },
    ...(session.agent === 'DeepSeek Harness'
      ? [
          {
            id: 'auto' as const,
            label: '自动审查',
            short: '自动审查',
            desc: '无沙箱运行，每次工具调用由同模型自动审查'
          }
        ]
      : [])
  ]
  const activePermMeta = permissionItems.find((x) => x.id === currentPermission) || null
  const placeholder = owner?.running
    ? canSteerSession(session)
      ? '补充或纠正当前轮（发送将引导当前轮）'
      : '等待当前轮完成…'
    : mobile
      ? `给 ${session.agent} 发消息（支持 Markdown）`
      : `给 ${session.agent} 发消息（支持 Markdown、⌘V 粘贴或拖入图片/文件）`

  const applyFormat = (op: MarkdownFormatOp): void => {
    setPreviewing(false)
    setMdMenuOpen(false)
    setTimeout(() => editorRef.current?.applyFormat(op), 10)
  }

  return (
    <div
      className={`${mobile ? 'px-3 pt-1' : 'px-7 pt-1 pb-2'} shrink-0`}
      style={mobile ? { paddingBottom: 'max(8px, env(safe-area-inset-bottom))' } : undefined}
      ref={popRef}
    >
      <div className="max-w-[780px] mx-auto space-y-1.5">
        {!beforePaging && todos.length > 0 && <TaskDockCard tasks={todos} isRunning={Boolean(owner?.running)} />}

        {!beforePaging && activeQuestion && (
          <QuestionDockCard
            batch={activeQuestion}
            submitting={answeringQ}
            onSubmit={(b, ans) => void submitQuestionAnswer(b, ans)}
            onSkip={(cid) => {
              setDismissedQIds((prev) => new Set([...prev, cid]))
              setTourQuestion(null)
            }}
          />
        )}

        {!beforePaging && owner?.queued && owner.queued.length > 0 && (
          <QueuedMessagesDock
            items={owner.queued}
            running={Boolean(owner.running)}
            onEdit={(item, t) => void mutateQueue(item, 'edit', t)}
            onRemove={(item) => void mutateQueue(item, 'remove')}
            onSteer={(item) => void mutateQueue(item, 'steer')}
          />
        )}

        {canControlSession(session) && canWrite ? (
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
              if (dropped.length) void handlePasteFiles(dropped)
            }}
            className="rounded-[15px] border px-3.5 pt-2.5 pb-2 space-y-2 transition-all relative"
            style={{
              background: 'var(--raised)',
              borderColor: dragging || focused ? 'color-mix(in srgb, var(--accent) 55%, transparent)' : 'var(--border)',
              boxShadow: focused ? '0 0 0 3px var(--accent-soft)' : 'var(--shadow-float)'
            }}
          >
            {dragging && (
              <div
                className="pointer-events-none absolute inset-0 z-30 rounded-[14px] flex items-center justify-center gap-2 text-[13px] font-medium"
                style={{
                  background: 'color-mix(in srgb, var(--raised) 88%, var(--accent-soft))',
                  color: 'var(--accent)'
                }}
              >
                <Paperclip size={15} />
                <span>松开以添加图片或文件（将自动传到目标开发机）</span>
              </div>
            )}
            {feedback && (
              <div className="flex items-center gap-1.5 text-[11.5px]" style={{ color: feedback.error ? 'var(--warn)' : 'var(--ok)' }}>
                <span className="flex-1 truncate">{feedback.text}</span>
                <button onClick={() => setFeedback(null)} style={{ color: 'var(--text-3)' }}>
                  <X size={12} />
                </button>
              </div>
            )}

            {/* Pasted / attached images & files bar */}
            {(images.length > 0 || attachedFiles.length > 0) && (
              <div className="flex items-center gap-2 flex-wrap pt-1 pb-0.5">
                {images.map((img) => (
                  <div key={img.id} className="relative shrink-0 group">
                    <button
                      onClick={() => setZoomedImg(img)}
                      title={`点击放大预览 ${img.name}`}
                      className="w-[58px] h-[58px] rounded-[9px] overflow-hidden border block cursor-zoom-in"
                      style={{ borderColor: 'var(--border)' }}
                    >
                      <img src={`data:${img.mediaType};base64,${img.data}`} alt={img.name} className="w-full h-full object-cover" />
                    </button>
                    <button
                      onClick={() => setDraftImages(key, images.filter((x) => x.id !== img.id))}
                      title={`移除 ${img.name}`}
                      className="absolute -top-1.5 -right-1.5 w-4 h-4 rounded-full bg-black/75 text-white flex items-center justify-center hover:bg-black"
                    >
                      <X size={10} />
                    </button>
                  </div>
                ))}
                {attachedFiles.map((f) => (
                  <div
                    key={f.id}
                    title={`${f.name} (${formatFileBytes(f.size)})`}
                    className="inline-flex items-center gap-2 pl-2.5 pr-1.5 py-1.5 rounded-[9px] border max-w-[240px] shrink-0"
                    style={{ background: 'var(--subtle)', borderColor: 'var(--border-strong)' }}
                  >
                    {isCodeFileName(f.name) ? (
                      <FileCode2 size={15} className="shrink-0" style={{ color: 'var(--accent)' }} />
                    ) : (
                      <FileText size={15} className="shrink-0" style={{ color: 'var(--accent)' }} />
                    )}
                    <div className="min-w-0 leading-tight">
                      <div className="text-[12px] font-medium truncate" style={{ color: 'var(--text-1)' }}>
                        {f.name}
                      </div>
                      <div className="text-[10.5px] tabular-nums" style={{ color: 'var(--text-3)' }}>
                        {formatFileBytes(f.size)}
                      </div>
                    </div>
                    <button
                      onClick={() => setDraftFiles(key, attachedFiles.filter((x) => x.id !== f.id))}
                      title={`移除 ${f.name}`}
                      className="w-5 h-5 rounded-full flex items-center justify-center hover:bg-[var(--hover)] shrink-0"
                      style={{ color: 'var(--text-3)' }}
                    >
                      <X size={11} />
                    </button>
                  </div>
                ))}
              </div>
            )}

            {/* Markdown Editor or Live Preview */}
            {previewing ? (
              <div className="max-h-[240px] overflow-y-auto py-1 text-[13.5px]">
                {hasText ? (
                  <MarkdownView
                    text={
                      pendingDraftRef.current?.key === key
                        ? pendingDraftRef.current.text
                        : useWorkspaceStore.getState().drafts[key] || ''
                    }
                  />
                ) : (
                  <div className="text-[12.5px]" style={{ color: 'var(--text-3)' }}>
                    暂无内容可预览
                  </div>
                )}
              </div>
            ) : (
              <MarkdownInput
                ref={editorRef}
                initialValue={initialDraft}
                placeholder={placeholder}
                fontSize={readingSize}
                autoFocus={autoFocus ?? !mobile}
                onChange={(txt) => {
                  const nonEmpty = Boolean(txt.trim())
                  if (nonEmpty !== hasText) setHasText(nonEmpty)
                  scheduleDraftSave(key, txt)
                }}
                onSubmit={() => {
                  if (canSend) void sendMessage(operation)
                }}
                onTogglePreview={() => {
                  flushDraft()
                  setPreviewing((v) => !v)
                }}
                onPasteFiles={(files) => void handlePasteFiles(files)}
                onPasteClipboardFiles={() => void handlePasteClipboardFiles()}
                onFocusChange={(isFocused) => {
                  setFocused(isFocused)
                  if (!isFocused) flushDraft()
                }}
              />
            )}

            {/* Bottom composer toolbar */}
            <div className="flex flex-wrap items-center gap-x-1 gap-y-1.5 relative">
              {owner?.connected && (
                <div className="relative shrink-0">
                  <button
                    onClick={() => {
                      if (mobile) {
                        setAttachMenuOpen((v) => !v)
                        setModelOpen(false)
                        setEffortOpen(false)
                        setTierOpen(false)
                        setPermOpen(false)
                        setMdMenuOpen(false)
                      } else {
                        void chooseFiles()
                      }
                    }}
                    disabled={sending}
                    title="上传文件或图片（也可直接 ⌘V 粘贴或拖入）"
                    className="w-7 h-7 shrink-0 rounded-[7px] flex items-center justify-center hover:bg-[var(--hover)]"
                    style={{ color: 'var(--text-2)' }}
                  >
                    <Plus size={15} className="shrink-0" />
                  </button>
                  {mobile && attachMenuOpen && (
                    <div
                      className="absolute left-0 bottom-9 w-[164px] rounded-[11px] p-1.5 border z-50 text-[12.5px]"
                      style={{
                        background: 'var(--raised)',
                        borderColor: 'var(--border-strong)',
                        boxShadow: 'var(--shadow-float)'
                      }}
                    >
                      <button
                        onClick={() => {
                          setAttachMenuOpen(false)
                          void chooseImages()
                        }}
                        className="w-full px-2.5 py-2 rounded-[8px] flex items-center gap-2 whitespace-nowrap hover:bg-[var(--hover)]"
                      >
                        <ImageIcon size={14} className="shrink-0" style={{ color: 'var(--accent)' }} />
                        <span>选择照片</span>
                      </button>
                      <button
                        onClick={() => {
                          setAttachMenuOpen(false)
                          void chooseFiles()
                        }}
                        className="w-full px-2.5 py-2 rounded-[8px] flex items-center gap-2 whitespace-nowrap hover:bg-[var(--hover)]"
                      >
                        <Paperclip size={14} className="shrink-0" style={{ color: 'var(--accent)' }} />
                        <span>选择文件</span>
                      </button>
                    </div>
                  )}
                </div>
              )}
              {owner?.connected && canSteerSession(session) && (
                <>
                  {/* Model picker */}
                  {info && info.models.length > 0 && (
                    <div className="relative shrink-0 max-w-full">
                      <button
                        disabled={owner.running}
                        onClick={(e) => {
                          const opening = !modelOpen
                          if (opening) setPopAlign(pickPopoverAlign(e.currentTarget, 248))
                          setModelOpen(opening)
                          setEffortOpen(false)
                          setTierOpen(false)
                          setPermOpen(false)
                          setAttachMenuOpen(false)
                          setMdMenuOpen(false)
                          if (opening) {
                            void onRefreshInfo()
                          }
                        }}
                        className="h-7 px-2 rounded-[7px] inline-flex items-center gap-1 text-[12px] whitespace-nowrap shrink-0 max-w-[168px] hover:bg-[var(--hover)] disabled:opacity-50"
                        style={{ color: 'var(--text-2)' }}
                      >
                        <span className="max-w-[128px] sm:max-w-[140px] truncate">
                          {activeModel?.label || info.model || '模型'}
                        </span>
                        <ChevronDown size={11} className="shrink-0" />
                      </button>
                      {modelOpen && (
                        <div
                          className={`absolute ${popAlign === 'right' ? 'right-0' : 'left-0'} bottom-9 w-[240px] max-w-[calc(100vw-36px)] max-h-[300px] overflow-y-auto rounded-[10px] p-1.5 border z-50 text-[12px]`}
                          style={{
                            background: 'var(--raised)',
                            borderColor: 'var(--border-strong)',
                            boxShadow: 'var(--shadow-float)'
                          }}
                        >
                          {info.models.map((m) => {
                            const selected = m.model === activeModel?.model && m.provider === activeModel?.provider
                            return (
                              <button
                                key={`${m.provider || ''}/${m.model}`}
                                onClick={() => {
                                  const nextTier =
                                    options.serviceTier &&
                                    options.serviceTier !== '__standard' &&
                                    !m.tiers.includes(options.serviceTier)
                                      ? undefined
                                      : options.serviceTier
                                  const nextEffort =
                                    m.efforts.length > 0
                                      ? currentEffort && m.efforts.includes(currentEffort)
                                        ? currentEffort
                                        : m.defaultEffort || undefined
                                      : undefined
                                  setOptions({
                                    ...options,
                                    provider: m.provider || undefined,
                                    model: m.model,
                                    effort: nextEffort,
                                    serviceTier: nextTier
                                  })
                                  setModelOpen(false)
                                }}
                                className="w-full px-2.5 py-1.5 rounded-[7px] flex items-center justify-between text-left hover:bg-[var(--hover)]"
                                style={{ background: selected ? 'var(--selected)' : undefined }}
                              >
                                <div className="min-w-0">
                                  <div className="font-medium truncate">{m.label}</div>
                                  <div className="text-[10.5px] font-mono truncate" style={{ color: 'var(--text-3)' }}>
                                    {m.model}
                                  </div>
                                </div>
                                {selected && <span className="shrink-0" style={{ color: 'var(--accent)' }}>✓</span>}
                              </button>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Effort picker */}
                  {activeModel && activeModel.efforts.length > 0 && (
                    <div className="relative shrink-0">
                      <button
                        disabled={owner.running}
                        onClick={(e) => {
                          if (!effortOpen) setPopAlign(pickPopoverAlign(e.currentTarget, 152))
                          setEffortOpen((v) => !v)
                          setModelOpen(false)
                          setTierOpen(false)
                          setPermOpen(false)
                          setAttachMenuOpen(false)
                          setMdMenuOpen(false)
                        }}
                        className="h-7 px-2 rounded-[7px] inline-flex items-center gap-1 text-[12px] whitespace-nowrap shrink-0 hover:bg-[var(--hover)] disabled:opacity-50"
                        style={{ color: 'var(--text-2)' }}
                      >
                        <Gauge size={12} className="shrink-0" />
                        <span>{effortLabel(currentEffort) || '强度'}</span>
                        <ChevronDown size={11} className="shrink-0" />
                      </button>
                      {effortOpen && (
                        <div
                          className={`absolute ${popAlign === 'right' ? 'right-0' : 'left-0'} bottom-9 w-[140px] max-w-[calc(100vw-36px)] rounded-[10px] p-1 border z-50 text-[12px]`}
                          style={{
                            background: 'var(--raised)',
                            borderColor: 'var(--border-strong)',
                            boxShadow: 'var(--shadow-float)'
                          }}
                        >
                          {activeModel.efforts.map((eff) => (
                            <button
                              key={eff}
                              onClick={() => {
                                setOptions({
                                  ...options,
                                  ...(activeModel && !options.model
                                    ? { model: activeModel.model, provider: activeModel.provider || undefined }
                                    : {}),
                                  effort: eff
                                })
                                setEffortOpen(false)
                              }}
                              className="w-full px-2.5 py-1.5 rounded-[6px] flex items-center justify-between whitespace-nowrap hover:bg-[var(--hover)]"
                            >
                              <span>{effortLabel(eff)}</span>
                              {currentEffort === eff && <span className="shrink-0" style={{ color: 'var(--accent)' }}>✓</span>}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Codex Speed / Service Tier picker (标准 / 快速 / 超快) */}
                  {availableTiers.length > 0 && (
                    <div className="relative shrink-0">
                      <button
                        disabled={owner.running}
                        onClick={(e) => {
                          if (!tierOpen) setPopAlign(pickPopoverAlign(e.currentTarget, 256))
                          setTierOpen((v) => !v)
                          setModelOpen(false)
                          setEffortOpen(false)
                          setPermOpen(false)
                          setAttachMenuOpen(false)
                          setMdMenuOpen(false)
                        }}
                        title="切换模型响应速度（标准 / 快速 / 超快）"
                        className="h-7 px-2 rounded-[7px] inline-flex items-center gap-1 text-[12px] font-medium whitespace-nowrap shrink-0 hover:bg-[var(--hover)] disabled:opacity-50 transition-colors"
                        style={{
                          color: isFastTier ? 'var(--accent)' : 'var(--text-2)',
                          background: isFastTier ? 'var(--accent-soft)' : undefined
                        }}
                      >
                        <Zap size={12} className="shrink-0" fill={isFastTier ? 'currentColor' : 'none'} />
                        <span>{speedTierMeta(currentTier).label}</span>
                        <ChevronDown size={11} className="shrink-0" />
                      </button>
                      {tierOpen && (
                        <div
                          className={`absolute ${popAlign === 'right' ? 'right-0' : 'left-0'} bottom-9 w-[240px] sm:w-[248px] max-w-[calc(100vw-36px)] rounded-[11px] p-1.5 border z-50 text-[12px]`}
                          style={{
                            background: 'var(--raised)',
                            borderColor: 'var(--border-strong)',
                            boxShadow: 'var(--shadow-float)'
                          }}
                        >
                          {['__standard', ...availableTiers].map((tierId) => {
                            const meta = speedTierMeta(tierId)
                            const selected = currentTier === tierId
                            return (
                              <button
                                key={tierId}
                                onClick={() => {
                                  setOptions({ ...options, serviceTier: tierId })
                                  setTierOpen(false)
                                }}
                                className="w-full px-2.5 py-2 rounded-[8px] flex items-center justify-between gap-2 text-left hover:bg-[var(--hover)]"
                                style={{ background: selected ? 'var(--selected)' : undefined }}
                              >
                                <div className="min-w-0">
                                  <div className="font-medium leading-tight">{meta.label}</div>
                                  {meta.desc && (
                                    <div className="text-[11px] leading-snug mt-0.5" style={{ color: 'var(--text-3)' }}>
                                      {meta.desc}
                                    </div>
                                  )}
                                </div>
                                {selected && (
                                  <span className="shrink-0 font-semibold" style={{ color: 'var(--accent)' }}>
                                    ✓
                                  </span>
                                )}
                              </button>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Session Permission Mode picker (完全访问 / 工作区内修改 / 仅可查看 / 自动审查) */}
                  {supportsPermissionPicker && info && (
                    <div className="relative shrink-0">
                      <button
                        disabled={owner.running}
                        onClick={(e) => {
                          if (!permOpen) setPopAlign(pickPopoverAlign(e.currentTarget, 256))
                          setPermOpen((v) => !v)
                          setModelOpen(false)
                          setEffortOpen(false)
                          setTierOpen(false)
                          setAttachMenuOpen(false)
                          setMdMenuOpen(false)
                        }}
                        title="查看或切换当前会话的权限模式（下条消息生效）"
                        className="h-7 px-2 rounded-[7px] inline-flex items-center gap-1 text-[12px] font-medium whitespace-nowrap shrink-0 hover:bg-[var(--hover)] disabled:opacity-50 transition-colors"
                        style={{
                          color:
                            currentPermission === 'danger-full-access'
                              ? 'var(--warn)'
                              : currentPermission === 'auto'
                                ? 'var(--accent)'
                                : 'var(--text-2)',
                          background:
                            currentPermission === 'danger-full-access'
                              ? 'rgba(233,163,76,0.14)'
                              : currentPermission === 'auto'
                                ? 'var(--accent-soft)'
                                : undefined
                        }}
                      >
                        <Shield size={12} className="shrink-0" />
                        <span>{activePermMeta?.short || '权限'}</span>
                        <ChevronDown size={11} className="shrink-0" />
                      </button>
                      {permOpen && (
                        <div
                          className={`absolute ${popAlign === 'right' ? 'right-0' : 'left-0'} bottom-9 w-[240px] sm:w-[248px] max-w-[calc(100vw-36px)] rounded-[11px] p-1.5 border z-50 text-[12px]`}
                          style={{
                            background: 'var(--raised)',
                            borderColor: 'var(--border-strong)',
                            boxShadow: 'var(--shadow-float)'
                          }}
                        >
                          {permissionItems.map((item) => {
                            const selected = currentPermission === item.id
                            return (
                              <button
                                key={item.id}
                                onClick={() => {
                                  setOptions({ ...options, permission: item.id })
                                  setPermOpen(false)
                                }}
                                className="w-full px-2.5 py-2 rounded-[8px] flex items-center justify-between gap-2 text-left hover:bg-[var(--hover)]"
                                style={{ background: selected ? 'var(--selected)' : undefined }}
                              >
                                <div className="min-w-0">
                                  <div
                                    className="font-medium leading-tight"
                                    style={{
                                      color: item.id === 'danger-full-access' ? 'var(--warn)' : 'var(--text-1)'
                                    }}
                                  >
                                    {item.label}
                                  </div>
                                  <div className="text-[11px] leading-snug mt-0.5" style={{ color: 'var(--text-3)' }}>
                                    {item.desc}
                                  </div>
                                </div>
                                {selected && (
                                  <span className="shrink-0 font-semibold" style={{ color: 'var(--accent)' }}>
                                    ✓
                                  </span>
                                )}
                              </button>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}

              {/* Right action group: Markdown menu + Preview + Stop / Queue / Send */}
              <div className="ml-auto flex items-center gap-1.5 shrink-0">
                {/* Markdown format menu */}
                <div className="relative shrink-0">
                  <button
                    onClick={() => {
                      setMdMenuOpen((v) => !v)
                      setModelOpen(false)
                      setEffortOpen(false)
                      setTierOpen(false)
                      setPermOpen(false)
                      setAttachMenuOpen(false)
                    }}
                    title="Markdown 格式（⌘B/⌘I/⌘E/⇧⌘C/⌘K/⇧⌘P）"
                    className="h-6 px-1.5 rounded-[6px] font-mono text-[10.5px] font-semibold whitespace-nowrap shrink-0 hover:bg-[var(--hover)]"
                    style={{ background: 'var(--subtle)', color: 'var(--text-2)' }}
                  >
                    M↓
                  </button>
                  {mdMenuOpen && (
                    <div
                      className="absolute right-0 bottom-8 w-[170px] max-w-[calc(100vw-36px)] rounded-[10px] p-1 border z-50 text-[12px]"
                      style={{
                        background: 'var(--raised)',
                        borderColor: 'var(--border-strong)',
                        boxShadow: 'var(--shadow-float)'
                      }}
                    >
                      {(
                        [
                          ['bold', '加粗', '⌘B'],
                          ['italic', '斜体', '⌘I'],
                          ['code', '行内代码', '⌘E'],
                          ['codeBlock', '代码块', '⇧⌘C'],
                          ['link', '链接', '⌘K'],
                          ['bullet', '无序列表', ''],
                          ['quote', '引用块', ''],
                          ['table', '插入表格', '']
                        ] as Array<[MarkdownFormatOp, string, string]>
                      ).map(([op, label, shortcut]) => (
                        <button
                          key={op}
                          onClick={() => applyFormat(op)}
                          className="w-full px-2.5 py-1.5 rounded-[6px] flex items-center justify-between whitespace-nowrap hover:bg-[var(--hover)]"
                        >
                          <span>{label}</span>
                          {shortcut && <span style={{ color: 'var(--text-3)' }}>{shortcut}</span>}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {(hasText || previewing) && (
                  <button
                    onClick={() => setPreviewing((v) => !v)}
                    className="h-6 px-2 rounded-[6px] inline-flex items-center gap-1 text-[11.5px] font-medium whitespace-nowrap shrink-0 hover:bg-[var(--hover)]"
                    style={{
                      color: previewing ? 'var(--accent)' : 'var(--text-2)',
                      background: previewing ? 'var(--accent-soft)' : undefined
                    }}
                  >
                    {previewing ? <Pencil size={11} className="shrink-0" /> : <Eye size={11} className="shrink-0" />}
                    <span>{previewing ? '编辑' : '预览'}</span>
                  </button>
                )}

                {owner?.running && owner.connected && (
                  <button
                    onClick={() => void interrupt()}
                    disabled={stopping}
                    title="停止当前轮（⌘.）"
                    className="w-7 h-7 shrink-0 rounded-full flex items-center justify-center transition-colors"
                    style={{
                      background: !canSend ? 'var(--accent)' : 'transparent',
                      color: !canSend ? 'var(--accent-fg)' : 'var(--text-1)',
                      border: canSend ? '1px solid var(--border-strong)' : 'none'
                    }}
                  >
                    {stopping ? <AccentSpinner size={11} /> : <Square size={10} fill="currentColor" />}
                  </button>
                )}

                {owner?.running && session.agent === 'DeepSeek Harness' && (
                  <button
                    disabled={!canSend}
                    onClick={() => void sendMessage('send')}
                    title="不打断当前轮，在它结束后发送"
                    className="px-2 h-7 shrink-0 whitespace-nowrap rounded-[7px] text-[12px] hover:bg-[var(--hover)] disabled:opacity-40"
                    style={{ color: 'var(--text-2)' }}
                  >
                    排到下一轮
                  </button>
                )}

                {!(owner?.running && owner.connected && !canSend) && (
                  <button
                    disabled={!canSend}
                    onClick={() => void sendMessage(operation)}
                    title={operation === 'steer' ? '引导当前轮' : '发送（Return）'}
                    className="w-7 h-7 shrink-0 rounded-full flex items-center justify-center transition-all disabled:opacity-35"
                    style={{
                      background: canSend ? 'var(--accent)' : 'var(--subtle)',
                      color: canSend ? 'var(--accent-fg)' : 'var(--text-3)'
                    }}
                  >
                    {sending ? (
                      <AccentSpinner size={11} />
                    ) : operation === 'steer' ? (
                      <CornerDownRight size={13} />
                    ) : (
                      <ArrowUp size={14} />
                    )}
                  </button>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div
            className="h-[42px] px-3.5 rounded-[12px] flex items-center gap-2 text-[12.5px]"
            style={{ background: 'var(--subtle)', color: 'var(--text-2)' }}
          >
            {owner === null && !ownerError && <AccentSpinner size={11} />}
            <span className="truncate flex-1">{ownerError || owner?.detail || '正在检查实时连接…'}</span>
          </div>
        )}

        <StatusBar
          metrics={
            info?.activity
              ? {
                  ...(metrics || {}),
                  activity: {
                    ...info.activity,
                    ...(metrics?.activity || {}),
                    decodeMs: metrics?.activity?.decodeMs ?? info.activity.decodeMs,
                    decodeTokens: metrics?.activity?.decodeTokens ?? info.activity.decodeTokens,
                    ttftMs: metrics?.activity?.ttftMs ?? info.activity.ttftMs,
                    ttftSteps: metrics?.activity?.ttftSteps ?? info.activity.ttftSteps,
                    llmMs: metrics?.activity?.llmMs ?? info.activity.llmMs
                  }
                }
              : metrics
          }
          agent={session.agent}
        />
      </div>

      {/* Pasted draft image full-size lightbox */}
      {zoomedImg && (
        <div
          className="fixed inset-0 z-50 bg-black/75 flex flex-col items-center justify-center p-8"
          onClick={() => setZoomedImg(null)}
        >
          <div className="max-w-[90vw] max-h-[84vh] flex flex-col items-center gap-3" onClick={(e) => e.stopPropagation()}>
            <img
              src={`data:${zoomedImg.mediaType};base64,${zoomedImg.data}`}
              alt={zoomedImg.name}
              className="max-w-full max-h-[76vh] rounded-[10px] object-contain shadow-2xl"
            />
            <div className="flex items-center gap-3 text-[12.5px] text-white/85">
              <span>{zoomedImg.name}</span>
              <button
                onClick={() => {
                  setDraftImages(key, images.filter((x) => x.id !== zoomedImg.id))
                  setZoomedImg(null)
                }}
                className="px-3 py-1 rounded-[6px] bg-red-500/80 hover:bg-red-500 text-white"
              >
                移除
              </button>
              <button
                onClick={() => setZoomedImg(null)}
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
