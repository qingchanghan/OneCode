import React from 'react'
import { Copy, X } from 'lucide-react'
import type { NativeInfo, Owner, Session, SessionMetrics } from '@shared/types'
import { machineLabel } from '@shared/types'
import { compactTokens, effortLabel, formatCurrency } from '@shared/format'
import { AgentMark } from '../AgentMark'

interface InspectorPaneProps {
  session: Session
  owner: Owner | null
  info: NativeInfo | null
  metrics?: SessionMetrics | null
  onClose: () => void
}

export const InspectorPane: React.FC<InspectorPaneProps> = ({ session, owner, info, metrics, onClose }) => {
  const ctx = metrics?.context
  const tokens = metrics?.tokens
  const act = info?.activity
    ? {
        ...info.activity,
        ...(metrics?.activity || {}),
        decodeMs: metrics?.activity?.decodeMs ?? info.activity.decodeMs,
        decodeTokens: metrics?.activity?.decodeTokens ?? info.activity.decodeTokens,
        ttftMs: metrics?.activity?.ttftMs ?? info.activity.ttftMs,
        ttftSteps: metrics?.activity?.ttftSteps ?? info.activity.ttftSteps,
        llmMs: metrics?.activity?.llmMs ?? info.activity.llmMs
      }
    : metrics?.activity
  const ratio = ctx?.ratio ?? (ctx?.used && ctx?.window ? ctx.used / ctx.window : null)

  const Section: React.FC<{ title: string; children: React.ReactNode }> = ({ title, children }) => (
    <div className="space-y-1.5">
      <div className="text-[11.5px] font-semibold" style={{ color: 'var(--text-3)' }}>
        {title}
      </div>
      <div className="rounded-[10px] p-3 border space-y-2 text-[12.5px]" style={{ background: 'var(--raised)', borderColor: 'var(--border)' }}>
        {children}
      </div>
    </div>
  )

  return (
    <div className="h-full flex flex-col border-l" style={{ background: 'var(--shelf)', borderColor: 'var(--border)' }}>
      <div className="h-[46px] px-4 border-b flex items-center justify-between shrink-0" style={{ borderColor: 'var(--border)' }}>
        <span className="text-[13px] font-semibold" style={{ color: 'var(--text-2)' }}>
          会话详情
        </span>
        <button onClick={onClose} className="w-7 h-7 rounded-[6px] flex items-center justify-center hover:bg-[var(--hover)]" style={{ color: 'var(--text-3)' }}>
          <X size={14} />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-4 space-y-4">
        <div className="flex items-center gap-2.5">
          <AgentMark agent={session.agent} size={28} />
          <div>
            <div className="text-[14px] font-semibold">{session.agent}</div>
            <div className="text-[12px]" style={{ color: 'var(--text-2)' }}>
              {owner?.running ? '执行中' : owner?.connected ? '已连接' : owner?.detail || '检查连接…'}
            </div>
          </div>
        </div>

        <Section title="会话">
          <div className="flex justify-between">
            <span style={{ color: 'var(--text-3)' }}>机器</span>
            <span>{machineLabel(session.host)}</span>
          </div>
          <div className="space-y-0.5">
            <div className="flex items-center justify-between">
              <span style={{ color: 'var(--text-3)' }}>项目</span>
              {session.project && (
                <button onClick={() => void window.onecode.copyText(session.project)} title="复制项目路径" style={{ color: 'var(--text-3)' }}>
                  <Copy size={11} />
                </button>
              )}
            </div>
            <div className="font-mono text-[11.5px] break-all select-text">{session.project || '无项目'}</div>
          </div>
          <div className="space-y-0.5">
            <div className="flex items-center justify-between">
              <span style={{ color: 'var(--text-3)' }}>会话 ID</span>
              <button onClick={() => void window.onecode.copyText(session.id)} title="复制会话 ID" style={{ color: 'var(--text-3)' }}>
                <Copy size={11} />
              </button>
            </div>
            <div className="font-mono text-[11.5px] break-all select-text">{session.id}</div>
          </div>
        </Section>

        {(info?.model || info?.effort) && (
          <Section title="模型">
            {info.model && (
              <div className="flex justify-between gap-2">
                <span style={{ color: 'var(--text-3)' }}>模型</span>
                <span className="font-mono text-[11.5px] text-right">
                  {[info.provider, info.model].filter(Boolean).join(' / ')}
                </span>
              </div>
            )}
            {info.effort && (
              <div className="flex justify-between">
                <span style={{ color: 'var(--text-3)' }}>思考强度</span>
                <span>{effortLabel(info.effort)}</span>
              </div>
            )}
          </Section>
        )}

        {ratio != null && (
          <Section title="上下文">
            <div className="flex items-baseline justify-between tabular-nums">
              <span className="text-[16px] font-semibold">{(ratio * 100).toFixed(1)}%</span>
              {ctx?.used != null && ctx?.window != null && (
                <span className="text-[11.5px]" style={{ color: 'var(--text-3)' }}>
                  {compactTokens(ctx.used)} / {compactTokens(ctx.window)} tok
                </span>
              )}
            </div>
            <div className="h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--subtle)' }}>
              <div
                className="h-full rounded-full"
                style={{ width: `${Math.min(100, ratio * 100)}%`, background: ratio > 0.85 ? 'var(--warn)' : 'var(--accent)' }}
              />
            </div>
          </Section>
        )}

        {tokens && (tokens.total != null || tokens.cost != null) && (
          <Section title="用量">
            {tokens.total != null && (
              <div className="flex justify-between tabular-nums">
                <span style={{ color: 'var(--text-3)' }}>累计 Token</span>
                <span>{tokens.total.toLocaleString()}</span>
              </div>
            )}
            {tokens.counts?.cacheRead != null && tokens.prompt != null && tokens.prompt > 0 && (
              <div className="flex justify-between tabular-nums">
                <span style={{ color: 'var(--text-3)' }}>缓存命中</span>
                <span>{((tokens.counts.cacheRead / tokens.prompt) * 100).toFixed(1)}%</span>
              </div>
            )}
            {typeof tokens.cost === 'number' && Number.isFinite(tokens.cost) && (
              <div className="flex justify-between tabular-nums">
                <span style={{ color: 'var(--text-3)' }}>估算费用</span>
                <span>
                  {formatCurrency(tokens.cost, tokens.currency)}
                  {tokens.partial || tokens.unpriced ? '（部分未计入）' : ''}
                </span>
              </div>
            )}
            {act?.turns != null && (
              <div className="flex justify-between tabular-nums">
                <span style={{ color: 'var(--text-3)' }}>轮次</span>
                <span>{act.turns}</span>
              </div>
            )}
            {act?.decodeTokens != null && act?.decodeMs != null && act.decodeMs > 0 && (
              <div className="flex justify-between tabular-nums">
                <span style={{ color: 'var(--text-3)' }}>输出速度</span>
                <span>{Math.round((1000 * act.decodeTokens) / act.decodeMs)} tok/s</span>
              </div>
            )}
          </Section>
        )}
      </div>
    </div>
  )
}
