import fs from 'node:fs'
import path from 'node:path'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { StringDecoder } from 'node:string_decoder'
import { app } from 'electron'
import type { GlobalSearchResult, History, LiveDelta, Session, SessionIndex } from '@shared/types'

type ChannelKind = 'query' | 'live'

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\"'\"'") + "'"
}

function resolveEngineFile(name: string): string {
  const candidates = [
    path.join(process.resourcesPath || '', 'Engine', name),
    path.resolve(app.getAppPath(), '..', 'Sources', 'HarnessDesk', 'Resources', name),
    path.resolve(process.cwd(), '..', 'Sources', 'HarnessDesk', 'Resources', name),
    path.resolve(process.cwd(), 'Sources', 'HarnessDesk', 'Resources', name)
  ]
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c
  }
  throw new Error(`找不到引擎脚本：${name}`)
}

function resolveLocalNode(): string {
  for (const p of ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node']) {
    if (fs.existsSync(p)) return p
  }
  return 'node'
}

function resolveLocalPython(): string {
  for (const p of ['/usr/bin/python3', '/opt/homebrew/bin/python3', '/usr/local/bin/python3']) {
    if (fs.existsSync(p)) return p
  }
  return 'python3'
}

/**
 * Persistent NDJSON multiplexed daemon channel to one host (`host.mjs --daemon` or `live.py --daemon`),
 * locally or via a single keepalive SSH pipe. Exits cleanly on stdin EOF and auto-reconnects on drop.
 */
export class HostChannel extends EventEmitter {
  readonly host: string
  readonly kind: ChannelKind

  private proc: ChildProcessWithoutNullStreams | null = null
  private ready = false
  private startingPromise: Promise<void> | null = null
  private nextId = 1
  private pending = new Map<number, PendingRequest>()
  private buffer = ''
  private stdoutDecoder = new StringDecoder('utf8')
  private stderrDecoder = new StringDecoder('utf8')
  private stderrTail = ''
  private heartbeatTimer: NodeJS.Timeout | null = null
  private heartbeatFailures = 0
  private activeHistorySubs = new Map<string, { agent: string; id: string; limit: number }>()
  private activeDeltaSubs = new Map<string, { agent: string; id: string }>()

  constructor(host: string, kind: ChannelKind) {
    super()
    this.host = host
    this.kind = kind
  }

