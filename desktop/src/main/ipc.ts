import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { app, BrowserWindow, clipboard, ipcMain, nativeImage, nativeTheme } from 'electron'
import type {
  AppSettings,
  HtmlFileContentResult,
  LiveDelta,
  PriceSpec,
  Session,
  TeamCreateInput,
  TeamExtendTurnsInput,
  TeamUpdateConfigInput
} from '@shared/types'
import { HostConnectionPool } from './host-pool'
import { HtmlPreviewServer } from './html-preview-server'
import { TeamManager } from './orchestration'
import { RunWatcher } from './run-watcher'
import { SettingsStore } from './settings'
import {
  downloadRemoteFile,
  hasClipboardFiles,
  openExternalURL,
  openInApp,
  openInFinder,
  pickLocalDirectory,
  pickLocalFiles,
  pickLocalImages,
  readClipboardFiles,
  saveMarkdownExport
} from './native-open'

function resolveHdeskPy(): string {
  const candidates = [
    path.join(process.resourcesPath || '', 'Engine', 'hdesk.py'),
    path.resolve(app.getAppPath(), '..', 'Sources', 'HarnessDesk', 'Resources', 'hdesk.py'),
    path.resolve(process.cwd(), '..', 'Sources', 'HarnessDesk', 'Resources', 'hdesk.py'),
    path.resolve(process.cwd(), 'Sources', 'HarnessDesk', 'Resources', 'hdesk.py')
  ]
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c
  }
  throw new Error('找不到 hdesk.py')
}

function runHdesk(args: string[], timeoutMs = 120_000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/python3', [resolveHdeskPy(), ...args], { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error((stderr || err.message || '执行失败').trim().slice(-600)))
        return
      }
      try {
        resolve(JSON.parse(stdout))
      } catch {
        reject(new Error('返回格式无效'))
      }
    })
  })
}

