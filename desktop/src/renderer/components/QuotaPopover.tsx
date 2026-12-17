import React from 'react'
import { Gift, RefreshCw, X } from 'lucide-react'
import type { AgentQuota, QuotaSnapshot, QuotaWindow } from '@shared/types'
import { AccentSpinner, AgentMark } from './AgentMark'

type DisplayQuotaWindow = QuotaWindow & {
  group?: string | null
  groupDetail?: string | null
}

function stripGroupPrefix(label: string, group?: string | null): string {
  const g = (group || '').trim()
  if (!g) return label
  const prefix = `${g} · `
  if (label.startsWith(prefix)) {
    return label.slice(prefix.length).trim() || label
  }
  return label
}

function renderQuotaWindowRow(w: DisplayQuotaWindow, idx: number, displayLabel: string) {
  const rem = Math.max(
    0,
    Math.min(100, typeof w.remainingPercent === 'number' ? w.remainingPercent : 100 - w.usedPercent)
  )
  const color = barColor(rem)
  const resetText = formatResetCountdown(w.resetsAt)
  return (
    <div key={`${w.label}-${idx}`} className="space-y-1">
      <div className="flex items-baseline justify-between gap-2 text-[11.5px]">
        <div className="min-w-0 truncate">
          <span className="font-medium" style={{ color: 'var(--text-1)' }}>
            {displayLabel}
          </span>
          {w.detail && (
            <span className="ml-1 text-[10.5px]" style={{ color: 'var(--text-3)' }}>
              {w.detail}
            </span>
          )}
        </div>
        <div className="flex items-baseline gap-1.5 shrink-0 tabular-nums">
          <span className="font-semibold" style={{ color }}>
            余 {Math.round(rem)}%
          </span>
          {resetText && (
            <span className="text-[10px]" style={{ color: 'var(--text-3)' }}>
              {resetText}
            </span>
          )}
        </div>
      </div>
      <div
        className="w-full h-[5px] rounded-full overflow-hidden"
        style={{ background: 'color-mix(in srgb, var(--border-strong) 70%, transparent)' }}
      >
        <div
          className="h-full rounded-full transition-all duration-300"
          style={{ width: `${Math.max(2, rem)}%`, background: color }}
        />
      </div>
    </div>
  )
}

function formatResetCountdown(resetsAt?: number | null): string {
  if (!resetsAt || !Number.isFinite(resetsAt)) return ''
  const diffSec = Math.max(0, Math.floor(resetsAt - Date.now() / 1000))
  if (diffSec < 60) return '即将重置'
  const mins = Math.floor(diffSec / 60)
  if (mins < 60) return `${mins} 分钟后重置`
  const hours = Math.floor(mins / 60)
  const remMins = mins % 60
  if (hours < 24) return remMins >= 10 ? `${hours}h ${remMins}m 后重置` : `${hours} 小时后重置`
  const days = Math.floor(hours / 24)
  const remHours = hours % 24
  return remHours >= 2 ? `${days}天 ${remHours}h 后重置` : `${days} 天后重置`
}

function formatAge(fetchedAt?: number): string {
  if (!fetchedAt) return ''
  const sec = Math.max(0, Math.floor(Date.now() / 1000 - fetchedAt))
  if (sec < 45) return '刚刚'
  if (sec < 3600) return `${Math.floor(sec / 60)} 分钟前`
  return `${Math.floor(sec / 3600)} 小时前`
}

function barColor(remPct: number): string {
  if (remPct <= 15) return 'var(--error)'
  if (remPct <= 35) return 'var(--warn)'
  return 'var(--ok)'
}

export function lowestQuotaRemaining(snapshot: QuotaSnapshot | null): number | null {
  if (!snapshot?.items?.length) return null
  let min: number | null = null
  for (const item of snapshot.items) {
    for (const w of item.windows || []) {
      const rem = typeof w.remainingPercent === 'number' ? w.remainingPercent : Math.max(0, 100 - w.usedPercent)
      if (min === null || rem < min) min = rem
    }
  }
  return min
}

