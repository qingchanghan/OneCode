import type { AppSettings, DraftImage, History, Session } from '@shared/types'

/**
 * Full E2EE AES-256-GCM Web/PWA transport for OneCode.
 * Activated automatically when running in Safari / iOS Home-Screen PWA (no Electron preload & no WKWebView bridge).
 * Speaks the exact same encrypted /hosts + /rpc protocol as `mobile/host.py` and `ios/HarnessDeskPhone/WebShell.swift`.
 */

const PAIR_STORAGE = 'onecode.pwa.pair.v1'
const LEGACY_PAIR_STORAGE = 'harnessdesk.pair.v1'
const SETTINGS_STORAGE = 'onecode.pwa.settings.v1'
const DRAFTS_STORAGE = 'onecode.pwa.drafts.v1'
const SESSIONS_STORAGE = 'onecode.pwa.sessions.v1'

const PWA_DEFAULT_SETTINGS: AppSettings = {
  hosts: [],
  appearance: 'system',
  readingSize: 15,
  wideReading: false,
  notifyReplies: true,
  notifyQuestions: true,
  notifyPreview: true,
  notifySound: true,
  notifyWebhooks: [],
  dockBadge: false,
  pins: [],
  hidden: [],
  unread: [],
  archived: [],
  unarchived: [],
  sidebarMode: 'recent',
  browseOrder: 'host,project,agent',
  newDraft: {
    host: '',
    agent: 'Codex',
    project: '',
    message: ''
  }
}

interface PairConfig {
  relay: string
  token: string
  key: string
  cryptoKey: CryptoKey
}

interface RelayMachine {
  id: string
  name: string
  online: boolean
}

const utf8 = new TextEncoder()
const dec = new TextDecoder()

function fromB64Url(value: string): Uint8Array<ArrayBuffer> {
  const norm = value.replace(/-/g, '+').replace(/_/g, '/')
  const bin = atob(norm)
  const buf = new ArrayBuffer(bin.length)
  const out = new Uint8Array(buf)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function toB64Url(value: Uint8Array): string {
  const chunks: string[] = []
  for (let i = 0; i < value.length; i += 32768) {
    chunks.push(String.fromCharCode(...value.subarray(i, i + 32768)))
  }
  return btoa(chunks.join('')).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

const canInflate =
  typeof DecompressionStream === 'function' &&
  (() => {
    try {
      new DecompressionStream('deflate-raw')
      return true
    } catch {
      return false
    }
  })()

async function inflateRaw(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

function parsePairFragment(rawInput: string): { relay: string; token: string; key: string } | null {
  const trimmed = rawInput.trim()
  if (!trimmed) return null
  let frag = trimmed
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
      const u = new URL(trimmed)
      if (u.hash && u.hash.length > 1) {
        frag = u.hash.slice(1)
      } else if (u.search && u.search.length > 1) {
        frag = u.search.slice(1)
      }
      const p = new URLSearchParams(frag)
      const token = (p.get('token') || p.get('t') || '').trim()
      const key = (p.get('key') || p.get('k') || '').trim()
      const relay = (p.get('relay') || p.get('r') || (u.protocol.startsWith('http') ? u.origin : location.origin)).trim()
      if (token && key) return { relay, token, key }
      return null
    }
  } catch {}
  if (frag.startsWith('#') || frag.startsWith('?')) frag = frag.slice(1)
  const p = new URLSearchParams(frag)
  const token = (p.get('token') || p.get('t') || '').trim()
  const key = (p.get('key') || p.get('k') || '').trim()
  const relay = (p.get('relay') || p.get('r') || location.origin).trim()
  if (token && key) return { relay, token, key }
  return null
}

async function importPair(parsed: { relay: string; token: string; key: string }): Promise<PairConfig> {
  const cryptoKey = await crypto.subtle.importKey('raw', fromB64Url(parsed.key), 'AES-GCM', false, ['encrypt', 'decrypt'])
  return { ...parsed, cryptoKey }
}

function loadSavedSettings(): AppSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE)
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<AppSettings>
      return {
        ...PWA_DEFAULT_SETTINGS,
        ...parsed,
        archived: Array.isArray(parsed.archived) ? parsed.archived : [],
        unarchived: Array.isArray(parsed.unarchived) ? parsed.unarchived : [],
        newDraft: { ...PWA_DEFAULT_SETTINGS.newDraft, ...(parsed.newDraft || {}) }
      }
    }
  } catch {}
  return { ...PWA_DEFAULT_SETTINGS, newDraft: { ...PWA_DEFAULT_SETTINGS.newDraft } }
}

