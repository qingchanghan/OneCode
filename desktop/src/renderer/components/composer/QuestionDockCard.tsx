import React, { useEffect, useState } from 'react'
import { Check, ChevronLeft, ChevronRight, HelpCircle, Pencil, X } from 'lucide-react'
import type { PendingQuestionBatch, QuestionAnswerInput } from '@shared/types'
import { triggerHaptic } from '../../mobile-bridge'
import { AccentSpinner } from '../AgentMark'

interface QuestionDockCardProps {
  batch: PendingQuestionBatch
  submitting: boolean
  onSubmit: (batch: PendingQuestionBatch, answers: QuestionAnswerInput[]) => void
  onSkip: (callId: string) => void
}

export const QuestionDockCard: React.FC<QuestionDockCardProps> = ({
  batch,
  submitting,
  onSubmit,
  onSkip
}) => {
  const [step, setStep] = useState(0)
  const [selectedMap, setSelectedMap] = useState<Record<string, string[]>>({})
  const [customMap, setCustomMap] = useState<Record<string, string>>({})

  useEffect(() => {
    setStep(0)
    setSelectedMap({})
    setCustomMap({})
  }, [batch.callId])

  const questions = batch.questions
  if (!questions.length) return null
  const safeStep = Math.min(step, questions.length - 1)
  const cur = questions[safeStep]
  const curSelected = selectedMap[cur.id] || []
  const curCustom = customMap[cur.id] || ''
  const isMulti = Boolean(cur.multiSelect)

  const toggleOption = (label: string): void => {
    triggerHaptic('light')
    setSelectedMap((prev) => {
      const existing = prev[cur.id] || []
      if (isMulti) {
        const next = existing.includes(label) ? existing.filter((x) => x !== label) : [...existing, label]
        return { ...prev, [cur.id]: next }
      }
      // Single-select: clicking active toggles off, clicking another selects cleanly
      return { ...prev, [cur.id]: existing[0] === label ? [] : [label] }
    })
  }

  const hasAnswerFor = (qId: string): boolean => {
    const sel = selectedMap[qId] || []
    const cus = (customMap[qId] || '').trim()
    return sel.length > 0 || Boolean(cus)
  }

  const anyAnswered = questions.some((q) => hasAnswerFor(q.id))
  const curAnswered = hasAnswerFor(cur.id)

  const buildAnswers = (): QuestionAnswerInput[] =>
    questions
      .map((q) => ({
        id: q.id,
        question: q.question,
        selected: selectedMap[q.id] || [],
        custom: (customMap[q.id] || '').trim() || undefined
      }))
      .filter((a) => a.selected.length > 0 || Boolean(a.custom))

  const handlePrimary = (): void => {
    if (submitting) return
    if (safeStep < questions.length - 1 && !anyAnswered) {
      setStep(safeStep + 1)
      return
    }
    if (safeStep < questions.length - 1 && curAnswered && !hasAnswerFor(questions[safeStep + 1].id)) {
      setStep(safeStep + 1)
      return
    }
    const answers = buildAnswers()
    if (!answers.length) return
    triggerHaptic('medium')
    onSubmit(batch, answers)
  }

  return (
    <div
      className="rounded-[14px] border overflow-hidden"
      style={{
        background: 'var(--raised)',
        borderColor: 'color-mix(in srgb, var(--accent) 42%, var(--border))',
        boxShadow: 'var(--shadow-float)'
      }}
    >
      {/* Header */}
      <div className="px-3.5 pt-2.5 pb-1.5 flex items-center gap-2 text-[12px]">
        <HelpCircle size={13.5} style={{ color: 'var(--accent)' }} className="shrink-0" />
        <span className="font-semibold" style={{ color: 'var(--text-1)' }}>
          {cur.header || '问题'}
        </span>
        {isMulti && (
          <span className="px-1.5 py-0.5 rounded-[4px] text-[10.5px]" style={{ background: 'var(--subtle)', color: 'var(--text-3)' }}>
            可多选
          </span>
        )}
        {questions.length > 1 && (
          <div className="ml-auto flex items-center gap-1 text-[11.5px] tabular-nums" style={{ color: 'var(--text-3)' }}>
            <button
              disabled={safeStep <= 0}
              onClick={() => setStep((s) => Math.max(0, s - 1))}
              className="w-5 h-5 rounded hover:bg-[var(--hover)] flex items-center justify-center disabled:opacity-30"
            >
              <ChevronLeft size={13} />
            </button>
            <span>
              {safeStep + 1} / {questions.length}
            </span>
            <button
              disabled={safeStep >= questions.length - 1}
              onClick={() => setStep((s) => Math.min(questions.length - 1, s + 1))}
              className="w-5 h-5 rounded hover:bg-[var(--hover)] flex items-center justify-center disabled:opacity-30"
            >
              <ChevronRight size={13} />
            </button>
          </div>
        )}
        <button
          onClick={() => onSkip(batch.callId)}
          title="暂时收起"
          className={`${questions.length > 1 ? '' : 'ml-auto'} w-6 h-6 rounded-[6px] flex items-center justify-center hover:bg-[var(--hover)]`}
          style={{ color: 'var(--text-3)' }}
        >
          <X size={13.5} />
        </button>
      </div>

      {/* Question text */}
      <div className="px-3.5 pb-2.5 text-[13px] leading-[1.6]" style={{ color: 'var(--text-1)' }}>
        {cur.question}
      </div>

      {/* Numbered options */}
      {cur.options.length > 0 && (
        <div className="px-3 pb-2 space-y-1.5">
          {cur.options.map((opt, idx) => {
            const on = curSelected.includes(opt.label)
            return (
              <button
                key={idx}
                type="button"
                disabled={submitting}
                onClick={() => toggleOption(opt.label)}
                className="w-full px-3 py-2 rounded-[9px] border flex items-start gap-2.5 text-left transition-all cursor-pointer"
                style={{
                  background: on ? 'var(--accent-soft)' : 'var(--subtle)',
                  borderColor: on ? 'color-mix(in srgb, var(--accent) 55%, transparent)' : 'transparent'
                }}
              >
                <span
                  className="w-5 h-5 rounded-[5px] text-[11px] font-mono font-semibold flex items-center justify-center shrink-0 mt-0.5"
                  style={{
                    background: on ? 'var(--accent)' : 'var(--raised)',
                    color: on ? 'var(--accent-fg)' : 'var(--text-3)'
                  }}
                >
                  {on ? <Check size={11.5} strokeWidth={2.5} /> : idx + 1}
                </span>
                <div className="flex-1 min-w-0">
                  <div className="text-[13px] font-medium leading-snug" style={{ color: 'var(--text-1)' }}>
                    {opt.label}
                  </div>
                  {opt.description && (
                    <div className="text-[11.5px] mt-0.5 leading-snug" style={{ color: 'var(--text-2)' }}>
                      {opt.description}
                    </div>
                  )}
                </div>
              </button>
            )
          })}
        </div>
      )}

      {/* Custom reply input + Skip / Submit bar */}
      <div
        className="px-3 py-2 border-t flex items-center gap-2"
        style={{ borderColor: 'var(--border)', background: 'color-mix(in srgb, var(--subtle) 45%, transparent)' }}
      >
        <Pencil size={12.5} style={{ color: 'var(--text-3)' }} className="shrink-0" />
        <input
          value={curCustom}
          disabled={submitting}
          onChange={(e) => setCustomMap((prev) => ({ ...prev, [cur.id]: e.target.value }))}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault()
              handlePrimary()
            }
          }}
          placeholder="或自行撰写回复…"
          className="flex-1 min-w-0 bg-transparent outline-none text-[12.5px]"
          style={{ color: 'var(--text-1)' }}
        />
        <button
          type="button"
          disabled={submitting}
          onClick={() => onSkip(batch.callId)}
          className="px-2.5 h-7 rounded-[7px] text-[12px] whitespace-nowrap hover:bg-[var(--hover)] shrink-0"
          style={{ color: 'var(--text-2)' }}
        >
          跳过
        </button>
        <button
          type="button"
          disabled={submitting || !anyAnswered}
          onClick={handlePrimary}
          className="px-3.5 h-7 rounded-[7px] text-[12px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 disabled:opacity-35 transition-opacity"
          style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
        >
          {submitting && <AccentSpinner size={10.5} />}
          <span>
            {safeStep < questions.length - 1 && !hasAnswerFor(questions[safeStep + 1].id) ? '下一题' : '发送'}
          </span>
        </button>
      </div>
    </div>
  )
}
