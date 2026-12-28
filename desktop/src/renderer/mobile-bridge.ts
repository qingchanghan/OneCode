import { installPwaBridge } from './pwa-bridge'

interface WebKitHost {
  messageHandlers?: {
    onecode?: {
      postMessage: (msg: { id: number; method: string; args: unknown[] }) => void
    }
  }
}

declare global {
  interface Window {
    webkit?: WebKitHost
    __ONECODE_MOBILE__?: boolean
    __onecodeResolve?: (id: number, value: unknown) => void
    __onecodeReject?: (id: number, message: string) => void
    __onecodeEmit?: (event: string, payload: unknown) => void
    __onecodeNative?: {
      haptic: (style?: 'light' | 'medium' | 'success') => void
      openPairing: () => void
    }
  }
}

export function isMobileShell(): boolean {
  return Boolean(window.__ONECODE_MOBILE__ || window.webkit?.messageHandlers?.onecode)
}

export function triggerHaptic(style: 'light' | 'medium' | 'success' = 'light'): void {
  window.__onecodeNative?.haptic(style)
}

export function openNativePairing(): boolean {
  if (window.__onecodeNative) {
    window.__onecodeNative.openPairing()
    return true
  }
  return false
}

// Install window.onecode over WKScriptMessageHandler when running inside the thin iOS Swift shell
if (!window.onecode && window.webkit?.messageHandlers?.onecode) {
  window.__ONECODE_MOBILE__ = true
  let nextId = 1
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  const listeners = new Map<string, Set<(payload: unknown) => void>>()

  window.__onecodeResolve = (id: number, value: unknown) => {
    const entry = pending.get(id)
    if (!entry) return
    pending.delete(id)
    entry.resolve(value)
  }

  window.__onecodeReject = (id: number, message: string) => {
    const entry = pending.get(id)
    if (!entry) return
    pending.delete(id)
    entry.reject(new Error(message || '请求失败'))
  }

  window.__onecodeEmit = (event: string, payload: unknown) => {
    const set = listeners.get(event)
    if (!set) return
    for (const cb of set) {
      try {
        cb(payload)
      } catch {}
    }
  }

  const invoke = <T = unknown>(method: string, ...args: unknown[]): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve: (v) => resolve(v as T), reject })
      window.webkit!.messageHandlers!.onecode!.postMessage({ id, method, args })
    })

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

  window.__onecodeNative = {
    haptic: (style = 'light') => void invoke('native:haptic', style).catch(() => {}),
    openPairing: () => void invoke('native:openPairing').catch(() => {})
  }

  const mobileApi: Window['onecode'] = {
    bootstrap: () => invoke('state:bootstrap'),
    updateSettings: (patch) => invoke('settings:update', patch),
    testNotification: () => invoke('notify:test'),
    setDraft: (key, text) => invoke('drafts:set', key, text),

    listSessions: (hosts) => invoke('host:list', hosts || []),
    searchAll: (hosts, query) => invoke('host:searchAll', hosts || [], query),
    getHistory: (p) => invoke('host:history', p),
    searchInSession: (p) => invoke('host:searchInSession', p),
    getImage: (p) => invoke('host:image', p),
    getChanges: (p) => invoke('host:changes', p),
    readFile: (p) => invoke('host:readFile', p),
    createHtmlPreview: () => Promise.reject(new Error('移动端暂不支持本地 HTTP 预览代理，请使用内置 HTML 预览')),
    readHtmlFile: (p) => invoke('host:readHtmlFile', p),
    downloadFile: (p) => invoke('host:downloadFile', p),
    readLocalFile: () => Promise.resolve(null),
    listFolders: (p) => invoke('host:folders', p),
    priceRead: () => Promise.resolve({ price: null }),
    priceSave: () => Promise.reject(new Error('请在桌面端编辑单价')),
    priceLookup: () => Promise.resolve(null),

    getStatus: (p) => invoke('live:status', p),
    getInfo: (p) => invoke('live:info', p),
    getQuotas: (h) => invoke('live:quotas', h || []),
    sendTurn: (p) => invoke('live:send', p),
    interruptTurn: (p) => invoke('live:interrupt', p),
    renameSession: (p) => invoke('live:rename', p),
    createSession: (p) => invoke('live:create', p),
    updateQueue: (p) => invoke('live:updateQueue', p),
    answerQuestion: (p) => invoke('live:answerQuestion', p),

    subscribe: (p) => invoke('stream:subscribe', p),
    unsubscribe: (p) => invoke('stream:unsubscribe', p),
    setVisibleSession: (k) => invoke('watcher:setVisible', k),
    syncPhoneHost: () => Promise.resolve({ running: true, updated: [] }),

    openExternal: (u) => invoke('native:openExternal', u),
    openFinder: () => Promise.resolve(),
    openApp: () => Promise.resolve(),
    pickDirectory: () => Promise.resolve(null),
    pickImages: () => invoke('native:pickImages'),
    pickFiles: () => invoke('native:pickFiles'),
    hasClipboardFiles: () => false,
    readClipboardFiles: () => Promise.resolve({ images: [], files: [], skipped: [] }),
    exportMarkdown: (n, c) => invoke('native:exportMarkdown', n, c),
    copyText: (t) => invoke('native:copyText', t),
    copyImage: (src) => invoke('native:copyImage', src),
    getPairUrl: () => Promise.resolve({ url: null }),

    listTeams: (hosts) => invoke('team:list', hosts),
    createTeam: (input) => invoke('team:create', input),
    addTeamMember: (p) => invoke('team:addMember', p),
    updateTeamMemberRole: (p) => invoke('team:updateMember', p),
    updateTeamConfig: (p) => invoke('team:updateConfig', p),
    removeTeamMember: (p) => invoke('team:removeMember', p),
    pauseTeam: (p) => invoke('team:pause', p),
    resumeTeam: (p) => invoke('team:resume', p),
    extendTeamTurns: (p) => invoke('team:extend', p),
    extendTeamNodes: (p) => invoke('team:extendNodes', p),
    renameTeam: (p) => invoke('team:rename', p),
    deleteTeam: (p) => invoke('team:delete', p),

    onHistoryPush: (cb) => on('stream:history', cb),
    onDeltaPush: (cb) => on('stream:delta', cb),
    onRunningChange: (cb) => on('stream:running', cb),
    onQuestionsChange: (cb) => on('stream:questions', cb),
    onSessionFinished: (cb) => on('stream:finished', cb),
    onOpenSession: (cb) => on('ui:open-session', cb),
    onMenuCommand: (cb) => on('ui:command', cb),
    onThemeUpdated: (cb) => on('ui:theme-updated', cb),
    onTourCommand: (cb) => on('ui:tour', cb)
  }

  window.onecode = mobileApi
} else if (!window.onecode) {
  installPwaBridge()
}