function loadCachedSessions(): Session[] {
  try {
    const raw = localStorage.getItem(SESSIONS_STORAGE)
    if (raw) {
      const arr = JSON.parse(raw)
      if (Array.isArray(arr)) return arr as Session[]
    }
  } catch {}
  return []
}

function saveCachedSessions(sessions: Session[]): void {
  try {
    localStorage.setItem(SESSIONS_STORAGE, JSON.stringify(sessions.slice(0, 120)))
  } catch {}
}

function saveSettings(s: AppSettings): void {
  try {
    localStorage.setItem(SETTINGS_STORAGE, JSON.stringify(s))
  } catch {}
}

function loadSavedDrafts(): Record<string, string> {
  try {
    const raw = localStorage.getItem(DRAFTS_STORAGE)
    if (raw) return JSON.parse(raw)
  } catch {}
  return {}
}

function saveDrafts(d: Record<string, string>): void {
  try {
    localStorage.setItem(DRAFTS_STORAGE, JSON.stringify(d))
  } catch {}
}

declare global {
  interface Window {
    OneCodeNative?: {
      unpair?: () => void
      haptic?: () => void
      copyText?: (text: string) => void
      openExternal?: (url: string) => void
    }
    __onecodeBack?: () => 'handled' | 'exit'
  }
}

