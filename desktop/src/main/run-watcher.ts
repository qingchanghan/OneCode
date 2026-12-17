import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { EventEmitter } from 'node:events'
import { app, Notification } from 'electron'
import { canControlSession, machineLabel, sessionKey, type AgentTeam, type History, type Session } from '@shared/types'
import { shortTitle } from '@shared/format'
import type { HostConnectionPool } from './host-pool'
import { dispatchWebhooks } from './notify-webhook'
import type { SettingsStore } from './settings'

interface NativeMacNotifier {
  init: (onClick: (sessionKey: string) => void) => boolean
  send: (title: string, subtitle: string, body: string, silent: boolean, sessionKey: string) => boolean
}

function loadNativeMacNotifier(): NativeMacNotifier | null {
  if (process.platform !== 'darwin' || !app.isPackaged) return null
  try {
    const modPath = path.join(process.resourcesPath || '', 'Engine', 'onecode_notify.node')
    if (!fs.existsSync(modPath)) return null
    const req = createRequire(import.meta.url)
    return req(modPath) as NativeMacNotifier
  } catch {
    return null
  }
}

function cleanSummary(raw?: string | null, maxLen = 140): string {
  if (!raw) return ''
  return raw
    .replace(/```[\s\S]*?```/g, '[代码]')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '[图片]')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[#>*_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen)
}

function buildDeepLink(session: Session): string {
  const qs = new URLSearchParams({ host: session.host, agent: session.agent, id: session.id })
  return `onecode://open?${qs.toString()}`
}

export class RunWatcher extends EventEmitter {
  private running = new Set<string>()
  private tracked = new Map<string, Session>()
  private pendingQuestions = new Map<string, { callId: string; question: string }>()
  private notifiedQuestionIds = new Set<string>()
  private workerKeys = new Set<string>()
  private workerIdFallback = new Set<string>()
  private silentQuestionWorkerKeys = new Set<string>()
  private silentQuestionWorkerIds = new Set<string>()
  private visibleKey: string | null = null
  private timer: NodeJS.Timeout | null = null
  private seededInitialQuestions = false
  private nativeNotifier: NativeMacNotifier | null = null

  constructor(
    private pool: HostConnectionPool,
    private settings: SettingsStore,
    private isWindowFocused: () => boolean = () => false
  ) {
    super()
    this.nativeNotifier = loadNativeMacNotifier()
    if (this.nativeNotifier) {
      this.nativeNotifier.init((key) => {
        if (key) this.emit('open', key)
      })
    }
  }

  private showDesktopNotification(opts: {
    title: string
    subtitle: string
    body: string
    silent: boolean
    sessionKey?: string
    critical?: boolean
  }): boolean {
    if (this.nativeNotifier) {
      try {
        return this.nativeNotifier.send(
          opts.title,
          opts.subtitle,
          opts.body,
          opts.silent,
          opts.sessionKey || ''
        )
      } catch {}
    }
    if (Notification.isSupported()) {
      const n = new Notification({
        title: opts.title,
        subtitle: opts.subtitle,
        body: opts.body,
        silent: opts.silent,
        urgency: opts.critical ? 'critical' : 'normal'
      })
      if (opts.sessionKey) n.on('click', () => this.emit('open', opts.sessionKey))
      n.show()
      return true
    }
    return false
  }

  getRunningKeys(): string[] {
    return [...this.running]
  }

  getPendingQuestionKeys(): string[] {
    return [...this.pendingQuestions.keys()]
  }

  setTeamTopology(teams: AgentTeam[]): void {
    const workers = new Set<string>()
    const workerIds = new Set<string>()
    const silentQ = new Set<string>()
    const silentQIds = new Set<string>()
    for (const t of teams) {
      const parentFirst = (t.questionPolicy || 'parent_first') === 'parent_first'
      for (const n of t.nodes || []) {
        // Only suppress notifications for Workers & Sub-agents (depth >= 1); Lead (depth === 0) always notifies!
        if ((n.depth ?? 0) >= 1) {
          const idPair = `${n.agent}\u001f${n.sessionId}`
          if (n.sessionKey) workers.add(n.sessionKey)
          workers.add(`${t.host}\u001f${idPair}`)
          workerIds.add(idPair)
          if (parentFirst) {
            if (n.sessionKey) silentQ.add(n.sessionKey)
            silentQ.add(`${t.host}\u001f${idPair}`)
            silentQIds.add(idPair)
          }
        }
      }
    }
    this.workerKeys = workers
    this.workerIdFallback = workerIds
    this.silentQuestionWorkerKeys = silentQ
    this.silentQuestionWorkerIds = silentQIds
  }

  private isTeamWorker(session: Session): boolean {
    return this.workerKeys.has(sessionKey(session)) || this.workerIdFallback.has(`${session.agent}\u001f${session.id}`)
  }

