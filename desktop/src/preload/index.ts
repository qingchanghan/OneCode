import { contextBridge, ipcRenderer } from 'electron'
import type {
  AgentTeam,
  AppSettings,
  ChangeIndex,
  ChangePatch,
  GlobalSearchResult,
  History,
  HtmlFileContentResult,
  HtmlPreviewSession,
  ImageBytes,
  InSessionSearchResult,
  LiveDelta,
  NativeInfo,
  Owner,
  PickedAttachments,
  PriceSpec,
  RemoteDirectory,
  RemoteFilePayload,
  Session,
  SessionIndex,
  TeamCreateInput,
  TeamExtendTurnsInput,
  TeamUpdateConfigInput
} from '@shared/types'

export interface OneCodeAPI {
  bootstrap: () => Promise<{
    settings: AppSettings
    drafts: Record<string, string>
    cachedSessions: Session[]
    running: string[]
    pendingQuestionKeys?: string[]
    systemDark: boolean
  }>
  updateSettings: (patch: Partial<AppSettings>) => Promise<AppSettings>
  testNotification: () => Promise<{
    localShown: boolean
    webhooks: Array<{ url: string; provider: string; ok: boolean; error?: string }>
  }>
  setDraft: (key: string, text: string) => Promise<boolean>

  listSessions: (hosts?: string[]) => Promise<SessionIndex>
  searchAll: (hosts: string[], query: string) => Promise<GlobalSearchResult>
  getHistory: (params: { host: string; agent: string; id: string; before?: number; limit?: number }) => Promise<History>
  searchInSession: (params: { host: string; agent: string; id: string; query: string }) => Promise<InSessionSearchResult>
  getImage: (params: { host: string; agent: string; id: string; index: number; part: number; nativeId?: string | null }) => Promise<ImageBytes>
  getChanges: (params: { host: string; path: string; scope: string; base?: string; file?: string; context?: number }) => Promise<ChangeIndex | ChangePatch>
  readFile: (params: { host: string; path: string; root?: string }) => Promise<RemoteFilePayload>
  createHtmlPreview: (params: { host: string; path: string; root?: string }) => Promise<HtmlPreviewSession>
  readHtmlFile: (params: { host: string; path: string; root?: string }) => Promise<HtmlFileContentResult>
  downloadFile: (params: { host: string; path: string; root?: string }) => Promise<{ saved: boolean; savePath?: string }>
  readLocalFile: (filePath: string) => Promise<string | null>
  listFolders: (params: { host: string; path?: string }) => Promise<RemoteDirectory>
  priceRead: (params: { host: string; provider: string; model: string }) => Promise<{ price: PriceSpec | null }>
  priceSave: (params: { host: string; provider: string; model: string; price: PriceSpec }) => Promise<{ price: PriceSpec }>
  priceLookup: (serviceId: string) => Promise<unknown>

  getStatus: (params: { session: Session; lastReply?: string }) => Promise<Owner>
  getInfo: (params: { host: string; agent: string; id: string }) => Promise<NativeInfo>
  getQuotas: (hosts?: string[]) => Promise<import('../shared/types').QuotaSnapshot>
  sendTurn: (params: {
    host: string
    agent: string
    id: string
    op: 'send' | 'steer' | 'queue'
    text: string
    images?: Array<{ name: string; mediaType: string; data: string }>
    files?: Array<{ name: string; mediaType: string; size?: number; data: string }>
    options?: Record<string, string | undefined>
    expectedTurnId?: string | null
  }) => Promise<{ accepted: boolean; turn?: string; mode?: string }>
  interruptTurn: (params: { host: string; agent: string; id: string; expectedTurnId?: string | null }) => Promise<{ accepted: boolean }>
  renameSession: (params: { host: string; agent: string; id: string; title: string }) => Promise<{ accepted: boolean; title: string }>
  createSession: (params: {
    host: string
    agent: string
    project: string
    text: string
    images?: Array<{ name: string; mediaType: string; data: string }>
    files?: Array<{ name: string; mediaType: string; size?: number; data: string }>
    options?: Record<string, string>
  }) => Promise<{ id: string; project: string; notice?: string }>
  updateQueue: (params: { host: string; agent: string; id: string; itemId: string; queueAction: 'edit' | 'remove' | 'steer'; text?: string }) => Promise<{ accepted: boolean }>
  answerQuestion: (params: {
    host: string
    agent: string
    id: string
    callId: string
    toolName?: string | null
    answers: Array<{ id: string; question: string; selected: string[]; custom?: string }>
    expectedTurnId?: string | null
  }) => Promise<{ accepted: boolean; mode?: string }>

