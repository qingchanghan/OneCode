import { EventEmitter } from 'node:events'
import { app, Notification } from 'electron'
import { canControlSession, machineLabel, sessionKey, type Session } from '@shared/types'
import { shortTitle } from '@shared/format'
import type { HostConnectionPool } from './host-pool'
import type { SettingsStore } from './settings'

export class RunWatcher extends EventEmitter {
  private running = new Set<string>()
  private tracked = new Map<string, Session>()
  private visibleKey: string | null = null
  private timer: NodeJS.Timeout | null = null

  constructor(
    private pool: HostConnectionPool,
    private settings: SettingsStore
  ) {
    super()
  }

  getRunningKeys(): string[] {
    return [...this.running]
  }

  setVisible(key: string | null): void {
    this.visibleKey = key
  }

  observe(session: Session, isRunning: boolean, lastReply?: string): void {
    const key = sessionKey(session)
    if (isRunning) {
      const added = !this.running.has(key)
      this.running.add(key)
      this.tracked.set(key, session)
      this.ensureLoop()
      if (added) this.emitChange()
    } else if (this.running.delete(key)) {
      this.tracked.delete(key)
      this.emitChange()
      this.notifyFinished(session, lastReply)
    }
  }

  async probeRecent(sessions: Session[]): Promise<void> {
    const cutoff = Date.now() - 25 * 60 * 1000
    const recent = sessions.filter((s) => canControlSession(s) && s.updated >= cutoff)
    if (!recent.length) return
    const byHost = new Map<string, Session[]>()
    for (const s of recent) {
      const list = byHost.get(s.host) || []
      if (list.length < 12) {
        list.push(s)
        byHost.set(s.host, list)
      }
    }
    let changed = false
    await Promise.all(
      [...byHost.entries()].map(async ([host, list]) => {
        const map = await this.pool.batchStatus(
          host,
          list.map((s) => ({ agent: s.agent, id: s.id }))
        )
        for (const s of list) {
          const key = sessionKey(s)
          const isRunning = map[key] === true
          if (isRunning) {
            if (!this.running.has(key)) changed = true
            this.running.add(key)
            this.tracked.set(key, s)
            this.ensureLoop()
          } else if (this.running.delete(key)) {
            this.tracked.delete(key)
            changed = true
          }
        }
      })
    )
    if (changed) this.emitChange()
  }

  private ensureLoop(): void {
    if (this.timer) return
    this.timer = setInterval(() => void this.tick(), 6_000)
  }

  private async tick(): Promise<void> {
    if (!this.running.size) {
      if (this.timer) {
        clearInterval(this.timer)
        this.timer = null
      }
      return
    }
    const background = [...this.tracked.values()].filter((s) => sessionKey(s) !== this.visibleKey)
    if (!background.length) return
    const byHost = new Map<string, Session[]>()
    for (const s of background) {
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
        if (map[key] === false && this.running.delete(key)) {
          this.tracked.delete(key)
          changed = true
          this.notifyFinished(s)
        }
      }
    }
    if (changed) this.emitChange()
  }

  private emitChange(): void {
    const keys = this.getRunningKeys()
    if (process.platform === 'darwin' && app.dock) {
      const show = this.settings.getSettings().dockBadge
      app.dock.setBadge(show && keys.length > 0 ? String(keys.length) : '')
    }
    this.emit('change', keys)
  }

  private notifyFinished(session: Session, reply?: string): void {
    const key = sessionKey(session)
    if (this.visibleKey !== key) {
      this.emit('finished', key)
    }
    if (!this.settings.getSettings().notifyReplies) return
    if (this.visibleKey === key) return
    if (!Notification.isSupported()) return
    const n = new Notification({
      title: shortTitle(session),
      subtitle: `${session.agent} · ${machineLabel(session.host)} 已完成`,
      body: reply ? reply.replace(/[#*`>_]/g, '').slice(0, 160) : '回复已就绪，点击查看'
    })
    n.on('click', () => this.emit('open', sessionKey(session)))
    n.show()
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }
}
