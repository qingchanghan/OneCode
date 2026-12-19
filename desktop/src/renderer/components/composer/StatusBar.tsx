import React, { useEffect, useRef, useState } from 'react'
import { ChevronUp } from 'lucide-react'
import type { SessionMetrics } from '@shared/types'
import { compactDuration, compactTokens, formatCurrency } from '@shared/format'

const TOKEN_ROWS: Array<[string, string, string]> = [
  ['input', '未缓存输入', '#7385B3'],
  ['cacheRead', '缓存读取', '#8CB39E'],
  ['cacheWrite', '缓存写入', '#DB9E59'],
  ['cacheWriteUnknown', '缓存写入 · 时长未知', '#DB9E59'],
  ['cacheWrite5m', '缓存写入 · 5 分钟', '#DB9E59'],
  ['cacheWrite1h', '缓存写入 · 60 分钟', '#C7804D'],
  ['output', '输出', '#6B66AD']
]

const ContextDonut: React.FC<{ ratio: number; size?: number }> = ({ ratio, size = 13 }) => {
  const clamped = Math.max(0, Math.min(1, ratio))
  const r = (size - 3) / 2
  const circ = 2 * Math.PI * r
  const stroke = clamped > 0.85 ? 'var(--error)' : clamped > 0.65 ? 'var(--warn)' : 'var(--ok)'
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="-rotate-90 shrink-0">
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--border-strong)" strokeWidth="2.2" />
      <circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        stroke={stroke}
        strokeWidth="2.2"
        strokeDasharray={circ}
        strokeDashoffset={circ * (1 - Math.max(0.03, clamped))}
        strokeLinecap="butt"
      />
    </svg>
  )
}

function fmtPercent(ratio: number): string {
  if (ratio > 0 && ratio < 0.005) return '<1%'
  if (ratio < 1 && ratio >= 0.995) return '>99%'
  return `${Math.round(ratio * 100)}%`
}

