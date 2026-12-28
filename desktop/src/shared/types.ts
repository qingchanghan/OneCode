export const SUPPORTED_AGENTS = [
  'Codex',
  'DeepSeek Harness',
  'Claude Code',
  'Antigravity'
] as const

export type AgentName = (typeof SUPPORTED_AGENTS)[number] | string

export interface Session {
  host: string
  agent: AgentName
  id: string
  title: string
  project: string
  updated: number
  archived?: boolean | null
  subagent?: boolean | null
}

export interface SessionIndex {
  sessions: Session[]
  warnings: string[]
  online: string[]
}

export interface ImageReference {
  name: string
  index: number
  part: number
  nativeId?: string | null
}

export interface ImageBytes {
  data: string
  mediaType: string
}

export interface TodoTask {
  content: string
  status: string
}

export interface QueuedMessage {
  id: string
  text: string
  target?: 'next-turn' | 'next-step' | string
}

export interface PendingQuestionOption {
  label: string
  description?: string | null
}

export interface PendingQuestionItem {
  id: string
  header?: string | null
  question: string
  multiSelect?: boolean
  options: PendingQuestionOption[]
}

export interface PendingQuestionBatch {
  source: 'codex' | 'dsh' | string
  callId: string
  toolName?: string | null
  state?: 'open' | 'continued' | string
  questions: PendingQuestionItem[]
}

export interface QuestionAnswerInput {
  id: string
  question: string
  selected: string[]
  custom?: string
}

export interface Owner {
  connected: boolean
  running: boolean
  detail?: string | null
  turn?: string | null
  canQueue?: boolean | null
  queued?: QueuedMessage[] | null
  pendingQuestions?: PendingQuestionBatch[] | null
}

export interface NativeGoal {
  objective: string
  status: string
  tokensUsed?: number | null
  tokenBudget?: number | null
}

export interface LimitWindow {
  label?: string | null
  usedPercent: number
  windowDurationMins?: number | null
  resetsAt?: number | null
}

export interface NativeQuota {
  plan?: string | null
  detail?: string | null
  limits?: LimitWindow[] | null
}

export interface ModelChoice {
  model: string
  label: string
  provider?: string | null
  efforts: string[]
  tiers: string[]
  tierDetails?: Array<{ id: string; name?: string; description?: string }>
  defaultEffort?: string | null
  isDefault?: boolean | null
}

export interface NativeContext {
  contextWindow?: number | null
  pressureTokens?: number | null
  projectedTokens?: number | null
}

export interface NativeInfo {
  context?: NativeContext | null
  models: ModelChoice[]
  model?: string | null
  provider?: string | null
  effort?: string | null
  permission?: 'danger-full-access' | 'workspace-write' | 'read-only' | 'auto' | string | null
  plan?: string | null
  serviceTier?: string | null
  limits?: LimitWindow[] | null
  activity?: SessionMetrics['activity']
  goal?: NativeGoal | null
  notes?: string[] | null
}

export interface Usage {
  input?: number | null
  output?: number | null
  cached?: number | null
  window?: number | null
}

export interface SessionMetrics {
  activity?: {
    turns?: number | null
    steps?: number | null
    turnMs?: number | null
    llmMs?: number | null
    toolMs?: number | null
    ttftMs?: number | null
    ttftSteps?: number | null
    decodeTokens?: number | null
    decodeMs?: number | null
    decodeBasis?: string | null
  } | null
  tokens?: {
    total?: number | null
    prompt?: number | null
    cost?: number | null
    currency?: string | null
    partial?: boolean | null
    unpriced?: number | boolean | null
    counts?: Record<string, number> | null
    fees?: Record<string, number> | null
    missing?: string[] | null
  } | null
  context?: {
    used?: number | null
    window?: number | null
    ratio?: number | null
    source?: string | null
    systemTokens?: number | null
    toolsTokens?: number | null
    messageTokens?: number | null
  } | null
}

export interface Event {
  kind: 'user' | 'assistant' | 'tool' | 'summary' | 'activity' | 'attachment' | string
  text: string
  truncated: boolean
  images?: ImageReference[] | null
  at?: number | null
  turnId?: string | null
  turnDurationMs?: number | null
  model?: string | null
  activityType?: string | null
  toolName?: string | null
  command?: string | null
  subject?: string | null
  summary?: string | null
  diff?: string | null
  added?: number | null
  removed?: number | null
  exitCode?: number | null
  fromUser?: boolean | null
  todos?: TodoTask[] | null
}

