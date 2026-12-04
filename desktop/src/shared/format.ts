import { Session, folderName, machineLabel } from './types'

/** Inserts a clean hair/regular space between CJK and Latin/digit boundaries for crisp titles. */
export function titleSpacing(raw: string): string {
  if (!raw) return ''
  return raw
    .replace(/([\u4e00-\u9fff])([A-Za-z0-9])/g, '$1 $2')
    .replace(/([A-Za-z0-9])([\u4e00-\u9fff])/g, '$1 $2')
}

export function shortTitle(s: Pick<Session, 'title' | 'id'>): string {
  let t = (s.title || s.id).replace(/\s+/g, ' ').trim()
  if (t.length > 90) t = t.slice(0, 90) + '…'
  return titleSpacing(t)
}

export function shortProjectPath(project: string): string {
  const p = project.trim().replace(/\/+$/, '')
  if (!p) return '未选择目录'
  const parts = p.split('/').filter(Boolean)
  return parts.length > 2 ? parts.slice(-2).join('/') : p
}

export type TimeBucket = 'today' | 'yesterday' | 'week' | 'month' | 'older'

export const TIME_BUCKETS: Array<{ id: TimeBucket; label: string }> = [
  { id: 'today', label: '今天' },
  { id: 'yesterday', label: '昨天' },
  { id: 'week', label: '近 7 天' },
  { id: 'month', label: '近 30 天' },
  { id: 'older', label: '更早' }
]

export function bucketOf(ms: number): TimeBucket {
  const date = new Date(ms)
  const now = new Date()
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const startYesterday = startToday - 86_400_000
  if (ms >= startToday) return 'today'
  if (ms >= startYesterday) return 'yesterday'
  const days = (Date.now() - date.getTime()) / 86_400_000
  if (days < 7) return 'week'
  if (days < 30) return 'month'
  return 'older'
}

export function relativeStamp(ms: number): string {
  if (!ms) return ''
  const now = Date.now()
  const diffSec = Math.max(0, Math.floor((now - ms) / 1000))
  const date = new Date(ms)
  const nowDate = new Date(now)
  const startToday = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime()
  const startYesterday = startToday - 86_400_000
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  if (ms >= startToday) {
    if (diffSec < 60) return '刚刚'
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`
    return `${hh}:${mm}`
  }
  if (ms >= startYesterday) return `${hh}:${mm}`
  const days = (now - ms) / 86_400_000
  if (days < 7) {
    return ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][date.getDay()]
  }
  if (date.getFullYear() === nowDate.getFullYear()) {
    return `${date.getMonth() + 1}月${date.getDate()}日`
  }
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`
}

export function compactDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1000) return `${(ms / 1000).toFixed(1)} 秒`
  const totalSec = Math.floor(ms / 1000)
  if (totalSec < 60) return `${totalSec} 秒`
  const min = Math.floor(totalSec / 60)
  const sec = totalSec % 60
  if (min < 60) return sec > 0 ? `${min} 分 ${sec} 秒` : `${min} 分钟`
  const hr = Math.floor(min / 60)
  const remMin = min % 60
  return remMin > 0 ? `${hr} 小时 ${remMin} 分` : `${hr} 小时`
}

export function compactTokens(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1).replace(/\.0$/, '')}B`
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}K`
  return String(n)
}

export function formatCurrency(amount: number | null | undefined, currency?: string | null): string {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return ''
  const cur = currency || 'CNY'
  const sym = cur === 'CNY' ? '¥' : cur === 'USD' ? '$' : cur === 'EUR' ? '€' : `${cur} `
  if (amount >= 100) return `${sym}${amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
  if (amount >= 1) return `${sym}${amount.toFixed(2)}`
  if (amount >= 0.01) return `${sym}${amount.toFixed(3)}`
  return `${sym}${amount.toFixed(4)}`
}

export function effortLabel(raw?: string | null): string {
  if (!raw) return ''
  const map: Record<string, string> = {
    off: '关闭',
    none: '关闭',
    minimal: '最低',
    low: '低',
    medium: '中',
    high: '高',
    xhigh: '极高',
    max: '最高',
    ultra: '超高',
    priority: '快速',
    fast: '快速',
    ultrafast: '超快',
    __standard: '标准'
  }
  return map[raw] ?? raw
}

export function matchesSessionQuery(s: Session, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase()
  if (!q) return true
  const hay = `${s.title} ${s.project} ${folderName(s.project)} ${s.agent} ${machineLabel(s.host)} ${s.host}`.toLowerCase()
  return q.split(/\s+/).every((part) => hay.includes(part))
}

export interface SessionGroupNode {
  id: string
  label: string
  kind: 'machine' | 'project' | 'agent'
  count: number
  latest: number
  children?: SessionGroupNode[]
  sessions?: Session[]
}

export const BROWSE_ORDERS = [
  { id: '机器|项目', label: '按机器 · 项目' },
  { id: '项目', label: '按项目' },
  { id: '机器|Agent', label: '按机器 · Agent' },
  { id: 'Agent', label: '按 Agent' }
] as const

export function groupSessions(sessions: Session[], order: string): SessionGroupNode[] {
  const dims = order.split('|').filter(Boolean) as Array<'机器' | '项目' | 'Agent'>
  const build = (list: Session[], depth: number, prefix: string): SessionGroupNode[] => {
    const dim = dims[depth]
    const map = new Map<string, { label: string; kind: SessionGroupNode['kind']; items: Session[] }>()
    for (const s of list) {
      let key: string
      let label: string
      let kind: SessionGroupNode['kind']
      if (dim === '机器') {
        key = s.host
        label = machineLabel(s.host)
        kind = 'machine'
      } else if (dim === 'Agent') {
        key = s.agent
        label = s.agent
        kind = 'agent'
      } else {
        key = s.project || '__none__'
        label = folderName(s.project)
        kind = 'project'
      }
      const existing = map.get(key)
      if (existing) existing.items.push(s)
      else map.set(key, { label, kind, items: [s] })
    }
    return [...map.entries()]
      .map(([k, v]) => {
        const id = `${prefix}/${k}`
        const latest = Math.max(...v.items.map((x) => x.updated || 0))
        if (depth + 1 < dims.length) {
          return {
            id,
            label: v.label,
            kind: v.kind,
            count: v.items.length,
            latest,
            children: build(v.items, depth + 1, id)
          }
        }
        return {
          id,
          label: v.label,
          kind: v.kind,
          count: v.items.length,
          latest,
          sessions: v.items
        }
      })
      .sort((a, b) => b.latest - a.latest)
  }
  return build(sessions, 0, 'root')
}
