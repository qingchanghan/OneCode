import React, { useEffect, useState } from 'react'
import { CheckCircle2, ChevronRight, Sparkles, XCircle } from 'lucide-react'
import type { ActivityBlock as ActivityBlockModel, MergedStep } from '@shared/transcript'
import { useWorkspaceStore } from '../../stores/workspace'
import { AccentSpinner } from '../AgentMark'
import { highlightCodeLines } from '../markdown/shiki'
import { MarkdownView, type MarkdownCallbacks } from '../markdown/MarkdownView'

const HighlightedInlineDiff: React.FC<{ diff: string; filePath?: string | null }> = ({ diff, filePath }) => {
  const dark = useWorkspaceStore((s) => s.dark)
  const rawLines = diff.split('\n').slice(0, 80)
  const [tokens, setTokens] = useState<Array<Array<{ content: string; color?: string }>> | null>(null)

  useEffect(() => {
    setTokens(null)
    const ext = filePath && filePath.includes('.') ? filePath.split('.').pop() || '' : ''
    if (!ext) return
    const stripped = rawLines.map((l) => (l.startsWith('+') || l.startsWith('-') || l.startsWith(' ') ? l.slice(1) : l))
    let alive = true
    void highlightCodeLines(stripped.join('\n'), ext, dark).then((res) => {
      if (alive && res) setTokens(res)
    })
    return () => {
      alive = false
    }
  }, [diff, filePath, dark])

  return (
    <pre className="m-0 whitespace-pre overflow-x-auto leading-[1.5]">
      {rawLines.map((line, i) => {
        const isAdd = line.startsWith('+') && !line.startsWith('+++')
        const isDel = line.startsWith('-') && !line.startsWith('---')
        const isHunk = line.startsWith('@@')
        const hasMarker = isAdd || isDel || line.startsWith(' ')
        const body = hasMarker ? line.slice(1) : line
        const toks = tokens?.[i]
        return (
          <div
            key={i}
            className="flex px-1.5 rounded-[3px]"
            style={{
              background: isAdd ? 'var(--ok-soft)' : isDel ? 'var(--error-soft)' : undefined,
              color: isHunk ? 'var(--accent)' : 'var(--text-1)'
            }}
          >
            {hasMarker && (
              <span
                className="w-3.5 shrink-0 select-none font-semibold"
                style={{ color: isAdd ? 'var(--ok)' : isDel ? 'var(--error)' : 'var(--text-3)' }}
              >
                {isAdd ? '+' : isDel ? '−' : ' '}
              </span>
            )}
            <span className="flex-1">
              {toks && !isHunk
                ? toks.length > 0
                  ? toks.map((t, ti) => (
                      <span key={ti} style={{ color: t.color }}>
                        {t.content}
                      </span>
                    ))
                  : ' '
                : body || ' '}
            </span>
          </div>
        )
      })}
    </pre>
  )
}

interface ActivityBlockProps {
  block: ActivityBlockModel
  isActive: boolean
  callbacks?: MarkdownCallbacks
}