  subscribe: (params: { host: string; agent: string; id: string; limit?: number; after?: string | null; canStream: boolean }) => Promise<boolean>
  unsubscribe: (params: { host: string; agent: string; id: string }) => Promise<boolean>
  setVisibleSession: (key: string | null) => Promise<boolean>
  syncPhoneHost: (host: string) => Promise<{ running: boolean; updated: string[]; restarted?: boolean }>

  openExternal: (url: string) => Promise<void>
  openFinder: (filePath: string) => Promise<void>
  openApp: (target: string, appKind: 'terminal' | 'vscode' | 'cursor' | 'codex') => Promise<void>
  pickDirectory: (defaultPath?: string) => Promise<string | null>
  pickImages: () => Promise<Array<{ name: string; mediaType: string; data: string }>>
  pickFiles: () => Promise<PickedAttachments>
  hasClipboardFiles: () => boolean
  readClipboardFiles: () => Promise<PickedAttachments>
  exportMarkdown: (name: string, content: string) => Promise<boolean>
  copyText: (text: string) => Promise<boolean>
  copyImage: (dataUrlOrHttpUrl: string) => Promise<boolean>
  getPairUrl: () => Promise<{ url: string | null }>

  listTeams: (hosts?: string[]) => Promise<AgentTeam[]>
  createTeam: (input: TeamCreateInput) => Promise<AgentTeam>
  addTeamMember: (params: {
    host: string
    teamId: string
    parentKey: string | null
    member: { alias: string; role?: string; agent: string; project?: string; sessionId?: string; options?: Record<string, string> }
  }) => Promise<AgentTeam>
  updateTeamMemberRole?: (params: {
    host: string
    teamId: string
    sessionKey: string
    role: string
  }) => Promise<AgentTeam>
  updateTeamConfig?: (params: TeamUpdateConfigInput) => Promise<AgentTeam>
  removeTeamMember: (params: { host: string; teamId: string; sessionKey: string }) => Promise<AgentTeam>
  pauseTeam: (params: { host: string; teamId: string }) => Promise<{ team: AgentTeam; interrupted: string[] }>
  resumeTeam: (params: { host: string; teamId: string }) => Promise<AgentTeam>
  extendTeamTurns: (params: TeamExtendTurnsInput) => Promise<AgentTeam>
  extendTeamNodes?: (params: { host: string; teamId: string; delta?: number }) => Promise<AgentTeam>
  renameTeam?: (params: { host: string; teamId: string; title: string }) => Promise<AgentTeam>
  deleteTeam: (params: { host: string; teamId: string }) => Promise<boolean>

  onHistoryPush: (cb: (ev: { host: string; agent: string; id: string; data: History }) => void) => () => void
  onDeltaPush: (cb: (ev: LiveDelta) => void) => () => void
  onRunningChange: (cb: (keys: string[]) => void) => () => void
  onQuestionsChange: (cb: (keys: string[]) => void) => () => void
  onSessionFinished: (cb: (key: string) => void) => () => void
  onOpenSession: (cb: (key: string) => void) => () => void
  onMenuCommand: (cb: (cmd: string) => void) => () => void
  onThemeUpdated: (cb: (dark: boolean) => void) => () => void
  onTourCommand: (cb: (ev: { cmd: string; arg: string }) => void) => () => void
}

function listen<T>(channel: string, cb: (payload: T) => void): () => void {
  const fn = (_e: Electron.IpcRendererEvent, payload: T): void => cb(payload)
  ipcRenderer.on(channel, fn)
  return () => ipcRenderer.removeListener(channel, fn)
}