export interface History {
  revision?: string | null
  items: Event[]
  total: number
  start: number
  usage?: Usage | null
  goal?: NativeGoal | null
  quota?: NativeQuota | null
  todos?: TodoTask[] | null
  pendingQuestions?: PendingQuestionBatch[] | null
  metrics?: SessionMetrics | null
}

export interface LiveDelta {
  host: string
  agent: string
  id: string
  text: string
  reasoning: string
  active: boolean
}

export interface DraftImage {
  id: string
  name: string
  mediaType: string
  data: string
}

export interface DraftFile {
  id: string
  name: string
  mediaType: string
  size: number
  data: string
}

export interface PickedAttachments {
  images: Array<{ name: string; mediaType: string; data: string }>
  files: Array<{ name: string; mediaType: string; size: number; data: string }>
  skipped: string[]
}

export interface QuotaWindow {
  label: string
  detail?: string | null
  group?: string | null
  groupDetail?: string | null
  usedPercent: number
  remainingPercent: number
  windowDurationMins?: number | null
  resetsAt?: number | null
}

export interface AgentQuota {
  agent: 'Codex' | 'Antigravity' | 'Claude Code' | string
  host?: string
  plan?: string | null
  status: 'ok' | 'pending' | 'empty'
  windows: QuotaWindow[]
  resetCredits?: number | null
  note?: string | null
  fetchedAt?: number
}

export interface QuotaSnapshot {
  fetchedAt: number
  items: AgentQuota[]
}

export interface TurnOptions {
  provider?: string
  model?: string
  effort?: string
  serviceTier?: string
  permission?: 'danger-full-access' | 'workspace-write' | 'read-only' | 'auto'
}

export interface GlobalSearchHit {
  host: string
  agent: string
  id: string
  title: string
  project: string
  updated: number
  snippet: string
  count: number
}

export interface GlobalSearchResult {
  hits: GlobalSearchHit[]
  scanned: number
  truncated?: boolean
}

export interface InSessionSearchResult {
  hits: Array<{ index: number; snippet: string }>
  total: number
  truncated?: boolean
}

export interface ChangeFile {
  path: string
  previous?: string | null
  added?: number | null
  removed?: number | null
  binary?: boolean | null
  untracked?: boolean | null
}

export interface ChangeIndex {
  branch: string
  bases: string[]
  base?: string | null
  note?: string | null
  errorKind?: 'missing' | 'not_git' | string | null
  checkedPath?: string | null
  files: ChangeFile[]
}

export interface ChangePatch {
  patch: string
  truncated: boolean
}

export interface RemoteDirEntry {
  name: string
  isDir: boolean
  size?: number | null
  mtime?: number | null
}

export interface RemoteFilePayload {
  kind: 'text' | 'image' | 'pdf' | 'binary' | 'dir' | 'directory' | string
  path: string
  text?: string | null
  data?: string | null
  mediaType?: string | null
  truncated?: boolean | null
  size?: number | null
  entries?: string[] | null
  items?: RemoteDirEntry[] | null
}

export interface CodeComment {
  title: string
  body: string
  file: string
  start: number
  end: number
  priority?: number | null
}

export interface FilePreviewTarget {
  host: string
  path: string
  root: string
  line?: number | null
  endLine?: number | null
  comments?: CodeComment[]
  activeCommentIndex?: number
}

export interface HtmlPreviewSession {
  url: string
  previewId: string
  resolvedPath: string
  scopeDir: string
  host: string
}

export interface HtmlFileContentResult {
  ok: boolean
  path?: string
  size?: number
  html?: string
  error?: string
}

export interface RemoteDirectory {
  path: string
  parent: string
  folders: string[]
}

export interface PriceSpec {
  currency: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  cacheWrite5m?: number | null
  cacheWrite1h?: number | null
  tiers?: Array<{
    abovePromptTokens: number
    input?: number | null
    output?: number | null
    cacheRead?: number | null
    cacheWrite?: number | null
  }> | null
}

export interface TeamNode {
  sessionKey: string
  host: string
  agent: string
  sessionId: string
  alias: string
  role?: string
  parentKey: string | null
  depth: number
  project?: string
  allowSubspawn?: boolean
  addedAt: number
}

export interface TeamDispatch {
  id: string
  fromAlias: string
  fromKey: string
  toAlias: string
  toKey: string
  turn: number
  direction?: 'downward' | 'upward'
  isSubagentTurn?: boolean
  text: string
  status:
    | 'submitting'
    | 'running'
    | 'completed'
    | 'question'
    | 'paused'
    | 'timeout'
    | 'queued'
    | 'delivered'
    | 'failed'
  replySummary?: string
  startedAt: number
  finishedAt?: number
}