  async call<T = unknown>(req: Record<string, unknown>, timeoutMs = 45_000): Promise<T> {
    await this.ensureConnected()
    const rid = this.nextId++
    const proc = this.proc
    if (!proc || !proc.stdin.writable) {
      throw new Error('长连接尚未就绪')
    }
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(rid)
        reject(new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒），请检查 ${this.host === 'local' ? '本机' : this.host} 连接`))
      }, timeoutMs)
      this.pending.set(rid, {
        resolve: (v) => resolve(v as T),
        reject,
        timer
      })
      try {
        proc.stdin.write(JSON.stringify({ id: rid, req }) + '\n', (err) => {
          if (!err) return
          const entry = this.pending.get(rid)
          if (entry) {
            clearTimeout(entry.timer)
            this.pending.delete(rid)
            entry.reject(new Error(`连接已中断（${err.message}），正在自动重连`))
          }
          this.teardown('写入连接失败')
        })
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(rid)
        reject(err instanceof Error ? err : new Error(String(err)))
        this.teardown('写入连接失败')
      }
    })
  }

  async subscribeHistory(agent: string, id: string, limit = 300, after?: string | null): Promise<void> {
    const key = `${agent}/${id}`
    this.activeHistorySubs.set(key, { agent, id, limit })
    const req: Record<string, unknown> = { op: 'subscribe', agent, id, limit }
    if (after) req.after = after
    try {
      await this.call(req, 15_000)
    } catch {}
  }

  async unsubscribeHistory(agent: string, id: string): Promise<void> {
    const key = `${agent}/${id}`
    this.activeHistorySubs.delete(key)
    if (this.ready) {
      try {
        await this.call({ op: 'unsubscribe', agent, id }, 5_000)
      } catch {}
    }
  }

  async subscribeStream(agent: string, id: string): Promise<void> {
    const key = `${agent}/${id}`
    this.activeDeltaSubs.set(key, { agent, id })
    try {
      await this.call({ op: 'subscribeStream', agent, id }, 15_000)
    } catch {}
  }

  async unsubscribeStream(agent: string, id: string): Promise<void> {
    const key = `${agent}/${id}`
    this.activeDeltaSubs.delete(key)
    if (this.ready) {
      try {
        await this.call({ op: 'unsubscribeStream', agent, id }, 5_000)
      } catch {}
    }
  }

  isReady(): boolean {
    return this.ready && Boolean(this.proc && !this.proc.killed)
  }

  /** Drop the current pipe while keeping active subscriptions so the next call reconnects cleanly (e.g. after sleep/Wi-Fi switch). */
  reset(): void {
    this.teardown('网络变化或系统唤醒，正在重建连接')
  }

  shutdown(): void {
    this.activeHistorySubs.clear()
    this.activeDeltaSubs.clear()
    this.teardown('应用退出')
  }

  private ensureConnected(): Promise<void> {
    if (this.ready && this.proc && !this.proc.killed) {
      return Promise.resolve()
    }
    if (this.startingPromise) return this.startingPromise
    this.startingPromise = this.launch().finally(() => {
      this.startingPromise = null
    })
    return this.startingPromise
  }

  private launch(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.stderrTail = ''
      this.buffer = ''
      this.stdoutDecoder = new StringDecoder('utf8')
      this.stderrDecoder = new StringDecoder('utf8')
      let proc: ChildProcessWithoutNullStreams
      let bootstrapFrame: Buffer | null = null

      try {
        if (this.host === 'local') {
          if (this.kind === 'query') {
            // Use Electron's own built-in Node 22 runtime (`ELECTRON_RUN_AS_NODE=1`) so local users never need Node preinstalled!
            const useBundledNode = app.isPackaged
            proc = spawn(
              useBundledNode ? process.execPath : resolveLocalNode(),
              ['--no-warnings', resolveEngineFile('host.mjs'), '--daemon'],
              {
                stdio: ['pipe', 'pipe', 'pipe'],
                env: {
                  ...process.env,
                  ONECODE_HEARTBEAT_TIMEOUT_SEC: '180',
                  ...(useBundledNode ? { ELECTRON_RUN_AS_NODE: '1' } : {})
                }
              }
            )
          } else {
            proc = spawn(resolveLocalPython(), ['-u', resolveEngineFile('live.py'), '--daemon'], {
              stdio: ['pipe', 'pipe', 'pipe'],
              env: { ...process.env, ONECODE_HEARTBEAT_TIMEOUT_SEC: '180' }
            })
          }
        } else {
          if (!/^[A-Za-z0-9][A-Za-z0-9_@.-]*$/.test(this.host)) {
            throw new Error('请输入 ~/.ssh/config 中的主机别名')
          }
          const sshArgs = [
            '-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10',
            '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
            '-o', 'TCPKeepAlive=yes',
            '--', this.host
          ]
          if (this.kind === 'query') {
            const src = fs.readFileSync(resolveEngineFile('host.mjs'))
            const loader =
              "const fs=require('node:fs'),os=require('node:os'),p=require('node:path'),u=require('node:url');" +
              'let buf=Buffer.alloc(0);' +
              "process.stdin.on('data',function onData(c){" +
              'buf=Buffer.concat([buf,c]);' +
              'const nl=buf.indexOf(10);if(nl<0)return;' +
              'const len=parseInt(buf.subarray(0,nl).toString(),10);' +
              'if(buf.length<nl+1+len)return;' +
              "process.stdin.removeListener('data',onData);process.stdin.pause();" +
              'const src=buf.subarray(nl+1,nl+1+len),rest=buf.subarray(nl+1+len);' +
              "const f=p.join(os.tmpdir(),'onecode-host-'+process.pid+'.mjs');" +
              "fs.writeFileSync(f,src,{mode:0o600});process.env.ONECODE_DAEMON='1';process.env.ONECODE_HEARTBEAT_TIMEOUT_SEC='180';" +
              'if(rest.length)process.stdin.unshift(rest);' +
              'import(u.pathToFileURL(f).href).finally(()=>{try{fs.unlinkSync(f)}catch{}});' +
              '});'
            proc = spawn('/usr/bin/ssh', [...sshArgs, 'node --no-warnings -e ' + shellQuote(loader)], {
              stdio: ['pipe', 'pipe', 'pipe']
            })
            bootstrapFrame = Buffer.concat([Buffer.from(`${src.length}\n`), src])
          } else {
            const src = fs.readFileSync(resolveEngineFile('live.py'))
            const loader =
              "import os,sys; os.environ['ONECODE_DAEMON']='1'; os.environ['ONECODE_HEARTBEAT_TIMEOUT_SEC']='180'; r=sys.stdin.buffer; " +
              "code=r.read(int(r.readline())); exec(compile(code,'live.py','exec'),{'__name__':'__main__'})"
            const remote = 'p=$(command -v python3.9 || command -v python3) && exec "$p" -u -c ' + shellQuote(loader)
            proc = spawn('/usr/bin/ssh', [...sshArgs, remote], {
              stdio: ['pipe', 'pipe', 'pipe']
            })
            bootstrapFrame = Buffer.concat([Buffer.from(`${src.length}\n`), src])
          }
        }
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)))
        return
      }

      this.proc = proc
      let settled = false
      const handshakeTimer = setTimeout(() => {
        if (settled) return
        settled = true
        const msg = this.stderrTail.trim() || `连接 ${this.host === 'local' ? '本机服务' : this.host} 超时（14 秒）`
        this.teardown(msg)
        reject(new Error(msg))
      }, 14_000)

      proc.stderr.on('data', (chunk: Buffer) => {
        this.stderrTail = (this.stderrTail + this.stderrDecoder.write(chunk)).slice(-900)
      })

      proc.stdout.on('data', (chunk: Buffer) => {
        if (this.proc !== proc) return
        // StringDecoder preserves multi-byte UTF-8 characters (CJK / emoji) split across SSH/pipe chunk boundaries
        this.buffer += this.stdoutDecoder.write(chunk)
        let nl = this.buffer.indexOf('\n')
        while (nl >= 0) {
          const line = this.buffer.slice(0, nl).trim()
          this.buffer = this.buffer.slice(nl + 1)
          if (line) {
            try {
              const msg = JSON.parse(line) as Record<string, unknown>
              if (msg.ready === true) {
                this.ready = true
                this.heartbeatFailures = 0
                if (!settled) {
                  settled = true
                  clearTimeout(handshakeTimer)
                  resolve()
                }
                this.startHeartbeat()
                this.emit('ready')
                this.resubscribeAll()
              } else {
                this.handleMessage(msg)
              }
            } catch {}
          }
          nl = this.buffer.indexOf('\n')
        }
      })

      const onClose = (): void => {
        if (this.proc !== proc) return
        const tail = this.stderrTail.trim()
        const reason = tail || `与 ${this.host === 'local' ? '本机服务' : this.host} 的长连接已断开`
        if (!settled) {
          settled = true
          clearTimeout(handshakeTimer)
          reject(new Error(reason))
        }
        this.teardown(reason)
      }

      proc.on('exit', onClose)
      proc.on('error', (err) => {
        this.stderrTail += err.message
        onClose()
      })
      // Critical: handle async EPIPE / broken-pipe errors on stdio streams when Wi-Fi drops or Mac wakes from sleep
      proc.stdin.on('error', (err) => {
        this.stderrTail += err.message
        onClose()
      })
      proc.stdout.on('error', () => {})
      proc.stderr.on('error', () => {})

      if (bootstrapFrame) {
        try {
          proc.stdin.write(bootstrapFrame, (err) => {
            if (err) {
              this.stderrTail += err.message
              onClose()
            }
          })
        } catch (err) {
          this.stderrTail += err instanceof Error ? err.message : String(err)
          onClose()
        }
      }
    })
  }

  private startHeartbeat(): void {
    this.stopHeartbeat()
    this.heartbeatTimer = setInterval(() => {
      if (!this.isReady()) return
      void this.call({ op: 'ping' }, 10_000)
        .then(() => {
          this.heartbeatFailures = 0
        })
        .catch(() => {
          this.heartbeatFailures += 1
          if (this.heartbeatFailures >= 2 && this.isReady()) {
            this.teardown('心跳超时，正在重建连接')
          }
        })
    }, 30_000)
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    this.heartbeatFailures = 0
  }

  private resubscribeAll(): void {
    for (const sub of this.activeHistorySubs.values()) {
      void this.call({ op: 'subscribe', agent: sub.agent, id: sub.id, limit: sub.limit }, 15_000).catch(() => {})
    }
    for (const sub of this.activeDeltaSubs.values()) {
      void this.call({ op: 'subscribeStream', agent: sub.agent, id: sub.id }, 15_000).catch(() => {})
    }
  }

  private handleMessage(msg: Record<string, unknown>): void {
    if (msg.event === 'history' && typeof msg.agent === 'string' && typeof msg.id === 'string' && msg.data) {
      this.emit('history', {
        host: this.host,
        agent: msg.agent,
        id: msg.id,
        data: msg.data as History
      })
      return
    }
    if (msg.event === 'delta' && typeof msg.agent === 'string' && typeof msg.id === 'string') {
      const delta: LiveDelta = {
        host: this.host,
        agent: msg.agent,
        id: msg.id,
        text: typeof msg.text === 'string' ? msg.text : '',
        reasoning: typeof msg.reasoning === 'string' ? msg.reasoning : '',
        active: Boolean(msg.active)
      }
      this.emit('delta', delta)
      return
    }
    if (typeof msg.id === 'number') {
      const entry = this.pending.get(msg.id)
      if (!entry) return
      clearTimeout(entry.timer)
      this.pending.delete(msg.id)
      if (msg.ok === true) {
        entry.resolve(msg.value)
      } else {
        const errText = typeof msg.error === 'string' && msg.error.trim() ? msg.error.trim() : '主机请求失败'
        entry.reject(new Error(errText))
      }
    }
  }

  private teardown(reason: string): void {
    this.stopHeartbeat()
    this.ready = false
    const proc = this.proc
    this.proc = null
    if (proc) {
      try {
        proc.stdin.end()
      } catch {}
      setTimeout(() => {
        if (!proc.killed) {
          try {
            proc.kill('SIGTERM')
          } catch {}
        }
      }, 250)
    }
    const err = new Error(reason)
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(err)
    }
    this.pending.clear()
  }
}

export class HostConnectionPool extends EventEmitter {
  private queryChannels = new Map<string, HostChannel>()
  private liveChannels = new Map<string, HostChannel>()
  private disposed = false
  private lastExportCheckAt = 0
  private cachedLocalExport: { version: string; rates: Record<string, Record<string, unknown>> } | null = null
  private syncedVersionByHost = new Map<string, string>()
  private syncingHosts = new Set<string>()

  queryChannel(host: string): HostChannel {
    let ch = this.queryChannels.get(host)
    if (!ch) {
      ch = new HostChannel(host, 'query')
      ch.on('history', (ev) => this.emit('history', ev))
      if (host === 'local') {
        ch.on('ready', () => {
          if (this.disposed) return
          void this.syncLocalPricesToRemote().catch(() => {})
        })
      } else {
        ch.on('ready', () => {
          if (this.disposed) return
          this.syncedVersionByHost.delete(host)
          void this.syncLocalPricesToRemote(host).catch(() => {})
        })
      }
      this.queryChannels.set(host, ch)
    }
    return ch
  }

  async syncLocalPricesToRemote(targetHost?: string, opts?: { forceExport?: boolean }): Promise<void> {
    if (this.disposed) return
    if (targetHost !== undefined) {
      if (targetHost === 'local') return
      if (!this.queryChannels.get(targetHost)?.isReady()) return
    }
    const now = Date.now()
    if (opts?.forceExport || !this.cachedLocalExport || now - this.lastExportCheckAt >= 15_000) {
      const localCh = this.queryChannels.get('local')
      if (!localCh?.isReady()) {
        if (!this.cachedLocalExport) return
      } else {
        this.lastExportCheckAt = now
        try {
          const exported = await localCh.call<{
            version: string
            rates: Record<string, Record<string, unknown>>
          }>({ op: 'priceExport' }, 10_000)
          if (this.disposed) return
          if (exported && typeof exported.version === 'string' && exported.rates && typeof exported.rates === 'object') {
            this.cachedLocalExport = exported
          }
        } catch {
          return
        }
      }
    }
    if (this.disposed) return
    const payload = this.cachedLocalExport
    if (!payload || !payload.version) return

    const targets = targetHost
      ? targetHost !== 'local' && this.queryChannels.get(targetHost)?.isReady()
        ? [targetHost]
        : []
      : [...this.queryChannels.entries()]
          .filter(([h, ch]) => h !== 'local' && ch.isReady())
          .map(([h]) => h)

    await Promise.all(
      targets.map(async (host) => {
        if (this.disposed) return
        const ch = this.queryChannels.get(host)
        if (!ch?.isReady()) return
        if (this.syncedVersionByHost.get(host) === payload.version) return
        if (this.syncingHosts.has(host)) return
        this.syncingHosts.add(host)
        let needFollowUp = false
        try {
          if (this.disposed || !ch.isReady()) return
          await ch.call({ op: 'priceSyncFallback', rates: payload.rates }, 15_000)
          this.syncedVersionByHost.set(host, payload.version)
          if (this.cachedLocalExport && this.cachedLocalExport.version !== payload.version) {
            needFollowUp = true
          }
        } catch {
          // Best-effort: older remote host or transient disconnect must never block normal operations
        } finally {
          this.syncingHosts.delete(host)
        }
        if (needFollowUp && !this.disposed && this.queryChannels.get(host)?.isReady()) {
          void this.syncLocalPricesToRemote(host).catch(() => {})
        }
      })
    )
  }

  liveChannel(host: string): HostChannel {
    let ch = this.liveChannels.get(host)
    if (!ch) {
      ch = new HostChannel(host, 'live')
      ch.on('delta', (ev) => this.emit('delta', ev))
      this.liveChannels.set(host, ch)
    }
    return ch
  }

  async listAll(hosts: string[], forceHosts?: ReadonlySet<string>): Promise<SessionIndex> {
    const unique = [...new Set(hosts.length ? hosts : ['local'])]
    const results = await Promise.all(
      unique.map(async (host) => {
        try {
          const req: Record<string, unknown> = { op: 'list' }
          if (forceHosts?.has(host)) req.force = true
          const reply = await this.queryChannel(host).call<{ sessions: Session[]; warnings: string[] }>(
            req,
            30_000
          )
          return {
            host,
            ok: true,
            sessions: (reply.sessions || []).map((s) => ({ ...s, host })),
            warnings: (reply.warnings || []).map((w) => `${host} · ${w}`)
          }
        } catch (err) {
          return {
            host,
            ok: false,
            sessions: [] as Session[],
            warnings: [`${host} · ${err instanceof Error ? err.message : String(err)}`]
          }
        }
      })
    )
    const sessions: Session[] = []
    const warnings: string[] = []
    const online: string[] = []
    for (const r of results) {
      sessions.push(...r.sessions)
      warnings.push(...r.warnings)
      if (r.ok) online.push(r.host)
    }
    sessions.sort((a, b) => (b.updated || 0) - (a.updated || 0))
    if (online.some((h) => h !== 'local')) {
      void this.syncLocalPricesToRemote().catch(() => {})
    }
    return { sessions, warnings, online }
  }

  async searchAll(hosts: string[], query: string): Promise<GlobalSearchResult> {
    const unique = [...new Set(hosts.length ? hosts : ['local'])]
    const results = await Promise.all(
      unique.map(async (host) => {
        try {
          const res = await this.queryChannel(host).call<GlobalSearchResult>(
            { op: 'searchAll', query },
            25_000
          )
          return {
            hits: (res.hits || []).map((h) => ({ ...h, host })),
            scanned: res.scanned || 0
          }
        } catch {
          return { hits: [], scanned: 0 }
        }
      })
    )
    const hits = results.flatMap((r) => r.hits).sort((a, b) => (b.updated || 0) - (a.updated || 0))
    const scanned = results.reduce((acc, r) => acc + r.scanned, 0)
    return { hits: hits.slice(0, 60), scanned }
  }

  async batchStatus(
    host: string,
    sessions: Array<{ agent: string; id: string }>
  ): Promise<Record<string, { running: boolean; pendingQuestion?: { callId: string; question: string } }>> {
    if (!sessions.length) return {}
    try {
      const res = await this.liveChannel(host).call<{
        statuses: Array<{
          agent: string
          id: string
          running: boolean
          pendingQuestion?: { callId: string; question: string }
        }>
      }>({ op: 'batchStatus', sessions }, 15_000)
      const out: Record<string, { running: boolean; pendingQuestion?: { callId: string; question: string } }> = {}
      for (const row of res.statuses || []) {
        out[`${host}\u001f${row.agent}\u001f${row.id}`] = {
          running: Boolean(row.running),
          pendingQuestion: row.pendingQuestion
        }
      }
      return out
    } catch {
      return {}
    }
  }

  resetRemoteChannels(): void {
    this.syncedVersionByHost.clear()
    for (const [host, ch] of this.queryChannels.entries()) {
      if (host !== 'local') ch.reset()
    }
    for (const [host, ch] of this.liveChannels.entries()) {
      if (host !== 'local') ch.reset()
    }
  }

  shutdownAll(): void {
    this.disposed = true
    this.syncedVersionByHost.clear()
    this.syncingHosts.clear()
    for (const ch of this.queryChannels.values()) ch.shutdown()
    for (const ch of this.liveChannels.values()) ch.shutdown()
    this.queryChannels.clear()
    this.liveChannels.clear()
  }
}