export function installPwaBridge(): void {
  window.__ONECODE_MOBILE__ = true

  let pairPromise: Promise<PairConfig | null> | null = null
  let currentPair: PairConfig | null = null
  let routeCache: RelayMachine[] = []
  let settings = loadSavedSettings()
  const drafts = loadSavedDrafts()
  const listeners = new Map<string, Set<(payload: unknown) => void>>()
  const runningKeys = new Set<string>()

  const emit = (event: string, payload: unknown): void => {
    const set = listeners.get(event)
    if (!set) return
    for (const cb of set) {
      try {
        cb(payload)
      } catch {}
    }
  }

  const on = <T,>(event: string, cb: (payload: T) => void): (() => void) => {
    let set = listeners.get(event)
    if (!set) {
      set = new Set()
      listeners.set(event, set)
    }
    const fn = cb as (payload: unknown) => void
    set.add(fn)
    return () => set!.delete(fn)
  }

  // Native-feel pairing overlay modal (zero dependencies so it works before React even boots)
  let overlayEl: HTMLDivElement | null = null
  const closePairingOverlay = (): void => {
    if (overlayEl) {
      overlayEl.remove()
      overlayEl = null
    }
  }

  const showPairingOverlay = (errMsg = ''): void => {
    closePairingOverlay()
    const wrap = document.createElement('div')
    wrap.style.cssText =
      'position:fixed;inset:0;z-index:99999;background:rgba(10,12,18,0.78);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);display:flex;align-items:center;justify-content:center;padding:20px;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text",sans-serif;'
    const card = document.createElement('div')
    card.style.cssText =
      'width:100%;max-width:400px;background:#181b24;color:#f3f5fa;border:1px solid rgba(255,255,255,0.12);border-radius:18px;padding:22px;box-shadow:0 24px 64px rgba(0,0,0,0.55);'
    card.innerHTML = `
      <div style="display:flex;align-items:center;gap:12px;margin-bottom:14px;">
        <img src="/onecode-192.png" alt="OneCode" style="width:42px;height:42px;border-radius:11px;" />
        <div>
          <div style="font-size:17px;font-weight:650;letter-spacing:-0.2px;">连接 OneCode</div>
          <div style="font-size:12px;color:#9aa3b2;margin-top:2px;">端到端 AES-256-GCM 加密 · 永不过期 PWA</div>
        </div>
      </div>
      <p style="font-size:13px;line-height:1.55;color:#c2c8d6;margin:0 0 12px;">
        粘贴从 Mac 端 OneCode「手机配对」复制的配对链接（或直接打开带密钥的配对网址）。配对后点击 Safari 底部「分享 → 添加到主屏幕」即可像原生 App 一样全屏使用。
      </p>
      <textarea id="oc-pwa-pair-input" rows="3" placeholder="https://relay.paullab.online/#token=...&key=..." style="width:100%;box-sizing:border-box;padding:10px 12px;border-radius:11px;border:1px solid rgba(255,255,255,0.16);background:#101218;color:#f3f5fa;font-size:12.5px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;outline:none;resize:none;"></textarea>
      <div id="oc-pwa-pair-err" style="font-size:12px;color:#f87171;margin-top:8px;min-height:16px;">${errMsg}</div>
      <div style="display:flex;gap:8px;margin-top:12px;justify-content:flex-end;">
        ${currentPair ? '<button id="oc-pwa-unpair" type="button" style="height:36px;padding:0 12px;border-radius:9px;border:1px solid rgba(248,113,113,0.35);background:rgba(248,113,113,0.12);color:#fca5a5;font-size:13px;font-weight:500;">断开设备</button>' : ''}
        ${currentPair ? '<button id="oc-pwa-cancel" type="button" style="height:36px;padding:0 14px;border-radius:9px;border:1px solid rgba(255,255,255,0.14);background:transparent;color:#cbd5e1;font-size:13px;">取消</button>' : ''}
        <button id="oc-pwa-connect" type="button" style="height:36px;padding:0 18px;border-radius:9px;border:none;background:#6b8afd;color:#ffffff;font-size:13.5px;font-weight:600;">连接开发机</button>
      </div>
    `
    wrap.appendChild(card)
    document.body.appendChild(wrap)
    overlayEl = wrap

    const input = card.querySelector<HTMLTextAreaElement>('#oc-pwa-pair-input')!
    const errEl = card.querySelector<HTMLDivElement>('#oc-pwa-pair-err')!
    const btn = card.querySelector<HTMLButtonElement>('#oc-pwa-connect')!
    card.querySelector<HTMLButtonElement>('#oc-pwa-cancel')?.addEventListener('click', closePairingOverlay)
    card.querySelector<HTMLButtonElement>('#oc-pwa-unpair')?.addEventListener('click', () => {
      localStorage.removeItem(PAIR_STORAGE)
      localStorage.removeItem(LEGACY_PAIR_STORAGE)
      currentPair = null
      pairPromise = null
      if (window.OneCodeNative?.unpair) {
        window.OneCodeNative.unpair()
        return
      }
      location.reload()
    })
    btn.addEventListener('click', async () => {
      const parsed = parsePairFragment(input.value)
      if (!parsed) {
        errEl.textContent = '链接格式不正确，请粘贴完整的配对链接（包含 token 与 key）'
        return
      }
      btn.disabled = true
      btn.textContent = '验证中…'
      errEl.textContent = ''
      try {
        const cfg = await importPair(parsed)
        const r = await fetch(new URL('/hosts', cfg.relay), {
          headers: { Authorization: 'Bearer ' + cfg.token }
        })
        if (!r.ok) throw new Error(r.status === 401 ? '配对凭据已失效或不正确' : `服务器响应 HTTP ${r.status}`)
        const saved = new URLSearchParams({ relay: cfg.relay, token: cfg.token, key: cfg.key }).toString()
        localStorage.setItem(PAIR_STORAGE, saved)
        currentPair = cfg
        pairPromise = Promise.resolve(cfg)
        closePairingOverlay()
        location.reload()
      } catch (e) {
        errEl.textContent = e instanceof Error ? e.message : String(e)
        btn.disabled = false
        btn.textContent = '连接开发机'
      }
    })
  }

  const ensurePair = (): Promise<PairConfig | null> => {
    if (pairPromise) return pairPromise
    pairPromise = (async () => {
      // 1. Check URL hash first for instant 1-tap pairing, then clear secret hash from URL bar
      const hashFrag = location.hash.length > 1 ? location.hash.slice(1) : ''
      const fromHash = hashFrag ? parsePairFragment(hashFrag) : null
      if (fromHash) {
        try {
          const cfg = await importPair(fromHash)
          const saved = new URLSearchParams({ relay: cfg.relay, token: cfg.token, key: cfg.key }).toString()
          localStorage.setItem(PAIR_STORAGE, saved)
          history.replaceState(null, '', location.pathname || '/')
          currentPair = cfg
          return cfg
        } catch {}
      }
      // 2. Fall back to persisted localStorage credential
      const stored = localStorage.getItem(PAIR_STORAGE) || localStorage.getItem(LEGACY_PAIR_STORAGE) || ''
      const fromStorage = parsePairFragment(stored)
      if (fromStorage) {
        try {
          const cfg = await importPair(fromStorage)
          currentPair = cfg
          return cfg
        } catch {}
      }
      setTimeout(() => showPairingOverlay(), 80)
      return null
    })()
    return pairPromise
  }

  // Trigger hash extraction immediately before React mounts
  void ensurePair()

  const fetchMachines = async (): Promise<RelayMachine[]> => {
    const pair = await ensurePair()
    if (!pair) return []
    const res = await fetch(new URL('/hosts', pair.relay), {
      headers: { Authorization: 'Bearer ' + pair.token }
    })
    if (res.status === 401) {
      showPairingOverlay('配对凭据已失效，请重新粘贴配对链接')
      throw new Error('配对凭据已失效')
    }
    if (!res.ok) throw new Error(`中继服务异常（HTTP ${res.status}）`)
    const data = (await res.json()) as { hosts?: RelayMachine[] }
    routeCache = Array.isArray(data.hosts) ? data.hosts : []
    return routeCache
  }

  const resolveRouteId = async (hostName: string): Promise<string> => {
    if (!routeCache.length) await fetchMachines().catch(() => {})
    const exact = routeCache.find((r) => r.name === hostName || r.id === hostName)
    if (exact) return exact.id
    if (hostName === 'local') {
      const mac = routeCache.find((r) => r.id === 'mac' || r.name.toLowerCase().includes('mac'))
      if (mac) return mac.id
    }
    return routeCache.find((r) => r.online)?.id || routeCache[0]?.id || 'default'
  }

  const callRelay = async <T = unknown>(hostName: string, command: Record<string, unknown>): Promise<T> => {
    const pair = await ensurePair()
    if (!pair) throw new Error('尚未配对开发机')
    const target = await resolveRouteId(hostName)
    const id = crypto.randomUUID().replaceAll('-', '')
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const payloadObj = {
      ...command,
      ts: Math.floor(Date.now() / 1000),
      ...(canInflate ? { zip: 1 } : {})
    }
    const cipher = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: utf8.encode('request.' + id) },
        pair.cryptoKey,
        utf8.encode(JSON.stringify(payloadObj))
      )
    )
    const box = new Uint8Array(iv.length + cipher.length)
    box.set(iv)
    box.set(cipher, iv.length)

    const endpoint = new URL('/rpc', pair.relay)
    endpoint.searchParams.set('target', target)
    const response = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: 'Bearer ' + pair.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, box: toB64Url(box) })
    })
    if (!response.ok) {
      if (response.status === 401) {
        showPairingOverlay('配对凭据已失效，请重新粘贴配对链接')
        throw new Error('配对凭据已失效')
      }
      if (response.status === 503) throw new Error('开发机离线')
      throw new Error('请求未确认，请检查会话状态')
    }
    const packet = (await response.json()) as { id: string; box: string }
    if (packet.id !== id) throw new Error('响应编号不匹配')
    const data = fromB64Url(packet.box)
    let plain = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: data.slice(0, 12), additionalData: utf8.encode('response.' + id) },
        pair.cryptoKey,
        data.slice(12)
      )
    )
    if (plain[0] === 0) plain = await inflateRaw(plain.subarray(1))
    const result = JSON.parse(dec.decode(plain)) as { ok: boolean; value?: T; error?: string }
    if (!result.ok) throw new Error(result.error || '请求失败')
    return result.value as T
  }

  // Active-session live polling (pauses cleanly when tab/PWA is backgrounded, resumes instantly on return)
  let subTarget: { host: string; agent: string; id: string; after?: string } | null = null
  let subTimer: number | null = null
  let subBusy = false

  const pollSubscribed = async (): Promise<void> => {
    if (!subTarget || document.hidden || subBusy) return
    const cur = subTarget
    subBusy = true
    try {
      const hist = await callRelay<History & { unchanged?: boolean }>(cur.host, {
        op: 'history',
        agent: cur.agent,
        id: cur.id,
        ...(cur.after ? { after: cur.after } : {})
      })
      if (subTarget === cur && hist && !hist.unchanged) {
        if (hist.revision) cur.after = hist.revision
        emit('stream:history', { host: cur.host, agent: cur.agent, id: cur.id, data: hist })
      }
    } catch {}
    subBusy = false
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && subTarget) void pollSubscribed()
  })

  window.__onecodeNative = {
    haptic: () => {
      try {
        window.OneCodeNative?.haptic?.()
      } catch {}
    },
    openPairing: () => showPairingOverlay()
  }

  const pwaApi: Window['onecode'] = {
    bootstrap: async () => {
      const routes = await fetchMachines().catch(() => [])
      const hostNames = routes.map((r) => r.name)
      if (hostNames.length) {
        settings = {
          ...settings,
          hosts: hostNames,
          newDraft: { ...settings.newDraft, host: settings.newDraft.host || hostNames[0] }
        }
        saveSettings(settings)
      }
      const systemDark =
        typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches
      return {
        settings,
        drafts,
        cachedSessions: loadCachedSessions(),
        running: Array.from(runningKeys),
        pendingQuestionKeys: [],
        systemDark
      }
    },

    updateSettings: async (patch) => {
      settings = { ...settings, ...patch }
      saveSettings(settings)
      return settings
    },

    testNotification: async () => ({ localShown: false, webhooks: [] }),

    setDraft: async (key, text) => {
      if (text.trim()) drafts[key] = text
      else delete drafts[key]
      saveDrafts(drafts)
      return true
    },

    listSessions: async () => {
      const routes = await fetchMachines()
      const sessions: Session[] = []
      const online: string[] = []
      const offline: Array<{ host: string; reason: string }> = []
      await Promise.all(
        routes.map(async (r) => {
          if (!r.online) {
            offline.push({ host: r.name, reason: '离线' })
            return
          }
          try {
            const res = await callRelay<{ sessions?: Array<Omit<Session, 'host'>> }>(r.name, { op: 'list' })
            online.push(r.name)
            for (const s of res.sessions || []) {
              sessions.push({ ...s, host: r.name } as Session)
            }
          } catch (e) {
            offline.push({ host: r.name, reason: e instanceof Error ? e.message : '连接失败' })
          }
        })
      )
      sessions.sort((a, b) => (b.updated || 0) - (a.updated || 0))
      if (sessions.length) saveCachedSessions(sessions)
      return { sessions, online, offline, warnings: [] }
    },

    searchAll: async (_hosts, query) => {
      const q = query.trim()
      if (!q) return { hits: [], scanned: 0 }
      const routes = (await fetchMachines()).filter((r) => r.online)
      const hits: Array<Record<string, unknown>> = []
      let scanned = 0
      await Promise.all(
        routes.map(async (r) => {
          try {
            const raw = await callRelay<{ hits?: Array<Record<string, unknown>>; scanned?: number }>(r.name, {
              op: 'searchAll',
              query: q
            })
            scanned += raw.scanned || 0
            for (const h of raw.hits || []) hits.push({ ...h, host: r.name })
          } catch {}
        })
      )
      hits.sort((a, b) => Number(b.updated || 0) - Number(a.updated || 0))
      return { hits: hits.slice(0, 60) as never[], scanned }
    },

    getHistory: (p) =>
      callRelay(p.host, {
        op: 'history',
        agent: p.agent,
        id: p.id,
        ...(p.before != null ? { before: p.before } : {})
      }),

    searchInSession: (p) => callRelay(p.host, { op: 'search', agent: p.agent, id: p.id, query: p.query }),

    getImage: (p) =>
      p.nativeId
        ? callRelay(p.host, { op: 'attachment', agent: p.agent, id: p.id, attachmentId: p.nativeId })
        : callRelay(p.host, { op: 'image', agent: p.agent, id: p.id, index: p.index ?? 0, part: p.part ?? 0 }),

    getChanges: (p) =>
      callRelay(p.host, {
        op: 'changes',
        path: p.path,
        scope: p.scope || 'working',
        ...(p.base ? { base: p.base } : {}),
        ...(p.file ? { file: p.file } : {}),
        ...(p.context != null ? { context: p.context } : {})
      }),

    readFile: (p) => callRelay(p.host, { op: 'readFile', path: p.path, ...(p.root ? { root: p.root } : {}) }),
    createHtmlPreview: () => Promise.reject(new Error('网页端暂不支持本地 HTTP 预览代理，请使用内置 HTML 预览')),
    readHtmlFile: async (p) => {
      try {
        const res = await callRelay<{ path?: string; size?: number; data?: string }>(p.host, {
          op: 'fileBytes',
          path: p.path,
          ...(p.root ? { root: p.root } : {})
        })
        if (!res || typeof res.data !== 'string') {
          return { ok: false, error: '无法读取 HTML 文件内容' }
        }
        const bin = atob(res.data)
        const bytes = new Uint8Array(bin.length)
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
        const html = dec.decode(bytes)
        return {
          ok: true,
          path: res.path || p.path,
          size: typeof res.size === 'number' ? res.size : bytes.byteLength,
          html
        }
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        }
      }
    },
    downloadFile: async (p) => {
      const res = await callRelay<{ name: string; data: string }>(p.host, {
        op: 'fileBytes',
        path: p.path,
        ...(p.root ? { root: p.root } : {})
      })
      const bin = atob(res.data)
      const bytes = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
      const blob = new Blob([bytes])
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = res.name || 'download'
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), 1500)
      return { saved: true, savePath: res.name }
    },
    readLocalFile: () => Promise.resolve(null),
    listFolders: (p) => callRelay(p.host, { op: 'folders', project: p.path || '~' }),
    priceRead: () => Promise.resolve({ price: null }),
    priceSave: () => Promise.reject(new Error('请在桌面端编辑单价')),
    priceLookup: () => Promise.resolve(null),

    getStatus: async (p) => {
      const s = p.session
      const res = await callRelay<{ connected: boolean; running: boolean; detail?: string }>(s.host, {
        op: 'status',
        agent: s.agent,
        id: s.id
      })
      const k = `${s.host}\u001f${s.agent}\u001f${s.id}`
      if (res.running) runningKeys.add(k)
      else runningKeys.delete(k)
      emit('stream:running', Array.from(runningKeys))
      return res as never
    },

    getInfo: (p) => callRelay(p.host, { op: 'info', agent: p.agent, id: p.id }),

    getQuotas: async () => {
      const routes = (await fetchMachines()).filter((r) => r.online)
      const byAgent = new Map<string, Record<string, unknown>>()
      await Promise.all(
        routes.map(async (r) => {
          try {
            const res = await callRelay<{ items?: Array<Record<string, unknown>> }>(r.name, { op: 'quotas' })
            for (const item of res?.items || []) {
              const ag = String(item.agent || '')
              if (!ag) continue
              const prev = byAgent.get(ag)
              const cw = Array.isArray(item.windows) ? item.windows.length : 0
              const pw = prev && Array.isArray(prev.windows) ? prev.windows.length : 0
              if (!prev || cw > pw || (cw === pw && Number(item.fetchedAt || 0) > Number(prev.fetchedAt || 0))) {
                byAgent.set(ag, { ...item, host: r.name })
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
      return { fetchedAt: Math.floor(Date.now() / 1000), items } as never
    },

    sendTurn: (p) =>
      callRelay(p.host, {
        op: p.op,
        agent: p.agent,
        id: p.id,
        text: p.text,
        images: p.images || [],
        ...(p.files && p.files.length ? { files: p.files } : {}),
        ...(p.options ? { options: p.options } : {}),
        ...(p.expectedTurnId ? { expectedTurnId: p.expectedTurnId } : {})
      }),

    interruptTurn: (p) =>
      callRelay(p.host, {
        op: 'interrupt',
        agent: p.agent,
        id: p.id,
        ...(p.expectedTurnId ? { expectedTurnId: p.expectedTurnId } : {})
      }),

    renameSession: (p) => callRelay(p.host, { op: 'rename', agent: p.agent, id: p.id, text: p.title }),

    createSession: (p) =>
      callRelay(p.host, {
        op: 'create',
        agent: p.agent,
        project: p.project,
        text: p.text || '',
        ...(p.images && p.images.length ? { images: p.images } : {}),
        ...(p.files && p.files.length ? { files: p.files } : {}),
        ...(p.options ? { options: p.options } : {})
      }),

    updateQueue: (p) =>
      callRelay(p.host, {
        op: 'updateQueue',
        agent: p.agent,
        id: p.id,
        itemId: p.itemId,
        queueAction: p.queueAction,
        text: p.text || ''
      }),

    answerQuestion: (p) =>
      callRelay(p.host, {
        op: 'answerQuestion',
        agent: p.agent,
        id: p.id,
        callId: p.callId,
        toolName: p.toolName,
        answers: p.answers,
        ...(p.expectedTurnId ? { expectedTurnId: p.expectedTurnId } : {})
      }),

    subscribe: async (p) => {
      if (subTimer) window.clearInterval(subTimer)
      subTarget = { host: p.host, agent: p.agent, id: p.id, after: p.after || undefined }
      subTimer = window.setInterval(() => void pollSubscribed(), 2500)
      return true
    },

    unsubscribe: async () => {
      if (subTimer) {
        window.clearInterval(subTimer)
        subTimer = null
      }
      subTarget = null
      return true
    },

    setVisibleSession: () => Promise.resolve(true),
    syncPhoneHost: () => Promise.resolve({ running: true, updated: [] }),

    openExternal: async (url) => {
      if (window.OneCodeNative?.openExternal) {
        window.OneCodeNative.openExternal(url)
        return
      }
      window.open(url, '_blank', 'noopener,noreferrer')
    },
    openFinder: () => Promise.resolve(),
    openApp: () => Promise.resolve(),
    pickDirectory: () => Promise.resolve(null),

    pickImages: () =>
      new Promise<DraftImage[]>((resolve) => {
        const inp = document.createElement('input')
        inp.type = 'file'
        inp.accept = 'image/*'
        inp.multiple = true
        inp.onchange = async () => {
          const files = Array.from(inp.files || []).slice(0, 4)
          const out: DraftImage[] = []
          for (const f of files) {
            const dataUrl = await new Promise<string>((res) => {
              const rd = new FileReader()
              rd.onload = () => res(String(rd.result || ''))
              rd.readAsDataURL(f)
            })
            const m = dataUrl.match(/^data:([^;]+);base64,(.+)$/)
            if (m) out.push({ id: crypto.randomUUID(), name: f.name, mediaType: m[1], data: m[2] })
          }
          resolve(out)
        }
        inp.click()
      }),

    pickFiles: () =>
      new Promise((resolve) => {
        const inp = document.createElement('input')
        inp.type = 'file'
        inp.multiple = true
        inp.onchange = async () => {
          const picked = Array.from(inp.files || []).slice(0, 6)
          const images: Array<{ name: string; mediaType: string; data: string }> = []
          const files: Array<{ name: string; mediaType: string; size: number; data: string }> = []
          const skipped: string[] = []
          const maxBytes = 8 * 1024 * 1024
          for (const f of picked) {
            if (f.size > maxBytes) {
              skipped.push(`${f.name}（移动端中继单文件限 8 MB）`)
              continue
            }
            const dataUrl = await new Promise<string>((res) => {
              const rd = new FileReader()
              rd.onload = () => res(String(rd.result || ''))
              rd.readAsDataURL(f)
            })
            const m = dataUrl.match(/^data:([^;]*);base64,(.+)$/)
            if (!m) continue
            const mime = m[1] || f.type || 'application/octet-stream'
            if (/^image\/(png|jpeg|jpg|webp|gif)$/i.test(mime)) {
              images.push({ name: f.name, mediaType: mime === 'image/jpg' ? 'image/jpeg' : mime, data: m[2] })
            } else {
              files.push({ name: f.name, mediaType: mime, size: f.size, data: m[2] })
            }
          }
          resolve({ images, files, skipped })
        }
        inp.click()
      }),
    hasClipboardFiles: () => false,
    readClipboardFiles: () => Promise.resolve({ images: [], files: [], skipped: [] }),

    exportMarkdown: async (name, content) => {
      const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = name.endsWith('.md') ? name : `${name}.md`
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), 1500)
      return true
    },

    copyText: async (text) => {
      try {
        if (window.OneCodeNative?.copyText) {
          window.OneCodeNative.copyText(text)
          return true
        }
        await navigator.clipboard.writeText(text)
        return true
      } catch {
        return false
      }
    },

    copyImage: async (src) => {
      try {
        const resp = await fetch(src)
        const blob = await resp.blob()
        const pngBlob = blob.type === 'image/png' ? blob : new Blob([await blob.arrayBuffer()], { type: 'image/png' })
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })])
        return true
      } catch {
        return false
      }
    },

    getPairUrl: async () => ({
      url: currentPair
        ? `${currentPair.relay}/#${new URLSearchParams({ token: currentPair.token, key: currentPair.key }).toString()}`
        : null
    }),

    listTeams: async () => {
      const routes = (await fetchMachines()).filter((r) => r.online)
      const all: unknown[] = []
      await Promise.all(
        routes.map(async (r) => {
          try {
            const res = await callRelay<{ teams?: unknown[] }>(r.name, { op: 'team', action: 'list', payload: {} })
            if (Array.isArray(res?.teams)) all.push(...res.teams)
          } catch {}
        })
      )
      return all as never[]
    },

    createTeam: async (input) => {
      const res = await callRelay<{ team?: unknown }>(input.host, {
        op: 'team',
        action: 'create',
        payload: input as unknown as Record<string, unknown>
      })
      return (res.team || res) as never
    },

    addTeamMember: async (p) => {
      const res = await callRelay<{ team?: unknown }>(p.host, {
        op: 'team',
        action: 'addMember',
        payload: { teamId: p.teamId, parentKey: p.parentKey, member: p.member }
      })
      return (res.team || res) as never
    },

    updateTeamMemberRole: async (p) => {
      const res = await callRelay<{ team?: unknown }>(p.host, {
        op: 'team',
        action: 'updateMember',
        payload: { teamId: p.teamId, sessionKey: p.sessionKey, role: p.role }
      })
      return (res.team || res) as never
    },

    updateTeamConfig: async (p) => {
      const payload: Record<string, unknown> = { teamId: p.teamId }
      if (p.allowedAgents !== undefined) payload.allowedAgents = p.allowedAgents
      if (p.workerModelDefaults !== undefined) payload.workerModelDefaults = p.workerModelDefaults
      if (p.unlimitedNodes !== undefined) payload.unlimitedNodes = p.unlimitedNodes
      if (p.maxNodes !== undefined) payload.maxNodes = p.maxNodes
      if (p.maxDepth !== undefined) payload.maxDepth = p.maxDepth
      const res = await callRelay<{ team?: unknown }>(p.host, {
        op: 'team',
        action: 'updateConfig',
        payload
      })
      return (res.team || res) as never
    },

    removeTeamMember: async (p) => {
      const res = await callRelay<{ team?: unknown }>(p.host, {
        op: 'team',
        action: 'removeMember',
        payload: { teamId: p.teamId, sessionKey: p.sessionKey }
      })
      return (res.team || res) as never
    },

    pauseTeam: async (p) => {
      const res = await callRelay<{ team?: unknown }>(p.host, {
        op: 'team',
        action: 'pause',
        payload: { teamId: p.teamId }
      })
      return (res.team || res) as never
    },

    resumeTeam: async (p) => {
      const res = await callRelay<{ team?: unknown }>(p.host, {
        op: 'team',
        action: 'resume',
        payload: { teamId: p.teamId }
      })
      return (res.team || res) as never
    },

    extendTeamTurns: async (p) => {
      const payload: Record<string, unknown> = { teamId: p.teamId }
      if (p.unlimitedTurns) {
        payload.unlimitedTurns = true
      } else {
        payload.delta = p.delta ?? 20
      }
      const res = await callRelay<{ team?: unknown }>(p.host, {
        op: 'team',
        action: 'extend',
        payload
      })
      return (res.team || res) as never
    },

    extendTeamNodes: async (p) => {
      const res = await callRelay<{ team?: unknown }>(p.host, {
        op: 'team',
        action: 'extendNodes',
        payload: { teamId: p.teamId, delta: p.delta ?? 8 }
      })
      return (res.team || res) as never
    },

    renameTeam: async (p) => {
      const res = await callRelay<{ team?: unknown }>(p.host, {
        op: 'team',
        action: 'rename',
        payload: { teamId: p.teamId, title: p.title }
      })
      return (res.team || res) as never
    },

    deleteTeam: async (p) => {
      await callRelay(p.host, { op: 'team', action: 'delete', payload: { teamId: p.teamId } })
      return true
    },

    onHistoryPush: (cb) => on('stream:history', cb),
    onDeltaPush: (cb) => on('stream:delta', cb),
    onRunningChange: (cb) => on('stream:running', cb),
    onQuestionsChange: (cb) => on('stream:questions', cb),
    onSessionFinished: (cb) => on('stream:finished', cb),
    onOpenSession: (cb) => on('ui:open-session', cb),
    onMenuCommand: (cb) => on('ui:command', cb),
    onThemeUpdated: (cb) => on('ui:theme-updated', cb),
    onTourCommand: () => () => {}
  }

  if (typeof window.matchMedia === 'function') {
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    mq.addEventListener?.('change', (e) => emit('ui:theme-updated', e.matches))
  }

  window.onecode = pwaApi
}