const api: OneCodeAPI = {
  bootstrap: () => ipcRenderer.invoke('state:bootstrap'),
  updateSettings: (patch) => ipcRenderer.invoke('settings:update', patch),
  testNotification: () => ipcRenderer.invoke('notify:test'),
  setDraft: (key, text) => ipcRenderer.invoke('drafts:set', key, text),

  listSessions: (hosts) => ipcRenderer.invoke('host:list', hosts),
  searchAll: (hosts, query) => ipcRenderer.invoke('host:searchAll', hosts, query),
  getHistory: (p) => ipcRenderer.invoke('host:history', p),
  searchInSession: (p) => ipcRenderer.invoke('host:searchInSession', p),
  getImage: (p) => ipcRenderer.invoke('host:image', p),
  getChanges: (p) => ipcRenderer.invoke('host:changes', p),
  readFile: (p) => ipcRenderer.invoke('host:readFile', p),
  createHtmlPreview: (p) => ipcRenderer.invoke('host:createHtmlPreview', p),
  readHtmlFile: (p) => ipcRenderer.invoke('host:readHtmlFile', p),
  downloadFile: (p) => ipcRenderer.invoke('host:downloadFile', p),
  readLocalFile: (fp) => ipcRenderer.invoke('host:readLocalFile', fp),
  listFolders: (p) => ipcRenderer.invoke('host:folders', p),
  priceRead: (p) => ipcRenderer.invoke('host:priceRead', p),
  priceSave: (p) => ipcRenderer.invoke('host:priceSave', p),
  priceLookup: (id) => ipcRenderer.invoke('host:priceLookup', id),

  getStatus: (p) => ipcRenderer.invoke('live:status', p),
  getInfo: (p) => ipcRenderer.invoke('live:info', p),
  getQuotas: (h) => ipcRenderer.invoke('live:quotas', h),
  sendTurn: (p) => ipcRenderer.invoke('live:send', p),
  interruptTurn: (p) => ipcRenderer.invoke('live:interrupt', p),
  renameSession: (p) => ipcRenderer.invoke('live:rename', p),
  createSession: (p) => ipcRenderer.invoke('live:create', p),
  updateQueue: (p) => ipcRenderer.invoke('live:updateQueue', p),
  answerQuestion: (p) => ipcRenderer.invoke('live:answerQuestion', p),

  subscribe: (p) => ipcRenderer.invoke('stream:subscribe', p),
  unsubscribe: (p) => ipcRenderer.invoke('stream:unsubscribe', p),
  setVisibleSession: (k) => ipcRenderer.invoke('watcher:setVisible', k),
  syncPhoneHost: (h) => ipcRenderer.invoke('phone:syncHost', h),

  openExternal: (u) => ipcRenderer.invoke('native:openExternal', u),
  openFinder: (fp) => ipcRenderer.invoke('native:openFinder', fp),
  openApp: (t, k) => ipcRenderer.invoke('native:openApp', t, k),
  pickDirectory: (d) => ipcRenderer.invoke('native:pickDirectory', d),
  pickImages: () => ipcRenderer.invoke('native:pickImages'),
  pickFiles: () => ipcRenderer.invoke('native:pickFiles'),
  hasClipboardFiles: () => Boolean(ipcRenderer.sendSync('native:hasClipboardFiles')),
  readClipboardFiles: () => ipcRenderer.invoke('native:readClipboardFiles'),
  exportMarkdown: (n, c) => ipcRenderer.invoke('native:exportMarkdown', n, c),
  copyText: (t) => ipcRenderer.invoke('native:copyText', t),
  copyImage: (src) => ipcRenderer.invoke('native:copyImage', src),
  getPairUrl: () => ipcRenderer.invoke('native:getPairUrl'),

  listTeams: (hosts) => ipcRenderer.invoke('team:list', hosts),
  createTeam: (input) => ipcRenderer.invoke('team:create', input),
  addTeamMember: (p) => ipcRenderer.invoke('team:addMember', p),
  updateTeamMemberRole: (p) => ipcRenderer.invoke('team:updateMember', p),
  updateTeamConfig: (p) => ipcRenderer.invoke('team:updateConfig', p),
  removeTeamMember: (p) => ipcRenderer.invoke('team:removeMember', p),
  pauseTeam: (p) => ipcRenderer.invoke('team:pause', p),
  resumeTeam: (p) => ipcRenderer.invoke('team:resume', p),
  extendTeamTurns: (p) => ipcRenderer.invoke('team:extend', p),
  extendTeamNodes: (p) => ipcRenderer.invoke('team:extendNodes', p),
  renameTeam: (p) => ipcRenderer.invoke('team:rename', p),
  deleteTeam: (p) => ipcRenderer.invoke('team:delete', p),

  onHistoryPush: (cb) => listen('stream:history', cb),
  onDeltaPush: (cb) => listen('stream:delta', cb),
  onRunningChange: (cb) => listen('stream:running', cb),
  onQuestionsChange: (cb) => listen('stream:questions', cb),
  onSessionFinished: (cb) => listen('stream:finished', cb),
  onOpenSession: (cb) => listen('ui:open-session', cb),
  onMenuCommand: (cb) => listen('ui:command', cb),
  onThemeUpdated: (cb) => listen('ui:theme-updated', cb),
  onTourCommand: (cb) => listen('ui:tour', cb)
}

contextBridge.exposeInMainWorld('onecode', api)