  private isSilentWorkerQuestion(session: Session): boolean {
    return (
      this.silentQuestionWorkerKeys.has(sessionKey(session)) ||
      this.silentQuestionWorkerIds.has(`${session.agent}\u001f${session.id}`)
    )
  }

  setVisible(key: string | null): void {
    this.visibleKey = key
  }

  private isActivelyViewing(key: string): boolean {
    return this.visibleKey === key && this.isWindowFocused()
  }

  syncQuestion(session: Session, pendingQuestion: { callId: string; question: string } | null): void {
    const key = sessionKey(session)
    this.tracked.set(key, session)
    if (pendingQuestion) {
      this.observeQuestion(session, pendingQuestion)
    } else if (this.pendingQuestions.delete(key)) {
      this.emitQuestions()
    }
  }

  observe(
    session: Session,
    isRunning: boolean,
    lastReply?: string,
    pendingQuestion?: { callId: string; question: string } | null
  ): void {
    const key = sessionKey(session)
    this.tracked.set(key, session)
    if (pendingQuestion) {
      this.observeQuestion(session, pendingQuestion)
    } else if (this.pendingQuestions.delete(key)) {
      this.emitQuestions()
    }

    if (isRunning) {
      const added = !this.running.has(key)
      this.running.add(key)
      this.ensureLoop()
      if (added) this.emitChange()
    } else if (this.running.delete(key)) {
      this.emitChange()
      void this.notifyFinished(session, lastReply)
    }
  }

  private observeQuestion(session: Session, q: { callId: string; question: string }): void {
    const key = sessionKey(session)
    const prev = this.pendingQuestions.get(key)
    const changed = !prev || prev.callId !== q.callId
    this.pendingQuestions.set(key, q)
    if (changed) this.emitQuestions()

    const dedupeId = `${key}:${q.callId}`
    if (this.notifiedQuestionIds.has(dedupeId)) return
    this.notifiedQuestionIds.add(dedupeId)
    // On first launch scan, seed existing historical unanswered questions without spamming old alerts
    if (!this.seededInitialQuestions) return
    void this.notifyQuestion(session, q.question)
  }

  async probeRecent(sessions: Session[]): Promise<void> {
    const cutoff = Date.now() - 30 * 60 * 1000
    const recent = sessions.filter((s) => canControlSession(s) && s.updated >= cutoff)
    if (!recent.length) {
      this.seededInitialQuestions = true
      return
    }
    const byHost = new Map<string, Session[]>()
    for (const s of recent) {
      const list = byHost.get(s.host) || []
      if (list.length < 14) {
        list.push(s)
        byHost.set(s.host, list)
      }
    }
    let changed = false
    const finishedList: Session[] = []
    await Promise.all(
      [...byHost.entries()].map(async ([host, list]) => {
        const map = await this.pool.batchStatus(
          host,
          list.map((s) => ({ agent: s.agent, id: s.id }))
        )
        for (const s of list) {
          const key = sessionKey(s)
          const row = map[key]
          if (!row) continue
          this.tracked.set(key, s)
          if (row.pendingQuestion) {
            this.observeQuestion(s, row.pendingQuestion)
          } else if (this.pendingQuestions.delete(key)) {
            this.emitQuestions()
          }
          if (row.running) {
            if (!this.running.has(key)) changed = true
            this.running.add(key)
            this.ensureLoop()
          } else if (this.running.delete(key)) {
            changed = true
            finishedList.push(s)
          }
        }
      })
    )
    this.seededInitialQuestions = true
    if (changed) this.emitChange()
    for (const s of finishedList) {
      void this.notifyFinished(s)
    }
  }

  private ensureLoop(): void {
    if (this.timer) return
    this.timer = setInterval(() => void this.tick(), 5_000)
  }

  private async tick(): Promise<void> {
    if (!this.running.size) {
      if (this.timer) {
        clearInterval(this.timer)
        this.timer = null
      }
      return
    }
    // Check ALL running sessions (including the open session when window is unfocused/minimized!)
    const activeSessions = [...this.running]
      .map((k) => this.tracked.get(k))
      .filter((s): s is Session => Boolean(s))
    if (!activeSessions.length) return

    const byHost = new Map<string, Session[]>()
    for (const s of activeSessions) {
      const arr = byHost.get(s.host) || []
      arr.push(s)
      byHost.set(s.host, arr)
    }
    let changed = false
    for (const [host, list] of byHost.entries()) {
      const map = await this.pool.batchStatus(
        host,
        list.map((s) => ({ agent: s.agent, id: s.id }))
      )
      for (const s of list) {
        const key = sessionKey(s)
        const row = map[key]
        if (!row) continue
        if (row.pendingQuestion) {
          this.observeQuestion(s, row.pendingQuestion)
        } else if (this.pendingQuestions.delete(key)) {
          this.emitQuestions()
        }
        if (!row.running && this.running.delete(key)) {
          changed = true
          void this.notifyFinished(s)
        }
      }
    }
    if (changed) this.emitChange()
  }

