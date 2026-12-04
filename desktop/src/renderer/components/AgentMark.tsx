import React from 'react'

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

export const AgentMark: React.FC<{ agent: string; size?: number }> = ({ agent, size = 16 }) => {
  if (agent === 'DeepSeek Harness') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className="shrink-0">
        <path
          d="M19.4 10.6c-.9-2.9-3.6-4.8-6.9-4.8-3.6 0-6.6 2.5-7.4 5.9-.5.2-1.4.4-2.1 0 .4 1.6 1.5 2.7 2.8 3.2 1.1 2.2 3.5 3.6 6.4 3.6 4.1 0 7.4-2.8 7.8-6.4.6-.3 1.2-.8 1.5-1.4-.7.2-1.4.1-2.1-.1z"
          fill="#4E72F5"
        />
        <circle cx="14.5" cy="11.2" r="1.2" fill="#fff" />
      </svg>
    )
  }
  if (agent === 'Codex') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className="shrink-0">
        <circle cx="12" cy="12" r="9.2" stroke="currentColor" strokeWidth="1.6" opacity="0.82" />
        <path
          d="M9.2 9.3L6.6 12l2.6 2.7M14.8 9.3L17.4 12l-2.6 2.7M13.1 8.4l-2.2 7.2"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    )
  }
  if (agent === 'Claude Code') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className="shrink-0">
        <g stroke="#D97757" strokeWidth="1.9" strokeLinecap="round">
          <line x1="12" y1="3.5" x2="12" y2="20.5" />
          <line x1="3.5" y1="12" x2="20.5" y2="12" />
          <line x1="6" y1="6" x2="18" y2="18" />
          <line x1="18" y1="6" x2="6" y2="18" />
        </g>
      </svg>
    )
  }
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className="shrink-0">
      <path
        d="M12 4L4.8 19h3.4l1.5-3.4h4.6L15.8 19h3.4L12 4zm0 5.3l1.4 3.4h-2.8L12 9.3z"
        fill="#6BA5F8"
      />
    </svg>
  )
}
