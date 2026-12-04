import React, { useEffect, useRef, useState } from 'react'
import { MessageSquarePlus, Send, X } from 'lucide-react'
import { AccentSpinner } from '../AgentMark'

interface InlineCommentBoxProps {
  file: string
  startLine: number
  endLine: number
  side?: 'old' | 'new'
  snippetPreview: string
  sending: boolean
  containerWidth?: number
  onSendNow: (comment: string) => void
  onStage?: (comment: string) => void
  onCancel: () => void
}

export const InlineCommentBox: React.FC<InlineCommentBoxProps> = ({
  file,
  startLine,
  endLine,
  side,
  snippetPreview,
  sending,
  containerWidth,
  onSendNow,
  onStage,
  onCancel
}) => {
  const [text, setText] = useState('')
  const ref = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    setTimeout(() => ref.current?.focus(), 20)
  }, [file, startLine, endLine])

  const base = file.split('/').pop() || file
  const loc = endLine > startLine ? `${base}:${startLine}–${endLine}` : `${base}:${startLine}`
  const canSubmit = Boolean(text.trim()) && !sending

  return (
    <div
      className="sticky left-2 my-2 rounded-[11px] border overflow-hidden font-sans"
      style={{
        width: containerWidth ? Math.max(260, containerWidth - 20) : 'calc(100% - 16px)',
        maxWidth: '100%',
        background: 'var(--raised)',
        borderColor: 'color-mix(in srgb, var(--accent) 48%, var(--border))',
        boxShadow: 'var(--shadow-float)'
      }}
      onClick={(e) => e.stopPropagation()}
    >
      <div
        className="px-3 py-1.5 border-b flex items-center gap-2 text-[11.5px]"
        style={{ borderColor: 'var(--border)', background: 'var(--subtle)' }}
      >
        <MessageSquarePlus size={12.5} style={{ color: 'var(--accent)' }} className="shrink-0" />
        <span className="font-mono font-medium truncate" style={{ color: 'var(--text-1)' }}>
          {loc}
        </span>
        {side === 'old' && (
          <span className="text-[10.5px] px-1.5 py-0.5 rounded-[4px]" style={{ background: 'var(--error-soft)', color: 'var(--error)' }}>
            删除行
          </span>
        )}
        <span className="text-[10.5px] ml-auto truncate max-w-[160px]" style={{ color: 'var(--text-3)' }}>
          Shift+点击行可选多行
        </span>
        <button onClick={onCancel} className="w-5 h-5 rounded hover:bg-[var(--hover)] flex items-center justify-center" style={{ color: 'var(--text-3)' }}>
          <X size={12} />
        </button>
      </div>

      {snippetPreview && (
        <pre
          className="m-0 px-3 py-1.5 text-[11px] font-mono overflow-x-auto border-b max-h-[82px] overflow-y-auto leading-[1.45]"
          style={{ background: 'var(--code-bg)', borderColor: 'var(--border)', color: 'var(--text-2)' }}
        >
          {snippetPreview}
        </pre>
      )}

      <div className="p-2.5 space-y-2">
        <textarea
          ref={ref}
          rows={2}
          value={text}
          disabled={sending}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && canSubmit) {
              e.preventDefault()
              onSendNow(text.trim())
            } else if (e.key === 'Escape') {
              onCancel()
            }
          }}
          placeholder="输入对这行代码的修改要求或疑问（⌘↩ 直接发给 Agent）…"
          className="w-full bg-transparent outline-none resize-y text-[12.5px] leading-relaxed"
          style={{ color: 'var(--text-1)' }}
        />

        <div className="flex items-center justify-end gap-1.5">
          <button
            type="button"
            disabled={sending}
            onClick={onCancel}
            className="px-2.5 h-7 rounded-[7px] text-[12px] hover:bg-[var(--hover)]"
            style={{ color: 'var(--text-2)' }}
          >
            取消
          </button>
          {onStage && (
            <button
              type="button"
              disabled={!canSubmit}
              onClick={() => onStage(text.trim())}
              className="px-2.5 h-7 rounded-[7px] border text-[12px] hover:bg-[var(--hover)] disabled:opacity-35"
              style={{ borderColor: 'var(--border-strong)', color: 'var(--text-1)' }}
            >
              暂存评论
            </button>
          )}
          <button
            type="button"
            disabled={!canSubmit}
            onClick={() => onSendNow(text.trim())}
            className="px-3 h-7 rounded-[7px] text-[12px] font-medium inline-flex items-center gap-1.5 disabled:opacity-35"
            style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
          >
            {sending ? <AccentSpinner size={10.5} /> : <Send size={11.5} />}
            <span>直接发送</span>
          </button>
        </div>
      </div>
    </div>
  )
}