export function registerIpcHandlers(
  getWindow: () => BrowserWindow | null,
  pool: HostConnectionPool,
  watcher: RunWatcher,
  store: SettingsStore,
  teams: TeamManager,
  htmlPreview: HtmlPreviewServer
): void {
  const sendToRenderer = (channel: string, payload: unknown): void => {
    const win = getWindow()
    if (win && !win.isDestroyed()) {
      win.webContents.send(channel, payload)
    }
  }

  pool.on('history', (ev) => sendToRenderer('stream:history', ev))

  // Coalesce high-frequency streaming deltas per session (~65 ms) while forwarding terminal frames immediately
  const DELTA_COALESCE_MS = 65
  const deltaPending = new Map<string, { latest: LiveDelta; timer: NodeJS.Timeout | null; lastSentAt: number }>()
  pool.on('delta', (ev: LiveDelta) => {
    const k = `${ev.host}\u001f${ev.agent}\u001f${ev.id}`
    const entry = deltaPending.get(k)
    if (!ev.active) {
      if (entry?.timer) clearTimeout(entry.timer)
      deltaPending.delete(k)
      sendToRenderer('stream:delta', ev)
      return
    }
    const now = Date.now()
    if (!entry) {
      deltaPending.set(k, { latest: ev, timer: null, lastSentAt: now })
      sendToRenderer('stream:delta', ev)
      return
    }
    entry.latest = ev
    const elapsed = now - entry.lastSentAt
    if (elapsed >= DELTA_COALESCE_MS) {
      if (entry.timer) {
        clearTimeout(entry.timer)
        entry.timer = null
      }
      entry.lastSentAt = now
      sendToRenderer('stream:delta', ev)
      return
    }
    if (!entry.timer) {
      entry.timer = setTimeout(() => {
        const cur = deltaPending.get(k)
        if (!cur) return
        cur.timer = null
        cur.lastSentAt = Date.now()
        sendToRenderer('stream:delta', cur.latest)
      }, DELTA_COALESCE_MS - elapsed)
    }
  })
  watcher.on('change', (keys) => sendToRenderer('stream:running', keys))
  watcher.on('questions', (keys) => sendToRenderer('stream:questions', keys))
  watcher.on('finished', (key) => sendToRenderer('stream:finished', key))
  watcher.on('open', (key) => {
    const win = getWindow()
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore()
      win.focus()
      win.webContents.send('ui:open-session', key)
    }
  })

  // Settings & bootstrap state
  ipcMain.handle('state:bootstrap', () => ({
    settings: store.getSettings(),
    drafts: store.getDrafts(),
    cachedSessions: store.getCachedSessions(),
    running: watcher.getRunningKeys(),
    pendingQuestionKeys: watcher.getPendingQuestionKeys(),
    systemDark: nativeTheme.shouldUseDarkColors
  }))

  ipcMain.handle('notify:test', () => watcher.sendTestNotification())

  ipcMain.handle('settings:update', (_e, patch: Partial<AppSettings>) => {
    const next = store.updateSettings(patch)
    if (patch.appearance) {
      nativeTheme.themeSource = patch.appearance
    }
    if (patch.notifyWebhooks) {
      for (const h of next.hosts) void teams.syncWebhooksToHost(h)
    }
    return next
  })

  // Agent Team (Lead / Worker / Sub-agent) orchestration across local & persistent remote daemons
  const syncTeamsToWatcher = async (hosts?: string[]) => {
    const list = await teams.listAllTeams(hosts || store.getSettings().hosts)
    watcher.setTeamTopology(list)
    return list
  }
  // Seed worker topology immediately at startup so Worker completions never notify before first UI refresh
  void syncTeamsToWatcher().catch(() => {})

  ipcMain.handle('team:list', (_e, hosts?: string[]) => syncTeamsToWatcher(hosts))
  ipcMain.handle('team:create', async (_e, input: TeamCreateInput) => {
    const created = await teams.createTeam(input)
    void syncTeamsToWatcher().catch(() => {})
    return created
  })
  ipcMain.handle(
    'team:addMember',
    async (
      _e,
      p: {
        host: string
        teamId: string
        parentKey: string | null
        member: { alias: string; role?: string; agent: string; project?: string; sessionId?: string; options?: Record<string, string> }
      }
    ) => {
      const updated = await teams.addMember(p.host, p.teamId, p.parentKey, p.member)
      void syncTeamsToWatcher().catch(() => {})
      return updated
    }
  )
  ipcMain.handle(
    'team:updateMember',
    async (_e, p: { host: string; teamId: string; sessionKey: string; role: string }) => {
      const updated = await teams.updateMember(p.host, p.teamId, p.sessionKey, p.role)
      void syncTeamsToWatcher().catch(() => {})
      return updated
    }
  )
  ipcMain.handle('team:updateConfig', (_e, p: TeamUpdateConfigInput) => teams.updateConfig(p))
  ipcMain.handle('team:removeMember', async (_e, p: { host: string; teamId: string; sessionKey: string }) => {
    const updated = await teams.removeMember(p.host, p.teamId, p.sessionKey)
    void syncTeamsToWatcher().catch(() => {})
    return updated
  })
  ipcMain.handle('team:pause', (_e, p: { host: string; teamId: string }) => teams.pauseTeam(p.host, p.teamId))
  ipcMain.handle('team:resume', (_e, p: { host: string; teamId: string }) => teams.resumeTeam(p.host, p.teamId))
  ipcMain.handle('team:extend', (_e, p: TeamExtendTurnsInput) =>
    teams.extendTurns(p.host, p.teamId, {
      delta: p.delta,
      unlimitedTurns: p.unlimitedTurns
    })
  )
  ipcMain.handle('team:extendNodes', (_e, p: { host: string; teamId: string; delta?: number }) =>
    teams.extendNodes(p.host, p.teamId, p.delta ?? 8)
  )
  ipcMain.handle('team:rename', (_e, p: { host: string; teamId: string; title: string }) =>
    teams.renameTeam(p.host, p.teamId, p.title)
  )
  ipcMain.handle('team:delete', (_e, p: { host: string; teamId: string }) => teams.deleteTeam(p.host, p.teamId))

  ipcMain.handle('drafts:set', (_e, key: string, text: string) => {
    store.setDraft(key, text)
    return true
  })

  // Track hosts that recently created/renamed a session so the next host:list forces a fresh disk scan
  const forceNextListHosts = new Set<string>()

  // Host query operations (over persistent host.mjs --daemon)
  ipcMain.handle('host:list', async (_e, hosts?: string[]) => {
    const targetHosts = hosts?.length ? hosts : store.getSettings().hosts
    const forced = new Set<string>()
    for (const h of targetHosts) {
      if (forceNextListHosts.delete(h)) forced.add(h)
    }
    const index = await pool.listAll(targetHosts, forced.size ? forced : undefined)
    if (index.sessions.length) store.setCachedSessions(index.sessions)
    void watcher.probeRecent(index.sessions)
    return index
  })

  ipcMain.handle('host:searchAll', async (_e, hosts: string[], query: string) => {
    return pool.searchAll(hosts?.length ? hosts : store.getSettings().hosts, query)
  })

  ipcMain.handle(
    'host:history',
    async (_e, params: { host: string; agent: string; id: string; before?: number; limit?: number }) => {
      const req: Record<string, unknown> = { op: 'history', agent: params.agent, id: params.id }
      if (typeof params.before === 'number') req.before = params.before
      if (typeof params.limit === 'number') req.limit = params.limit
      const hist = await pool.queryChannel(params.host).call<
        Record<string, unknown> & {
          pendingQuestions?: Array<{ callId: string; questions: Array<{ question: string }> }>
        }
      >(req, 45_000)
      if (params.before == null) {
        const firstQ = hist?.pendingQuestions?.[0]
        if (firstQ?.callId && firstQ.questions?.[0]?.question) {
          const cached = store
            .getCachedSessions()
            .find((s) => s.host === params.host && s.agent === params.agent && s.id === params.id)
          watcher.syncQuestion(
            cached || {
              host: params.host,
              agent: params.agent,
              id: params.id,
              title: params.agent,
              project: '',
              updated: Date.now()
            },
            { callId: firstQ.callId, question: firstQ.questions[0].question }
          )
        }
      }
      return hist
    }
  )

  ipcMain.handle('host:searchInSession', async (_e, params: { host: string; agent: string; id: string; query: string }) => {
    return pool.queryChannel(params.host).call({ op: 'search', agent: params.agent, id: params.id, query: params.query }, 30_000)
  })

  ipcMain.handle('host:image', async (_e, params: { host: string; agent: string; id: string; index: number; part: number; nativeId?: string | null }) => {
    if (params.nativeId) {
      return pool.liveChannel(params.host).call({ op: 'attachment', agent: params.agent, id: params.id, attachmentId: params.nativeId }, 30_000)
    }
    return pool.queryChannel(params.host).call({ op: 'image', agent: params.agent, id: params.id, index: params.index, part: params.part }, 30_000)
  })

  ipcMain.handle(
    'host:changes',
    async (_e, params: { host: string; path: string; scope: string; base?: string; file?: string; context?: number }) => {
      const req: Record<string, unknown> = { op: 'changes', path: params.path, scope: params.scope }
      if (params.base) req.base = params.base
      if (params.file) req.file = params.file
      if (typeof params.context === 'number') req.context = params.context
      return pool.queryChannel(params.host).call(req, 30_000)
    }
  )

  ipcMain.handle('host:readFile', async (_e, params: { host: string; path: string; root?: string }) => {
    const req: Record<string, unknown> = { op: 'readFile', path: params.path }
    if (params.root) req.root = params.root
    return pool.queryChannel(params.host).call(req, 25_000)
  })

  ipcMain.handle('host:createHtmlPreview', async (_e, params: { host: string; path: string; root?: string }) => {
    return htmlPreview.createSession(params)
  })

  ipcMain.handle(
    'host:readHtmlFile',
    async (_e, params: { host: string; path: string; root?: string }): Promise<HtmlFileContentResult> => {
      try {
        const req: Record<string, unknown> = {
          op: 'fileBytes',
          path: params.path,
          maxBytes: 8 * 1024 * 1024
        }
        if (params.root) req.root = params.root
        const res = await pool
          .queryChannel(params.host)
          .call<{ path?: string; size?: number; data?: string }>(req, 30_000)
        if (!res || typeof res.data !== 'string') {
          return { ok: false, error: '无法读取 HTML 文件内容' }
        }
        const html = Buffer.from(res.data, 'base64').toString('utf8')
        return {
          ok: true,
          path: res.path || params.path,
          size: typeof res.size === 'number' ? res.size : Buffer.byteLength(html, 'utf8'),
          html
        }
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        }
      }
    }
  )

  ipcMain.handle('host:downloadFile', async (_e, params: { host: string; path: string; root?: string }) => {
    let targetPath = params.path
    if (!targetPath.startsWith('/') && !targetPath.startsWith('~/') && params.root) {
      try {
        const preview = await pool
          .queryChannel(params.host)
          .call<{ path?: string }>({ op: 'readFile', path: params.path, root: params.root }, 15_000)
        if (preview?.path) targetPath = preview.path
      } catch {}
    }
    return downloadRemoteFile(getWindow(), { host: params.host, path: targetPath })
  })

  ipcMain.handle('host:readLocalFile', (_e, filePath: string) => {
    if (!filePath || !fs.existsSync(filePath)) return null
    const st = fs.statSync(filePath)
    if (st.size > 4 * 1024 * 1024) return null
    return fs.readFileSync(filePath, 'utf8')
  })

  ipcMain.handle('host:folders', async (_e, params: { host: string; path?: string }) => {
    const req: Record<string, unknown> = { op: 'folders' }
    if (params.path) req.path = params.path
    return pool.queryChannel(params.host).call(req, 20_000)
  })

  ipcMain.handle('host:priceRead', async (_e, params: { host: string; provider: string; model: string }) => {
    return pool.queryChannel(params.host).call({ op: 'priceRead', provider: params.provider, model: params.model }, 20_000)
  })

  ipcMain.handle('host:priceSave', async (_e, params: { host: string; provider: string; model: string; price: PriceSpec }) => {
    const res = await pool
      .queryChannel(params.host)
      .call({ op: 'priceSave', provider: params.provider, model: params.model, price: params.price }, 20_000)
    if (params.host === 'local') {
      void pool.syncLocalPricesToRemote(undefined, { forceExport: true }).catch(() => {})
    }
    return res
  })

  ipcMain.handle('host:priceLookup', async (_e, serviceId: string) => {
    return runHdesk(['priceLookup', serviceId], 25_000)
  })

  // Live control operations (over persistent live.py --daemon)
  ipcMain.handle('live:status', async (_e, params: { session: Session; lastReply?: string }) => {
    const { session, lastReply } = params
    const owner = await pool
      .liveChannel(session.host)
      .call<{
        connected: boolean
        running: boolean
        detail?: string
        turn?: string
        pendingQuestions?: Array<{ callId: string; questions: Array<{ question: string }> }>
      }>({ op: 'status', agent: session.agent, id: session.id }, 25_000)
    const firstQ = owner.pendingQuestions?.[0]
    const pq = firstQ?.callId && firstQ.questions?.[0]?.question
      ? { callId: firstQ.callId, question: firstQ.questions[0].question }
      : null
    watcher.observe(session, Boolean(owner.running), lastReply, pq)
    return owner
  })

  ipcMain.handle('live:quotas', async (_e, hosts?: string[]) => {
    const targets: string[] = hosts && hosts.length ? hosts : store.getSettings().hosts
    const byAgent = new Map<string, Record<string, unknown>>()
    await Promise.all(
      targets.map(async (host) => {
        try {
          const res = (await pool.liveChannel(host).call({ op: 'quotas' }, 15_000)) as {
            items?: Array<Record<string, unknown>>
          }
          for (const item of res?.items || []) {
            const ag = String(item.agent || '')
            if (!ag) continue
            const prev = byAgent.get(ag)
            const curWins = Array.isArray(item.windows) ? item.windows.length : 0
            const prevWins = prev && Array.isArray(prev.windows) ? prev.windows.length : 0
            const curTs = Number(item.fetchedAt || 0)
            const prevTs = Number(prev?.fetchedAt || 0)
            if (!prev || curWins > prevWins || (curWins === prevWins && curTs > prevTs)) {
              byAgent.set(ag, { ...item, host })
            }
          }
        } catch {}
      })
    )
    const order = ['Codex', 'Antigravity', 'Claude Code']
    const items = [...byAgent.values()].sort(
      (a, b) =>
        (order.indexOf(String(a.agent)) === -1 ? 99 : order.indexOf(String(a.agent))) -
        (order.indexOf(String(b.agent)) === -1 ? 99 : order.indexOf(String(b.agent)))
    )
    return { fetchedAt: Math.floor(Date.now() / 1000), items }
  })

  ipcMain.handle('live:info', async (_e, params: { host: string; agent: string; id: string }) => {
    if (params.agent === 'Claude Code') {
      return pool.queryChannel(params.host).call({ op: 'quota', agent: params.agent }, 20_000)
    }
    return pool
      .liveChannel(params.host)
      .call({ op: 'info', agent: params.agent, id: params.id, localDesktop: params.host === 'local' }, 30_000)
  })

  ipcMain.handle(
    'live:send',
    async (
      _e,
      params: {
        host: string
        agent: string
        id: string
        op: 'send' | 'steer' | 'queue'
        text: string
        images?: Array<{ name: string; mediaType: string; data: string }>
        files?: Array<{ name: string; mediaType: string; size?: number; data: string }>
        options?: Record<string, string | undefined>
        expectedTurnId?: string | null
      }
    ) => {
      const req: Record<string, unknown> = {
        op: params.op,
        agent: params.agent,
        id: params.id,
        text: params.text,
        images: params.images || []
      }
      if (params.files && params.files.length > 0) req.files = params.files
      if (params.options && Object.values(params.options).some(Boolean)) req.options = params.options
      if (params.expectedTurnId) req.expectedTurnId = params.expectedTurnId
      const res = await pool
        .liveChannel(params.host)
        .call(req, params.files?.length || params.images?.length ? 90_000 : 45_000)
      const cached = store.getCachedSessions().find((s) => s.host === params.host && s.agent === params.agent && s.id === params.id)
      watcher.observe(
        cached || {
          host: params.host,
          agent: params.agent,
          id: params.id,
          title: params.text.slice(0, 80) || params.agent,
          project: '',
          updated: Date.now()
        },
        true
      )
      return res
    }
  )

  ipcMain.handle('live:interrupt', async (_e, params: { host: string; agent: string; id: string; expectedTurnId?: string | null }) => {
    const req: Record<string, unknown> = { op: 'interrupt', agent: params.agent, id: params.id }
    if (params.expectedTurnId) req.expectedTurnId = params.expectedTurnId
    return pool.liveChannel(params.host).call(req, 25_000)
  })

  ipcMain.handle('live:rename', async (_e, params: { host: string; agent: string; id: string; title: string }) => {
    const res = await pool
      .liveChannel(params.host)
      .call({ op: 'rename', agent: params.agent, id: params.id, title: params.title }, 25_000)
    forceNextListHosts.add(params.host)
    return res
  })

  ipcMain.handle(
    'live:create',
    async (
      _e,
      params: {
        host: string
        agent: string
        project: string
        text: string
        images?: Array<{ name: string; mediaType: string; data: string }>
        files?: Array<{ name: string; mediaType: string; size?: number; data: string }>
        options?: Record<string, string>
      }
    ) => {
      const req: Record<string, unknown> = {
        op: 'create',
        agent: params.agent,
        project: params.project,
        text: params.text,
        localDesktop: false
      }
      if (params.images && params.images.length > 0) req.images = params.images
      if (params.files && params.files.length > 0) req.files = params.files
      if (params.options && Object.keys(params.options).length) req.options = params.options
      const res = await pool.liveChannel(params.host).call(req, 200_000)
      forceNextListHosts.add(params.host)
      return res
    }
  )

  ipcMain.handle(
    'live:updateQueue',
    async (_e, params: { host: string; agent: string; id: string; itemId: string; queueAction: 'edit' | 'remove' | 'steer'; text?: string }) => {
      return pool
        .liveChannel(params.host)
        .call(
          {
            op: 'updateQueue',
            agent: params.agent,
            id: params.id,
            itemId: params.itemId,
            queueAction: params.queueAction,
            text: params.text || ''
          },
          25_000
        )
    }
  )

  ipcMain.handle(
    'live:answerQuestion',
    async (
      _e,
      params: {
        host: string
        agent: string
        id: string
        callId: string
        toolName?: string | null
        answers: Array<{ id: string; question: string; selected: string[]; custom?: string }>
        expectedTurnId?: string | null
      }
    ) => {
      const req: Record<string, unknown> = {
        op: 'answerQuestion',
        agent: params.agent,
        id: params.id,
        callId: params.callId,
        toolName: params.toolName || '',
        answers: params.answers
      }
      if (params.expectedTurnId) req.expectedTurnId = params.expectedTurnId
      return pool.liveChannel(params.host).call(req, 35_000)
    }
  )

  // Real-time stream subscriptions
  ipcMain.handle('stream:subscribe', async (_e, params: { host: string; agent: string; id: string; limit?: number; after?: string | null; canStream: boolean }) => {
    watcher.setVisible(`${params.host}\u001f${params.agent}\u001f${params.id}`)
    await pool.queryChannel(params.host).subscribeHistory(params.agent, params.id, params.limit ?? 300, params.after)
    if (params.canStream && (params.agent === 'DeepSeek Harness' || params.agent === 'Codex')) {
      await pool.liveChannel(params.host).subscribeStream(params.agent, params.id)
    }
    return true
  })

  ipcMain.handle('stream:unsubscribe', async (_e, params: { host: string; agent: string; id: string }) => {
    await pool.queryChannel(params.host).unsubscribeHistory(params.agent, params.id)
    await pool.liveChannel(params.host).unsubscribeStream(params.agent, params.id)
    return true
  })

  ipcMain.handle('watcher:setVisible', (_e, key: string | null) => {
    watcher.setVisible(key)
    return true
  })

  // Phone host sync (reuse hdesk.py)
  ipcMain.handle('phone:syncHost', async (_e, host: string) => {
    const repoRoot = path.resolve(app.getAppPath(), '..')
    return runHdesk(['--host', host, 'sync-phone-host', repoRoot], 180_000)
  })

  // Native macOS OS integration
  ipcMain.handle('native:openExternal', (_e, url: string) => openExternalURL(url))
  ipcMain.handle('native:openFinder', (_e, fp: string) => openInFinder(fp))
  ipcMain.handle('native:openApp', (_e, target: string, appKind: 'terminal' | 'vscode' | 'cursor' | 'codex') => openInApp(target, appKind))
  ipcMain.handle('native:pickDirectory', (_e, defaultPath?: string) => pickLocalDirectory(getWindow(), defaultPath))
  ipcMain.handle('native:pickImages', () => pickLocalImages(getWindow()))
  ipcMain.handle('native:pickFiles', () => pickLocalFiles(getWindow()))
  ipcMain.on('native:hasClipboardFiles', (e) => {
    e.returnValue = hasClipboardFiles()
  })
  ipcMain.handle('native:readClipboardFiles', () => readClipboardFiles())
  ipcMain.handle('native:exportMarkdown', (_e, name: string, content: string) => saveMarkdownExport(getWindow(), name, content))
  ipcMain.handle('native:getPairUrl', async () => {
    const dir = path.join(os.homedir(), 'Library', 'Application Support', 'HarnessDeskHost')
    for (const name of ['pwa-pair.url', 'phone.url']) {
      const p = path.join(dir, name)
      try {
        if (fs.existsSync(p)) {
          const url = fs.readFileSync(p, 'utf8').trim()
          if (url) return { url }
        }
      } catch {}
    }
    return { url: null }
  })

  ipcMain.handle('native:copyText', (_e, text: string) => {
    clipboard.writeText(text)
    return true
  })
  ipcMain.handle('native:copyImage', async (_e, src: string) => {
    try {
      if (src.startsWith('data:')) {
        const img = nativeImage.createFromDataURL(src)
        if (!img.isEmpty()) {
          clipboard.writeImage(img)
          return true
        }
      } else if (/^https?:\/\//i.test(src)) {
        const res = await fetch(src)
        const buf = Buffer.from(await res.arrayBuffer())
        const img = nativeImage.createFromBuffer(buf)
        if (!img.isEmpty()) {
          clipboard.writeImage(img)
          return true
        }
      }
    } catch {}
    return false
  })
}
