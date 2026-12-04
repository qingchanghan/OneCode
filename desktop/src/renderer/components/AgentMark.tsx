import React from 'react'
import chatgptIcon from '../assets/agent-icons/chatgpt.png'
import deepseekIcon from '../assets/agent-icons/deepseek.svg'
import claudeIcon from '../assets/agent-icons/claude.png'
import antigravityIcon from '../assets/agent-icons/antigravity.png'

export const AccentSpinner: React.FC<{ size?: number; stroke?: number; className?: string }> = ({
  size = 11,
  stroke = 1.6,
  className = ''
}) => (
  <span
    className={`onecode-spinner shrink-0 ${className}`}
    style={{ width: size, height: size, borderWidth: stroke }}
  />
)

const AGENT_ICONS: Record<string, string> = {
  Codex: chatgptIcon,
  'DeepSeek Harness': deepseekIcon,
  'Claude Code': claudeIcon,
  Antigravity: antigravityIcon
}

export const AgentMark: React.FC<{ agent: string; size?: number }> = ({ agent, size = 16 }) => {
  const src = AGENT_ICONS[agent]
  if (!src) {
    return (
      <span
        className="inline-flex items-center justify-center shrink-0 rounded-[4px] font-mono text-[10px]"
        style={{ width: size, height: size, background: 'var(--subtle)', color: 'var(--text-2)' }}
      >
        &gt;_
      </span>
    )
  }
  const isMonochromeCodex = agent === 'Codex'
  return (
    <img
      src={src}
      alt={agent}
      width={size}
      height={size}
      draggable={false}
      className={`shrink-0 object-contain select-none ${isMonochromeCodex ? 'codex-mark' : ''}`}
      style={{ width: size, height: size }}
    />
  )
}
