import React, { useState } from 'react'
import { CheckCircle2, ChevronRight, Circle, ListTodo } from 'lucide-react'
import type { TodoTask } from '@shared/types'
import { AccentSpinner } from '../AgentMark'

export const TaskDockCard: React.FC<{ tasks: TodoTask[]; isRunning: boolean }> = ({ tasks, isRunning }) => {
  const [open, setOpen] = useState(false)
  if (!tasks.length) return null
  const done = tasks.filter((t) => t.status === 'completed').length
  const active = tasks.find((t) => t.status === 'in_progress')
  const summary = done === tasks.length ? `${tasks.length} 全部完成` : `${done}/${tasks.length} 已完成`

  return (
    <div
      className="rounded-[12px] border overflow-hidden"
      style={{ background: 'var(--raised)', borderColor: 'var(--border)' }}
    >
      <button
        onClick={() => setOpen((v) => !v)}
        className="w-full px-3 h-[34px] flex items-center gap-2 text-[12px] hover:bg-[var(--hover)]"
      >
        <ListTodo size={13} style={{ color: 'var(--accent)' }} className="shrink-0" />
        <span className="font-medium">任务</span>
        <span className="tabular-nums" style={{ color: 'var(--text-3)' }}>
          {summary}
        </span>
        {active && !open && (
          <span className="flex-1 truncate text-left flex items-center gap-1.5" style={{ color: 'var(--text-2)' }}>
            {isRunning && <AccentSpinner size={9.5} stroke={1.5} />}
            <span className="truncate">{active.content}</span>
          </span>
        )}
        <ChevronRight
          size={13}
          className="ml-auto shrink-0 transition-transform"
          style={{ color: 'var(--text-3)', transform: open ? 'rotate(90deg)' : undefined }}
        />
      </button>

      {open && (
        <div className="px-3 pb-2.5 pt-1 border-t space-y-1.5 max-h-[180px] overflow-y-auto" style={{ borderColor: 'var(--border)' }}>
          {tasks.map((t, i) => {
            const isDone = t.status === 'completed'
            const isInProg = t.status === 'in_progress'
            return (
              <div key={i} className="flex items-start gap-2 text-[12px] leading-snug">
                <span className="mt-0.5 shrink-0">
                  {isDone ? (
                    <CheckCircle2 size={13} style={{ color: 'var(--ok)' }} />
                  ) : isInProg ? (
                    <AccentSpinner size={12} stroke={1.6} />
                  ) : (
                    <Circle size={13} style={{ color: 'var(--text-3)' }} />
                  )}
                </span>
                <span
                  className={isDone ? 'line-through opacity-60' : ''}
                  style={{ color: isInProg ? 'var(--text-1)' : 'var(--text-2)', fontWeight: isInProg ? 500 : 400 }}
                >
                  {t.content}
                </span>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