export const QuotaPopover: React.FC<{
  snapshot: QuotaSnapshot | null
  loading: boolean
  onRefresh: () => void
  onClose: () => void
}> = ({ snapshot, loading, onRefresh, onClose }) => {
  const items: AgentQuota[] = snapshot?.items || []

  return (
    <div
      className="absolute left-2 bottom-11 w-[312px] max-w-[calc(100vw-20px)] max-h-[75vh] overflow-y-auto rounded-[12px] p-2.5 z-50 border text-[12px] space-y-2"
      style={{
        background: 'var(--raised)',
        borderColor: 'var(--border-strong)',
        boxShadow: 'var(--shadow-float)'
      }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="flex items-center justify-between px-1">
        <div className="flex items-center gap-1.5">
          <span className="text-[12.5px] font-semibold">订阅余量</span>
          {snapshot?.fetchedAt && (
            <span className="text-[10.5px]" style={{ color: 'var(--text-3)' }}>
              {formatAge(snapshot.fetchedAt)}
            </span>
          )}
        </div>
        <div className="flex items-center gap-0.5">
          <button
            onClick={onRefresh}
            disabled={loading}
            title="刷新订阅余量"
            className="w-6 h-6 rounded-[6px] flex items-center justify-center hover:bg-[var(--hover)] disabled:opacity-50"
            style={{ color: 'var(--text-2)' }}
          >
            {loading ? <AccentSpinner size={11} /> : <RefreshCw size={12} />}
          </button>
          <button
            onClick={onClose}
            className="w-6 h-6 rounded-[6px] flex items-center justify-center hover:bg-[var(--hover)]"
            style={{ color: 'var(--text-3)' }}
          >
            <X size={12} />
          </button>
        </div>
      </div>

      {loading && items.length === 0 ? (
        <div className="py-5 flex items-center justify-center gap-2 text-[12px]" style={{ color: 'var(--text-3)' }}>
          <AccentSpinner size={12} />
          <span>正在读取各 Harness 实时额度…</span>
        </div>
      ) : items.length === 0 ? (
        <div className="py-4 px-2 text-center text-[11.5px]" style={{ color: 'var(--text-3)' }}>
          暂未检测到在线的订阅制 Harness
        </div>
      ) : (
        <div className="space-y-1.5">
          {items.map((item) => (
            <div
              key={item.agent}
              className="p-2.5 rounded-[9px] border space-y-2"
              style={{ background: 'var(--subtle)', borderColor: 'var(--border)' }}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 min-w-0">
                  <AgentMark agent={item.agent} size={14} />
                  <span className="font-semibold text-[12.5px] truncate">{item.agent}</span>
                  {item.plan && (
                    <span
                      className="px-1.5 py-0.5 rounded-[5px] text-[10px] font-medium shrink-0"
                      style={{ background: 'var(--raised)', color: 'var(--text-2)' }}
                    >
                      {item.plan}
                    </span>
                  )}
                </div>
                {item.resetCredits && item.resetCredits > 0 ? (
                  <span
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[5px] text-[10px] font-medium shrink-0"
                    style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                    title="可用免费额度重置券"
                  >
                    <Gift size={10} />
                    <span>{item.resetCredits} 次重置</span>
                  </span>
                ) : null}
              </div>

              {item.windows.length > 0 ? (() => {
                const displayWindows = item.windows as DisplayQuotaWindow[]
                const hasGroups = displayWindows.some((w) => Boolean(w.group && w.group.trim()))
                if (!hasGroups) {
                  return (
                    <div className="space-y-2">
                      {displayWindows.map((w, idx) => renderQuotaWindowRow(w, idx, w.label))}
                    </div>
                  )
                }
                const grouped: Array<{ name: string; detail?: string | null; windows: DisplayQuotaWindow[] }> = []
                const byName = new Map<string, { name: string; detail?: string | null; windows: DisplayQuotaWindow[] }>()
                for (const w of displayWindows) {
                  const gName = (w.group || '').trim() || '其他'
                  let entry = byName.get(gName)
                  if (!entry) {
                    entry = { name: gName, detail: w.groupDetail || null, windows: [] }
                    byName.set(gName, entry)
                    grouped.push(entry)
                  } else if (!entry.detail && w.groupDetail) {
                    entry.detail = w.groupDetail
                  }
                  entry.windows.push(w)
                }
                return (
                  <div className="space-y-2.5">
                    {grouped.map((g, gIdx) => (
                      <div
                        key={`${g.name}-${gIdx}`}
                        className={gIdx > 0 ? 'pt-2 border-t space-y-1.5' : 'space-y-1.5'}
                        style={gIdx > 0 ? { borderColor: 'var(--border)' } : undefined}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span
                            className="text-[11px] font-semibold tracking-tight truncate"
                            style={{ color: 'var(--text-2)' }}
                            title={g.detail || undefined}
                          >
                            {g.name}
                          </span>
                        </div>
                        <div className="space-y-1.5">
                          {g.windows.map((w, idx) =>
                            renderQuotaWindowRow(w, idx, stripGroupPrefix(w.label, g.name))
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )
              })() : (
                <div className="text-[11px] leading-snug" style={{ color: 'var(--text-3)' }}>
                  {item.note || '当前账号暂无周期额度限制数据'}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