export const StatusBar: React.FC<{ metrics?: SessionMetrics | null; agent: string }> = ({ metrics, agent }) => {
  const [open, setOpen] = useState(false)
  const boxRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const close = (e: MouseEvent): void => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false)
    }
    window.addEventListener('mousedown', close)
    return () => window.removeEventListener('mousedown', close)
  }, [])

  useEffect(() => {
    return window.onecode.onTourCommand(({ cmd }) => {
      if (cmd === 'stats') setOpen(true)
    })
  }, [])

  const ctx = metrics?.context
  const tokens = metrics?.tokens
  const act = metrics?.activity
  const counts = tokens?.counts || null
  const fees = tokens?.fees || null
  const missing = new Set(tokens?.missing || [])

  const ratio =
    typeof ctx?.ratio === 'number' && Number.isFinite(ctx.ratio)
      ? ctx.ratio
      : ctx?.used != null && ctx?.window && ctx.window > 0
        ? ctx.used / ctx.window
        : null

  const meanTtftMs =
    act?.ttftMs != null && act?.ttftSteps != null && act.ttftSteps > 0 ? act.ttftMs / act.ttftSteps : null
  const tps =
    act?.decodeTokens != null && act?.decodeMs != null && act.decodeMs > 0
      ? (1000 * act.decodeTokens) / act.decodeMs
      : null
  const tpsIsEstimate = act?.decodeBasis === 'response'

  const costVal = typeof tokens?.cost === 'number' && Number.isFinite(tokens.cost) ? tokens.cost : null
  const hasUnpriced =
    Boolean(tokens?.partial) ||
    (typeof tokens?.unpriced === 'number' ? tokens.unpriced > 0 : Boolean(tokens?.unpriced))
  const unpricedCount = typeof tokens?.unpriced === 'number' ? tokens.unpriced : 0

  const cacheHit =
    counts && typeof counts.cacheRead === 'number' && tokens?.prompt && tokens.prompt > 0
      ? counts.cacheRead / tokens.prompt
      : null

  const availableTokenRows = counts
    ? TOKEN_ROWS.filter(([k]) => {
        const v = counts[k]
        return typeof v === 'number' && (v > 0 || k === 'input' || k === 'output')
      })
    : []

  const hasAny =
    act?.turns != null || tps != null || tokens?.total != null || costVal != null || ratio != null

  if (!hasAny) {
    return <div className="h-[18px]" />
  }

  const isSubscription = ['Codex', 'Claude Code', 'Antigravity'].includes(agent)

  // Context composition segments (system / tools / messages)
  const ctxSegments =
    ctx && (ctx.systemTokens || ctx.toolsTokens || ctx.messageTokens)
      ? [
          { label: '系统', val: ctx.systemTokens || 0, color: '#7385B3' },
          { label: '工具', val: ctx.toolsTokens || 0, color: '#8CB39E' },
          { label: '对话', val: ctx.messageTokens || 0, color: '#6B66AD' }
        ].filter((s) => s.val > 0)
      : []
  const ctxSegTotal = ctxSegments.reduce((a, b) => a + b.val, 0)

  return (
    <div className="relative flex justify-center" ref={boxRef}>
      {/* DSH-style always-visible bottom summary strip: turns · TPS · tokens · cost · context */}
      <button
        onClick={() => setOpen((v) => !v)}
        className="min-h-[22px] max-w-full px-2.5 py-0.5 rounded-full inline-flex flex-wrap items-center justify-center gap-x-2.5 gap-y-0.5 text-[11.5px] hover:bg-[var(--hover)] tabular-nums transition-colors"
        style={{ color: 'var(--text-3)' }}
      >
        {act?.turns != null && (
          <span className="whitespace-nowrap shrink-0">
            {act.turns} 轮{act.steps ? ` · ${act.steps} 步` : ''}
          </span>
        )}
        {tps != null && (
          <span className="whitespace-nowrap shrink-0">
            {tpsIsEstimate ? '≈' : ''}
            {Math.round(tps)} tok/s
          </span>
        )}
        {tokens?.total != null && <span className="whitespace-nowrap shrink-0">{compactTokens(tokens.total)} tok</span>}
        {cacheHit != null && <span className="whitespace-nowrap shrink-0">缓存命中 {fmtPercent(cacheHit)}</span>}
        {costVal != null ? (
          <span className="whitespace-nowrap shrink-0">
            {hasUnpriced ? '≥ ' : ''}
            {formatCurrency(costVal, tokens?.currency)}
          </span>
        ) : isSubscription && tokens?.total != null ? (
          <span className="whitespace-nowrap shrink-0">订阅制</span>
        ) : null}
        {ratio != null && (
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap shrink-0">
            <ContextDonut ratio={ratio} size={12.5} />
            <span>
              {ctx?.source === 'composition' ? '≈' : ''}
              {fmtPercent(ratio)}
            </span>
          </span>
        )}
        <ChevronUp
          size={11}
          className="transition-transform shrink-0"
          style={{ transform: open ? 'rotate(180deg)' : undefined }}
        />
      </button>

      {open && (
        <div
          className="absolute bottom-8 left-1/2 -translate-x-1/2 w-[380px] max-w-[92vw] rounded-[13px] p-4 border z-50 text-[12px] space-y-3.5 max-h-[72vh] overflow-y-auto"
          style={{
            background: 'var(--raised)',
            borderColor: 'var(--border-strong)',
            boxShadow: 'var(--shadow-float)'
          }}
        >
          {/* Headline cost + context */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <div className="text-[11px]" style={{ color: 'var(--text-3)' }}>
                {costVal != null ? '估算费用' : isSubscription ? '订阅制用量' : 'Token 用量'}
              </div>
              <div className="text-[20px] font-semibold tabular-nums leading-tight mt-0.5">
                {costVal != null
                  ? `${hasUnpriced ? '≥ ' : ''}${formatCurrency(costVal, tokens?.currency)}`
                  : tokens?.total != null
                    ? `${compactTokens(tokens.total)} tok`
                    : '—'}
              </div>
            </div>
            <div>
              <div className="text-[11px]" style={{ color: 'var(--text-3)' }}>
                上下文
              </div>
              <div className="inline-flex items-center gap-2 text-[20px] font-semibold tabular-nums leading-tight mt-0.5">
                {ratio != null && <ContextDonut ratio={ratio} size={18} />}
                <span>{ratio != null ? `${ctx?.source === 'composition' ? '≈' : ''}${fmtPercent(ratio)}` : '—'}</span>
              </div>
            </div>
          </div>

          {/* Activity metrics */}
          {act && (act.turns != null || act.steps != null || act.turnMs != null || act.llmMs != null || meanTtftMs != null || tps != null) && (
            <div className="space-y-1.5 pt-2.5 border-t" style={{ borderColor: 'var(--border)' }}>
              <div className="text-[11.5px] font-semibold" style={{ color: 'var(--text-1)' }}>
                会话统计
              </div>
              {(act.turns != null || act.steps != null) && (
                <div className="flex justify-between tabular-nums">
                  <span style={{ color: 'var(--text-3)' }}>会话进度</span>
                  <span>
                    {[act.turns != null ? `${act.turns} 轮` : null, act.steps != null ? `${act.steps} 步` : null]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </div>
              )}
              {act.turnMs != null && act.turnMs > 0 && (
                <div className="flex justify-between tabular-nums">
                  <span style={{ color: 'var(--text-3)' }}>已记录轮次总用时</span>
                  <span>{compactDuration(act.turnMs)}</span>
                </div>
              )}
              {act.llmMs != null && act.llmMs > 0 && (
                <div className="flex justify-between tabular-nums">
                  <span style={{ color: 'var(--text-3)' }}>{tpsIsEstimate ? '模型请求用时' : '模型用时'}</span>
                  <span>{compactDuration(act.llmMs)}</span>
                </div>
              )}
              {act.toolMs != null && act.toolMs > 0 && (
                <div className="flex justify-between tabular-nums">
                  <span style={{ color: 'var(--text-3)' }}>工具调用用时</span>
                  <span>{compactDuration(act.toolMs)}</span>
                </div>
              )}
              {meanTtftMs != null && meanTtftMs > 0 ? (
                <div className="flex justify-between tabular-nums">
                  <span style={{ color: 'var(--text-3)' }}>平均首 Token 延迟（TTFT）</span>
                  <span>{(meanTtftMs / 1000).toFixed(1)} 秒</span>
                </div>
              ) : agent === 'Codex' && tps != null ? (
                <div className="flex justify-between">
                  <span style={{ color: 'var(--text-3)' }}>平均首 Token 延迟（TTFT）</span>
                  <span style={{ color: 'var(--text-3)' }}>Codex 日志未记录</span>
                </div>
              ) : null}
              {tps != null && (
                <div className="flex justify-between tabular-nums">
                  <span style={{ color: 'var(--text-3)' }}>
                    输出速度（TPS）{tpsIsEstimate ? ' · 含首字等待' : ''}
                  </span>
                  <span>
                    {tpsIsEstimate ? '≈ ' : ''}
                    {tps.toFixed(1)} tok/s
                  </span>
                </div>
              )}
            </div>
          )}

          {/* Token & itemized fee breakdown */}
          {tokens && (tokens.total != null || availableTokenRows.length > 0) && (
            <div className="space-y-2 pt-2.5 border-t" style={{ borderColor: 'var(--border)' }}>
              <div className="flex justify-between items-baseline">
                <span className="text-[11.5px] font-semibold" style={{ color: 'var(--text-1)' }}>
                  Token 用量与费用明细
                </span>
                {tokens.total != null && (
                  <span className="text-[11.5px] tabular-nums" style={{ color: 'var(--text-2)' }} title={`${tokens.total.toLocaleString()} tok`}>
                    {compactTokens(tokens.total)} tok
                  </span>
                )}
              </div>

              {cacheHit != null && (
                <div className="flex justify-between tabular-nums">
                  <span style={{ color: 'var(--text-3)' }}>缓存命中率</span>
                  <span>{fmtPercent(cacheHit)}</span>
                </div>
              )}

              {availableTokenRows.length > 0 && (
                <div className="space-y-1.5 pt-0.5 tabular-nums">
                  {availableTokenRows.map(([k, label, color]) => {
                    const count = counts?.[k] ?? 0
                    const fee = fees?.[k]
                    const isMissing = missing.has(k)
                    return (
                      <div key={k} className="grid grid-cols-[1fr_auto_auto] items-baseline gap-3">
                        <span className="inline-flex items-center gap-1.5 min-w-0" style={{ color: 'var(--text-2)' }}>
                          <span className="w-2 h-2 rounded-full shrink-0" style={{ background: color }} />
                          <span className="truncate">{label}</span>
                        </span>
                        <span className="text-right" title={`${count.toLocaleString()} tok`}>
                          {compactTokens(count)} tok
                        </span>
                        <span className="text-right min-w-[64px]" style={{ color: fee != null ? 'var(--text-1)' : 'var(--text-3)' }}>
                          {fee != null && tokens.currency
                            ? `${formatCurrency(fee, tokens.currency)}${isMissing ? '*' : ''}`
                            : isMissing
                              ? '未计价'
                              : ''}
                        </span>
                      </div>
                    )
                  })}
                </div>
              )}

              {/* Stacked fee share bar */}
              {fees && costVal != null && costVal > 0 && (
                <div className="h-1.5 rounded-full overflow-hidden flex gap-[1px]" style={{ background: 'var(--subtle)' }}>
                  {availableTokenRows.map(([k, , color]) => {
                    const f = fees[k] || 0
                    if (f <= 0) return null
                    return <div key={k} style={{ width: `${(f / costVal) * 100}%`, background: color }} />
                  })}
                </div>
              )}

              {unpricedCount > 0 && (
                <div className="text-[11px]" style={{ color: 'var(--text-3)' }}>
                  注：{unpricedCount} 次调用缺少完整计价数据（合计费用以 ≥ 标示）。
                </div>
              )}
            </div>
          )}

          {/* Context window composition */}
          {ctx && ctx.used != null && ctx.window != null && (
            <div className="space-y-1.5 pt-2.5 border-t" style={{ borderColor: 'var(--border)' }}>
              <div className="flex justify-between tabular-nums text-[11.5px]">
                <span className="font-semibold" style={{ color: 'var(--text-1)' }}>
                  上下文占用
                </span>
                <span style={{ color: 'var(--text-2)' }}>
                  {ctx.source === 'composition' ? '≈ ' : ''}
                  {compactTokens(ctx.used)} / {compactTokens(ctx.window)} tok
                </span>
              </div>
              {ctxSegments.length > 0 && ctxSegTotal > 0 ? (
                <>
                  <div className="h-2 rounded-full overflow-hidden flex gap-[1px]" style={{ background: 'var(--subtle)' }}>
                    {ctxSegments.map((s) => (
                      <div key={s.label} style={{ width: `${Math.min(100, (s.val / ctx.window!) * 100)}%`, background: s.color }} />
                    ))}
                  </div>
                  <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] tabular-nums" style={{ color: 'var(--text-3)' }}>
                    {ctxSegments.map((s) => (
                      <span key={s.label} className="inline-flex items-center gap-1">
                        <span className="w-2 h-2 rounded-full" style={{ background: s.color }} />
                        <span>
                          {s.label} {compactTokens(s.val)}
                        </span>
                      </span>
                    ))}
                  </div>
                </>
              ) : (
                <div className="h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--subtle)' }}>
                  <div
                    className="h-full rounded-full"
                    style={{
                      width: `${Math.min(100, Math.round((ctx.used / ctx.window) * 100))}%`,
                      background: 'var(--accent)'
                    }}
                  />
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