  private async fetchLatestReplySummary(session: Session): Promise<string> {
    try {
      const h = await this.pool.queryChannel(session.host).call<History>(
        { op: 'history', agent: session.agent, id: session.id, limit: 16 },
        8_000
      )
      const last = (h.items || [])
        .slice()
        .reverse()
        .find((e) => e.kind === 'assistant' && !e.activityType && e.text?.trim())
      return cleanSummary(last?.text)
    } catch {
      return ''
    }
  }

  private updateDockBadge(): void {
    if (process.platform !== 'darwin' || !app.dock) return
    const show = this.settings.getSettings().dockBadge
    const count = this.pendingQuestions.size > 0 ? this.pendingQuestions.size : this.running.size
    app.dock.setBadge(show && count > 0 ? String(count) : '')
  }

  private emitChange(): void {
    this.updateDockBadge()
    this.emit('change', this.getRunningKeys())
  }

  private emitQuestions(): void {
    this.updateDockBadge()
    this.emit('questions', this.getPendingQuestionKeys())
  }

  private async notifyFinished(session: Session, reply?: string): Promise<void> {
    // Suppress notifications for Agent Team Workers / Sub-agents; only Lead (depth 0) & standalone sessions notify.
    if (this.isTeamWorker(session)) return
    const key = sessionKey(session)
    if (!this.isActivelyViewing(key)) {
      this.emit('finished', key)
    }
    const cfg = this.settings.getSettings()
    if (!cfg.notifyReplies) return
    if (this.isActivelyViewing(key)) return

    const showPreview = cfg.notifyPreview !== false
    let summary = showPreview ? cleanSummary(reply) : ''
    if (showPreview && !summary) {
      summary = await this.fetchLatestReplySummary(session)
    }
    const title = shortTitle(session)
    const subtitle = `${session.agent} · ${machineLabel(session.host)} 回复完成`
    const body = showPreview ? summary || '新回复已就绪，点击查看' : '收到一条新回复，点击查看'

    this.showDesktopNotification({
      title,
      subtitle,
      body,
      silent: cfg.notifySound === false,
      sessionKey: key
    })

    if (cfg.notifyWebhooks?.length) {
      void dispatchWebhooks(cfg.notifyWebhooks, {
        event: 'reply_finished',
        title,
        subtitle,
        body,
        host: session.host,
        agent: session.agent,
        sessionId: session.id,
        deepLink: buildDeepLink(session)
      })
    }
  }

  private async notifyQuestion(session: Session, question: string): Promise<void> {
    // Under parent_first policy, Lead handles Worker questions automatically — avoid waking the human for Worker sub-questions.
    if (this.isSilentWorkerQuestion(session)) return
    const key = sessionKey(session)
    const cfg = this.settings.getSettings()
    if (cfg.notifyQuestions === false) return
    const viewingNow = this.isActivelyViewing(key)

    const showPreview = cfg.notifyPreview !== false
    const title = `❓ ${shortTitle(session)}`
    const subtitle = `${session.agent} · ${machineLabel(session.host)} 等待你的回答`
    const body = showPreview ? cleanSummary(question) || 'Agent 正在等待你的确认' : '收到一条新的 Agent 提问，点击回答'

    // Show Mac banner + sound whenever user isn't staring at this exact session
    if (!viewingNow) {
      this.showDesktopNotification({
        title,
        subtitle,
        body,
        silent: cfg.notifySound === false,
        sessionKey: key,
        critical: true
      })
    }

    // Always push question alerts to configured remote Webhooks (Bark / WeChat) so stepping away from Mac still notifies iPhone!
    if (cfg.notifyWebhooks?.length) {
      void dispatchWebhooks(cfg.notifyWebhooks, {
        event: 'question_asked',
        title,
        subtitle,
        body,
        host: session.host,
        agent: session.agent,
        sessionId: session.id,
        deepLink: buildDeepLink(session)
      })
    }
  }

  async sendTestNotification(): Promise<{
    localShown: boolean
    webhooks: Array<{ url: string; provider: string; ok: boolean; error?: string }>
  }> {
    const cfg = this.settings.getSettings()
    const localShown = this.showDesktopNotification({
      title: 'OneCode 通知测试',
      subtitle: '新回复与 Agent 提问提醒已就绪',
      body: '当你切换窗口、后台运行或收到 Agent 提问时，将第一时间在这里提醒你。',
      silent: cfg.notifySound === false
    })
    const webhooks = await dispatchWebhooks(cfg.notifyWebhooks || [], {
      event: 'test',
      title: 'OneCode 推送测试成功',
      subtitle: '已连通新回复与提问实时推送',
      body: '后续在收到新回复或 Agent 提问时，将自动把标题与摘要推送到此通道。',
      host: 'local',
      agent: 'OneCode',
      sessionId: 'test',
      deepLink: 'onecode://open'
    })
    return { localShown, webhooks }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }
}