export const ActivityBlockView: React.FC<ActivityBlockProps> = React.memo(({ block, isActive, callbacks }) => {
  // Active running turn's process timeline is auto-expanded live; completed turns fold cleanly by default.
  const [manualToggle, setManualToggle] = useState<boolean | null>(null)
  const [openDetails, setOpenDetails] = useState<Set<number>>(new Set())

  const isOpen = manualToggle !== null ? manualToggle : isActive

  const toggleDetail = (id: number): void => {
    setOpenDetails((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const renderStep = (item: MergedStep, indented: boolean): React.ReactNode => {
    const p = item.primary
    const detailOpen = openDetails.has(item.id)
    const hasDetail = Boolean(
      p.event.command || p.event.diff || p.results.some((r) => r.text?.trim()) || (p.event.text && p.event.text !== p.title)
    )
    return (
      <div key={item.id} className={indented ? 'pl-5' : 'pl-2'}>
        <button
          onClick={() => hasDetail && toggleDetail(item.id)}
          className="w-full py-1 px-1.5 rounded-[6px] flex items-center gap-2 text-left hover:bg-[var(--hover)] text-[12px]"
        >
          {item.failed ? (
            <XCircle size={12.5} className="shrink-0" style={{ color: 'var(--error)' }} />
          ) : (
            <CheckCircle2 size={12.5} className="shrink-0" style={{ color: 'var(--ok)', opacity: 0.85 }} />
          )}
          <span
            className="px-1.5 h-[17px] rounded-[4px] inline-flex items-center justify-center text-[10.5px] font-medium shrink-0 min-w-[36px]"
            style={{ background: 'var(--subtle)', color: 'var(--text-2)' }}
          >
            {p.tag}
          </span>
          <span
            className={`flex-1 min-w-0 truncate ${p.isCommand || p.isEdit ? 'font-mono text-[11.5px]' : ''}`}
            style={{ color: 'var(--text-1)' }}
          >
            {p.title}
          </span>
          {item.count > 1 && (
            <span className="text-[10.5px] px-1.5 rounded-[4px] tabular-nums" style={{ background: 'var(--subtle)', color: 'var(--text-3)' }}>
              ×{item.count}
            </span>
          )}
          {(item.added > 0 || item.removed > 0) && (
            <span className="text-[11px] font-mono tabular-nums shrink-0 space-x-1">
              {item.added > 0 && <span style={{ color: 'var(--ok)' }}>+{item.added}</span>}
              {item.removed > 0 && <span style={{ color: 'var(--error)' }}>-{item.removed}</span>}
            </span>
          )}
          {item.durationText && (
            <span className="text-[11px] tabular-nums shrink-0" style={{ color: 'var(--text-3)' }}>
              {item.durationText}
            </span>
          )}
        </button>

        {detailOpen && (
          <div
            className="ml-6 my-1.5 p-2.5 rounded-[8px] border text-[11.5px] font-mono space-y-2 overflow-x-auto"
            style={{ background: 'var(--code-bg)', borderColor: 'var(--border)', color: 'var(--text-2)' }}
          >
            {p.event.command && (
              <div className="whitespace-pre-wrap break-all" style={{ color: 'var(--text-1)' }}>
                $ {p.event.command}
              </div>
            )}
            {p.event.diff && <HighlightedInlineDiff diff={p.event.diff} filePath={p.event.subject} />}
            {p.results.map((r, i) =>
              r.text?.trim() ? (
                <pre key={i} className="m-0 max-h-[220px] overflow-y-auto whitespace-pre-wrap break-all leading-[1.45]">
                  {r.text.slice(0, 4000)}
                </pre>
              ) : null
            )}
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="space-y-1">
      <button
        onClick={() => setManualToggle(!isOpen)}
        className="w-full py-1 px-1.5 rounded-[7px] flex items-center gap-1.5 text-left hover:bg-[var(--hover)] text-[12.5px]"
        style={{ color: 'var(--text-2)' }}
      >
        <ChevronRight
          size={12}
          className="shrink-0 transition-transform"
          style={{ color: 'var(--text-3)', transform: isOpen ? 'rotate(90deg)' : 'rotate(0deg)' }}
        />
        {isActive ? (
          <AccentSpinner size={11} stroke={1.6} />
        ) : block.failed ? (
          <XCircle size={12.5} style={{ color: 'var(--error)' }} />
        ) : (
          <CheckCircle2 size={12.5} style={{ color: 'var(--ok)', opacity: 0.85 }} />
        )}
        <span className="truncate">{block.summary}</span>
        {!isActive && block.durationText && (
          <>
            <span style={{ color: 'var(--text-3)' }}>·</span>
            <span className="tabular-nums shrink-0" style={{ color: 'var(--text-3)' }}>
              {block.durationText}
            </span>
          </>
        )}
      </button>

      {isOpen && (
        <div className="pl-2 space-y-1 border-l ml-2.5" style={{ borderColor: 'var(--border)' }}>
          {block.phases.map((phase) => (
            <div key={phase.id} className="space-y-0.5">
              {phase.heading && (
                <div>
                  <button
                    onClick={() => toggleDetail(phase.heading!.id)}
                    className="w-full py-1 px-1.5 rounded-[6px] flex items-center gap-2 text-left hover:bg-[var(--hover)] text-[12px]"
                  >
                    <Sparkles size={11.5} style={{ color: 'var(--accent)' }} className="shrink-0" />
                    <span
                      className="px-1.5 h-[17px] rounded-[4px] inline-flex items-center justify-center text-[10.5px] font-medium shrink-0"
                      style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                    >
                      思考
                    </span>
                    <span className="flex-1 truncate font-medium" style={{ color: 'var(--text-1)' }}>
                      {phase.heading.title}
                    </span>
                    <ChevronRight
                      size={11}
                      className="shrink-0 transition-transform"
                      style={{
                        color: 'var(--text-3)',
                        transform: openDetails.has(phase.heading.id) ? 'rotate(90deg)' : 'rotate(0deg)'
                      }}
                    />
                  </button>
                  {openDetails.has(phase.heading.id) && (
                    <div
                      className="ml-6 my-1.5 pl-3 border-l-2 text-[12.5px]"
                      style={{ borderColor: 'var(--accent-soft)', color: 'var(--text-2)' }}
                    >
                      <MarkdownView text={phase.heading.event.text} callbacks={callbacks} />
                    </div>
                  )}
                </div>
              )}
              {phase.items.map((item) => renderStep(item, Boolean(phase.heading)))}
            </div>
          ))}
        </div>
      )}
    </div>
  )
})
