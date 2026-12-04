import React, { useEffect, useRef, useState } from 'react'
import { ChevronUp } from 'lucide-react'
import type { SessionMetrics } from '@shared/types'
import { compactDuration, compactTokens, formatCurrency } from '@shared/format'

const ContextDonut: React.FC<{ ratio: number; size?: number }> = ({ ratio, size = 14 }) => {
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
        strokeDashoffset={circ * (1 - clamped)}
        strokeLinecap="round"
      />
    </svg>
  )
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

  const ctx = metrics?.context
  const tokens = metrics?.tokens
  const act = metrics?.activity
  const counts = tokens?.counts
  const ratio = ctx?.ratio ?? (ctx?.used && ctx?.window ? ctx.used / ctx.window : null)
  const costVal = typeof tokens?.cost === 'number' && Number.isFinite(tokens.cost) ? tokens.cost : null
  const cacheHit =
    counts && counts.cacheRead != null && tokens?.prompt && tokens.prompt > 0
      ? counts.cacheRead / tokens.prompt
      : null

  if (ratio == null && costVal == null && !tokens?.total) {
    return <div className="h-[18px]" />
  }

  return (
    <div className="relative flex justify-center" ref={boxRef}>
      <button
        onClick={() => setOpen((v) => !v)}
        className="h-[22px] px-2.5 rounded-full inline-flex items-center gap-2 text-[11.5px] hover:bg-[var(--hover)] tabular-nums"
        style={{ color: 'var(--text-3)' }}
      >
        {ratio != null && (
          <span className="inline-flex items-center gap-1.5">
            <ContextDonut ratio={ratio} size={13} />
            <span>{Math.round(ratio * 100)}%</span>
          </span>
        )}
        {costVal != null ? (
          <span>
            {tokens?.partial || tokens?.unpriced ? '≥ ' : ''}
            {formatCurrency(costVal, tokens?.currency)}
          </span>
        ) : tokens?.total ? (
          <span>
            {agent === 'Codex' || agent === 'Claude Code' ? '订阅制 · ' : ''}
            {compactTokens(tokens.total)} tok
          </span>
        ) : null}
        <ChevronUp size={11} className="transition-transform" style={{ transform: open ? 'rotate(180deg)' : undefined }} />
      </button>

      {open && (
        <div
          className="absolute bottom-7 left-1/2 -translate-x-1/2 w-[320px] rounded-[12px] p-3.5 border z-50 text-[12px] space-y-3"
          style={{
            background: 'var(--raised)',
            borderColor: 'var(--border-strong)',
            boxShadow: 'var(--shadow-float)'
          }}
        >
          <div className="flex items-center justify-between">
            {costVal != null && (
              <div>
                <div className="text-[10.5px]" style={{ color: 'var(--text-3)' }}>估算费用</div>
                <div className="text-[17px] font-semibold tabular-nums">
                  {tokens?.partial || tokens?.unpriced ? '≥ ' : ''}
                  {formatCurrency(costVal, tokens?.currency)}
                </div>
              </div>
            )}
            {ratio != null && (
              <div className="text-right ml-auto">
                <div className="text-[10.5px]" style={{ color: 'var(--text-3)' }}>上下文</div>
                <div className="inline-flex items-center gap-1.5 text-[17px] font-semibold tabular-nums">
                  <ContextDonut ratio={ratio} size={16} />
                  <span>{Math.round(ratio * 100)}%</span>
                </div>
              </div>
            )}
          </div>

          {act && (act.turns || act.turnMs || act.tps) && (
            <div className="space-y-1 pt-2 border-t" style={{ borderColor: 'var(--border)' }}>
              <div className="text-[11px] font-semibold" style={{ color: 'var(--text-2)' }}>会话统计</div>
              {act.turns != null && (
                <div className="flex justify-between tabular-nums">
                  <span style={{ color: 'var(--text-3)' }}>会话进度</span>
                  <span>
                    {act.turns} 轮{act.steps ? ` · ${act.steps} 步` : ''}
                  </span>
                </div>
              )}
              {act.turnMs != null && act.turnMs > 0 && (
                <div className="flex justify-between tabular-nums">
                  <span style={{ color: 'var(--text-3)' }}>总用时</span>
                  <span>{compactDuration(act.turnMs)}</span>
                </div>
              )}
              {act.ttftMs != null && act.ttftMs > 0 && (
                <div className="flex justify-between tabular-nums">
                  <span style={{ color: 'var(--text-3)' }}>平均首 Token (TTFT)</span>
                  <span>{(act.ttftMs / 1000).toFixed(1)} 秒</span>
                </div>
              )}
              {act.tps != null && act.tps > 0 && (
                <div className="flex justify-between tabular-nums">
                  <span style={{ color: 'var(--text-3)' }}>输出速度 (TPS)</span>
                  <span>{act.tps.toFixed(1)} tok/s</span>
                </div>
              )}
            </div>
          )}

          {tokens && (tokens.total || counts?.input != null) && (
            <div className="space-y-1 pt-2 border-t" style={{ borderColor: 'var(--border)' }}>
              <div className="flex justify-between text-[11px] font-semibold" style={{ color: 'var(--text-2)' }}>
                <span>Token 用量</span>
                {tokens.total != null && <span className="tabular-nums">{compactTokens(tokens.total)} tok</span>}
              </div>
              {cacheHit != null && (
                <div className="flex justify-between tabular-nums">
                  <span style={{ color: 'var(--text-3)' }}>缓存命中</span>
                  <span>{Math.round(cacheHit * 100)}%</span>
                </div>
              )}
              {counts?.input != null && (
                <div className="flex justify-between tabular-nums">
                  <span style={{ color: 'var(--text-3)' }}>未缓存输入</span>
                  <span>{compactTokens(counts.input)} tok</span>
                </div>
              )}
              {counts?.cacheRead != null && (
                <div className="flex justify-between tabular-nums">
                  <span style={{ color: 'var(--text-3)' }}>缓存读取</span>
                  <span>{compactTokens(counts.cacheRead)} tok</span>
                </div>
              )}
              {counts?.output != null && (
                <div className="flex justify-between tabular-nums">
                  <span style={{ color: 'var(--text-3)' }}>输出</span>
                  <span>{compactTokens(counts.output)} tok</span>
                </div>
              )}
            </div>
          )}

          {ctx && ctx.used != null && ctx.window != null && (
            <div className="space-y-1 pt-2 border-t" style={{ borderColor: 'var(--border)' }}>
              <div className="flex justify-between tabular-nums text-[11px]">
                <span style={{ color: 'var(--text-2)' }}>上下文占用</span>
                <span>
                  ≈ {compactTokens(ctx.used)} / {compactTokens(ctx.window)} tok
                </span>
              </div>
              <div className="h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--subtle)' }}>
                <div
                  className="h-full rounded-full"
                  style={{
                    width: `${Math.min(100, Math.round((ctx.used / ctx.window) * 100))}%`,
                    background: 'var(--accent)'
                  }}
                />
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