export interface AgentTeam {
  id: string
  title: string
  host: string
  rootKey: string
  status: 'active' | 'paused' | 'completed' | 'exhausted'
  workerMode: 'auto' | 'manual'
  allowedAgents: string[]
  workerModelDefaults?: Record<string, Record<string, string>>
  defaultProject?: string
  nodes: TeamNode[]
  dispatches?: TeamDispatch[]
  maxTurns: number | null
  usedTurns: number
  subagentTurns?: number
  maxDepth: number
  maxNodes: number | null
  allowSubspawn: boolean
  questionPolicy: 'parent_first' | 'ask_human'
  completionSummary?: string
  createdAt: number
  updatedAt: number
}

export interface TeamCreateInput {
  title?: string
  host: string
  workerMode: 'auto' | 'manual'
  allowedAgents?: string[]
  workerModelDefaults?: Record<string, Record<string, string>>
  lead: {
    agent: string
    project: string
    role?: string
    sessionId?: string
    options?: Record<string, string>
  }
  workers?: Array<{
    alias: string
    role?: string
    host?: string
    agent: string
    project?: string
    sessionId?: string
    options?: Record<string, string>
  }>
  task: string
  maxTurns: number | null
  maxDepth: number
  maxNodes: number | null
  allowSubspawn: boolean
  questionPolicy: 'parent_first' | 'ask_human'
}

export interface TeamExtendTurnsInput {
  host: string
  teamId: string
  delta?: number
  unlimitedTurns?: boolean
}

export interface TeamUpdateConfigInput {
  host: string
  teamId: string
  allowedAgents?: string[]
  workerModelDefaults?: Record<string, Record<string, string>>
  maxNodes?: number | null
  unlimitedNodes?: boolean
  maxDepth?: number
}

export interface AppSettings {
  hosts: string[]
  appearance: 'system' | 'light' | 'dark'
  readingSize: number
  wideReading: boolean
  notifyReplies: boolean
  notifyQuestions?: boolean
  notifyPreview?: boolean
  notifySound?: boolean
  notifyWebhooks?: string[]
  dockBadge: boolean
  pins: string[]
  hidden: string[]
  unread: string[]
  archived: string[]
  unarchived?: string[]
  sidebarMode: 'recent' | 'grouped'
  browseOrder: string
  sidebarWidth?: number
  rightPaneWidth?: number
  newDraft: {
    host: string
    agent: string
    project: string
    message: string
  }
}

export function sessionKey(s: Pick<Session, 'host' | 'agent' | 'id'>): string {
  return `${s.host}\u001f${s.agent}\u001f${s.id}`
}

export function machineLabel(host: string): string {
  return host === 'local' ? '本机' : host
}

export function folderName(project: string): string {
  if (!project) return '无项目'
  const parts = project.replace(/\/+$/, '').split('/')
  return parts[parts.length - 1] || project
}

export function canControlSession(s: Session): boolean {
  return (SUPPORTED_AGENTS as readonly string[]).includes(s.agent)
}

export function canSteerSession(s: Session): boolean {
  return s.agent === 'Codex' || s.agent === 'DeepSeek Harness' || s.agent === 'Antigravity'
}

export function isEmptySession(s: Session): boolean {
  return s.title.startsWith('新会话（尚无消息）')
}

export function isSessionArchived(
  s: Pick<Session, 'host' | 'agent' | 'id' | 'archived'>,
  archivedKeys: ReadonlySet<string>,
  unarchivedKeys?: ReadonlySet<string>
): boolean {
  const k = sessionKey(s)
  if (archivedKeys.has(k)) return true
  if (s.archived === true && !(unarchivedKeys && unarchivedKeys.has(k))) return true
  return false
}

export interface TeamWorkerMatcher {
  keys: Set<string>
  idPairs: Set<string>
}

export function collectTeamWorkerMatcher(teams: AgentTeam[]): TeamWorkerMatcher {
  const keys = new Set<string>()
  const idPairs = new Set<string>()
  for (const t of teams || []) {
    for (const n of t.nodes || []) {
      if ((n.depth ?? 0) >= 1) {
        const pair = `${n.agent}\u001f${n.sessionId}`
        if (n.sessionKey) keys.add(n.sessionKey)
        keys.add(`${t.host}\u001f${pair}`)
        idPairs.add(pair)
      }
    }
  }
  return { keys, idPairs }
}

export function isTeamWorkerSession(
  s: Pick<Session, 'host' | 'agent' | 'id'>,
  matcher: TeamWorkerMatcher
): boolean {
  return matcher.keys.has(sessionKey(s)) || matcher.idPairs.has(`${s.agent}\u001f${s.id}`)
}
