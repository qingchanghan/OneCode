import React, { useState } from 'react'
import { ArrowUp, MessageSquare, SquarePen, Trash2 } from 'lucide-react'
import type { QueuedMessage } from '@shared/types'

interface QueuedMessagesDockProps {
  items: QueuedMessage[]
  running: boolean
  onEdit: (item: QueuedMessage, newText: string) => void
  onRemove: (item: QueuedMessage) => void
  onSteer: (item: QueuedMessage) => void
}

export const QueuedMessagesDock: React.FC<QueuedMessagesDockProps> = ({
  items,
  running,
  onEdit,
  onRemove,
  onSteer
}) => {
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editDraft, setEditDraft] = useState('')

  if (!items.length) return null

  const commitEdit = (item: QueuedMessage): void => {
    const clean = editDraft.trim()
    if (!clean) return
    setEditingId(null)
    setEditDraft('')
    onEdit(item, clean)
  }

  return (
    <div
      className="rounded-[12px] border overflow-hidden divide-y"
      style={{ background: 'var(--raised)', borderColor: 'var(--border)' }}
    >
      {items.map((item) => {
        const isEditing = editingId === item.id
        const canSteer = running && item.target !== 'next-step'
        return (
          <div key={item.id} className="px-3 py-2 flex items-center gap-2 text-[12.5px]" style={{ borderColor: 'var(--border)' }}>
            <MessageSquare size={12.5} style={{ color: isEditing ? 'var(--accent)' : 'var(--text-3)' }} className="shrink-0" />
            {isEditing ? (
              <>
                <input
                  autoFocus
                  value={editDraft}
                  onChange={(e) => setEditDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) commitEdit(item)
                    if (e.key === 'Escape') {
                      setEditingId(null)
                      setEditDraft('')
                    }
                  }}
                  className="flex-1 bg-transparent outline-none text-[12.5px]"
                />
                <button
                  onClick={() => commitEdit(item)}
                  className="text-[11.5px] font-semibold px-1.5 whitespace-nowrap shrink-0"
                  style={{ color: 'var(--accent)' }}
                >
                  保存
                </button>
                <button
                  onClick={() => {
                    setEditingId(null)
                    setEditDraft('')
                  }}
                  className="text-[11.5px] px-1 whitespace-nowrap shrink-0"
                  style={{ color: 'var(--text-3)' }}
                >
                  取消
                </button>
              </>
            ) : (
              <>
                <span className="flex-1 min-w-0 line-clamp-2 leading-snug">{item.text}</span>
                {item.target === 'next-step' ? (
                  <span
                    title="当前步骤结束后立即注入当前轮（可在注入前编辑或删除）"
                    className="px-1.5 py-0.5 rounded-[4px] text-[10px] font-medium whitespace-nowrap shrink-0"
                    style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                  >
                    引导当前轮
                  </span>
                ) : (
                  <span
                    title="等待当前整轮结束后发送（点右侧 ↑ 可立即转为引导当前轮）"
                    className="px-1.5 py-0.5 rounded-[4px] text-[10px] font-medium whitespace-nowrap shrink-0"
                    style={{ background: 'var(--subtle)', color: 'var(--text-3)' }}
                  >
                    排到下一轮
                  </span>
                )}
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    onClick={() => {
                      setEditingId(item.id)
                      setEditDraft(item.text)
                    }}
                    title="编辑排队消息"
                    className="w-6 h-6 rounded-[6px] flex items-center justify-center hover:bg-[var(--hover)]"
                    style={{ color: 'var(--text-2)' }}
                  >
                    <SquarePen size={12} />
                  </button>
                  <button
                    onClick={() => onRemove(item)}
                    title="删除排队消息"
                    className="w-6 h-6 rounded-[6px] flex items-center justify-center hover:bg-[var(--hover)]"
                    style={{ color: 'var(--text-2)' }}
                  >
                    <Trash2 size={12} />
                  </button>
                  {canSteer && (
                    <button
                      onClick={() => onSteer(item)}
                      title="立即引导（插话发送）"
                      className="w-6 h-6 rounded-[6px] flex items-center justify-center hover:brightness-110"
                      style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                    >
                      <ArrowUp size={12.5} />
                    </button>
                  )}
                </div>
              </>
            )}
          </div>
        )
      })}
    </div>
  )
}
