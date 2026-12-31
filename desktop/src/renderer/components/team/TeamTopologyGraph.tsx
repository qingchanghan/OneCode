import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { createPortal } from 'react-dom'
import {
  ChevronDown,
  ChevronRight,
  ChevronUp,
  GitFork,
  Maximize2,
  Pencil,
  RotateCcw,
  Search,
  Users,
  X,
  ZoomIn,
  ZoomOut
} from 'lucide-react'
import { folderName, machineLabel, sessionKey, type AgentTeam, type Session, type TeamDispatch, type TeamNode } from '@shared/types'
import { relativeStamp } from '@shared/format'
import { triggerHaptic } from '../../mobile-bridge'
import { useWorkspaceStore } from '../../stores/workspace'
import {
  COMPACT_LAYOUT_PRESET,
  DEFAULT_INLINE_TOPOLOGY_MAX_HEIGHT,
  OVERLAY_LAYOUT_PRESET,
  SMALL_TEAM_AUTO_EXPAND_LIMIT,
  TEAM_TOPOLOGY_HEIGHT_STORAGE_KEY,
  TOPOLOGY_STORAGE_KEY,
  clampInlineTopologyHeight,
  computeAdaptiveCompactOptions,
  getTeamAncestorChain,
  layoutTeamTree,
  normalizeEpochMs,
  normalizeNodeRole,
  resolveDefaultTopologyExpanded,
  type PositionedTreeNode,
  type TeamTreeLayoutResult,
  type TopologyFilter,
  type TreeLayoutOptions
} from '../../lib/teamTreeLayout'
import { AccentSpinner, AgentMark } from '../AgentMark'

type SavedPref = 'expanded' | 'collapsed' | null

const activeSheetDismissers = new Set<() => boolean>()

/**
 * Dismisses the topmost open team topology overlay or mobile bottom sheet.
 * Wired into App.tsx's window.__onecodeBack handler for Android Back support.
 */
export function dismissActiveTeamTopologySheet(): boolean {
  const list = Array.from(activeSheetDismissers)
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]()) return true
  }
  return false
}

function readSavedPref(): SavedPref {
  try {
    const raw = window.localStorage.getItem(TOPOLOGY_STORAGE_KEY)
    if (raw === 'expanded' || raw === 'collapsed') return raw
  } catch {}
  return null
}

function writeSavedPref(pref: 'expanded' | 'collapsed'): void {
  try {
    window.localStorage.setItem(TOPOLOGY_STORAGE_KEY, pref)
  } catch {}
}

function readSavedTopologyHeight(): number | null {
  try {
    const raw = window.localStorage.getItem(TEAM_TOPOLOGY_HEIGHT_STORAGE_KEY)
    if (raw !== null) {
      const parsed = Number(raw)
      if (Number.isFinite(parsed) && parsed > 0) return Math.round(parsed)
    }
  } catch {}
  return null
}

function writeSavedTopologyHeight(height: number | null): void {
  try {
    if (height === null) window.localStorage.removeItem(TEAM_TOPOLOGY_HEIGHT_STORAGE_KEY)
    else window.localStorage.setItem(TEAM_TOPOLOGY_HEIGHT_STORAGE_KEY, String(Math.round(height)))
  } catch {}
}

function dispatchStatusText(status: TeamDispatch['status']): string {
  switch (status) {
    case 'submitting':
      return '派发中'
    case 'running':
      return '执行中'
    case 'completed':
      return '已完成'
    case 'question':
      return '待回答'
    case 'paused':
      return '已暂停'
    case 'timeout':
      return '超时'
    case 'queued':
      return '排队中'
    case 'delivered':
      return '已送达'
    case 'failed':
      return '投递失败'
    default:
      return status
  }
}

function dispatchExcerpt(d: TeamDispatch | null): string {
  if (!d) return ''
  const raw = (d.replySummary || d.text || '').replace(/\s+/g, ' ').trim()
  if (!raw) return `#${d.turn} · ${dispatchStatusText(d.status)}`
  const clipped = raw.length > 48 ? `${raw.slice(0, 47)}…` : raw
  return `#${d.turn} ${clipped}`
}

function buildNodeTooltip(item: PositionedTreeNode): string {
  const { node, depth, latestDispatch, role, roleInferred } = item
  const roleLabel = depth === 0 ? 'Lead (L0)' : depth === 1 ? 'Worker (L1)' : `Sub-agent (L${depth})`
  const lines = [
    `${roleLabel} · ${depth === 0 ? 'Lead' : node.alias}`,
    ...(role ? [`${roleInferred ? '职责(自动推断)' : '职责'}: ${role}`] : []),
    `Agent: ${node.agent} · ${machineLabel(node.host)}`
  ]
  if (node.project) lines.push(`项目: ${node.project}`)
  if (item.collapsed && item.subtreeTotal > 0) {
    const subBits = [`已折叠 ${item.subtreeTotal} 个子节点`]
    if (item.subtreeRunning > 0) subBits.push(`${item.subtreeRunning} 运行中`)
    if (item.subtreeQuestions > 0) subBits.push(`${item.subtreeQuestions} 待回答`)
    lines.push(subBits.join(' · '))
  }
  if (item.subtreeLastActiveAt > 0) {
    const stamp = relativeStamp(item.subtreeLastActiveAt)
    if (stamp) lines.push(`最近活跃: ${stamp}`)
  }
  if (latestDispatch) {
    const body = (latestDispatch.replySummary || latestDispatch.text || '').replace(/\s+/g, ' ').trim()
    const clipped = body.length > 90 ? `${body.slice(0, 89)}…` : body
    lines.push(`最近派发 (#${latestDispatch.turn} ${dispatchStatusText(latestDispatch.status)}): ${clipped || '—'}`)
  }
  return lines.join('\n')
}

async function persistMemberRole(
  team: AgentTeam,
  sessionKeyTarget: string,
  rawRole: string,
  upsertTeam: (t: AgentTeam) => void
): Promise<void> {
  const updater = window.onecode.updateTeamMemberRole
  if (!updater) {
    throw new Error('当前版本后端暂不支持在线编辑职责')
  }
  const cleaned = rawRole.trim()
  const res = await updater({
    host: team.host,
    teamId: team.id,
    sessionKey: sessionKeyTarget,
    role: cleaned
  })
  const nextTeam = ((res as unknown as { team?: AgentTeam })?.team || res) as AgentTeam
  if (nextTeam && nextTeam.id && Array.isArray(nextTeam.nodes)) {
    upsertTeam({ ...nextTeam, host: nextTeam.host || team.host })
  } else {
    upsertTeam({
      ...team,
      nodes: team.nodes.map((n) =>
        n.sessionKey === sessionKeyTarget ? { ...n, role: cleaned } : n
      )
    })
  }
}

const InlineRoleEditorBar: React.FC<{
  node: TeamNode
  initialRole?: string
  isInferred?: boolean
  saving: boolean
  error: string
  onSave: (role: string) => void
  onCancel: () => void
}> = ({ node, initialRole, isInferred = false, saving, error, onSave, onCancel }) => {
  const resolvedInit = initialRole !== undefined ? initialRole : normalizeNodeRole(node.role)
  const [draft, setDraft] = useState(() => resolvedInit)

  useEffect(() => {
    setDraft(resolvedInit)
  }, [node.sessionKey, resolvedInit])

  const label = node.depth === 0 ? 'Lead' : node.alias

  return (
    <div
      className="px-3 py-1.5 border-b flex flex-col gap-1 text-[11.5px] shrink-0"
      style={{ borderColor: 'var(--border)', background: 'var(--raised)' }}
    >
      <div className="flex items-center gap-1.5">
        <Pencil size={11} className="shrink-0" style={{ color: 'var(--accent)' }} />
        <span className="text-[11px] font-medium shrink-0 truncate max-w-[130px]" style={{ color: 'var(--text-2)' }}>
          {label} 职责
        </span>
        {isInferred && (
          <span
            className="px-1 py-[1px] rounded-[4px] text-[9.5px] shrink-0"
            style={{ background: 'var(--subtle)', color: 'var(--text-3)' }}
            title="当前由历史派发或会话标题自动推断，保存后将固化为节点职责"
          >
            推断
          </span>
        )}
        <input
          autoFocus
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              if (!saving) onSave(draft)
            } else if (e.key === 'Escape') {
              e.preventDefault()
              e.stopPropagation()
              onCancel()
            }
          }}
          placeholder="简明职责（留空清除，如 树形拓扑图与交互组件）"
          className="flex-1 min-w-0 h-6 px-2 rounded-[5px] border bg-transparent text-[11.5px] outline-none"
          style={{ borderColor: 'var(--border-strong)', background: 'var(--subtle)', color: 'var(--text-1)' }}
        />
        <button
          type="button"
          disabled={saving}
          onClick={() => onSave(draft)}
          className="h-6 px-2.5 rounded-[5px] text-[11px] font-semibold shrink-0 disabled:opacity-50 cursor-pointer"
          style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
        >
          {saving ? '保存中…' : '保存'}
        </button>
        <button
          type="button"
          disabled={saving}
          onClick={onCancel}
          className="h-6 px-2 rounded-[5px] text-[11px] shrink-0 hover:bg-[var(--hover)] cursor-pointer"
          style={{ color: 'var(--text-3)' }}
        >
          取消
        </button>
      </div>
      {error && (
        <div className="text-[10.5px] truncate" style={{ color: 'var(--error)' }}>
          {error}
        </div>
      )}
    </div>
  )
}

/**
 * Tracks per-node recency timestamps combining workspace sessions.updated and live
 * running/question state transition instants (without changing on pure selection clicks).
 */
function useTeamActivityTimestamps(
  team: AgentTeam,
  sessions: Session[],
  runningKeys: ReadonlySet<string>,
  pendingQuestionKeys: ReadonlySet<string>
): ReadonlyMap<string, number> {
  const prevRunningRef = useRef<Set<string> | null>(null)
  const prevQuestionsRef = useRef<Set<string> | null>(null)
  const lastTransitionAtRef = useRef<Map<string, number>>(new Map())
  const prevMapRef = useRef<Map<string, number>>(new Map())
  const [transitionVersion, setTransitionVersion] = useState(0)

  useEffect(() => {
    prevRunningRef.current = null
    prevQuestionsRef.current = null
    lastTransitionAtRef.current = new Map()
  }, [team.id])

  useEffect(() => {
    const prevRun = prevRunningRef.current
    const prevQ = prevQuestionsRef.current
    const nextRun = new Set(runningKeys)
    const nextQ = new Set(pendingQuestionKeys)

    if (prevRun === null || prevQ === null) {
      prevRunningRef.current = nextRun
      prevQuestionsRef.current = nextQ
      return
    }

    const now = Date.now()
    let changed = false
    for (const n of team.nodes) {
      const k = n.sessionKey
      if (prevRun.has(k) !== nextRun.has(k) || prevQ.has(k) !== nextQ.has(k)) {
        lastTransitionAtRef.current.set(k, now)
        changed = true
      }
    }

    prevRunningRef.current = nextRun
    prevQuestionsRef.current = nextQ
    if (changed) setTransitionVersion((v) => v + 1)
  }, [team.id, team.nodes, runningKeys, pendingQuestionKeys])

  return useMemo(() => {
    const sessionUpdatedByExact = new Map<string, number>()
    const sessionUpdatedByPair = new Map<string, number>()
    for (const s of sessions) {
      const ts = normalizeEpochMs(s.updated)
      if (ts <= 0) continue
      const k = sessionKey(s)
      if (ts > (sessionUpdatedByExact.get(k) || 0)) sessionUpdatedByExact.set(k, ts)
      const pair = `${s.agent}\u001f${s.id}`
      if (ts > (sessionUpdatedByPair.get(pair) || 0)) sessionUpdatedByPair.set(pair, ts)
    }

    const nextMap = new Map<string, number>()
    for (const n of team.nodes) {
      const k = n.sessionKey
      const fromExact = sessionUpdatedByExact.get(k) || 0
      const fromHostKey = sessionUpdatedByExact.get(`${team.host}\u001f${n.agent}\u001f${n.sessionId}`) || 0
      const fromPair = sessionUpdatedByPair.get(`${n.agent}\u001f${n.sessionId}`) || 0
      const fromTransition = lastTransitionAtRef.current.get(k) || 0
      const best = Math.max(fromExact, fromHostKey, fromPair, fromTransition)
      if (best > 0) nextMap.set(k, best)
    }

    // Reuse previous Map reference when none of this team's node timestamps changed,
    // avoiding unnecessary downstream layoutTeamTree recomputations on unrelated session refreshes.
    const prev = prevMapRef.current
    if (prev.size === nextMap.size) {
      let same = true
      for (const [k, v] of nextMap) {
        if (prev.get(k) !== v) {
          same = false
          break
        }
      }
      if (same) return prev
    }
    prevMapRef.current = nextMap
    return nextMap
  }, [team.host, team.nodes, sessions, transitionVersion])
}

/**
 * Extracts workspace session titles matching this team's nodes with shallow Map reference reuse
 * so unrelated session list updates never trigger redundant layoutTeamTree recomputations.
 */
function useTeamSessionTitles(team: AgentTeam, sessions: Session[]): ReadonlyMap<string, string> {
  const prevMapRef = useRef<Map<string, string>>(new Map())

  return useMemo(() => {
    const titleByExact = new Map<string, string>()
    const titleByPair = new Map<string, string>()
    for (const s of sessions) {
      const title = typeof s.title === 'string' ? s.title.trim() : ''
      if (!title) continue
      const k = sessionKey(s)
      if (!titleByExact.has(k)) titleByExact.set(k, title)
      const pair = `${s.agent}\u001f${s.id}`
      if (!titleByPair.has(pair)) titleByPair.set(pair, title)
    }

    const nextMap = new Map<string, string>()
    for (const n of team.nodes) {
      const k = n.sessionKey
      const hit =
        titleByExact.get(k) ||
        titleByExact.get(`${team.host}\u001f${n.agent}\u001f${n.sessionId}`) ||
        titleByPair.get(`${n.agent}\u001f${n.sessionId}`) ||
        ''
      if (hit) nextMap.set(k, hit)
    }

    const prev = prevMapRef.current
    if (prev.size === nextMap.size) {
      let same = true
      for (const [k, v] of nextMap) {
        if (prev.get(k) !== v) {
          same = false
          break
        }
      }
      if (same) return prev
    }
    prevMapRef.current = nextMap
    return nextMap
  }, [team.host, team.nodes, sessions])
}

const TopologyCanvas: React.FC<{
  layout: TeamTreeLayoutResult
  variant: 'inline' | 'overlay'
  onSelectNode: (item: PositionedTreeNode) => void
  onToggleBranch: (key: string) => void
  onEditRole?: (item: PositionedTreeNode) => void
}> = ({ layout, variant, onSelectNode, onToggleBranch, onEditRole }) => {
  const orderedEdges = useMemo(() => {
    const score = (e: TeamTreeLayoutResult['edges'][number]): number =>
      (e.onActivePath ? 4 : 0) + (e.hasQuestion ? 2 : 0) + (e.isRunning ? 1 : 0)
    return [...layout.edges].sort((a, b) => score(a) - score(b))
  }, [layout.edges])

  return (
    <div
      className="relative shrink-0 select-none"
      style={{ width: layout.width, height: layout.height }}
    >
      {/* Layer 1: SVG cubic Bezier edges */}
      <svg
        width={layout.width}
        height={layout.height}
        className="absolute inset-0 pointer-events-none overflow-visible"
        aria-hidden="true"
      >
        {orderedEdges.map((edge) => {
          const baseStroke = edge.hasQuestion
            ? 'var(--warn)'
            : edge.onActivePath
              ? 'var(--accent)'
              : edge.isRunning
                ? 'color-mix(in srgb, var(--accent) 72%, var(--border-strong))'
                : 'var(--border-strong)'
          const strokeWidth = edge.onActivePath ? 2 : edge.hasQuestion || edge.isRunning ? 1.6 : 1.25

          return (
            <g key={edge.id}>
              <path
                d={edge.path}
                fill="none"
                stroke={baseStroke}
                strokeWidth={strokeWidth}
                strokeLinecap="round"
                opacity={edge.onActivePath || edge.hasQuestion || edge.isRunning ? 0.92 : 0.72}
              />
              {edge.isRunning && (
                <path
                  d={edge.path}
                  fill="none"
                  stroke={edge.hasQuestion ? 'var(--warn)' : 'var(--accent)'}
                  strokeWidth={Math.max(1.75, strokeWidth)}
                  strokeLinecap="round"
                  strokeDasharray="4 5"
                  opacity={0.95}
                >
                  <animate
                    attributeName="stroke-dashoffset"
                    from="9"
                    to="0"
                    dur="0.8s"
                    repeatCount="indefinite"
                  />
                </path>
              )}
            </g>
          )
        })}
      </svg>

      {/* Layer 2: Crisp absolutely positioned HTML node cards */}
      {layout.nodes.map((item) => {
        const isLead = item.depth === 0
        const hasCollapsedIssue = item.collapsed && item.subtreeQuestions > 0
        const hasCollapsedRun = item.collapsed && item.subtreeRunning > 0
        const showWarn = item.hasQuestion || hasCollapsedIssue
        const canCollapse = item.directChildCount > 0 && item.depth >= 1

        const borderColor = item.isSelected
          ? 'var(--accent)'
          : showWarn
            ? 'var(--warn)'
            : item.onActivePath
              ? 'color-mix(in srgb, var(--accent) 48%, var(--border-strong))'
              : 'var(--border-strong)'

        const background = item.isSelected
          ? 'var(--accent-soft)'
          : showWarn
            ? 'rgba(233, 163, 76, 0.13)'
            : isLead
              ? 'var(--subtle)'
              : 'var(--raised)'

        const titleColor = item.isSelected
          ? 'var(--text-1)'
          : showWarn
            ? 'var(--warn)'
            : item.onActivePath
              ? 'var(--text-1)'
              : 'var(--text-2)'

        if (variant === 'inline') {
          const hasRoleRow = Boolean(item.role)
          return (
            <div
              key={item.key}
              data-topology-node={item.key}
              className="absolute rounded-[7px] border flex items-stretch overflow-hidden transition-colors"
              style={{
                left: item.x,
                top: item.y,
                width: item.width,
                height: item.height,
                borderColor,
                background,
                boxShadow: item.isSelected ? '0 0 0 1px color-mix(in srgb, var(--accent) 32%, transparent)' : undefined
              }}
            >
              <button
                type="button"
                onClick={() => onSelectNode(item)}
                title={buildNodeTooltip(item)}
                className={`flex-1 min-w-0 px-1.5 flex text-left hover:bg-[var(--hover)] transition-colors cursor-pointer ${
                  hasRoleRow ? 'flex-col justify-center gap-0.5 py-0.5' : 'items-center gap-1'
                }`}
                style={{ color: titleColor }}
              >
                <div className="flex items-center gap-1 min-w-0 w-full">
                  <AgentMark agent={item.node.agent} size={11.5} />
                  <span
                    className="flex-1 min-w-0 truncate text-[11px] leading-none"
                    style={{ fontWeight: item.isSelected || isLead ? 600 : 500 }}
                  >
                    {isLead ? 'Lead' : item.node.alias}
                  </span>
                  {item.depth >= 2 && !item.isRunning && !item.hasQuestion && !canCollapse && (
                    <span
                      className="px-1 py-[1px] rounded-[3px] text-[9px] font-medium shrink-0"
                      style={{ background: 'var(--subtle)', color: 'var(--text-3)' }}
                    >
                      L{item.depth}
                    </span>
                  )}
                  {item.isRunning && <AccentSpinner size={9} stroke={1.6} />}
                  {item.hasQuestion && (
                    <span
                      className="w-3.5 h-3.5 rounded-full text-[9.5px] font-bold inline-flex items-center justify-center shrink-0"
                      style={{ background: 'rgba(233,163,76,0.22)', color: 'var(--warn)' }}
                    >
                      ?
                    </span>
                  )}
                </div>
                {hasRoleRow && (
                  <span
                    className="w-full truncate text-[10px] leading-tight"
                    style={{ color: 'var(--text-3)' }}
                  >
                    {item.role}
                  </span>
                )}
              </button>

              {canCollapse && (
                <button
                  type="button"
                  onClick={() => onToggleBranch(item.key)}
                  title={item.collapsed ? `展开 ${item.subtreeTotal} 个子节点` : '折叠此分支'}
                  className="px-1 border-l flex items-center gap-0.5 shrink-0 hover:bg-[var(--hover)] transition-colors cursor-pointer"
                  style={{
                    borderColor: 'var(--border)',
                    color: hasCollapsedIssue
                      ? 'var(--warn)'
                      : hasCollapsedRun
                        ? 'var(--accent)'
                        : 'var(--text-3)'
                  }}
                >
                  {item.collapsed ? (
                    <>
                      <span className="text-[9.5px] font-semibold tabular-nums">+{item.subtreeTotal}</span>
                      {hasCollapsedIssue && <span className="text-[9.5px] font-bold">?</span>}
                      {!hasCollapsedIssue && hasCollapsedRun && (
                        <span className="w-1.5 h-1.5 rounded-full" style={{ background: 'var(--accent)' }} />
                      )}
                    </>
                  ) : (
                    <ChevronDown size={10} />
                  )}
                </button>
              )}
            </div>
          )
        }

        // Overlay upgraded card (h=66px) with role + project folder / latest dispatch summary
        const subline = item.latestDispatch
          ? dispatchExcerpt(item.latestDispatch)
          : `${item.node.agent}${item.node.project ? ` · ${folderName(item.node.project)}` : ''}`

        return (
          <div
            key={item.key}
            data-topology-node={item.key}
            className="group/card absolute rounded-[9px] border flex items-stretch overflow-hidden transition-colors"
            style={{
              left: item.x,
              top: item.y,
              width: item.width,
              height: item.height,
              borderColor,
              background,
              boxShadow: item.isSelected
                ? '0 0 0 1.5px color-mix(in srgb, var(--accent) 42%, transparent)'
                : '0 2px 8px rgba(0, 0, 0, 0.08)'
            }}
          >
            <button
              type="button"
              onClick={() => onSelectNode(item)}
              title={buildNodeTooltip(item)}
              className="flex-1 min-w-0 px-2.5 py-1.5 flex flex-col justify-center gap-0.5 text-left hover:bg-[var(--hover)] transition-colors cursor-pointer"
            >
              <div className="flex items-center gap-1.5 min-w-0">
                <AgentMark agent={item.node.agent} size={13} />
                <span
                  className="flex-1 min-w-0 truncate text-[12px] leading-tight"
                  style={{ color: titleColor, fontWeight: item.isSelected || isLead ? 600 : 500 }}
                >
                  {isLead ? 'Lead' : item.node.alias}
                </span>
                <span
                  className="px-1 py-[1px] rounded-[4px] text-[9.5px] font-medium shrink-0"
                  style={{ background: 'var(--subtle)', color: 'var(--text-3)' }}
                >
                  {isLead ? 'L0' : `L${item.depth}`}
                </span>
                {item.isRunning && <AccentSpinner size={10} stroke={1.7} />}
                {item.hasQuestion && (
                  <span
                    className="px-1 rounded-[4px] text-[10px] font-bold shrink-0"
                    style={{ background: 'rgba(233,163,76,0.22)', color: 'var(--warn)' }}
                  >
                    ?
                  </span>
                )}
              </div>
              {item.role && (
                <div
                  className="text-[11px] truncate leading-tight font-medium"
                  style={{ color: 'var(--text-2)' }}
                >
                  {item.role}
                </div>
              )}
              <div
                className="text-[10px] truncate leading-tight"
                style={{ color: 'var(--text-3)' }}
              >
                {subline}
              </div>
            </button>

            {onEditRole && (
              <button
                type="button"
                onClick={() => onEditRole(item)}
                title={item.role ? `编辑职责：${item.role}` : '设置此节点职责'}
                aria-label={`编辑 ${isLead ? 'Lead' : item.node.alias} 职责`}
                className="w-6 border-l flex items-center justify-center shrink-0 opacity-45 group-hover/card:opacity-100 hover:bg-[var(--hover)] transition-opacity cursor-pointer"
                style={{ borderColor: 'var(--border)', color: 'var(--text-3)' }}
              >
                <Pencil size={10.5} />
              </button>
            )}

            {canCollapse && (
              <button
                type="button"
                onClick={() => onToggleBranch(item.key)}
                title={item.collapsed ? `展开 ${item.subtreeTotal} 个子节点` : '折叠此分支'}
                className="px-1.5 border-l flex flex-col items-center justify-center gap-0.5 shrink-0 hover:bg-[var(--hover)] transition-colors cursor-pointer"
                style={{
                  borderColor: 'var(--border)',
                  color: hasCollapsedIssue
                    ? 'var(--warn)'
                    : hasCollapsedRun
                      ? 'var(--accent)'
                      : 'var(--text-3)'
                }}
              >
                {item.collapsed ? (
                  <>
                    <ChevronRight size={11} />
                    <span className="text-[9.5px] font-semibold tabular-nums">+{item.subtreeTotal}</span>
                  </>
                ) : (
                  <ChevronDown size={11} />
                )}
              </button>
            )}
          </div>
        )
      })}
    </div>
  )
}

const TeamTopologyOverlay: React.FC<{
  team: AgentTeam
  selectedKey: string | null
  runningKeys: ReadonlySet<string>
  pendingQuestionKeys: ReadonlySet<string>
  collapsedKeys: ReadonlySet<string>
  sessionUpdatedAtByKey: ReadonlyMap<string, number>
  sessionTitleByKey: ReadonlyMap<string, string>
  onToggleBranch: (key: string) => void
  onExpandAll: () => void
  onCollapseL2: () => void
  onSelectNode: (item: PositionedTreeNode) => void
  onClose: () => void
}> = ({
  team,
  selectedKey,
  runningKeys,
  pendingQuestionKeys,
  collapsedKeys,
  sessionUpdatedAtByKey,
  sessionTitleByKey,
  onToggleBranch,
  onExpandAll,
  onCollapseL2,
  onSelectNode,
  onClose
}) => {
  const upsertTeam = useWorkspaceStore((s) => s.upsertTeam)
  const [filter, setFilter] = useState<TopologyFilter>('all')
  const [searchQuery, setSearchQuery] = useState('')
  const [editingRoleKey, setEditingRoleKey] = useState<string | null>(null)
  const [roleSaving, setRoleSaving] = useState(false)
  const [roleError, setRoleError] = useState('')
  const [viewport, setViewport] = useState({ zoom: 1, x: 24, y: 24 })
  const [dragging, setDragging] = useState(false)
  const viewportRef = useRef<HTMLDivElement>(null)
  const dragOriginRef = useRef<{ px: number; py: number; panX: number; panY: number } | null>(null)
  const didAutoFitRef = useRef(false)
  const editingNode = useMemo(
    () => (editingRoleKey ? team.nodes.find((n) => n.sessionKey === editingRoleKey) || null : null),
    [team.nodes, editingRoleKey]
  )

  const handleSaveOverlayRole = async (nextRole: string): Promise<void> => {
    if (!editingNode) return
    setRoleSaving(true)
    setRoleError('')
    try {
      await persistMemberRole(team, editingNode.sessionKey, nextRole, upsertTeam)
      setEditingRoleKey(null)
    } catch (err) {
      setRoleError(err instanceof Error ? err.message : String(err))
    } finally {
      setRoleSaving(false)
    }
  }

  const layout = useMemo(
    () =>
      layoutTeamTree(team, {
        selectedKey,
        runningKeys,
        pendingQuestionKeys,
        collapsedKeys,
        filter,
        searchQuery,
        sessionUpdatedAtByKey,
        sessionTitleByKey,
        layout: OVERLAY_LAYOUT_PRESET
      }),
    [
      team,
      selectedKey,
      runningKeys,
      pendingQuestionKeys,
      collapsedKeys,
      filter,
      searchQuery,
      sessionUpdatedAtByKey,
      sessionTitleByKey
    ]
  )

  const editingPositionedNode = useMemo(
    () => (editingRoleKey ? layout.nodes.find((n) => n.key === editingRoleKey) || null : null),
    [layout.nodes, editingRoleKey]
  )

  const fitToViewport = useCallback(() => {
    const vp = viewportRef.current
    if (!vp || layout.width <= 0 || layout.height <= 0) return
    const rect = vp.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    const pad = 40
    const rawScale = Math.min((rect.width - pad) / layout.width, (rect.height - pad) / layout.height)
    const nextZoom = Math.max(0.45, Math.min(1.05, Number(rawScale.toFixed(2))))
    const nextX = Math.max(16, Math.round((rect.width - layout.width * nextZoom) / 2))
    const nextY = Math.max(16, Math.round((rect.height - layout.height * nextZoom) / 2))
    setViewport({ zoom: nextZoom, x: nextX, y: nextY })
  }, [layout.width, layout.height])

  useEffect(() => {
    if (!didAutoFitRef.current) {
      didAutoFitRef.current = true
      requestAnimationFrame(() => fitToViewport())
    }
  }, [fitToViewport])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault()
        if (editingRoleKey) {
          setEditingRoleKey(null)
          setRoleError('')
        } else {
          onClose()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose, editingRoleKey])

  useEffect(() => {
    const dismiss = (): boolean => {
      onClose()
      return true
    }
    activeSheetDismissers.add(dismiss)
    return () => {
      activeSheetDismissers.delete(dismiss)
    }
  }, [onClose])

  useEffect(() => {
    const vp = viewportRef.current
    if (!vp) return
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault()
      const rect = vp.getBoundingClientRect()
      const cx = e.clientX - rect.left
      const cy = e.clientY - rect.top
      const factor = e.deltaY < 0 ? 1.1 : 0.91
      setViewport((prev) => {
        const nextZoom = Math.max(0.4, Math.min(1.8, Number((prev.zoom * factor).toFixed(3))))
        const ratio = nextZoom / prev.zoom
        return {
          zoom: nextZoom,
          x: cx - (cx - prev.x) * ratio,
          y: cy - (cy - prev.y) * ratio
        }
      })
    }
    vp.addEventListener('wheel', onWheel, { passive: false })
    return () => vp.removeEventListener('wheel', onWheel)
  }, [])

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if ((e.target as HTMLElement).closest('button, input')) return
    e.currentTarget.setPointerCapture(e.pointerId)
    setDragging(true)
    dragOriginRef.current = { px: e.clientX, py: e.clientY, panX: viewport.x, panY: viewport.y }
  }

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    const orig = dragOriginRef.current
    if (!orig) return
    const dx = e.clientX - orig.px
    const dy = e.clientY - orig.py
    setViewport((prev) => ({
      ...prev,
      x: orig.panX + dx,
      y: orig.panY + dy
    }))
  }

  const handlePointerUp = (): void => {
    dragOriginRef.current = null
    setDragging(false)
  }

  const filterEmpty = layout.matchedCount === 0

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6"
      style={{ background: 'rgba(8, 10, 16, 0.56)', backdropFilter: 'blur(4px)' }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        className="w-[92vw] max-w-[1160px] h-[84vh] rounded-[14px] border flex flex-col overflow-hidden"
        style={{
          background: 'var(--canvas)',
          borderColor: 'var(--border-strong)',
          boxShadow: 'var(--shadow-float)'
        }}
      >
        {/* Top bar */}
        <div
          className="px-4 py-2.5 border-b flex items-center gap-2.5 flex-wrap shrink-0"
          style={{ borderColor: 'var(--border)', background: 'var(--shelf)' }}
        >
          <div className="flex items-center gap-2 min-w-0">
            <GitFork size={14} style={{ color: 'var(--accent)' }} />
            <span className="text-[13px] font-semibold truncate max-w-[240px]">
              团队拓扑全览 · {team.title}
            </span>
            <span className="text-[11px] tabular-nums" style={{ color: 'var(--text-3)' }}>
              {layout.stats.totalNodes} 节点 · L{layout.stats.maxDepth}
            </span>
          </div>

          <div className="flex items-center gap-1 ml-1">
            {(
              [
                { id: 'all', label: `全部 ${layout.stats.totalNodes}` },
                { id: 'running', label: `运行中 ${layout.stats.runningCount}` },
                { id: 'question', label: `待答 ${layout.stats.questionCount}` }
              ] as const
            ).map((opt) => {
              const active = filter === opt.id
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setFilter(opt.id)}
                  className="h-6 px-2 rounded-[6px] border text-[11px] font-medium transition-colors cursor-pointer"
                  style={{
                    borderColor: active
                      ? opt.id === 'question'
                        ? 'var(--warn)'
                        : 'var(--accent)'
                      : 'var(--border)',
                    background: active
                      ? opt.id === 'question'
                        ? 'rgba(233,163,76,0.16)'
                        : 'var(--accent-soft)'
                      : 'transparent',
                    color: active
                      ? opt.id === 'question'
                        ? 'var(--warn)'
                        : 'var(--accent)'
                      : 'var(--text-2)'
                  }}
                >
                  {opt.label}
                </button>
              )
            })}
          </div>

          <div
            className="h-6 px-2 rounded-[6px] border flex items-center gap-1.5 w-[170px]"
            style={{ borderColor: 'var(--border-strong)', background: 'var(--raised)' }}
          >
            <Search size={11} style={{ color: 'var(--text-3)' }} />
            <input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="搜索别名 / 职责 / Agent…"
              className="flex-1 min-w-0 bg-transparent text-[11px] outline-none"
              style={{ color: 'var(--text-1)' }}
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="cursor-pointer"
                style={{ color: 'var(--text-3)' }}
              >
                <X size={10.5} />
              </button>
            )}
          </div>

          <div className="flex-1" />

          {layout.stats.maxDepth >= 2 && (
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={onExpandAll}
                className="h-6 px-2 rounded-[6px] border text-[11px] hover:bg-[var(--hover)] cursor-pointer"
                style={{ borderColor: 'var(--border)', color: 'var(--text-2)' }}
              >
                展开全部
              </button>
              <button
                type="button"
                onClick={onCollapseL2}
                className="h-6 px-2 rounded-[6px] border text-[11px] hover:bg-[var(--hover)] cursor-pointer"
                style={{ borderColor: 'var(--border)', color: 'var(--text-2)' }}
              >
                收起 L2
              </button>
            </div>
          )}

          {/* Zoom controls */}
          <div
            className="h-6 rounded-[6px] border inline-flex items-center overflow-hidden"
            style={{ borderColor: 'var(--border-strong)', background: 'var(--raised)' }}
          >
            <button
              type="button"
              onClick={() =>
                setViewport((v) => ({ ...v, zoom: Math.max(0.4, Number((v.zoom - 0.15).toFixed(2))) }))
              }
              title="缩小"
              className="w-6 h-full flex items-center justify-center hover:bg-[var(--hover)] cursor-pointer"
              style={{ color: 'var(--text-2)' }}
            >
              <ZoomOut size={11.5} />
            </button>
            <span
              className="px-1.5 text-[10.5px] tabular-nums border-x"
              style={{ borderColor: 'var(--border)', color: 'var(--text-2)' }}
            >
              {Math.round(viewport.zoom * 100)}%
            </span>
            <button
              type="button"
              onClick={() =>
                setViewport((v) => ({ ...v, zoom: Math.min(1.8, Number((v.zoom + 0.15).toFixed(2))) }))
              }
              title="放大"
              className="w-6 h-full flex items-center justify-center hover:bg-[var(--hover)] cursor-pointer"
              style={{ color: 'var(--text-2)' }}
            >
              <ZoomIn size={11.5} />
            </button>
            <button
              type="button"
              onClick={fitToViewport}
              title="复位并适配全图"
              className="w-6 h-full border-l flex items-center justify-center hover:bg-[var(--hover)] cursor-pointer"
              style={{ borderColor: 'var(--border)', color: 'var(--text-2)' }}
            >
              <RotateCcw size={11} />
            </button>
          </div>

          <button
            type="button"
            onClick={onClose}
            title="关闭（Esc）"
            className="w-7 h-7 rounded-[7px] flex items-center justify-center hover:bg-[var(--hover)] cursor-pointer"
            style={{ color: 'var(--text-2)' }}
          >
            <X size={14} />
          </button>
        </div>

        {editingNode && (
          <InlineRoleEditorBar
            node={editingNode}
            initialRole={editingPositionedNode?.role ?? normalizeNodeRole(editingNode.role)}
            isInferred={Boolean(editingPositionedNode?.roleInferred)}
            saving={roleSaving}
            error={roleError}
            onSave={(role) => void handleSaveOverlayRole(role)}
            onCancel={() => {
              setEditingRoleKey(null)
              setRoleError('')
            }}
          />
        )}

        {/* Pan & Zoom viewport */}
        <div
          ref={viewportRef}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          className={`flex-1 relative overflow-hidden ${dragging ? 'cursor-grabbing' : 'cursor-grab'}`}
          style={{
            backgroundImage: 'radial-gradient(var(--border) 1px, transparent 1px)',
            backgroundSize: '18px 18px'
          }}
        >
          {filterEmpty ? (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-[12px]" style={{ color: 'var(--text-3)' }}>
              <span>没有匹配当前筛选条件的节点</span>
              <button
                type="button"
                onClick={() => {
                  setFilter('all')
                  setSearchQuery('')
                }}
                className="h-7 px-3 rounded-[7px] border text-[11.5px] hover:bg-[var(--hover)] cursor-pointer"
                style={{ borderColor: 'var(--border-strong)', color: 'var(--text-1)' }}
              >
                清除筛选
              </button>
            </div>
          ) : (
            <div
              style={{
                transform: `translate3d(${viewport.x}px, ${viewport.y}px, 0) scale(${viewport.zoom})`,
                transformOrigin: '0 0',
                willChange: 'transform'
              }}
            >
              <TopologyCanvas
                layout={layout}
                variant="overlay"
                onSelectNode={(item) => {
                  onSelectNode(item)
                  onClose()
                }}
                onToggleBranch={onToggleBranch}
                onEditRole={(item) => {
                  setEditingRoleKey(item.key)
                  setRoleError('')
                }}
              />
            </div>
          )}

          {/* Subtle legend */}
          <div
            className="absolute bottom-3 right-3 px-2.5 py-1 rounded-[7px] border text-[10.5px] flex items-center gap-3 pointer-events-none"
            style={{
              background: 'color-mix(in srgb, var(--raised) 92%, transparent)',
              borderColor: 'var(--border)',
              color: 'var(--text-3)'
            }}
          >
            <span>滚轮缩放 · 拖拽平移 · 点击节点跳转</span>
          </div>
        </div>
      </div>
    </div>,
    document.body
  )
}

export interface TeamTopologyHeaderProps {
  team: AgentTeam
  selectedWorkerKey: string | null
  onSelectWorker: (key: string) => void
  onSelectLead?: () => void
  /** Enclosing WorkerSessionPane height (px) for safe horizontal drag clamping */
  containerHeight?: number
  mobile?: boolean
}

export const TeamTopologyHeader: React.FC<TeamTopologyHeaderProps> = ({
  team,
  selectedWorkerKey,
  onSelectWorker,
  onSelectLead,
  containerHeight = 0,
  mobile = false
}) => {
  const { runningKeys, pendingQuestionKeys, sessions, upsertTeam } = useWorkspaceStore(
    useShallow((s) => ({
      runningKeys: s.runningKeys,
      pendingQuestionKeys: s.pendingQuestionKeys,
      sessions: s.sessions,
      upsertTeam: s.upsertTeam
    }))
  )
  const sessionUpdatedAtByKey = useTeamActivityTimestamps(team, sessions, runningKeys, pendingQuestionKeys)
  const sessionTitleByKey = useTeamSessionTitles(team, sessions)

  const [savedPref, setSavedPref] = useState<SavedPref>(() => readSavedPref())
  const [customHeight, setCustomHeight] = useState<number | null>(() => readSavedTopologyHeight())
  const [resizingHeight, setResizingHeight] = useState(false)
  const [tourExpandedOverride, setTourExpandedOverride] = useState<boolean | null>(null)
  const [overlayOpen, setOverlayOpen] = useState(false)
  const [roleEditorOpen, setRoleEditorOpen] = useState(false)
  const [roleSaving, setRoleSaving] = useState(false)
  const [roleError, setRoleError] = useState('')
  const [inlineFilter, setInlineFilter] = useState<TopologyFilter>('all')
  const [collapsedKeys, setCollapsedKeys] = useState<Set<string>>(() => new Set())
  const [containerWidth, setContainerWidth] = useState<number>(460)
  const inlineScrollRef = useRef<HTMLDivElement>(null)
  const heightDragCleanupRef = useRef<(() => void) | null>(null)
  const runCycleRef = useRef(0)
  const questionCycleRef = useRef(0)

  useEffect(() => {
    return () => {
      heightDragCleanupRef.current?.()
    }
  }, [])

  // Reset per-team filter & collapsed branches when switching teams
  useEffect(() => {
    setInlineFilter('all')
    setCollapsedKeys(new Set())
    setOverlayOpen(false)
    setTourExpandedOverride(null)
    setRoleEditorOpen(false)
    setRoleError('')
  }, [team.id])

  const expanded =
    tourExpandedOverride !== null
      ? tourExpandedOverride
      : resolveDefaultTopologyExpanded(team.nodes.length, savedPref)

  useEffect(() => {
    if (!expanded) heightDragCleanupRef.current?.()
  }, [expanded])

  // Subscribe to --tour topology commands without mutating real user preferences
  useEffect(() => {
    return window.onecode.onTourCommand(({ cmd, arg }) => {
      if (cmd !== 'topology') return
      if (arg === 'expand') {
        setTourExpandedOverride(true)
        setOverlayOpen(false)
      } else if (arg === 'collapse') {
        setTourExpandedOverride(false)
        setOverlayOpen(false)
      } else if (arg === 'overlay') {
        setOverlayOpen(true)
      } else if (arg === 'reset') {
        setTourExpandedOverride(null)
        setOverlayOpen(false)
      }
    })
  }, [])

  // Track inline container width for responsive zero-horizontal-scroll LR column sizing
  useEffect(() => {
    const el = inlineScrollRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const update = (): void => {
      const w = el.clientWidth
      if (w > 0) setContainerWidth(w)
    }
    update()
    const obs = new ResizeObserver(update)
    obs.observe(el)
    return () => obs.disconnect()
  }, [expanded])

  const activeNode = useMemo(() => {
    if (selectedWorkerKey) {
      const exact = team.nodes.find((n) => n.sessionKey === selectedWorkerKey)
      if (exact) return exact
    }
    return team.nodes.find((n) => n.depth === 1) || team.nodes[0] || null
  }, [team.nodes, selectedWorkerKey])

  const breadcrumb = useMemo(
    () => (activeNode ? getTeamAncestorChain(team, activeNode.sessionKey) : []),
    [team, activeNode]
  )

  const maxDepthFull = useMemo(
    () => team.nodes.reduce((m, n) => Math.max(m, n.depth || 0), 0),
    [team.nodes]
  )

  // Omit nodeHeight so layoutTeamTree automatically selects 40px when any explicit or inferred role exists,
  // and keeps 28px compact height when no node has a role.
  const inlineLayoutOptions = useMemo<TreeLayoutOptions>(() => {
    const base =
      containerWidth > 0
        ? computeAdaptiveCompactOptions(containerWidth, maxDepthFull)
        : COMPACT_LAYOUT_PRESET
    const { nodeHeight: _autoNodeHeight, ...columnOpts } = base
    return columnOpts
  }, [containerWidth, maxDepthFull])

  const handleSaveActiveRole = async (nextRole: string): Promise<void> => {
    if (!activeNode) return
    setRoleSaving(true)
    setRoleError('')
    try {
      await persistMemberRole(team, activeNode.sessionKey, nextRole, upsertTeam)
      setRoleEditorOpen(false)
    } catch (err) {
      setRoleError(err instanceof Error ? err.message : String(err))
    } finally {
      setRoleSaving(false)
    }
  }

  const showInlineToolbar =
    expanded && (team.nodes.length > SMALL_TEAM_AUTO_EXPAND_LIMIT || inlineFilter !== 'all')
  const headerChromeHeight = showInlineToolbar ? 62 : 36

  const effectiveTopologyHeightLimit = useMemo(() => {
    const paneH = containerHeight > 0 ? containerHeight : 0
    if (customHeight !== null) {
      return clampInlineTopologyHeight(customHeight, paneH, headerChromeHeight)
    }
    if (paneH > 0) {
      return Math.min(
        DEFAULT_INLINE_TOPOLOGY_MAX_HEIGHT,
        clampInlineTopologyHeight(DEFAULT_INLINE_TOPOLOGY_MAX_HEIGHT, paneH, headerChromeHeight)
      )
    }
    return DEFAULT_INLINE_TOPOLOGY_MAX_HEIGHT
  }, [customHeight, containerHeight, headerChromeHeight])

  const layout = useMemo(
    () =>
      layoutTeamTree(team, {
        selectedKey: activeNode?.sessionKey || null,
        runningKeys,
        pendingQuestionKeys,
        collapsedKeys,
        filter: inlineFilter,
        sessionUpdatedAtByKey,
        sessionTitleByKey,
        layout: inlineLayoutOptions,
        anchorRootTopThreshold: effectiveTopologyHeightLimit
      }),
    [
      team,
      activeNode?.sessionKey,
      runningKeys,
      pendingQuestionKeys,
      collapsedKeys,
      inlineFilter,
      sessionUpdatedAtByKey,
      sessionTitleByKey,
      inlineLayoutOptions,
      effectiveTopologyHeightLimit
    ]
  )

  const activePositionedNode = useMemo(
    () => (activeNode ? layout.nodes.find((n) => n.key === activeNode.sessionKey) || null : null),
    [layout.nodes, activeNode]
  )
  const activeNodeRole = activePositionedNode?.role ?? normalizeNodeRole(activeNode?.role)
  const activeNodeRoleInferred = Boolean(activePositionedNode?.roleInferred)

  const startHeightResize = (e: React.MouseEvent): void => {
    e.preventDefault()
    heightDragCleanupRef.current?.()
    const startY = e.clientY
    const startH =
      inlineScrollRef.current?.getBoundingClientRect().height || effectiveTopologyHeightLimit
    const paneH = containerHeight > 0 ? containerHeight : 0
    setResizingHeight(true)
    const prevCursor = document.body.style.cursor
    const prevSelect = document.body.style.userSelect
    document.body.style.cursor = 'row-resize'
    document.body.style.userSelect = 'none'
    let latestH = clampInlineTopologyHeight(startH, paneH, headerChromeHeight)

    const onMove = (ev: MouseEvent): void => {
      const nextH = clampInlineTopologyHeight(startH + (ev.clientY - startY), paneH, headerChromeHeight)
      latestH = nextH
      setCustomHeight(nextH)
    }

    const cleanup = (): void => {
      setResizingHeight(false)
      document.body.style.cursor = prevCursor
      document.body.style.userSelect = prevSelect
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      if (heightDragCleanupRef.current === cleanup) heightDragCleanupRef.current = null
    }

    const onUp = (): void => {
      cleanup()
      writeSavedTopologyHeight(latestH)
    }

    heightDragCleanupRef.current = cleanup
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  // Gently keep active node visible inside the inline vertical scroll area
  useEffect(() => {
    if (!expanded || !activeNode?.sessionKey || !inlineScrollRef.current) return
    const el = inlineScrollRef.current.querySelector(
      `[data-topology-node="${CSS.escape(activeNode.sessionKey)}"]`
    ) as HTMLElement | null
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [expanded, activeNode?.sessionKey])

  const toggleExpanded = (): void => {
    const next = !expanded
    const pref: 'expanded' | 'collapsed' = next ? 'expanded' : 'collapsed'
    setTourExpandedOverride(null)
    setSavedPref(pref)
    writeSavedPref(pref)
  }

  const toggleBranch = useCallback((key: string) => {
    setCollapsedKeys((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])

  const expandAllBranches = useCallback(() => {
    setCollapsedKeys(new Set())
  }, [])

  const collapseL2Branches = useCallback(() => {
    const parentSet = new Set<string>()
    for (const n of team.nodes) {
      if (n.depth >= 2 && n.parentKey) parentSet.add(n.parentKey)
    }
    setCollapsedKeys(parentSet)
  }, [team.nodes])

  const selectNodeKey = useCallback(
    (key: string) => {
      const target = team.nodes.find((n) => n.sessionKey === key)
      if (!target) return
      if (target.depth === 0 || key === team.rootKey) {
        onSelectLead?.()
        return
      }
      // Ensure ancestors of target are expanded so it is visible in the inline tree
      const chain = getTeamAncestorChain(team, key)
      if (chain.length > 1) {
        setCollapsedKeys((prev) => {
          let changed = false
          const next = new Set(prev)
          for (let i = 0; i < chain.length - 1; i++) {
            if (next.delete(chain[i].sessionKey)) changed = true
          }
          return changed ? next : prev
        })
      }
      onSelectWorker(key)
    },
    [team, onSelectLead, onSelectWorker]
  )

  const handleSelectNode = useCallback(
    (item: PositionedTreeNode) => {
      selectNodeKey(item.key)
    },
    [selectNodeKey]
  )

  const cycleToNext = (keys: string[], cursorRef: React.MutableRefObject<number>): void => {
    if (keys.length === 0) return
    if (inlineFilter !== 'all') setInlineFilter('all')
    // Prefer Worker/Sub-agent keys first when Lead and Workers share status
    const ordered = [
      ...keys.filter((k) => k !== team.rootKey),
      ...keys.filter((k) => k === team.rootKey)
    ]
    const idx = cursorRef.current % ordered.length
    cursorRef.current = (idx + 1) % ordered.length
    selectNodeKey(ordered[idx])
  }

  const workersCount = team.nodes.filter((n) => n.depth >= 1).length
  const hasCollapsedAny = collapsedKeys.size > 0

  return (
    <div className="shrink-0">
      {/* State 1: 36px Compact Topology Status Bar */}
      <div
        className="h-[36px] px-2.5 border-b flex items-center gap-1.5 text-[11.5px]"
        style={{ borderColor: 'var(--border)', background: 'var(--shelf)' }}
      >
        <GitFork size={12.5} className="shrink-0" style={{ color: 'var(--text-3)' }} />

        {/* Current node ancestor path */}
        <div className="flex-1 min-w-0 flex items-center gap-0.5 overflow-hidden">
          {workersCount === 0 ? (
            <span
              className="text-[11.5px] inline-flex items-center gap-1.5 truncate"
              style={{ color: 'var(--text-3)' }}
            >
              <Users size={11.5} className="shrink-0" />
              <span className="truncate">等待 Lead 自主创建 Worker…</span>
            </span>
          ) : (
            breadcrumb.map((b, idx) => {
              const isLeaf = idx === breadcrumb.length - 1
              const isLead = b.depth === 0
              return (
                <React.Fragment key={b.sessionKey}>
                  {idx > 0 && (
                    <ChevronRight size={10} className="shrink-0" style={{ color: 'var(--text-3)' }} />
                  )}
                  <button
                    type="button"
                    onClick={() => selectNodeKey(b.sessionKey)}
                    title={isLead ? '点击聚焦左侧 Lead 会话' : `${b.alias} · ${b.agent}`}
                    className={`px-1.5 py-0.5 rounded-[5px] inline-flex items-center gap-1 hover:bg-[var(--hover)] transition-colors cursor-pointer ${
                      isLeaf ? 'min-w-0' : 'shrink-0'
                    }`}
                    style={{
                      color: isLeaf ? 'var(--text-1)' : 'var(--text-2)',
                      fontWeight: isLeaf ? 600 : 400
                    }}
                  >
                    {isLeaf && <AgentMark agent={b.agent} size={11.5} />}
                    <span className={isLeaf ? 'truncate max-w-[130px]' : 'truncate max-w-[82px]'}>
                      {isLead ? 'Lead' : b.alias}
                    </span>
                  </button>
                </React.Fragment>
              )
            })
          )}
          {activeNode && !mobile && (
            <button
              type="button"
              onClick={() => {
                setRoleEditorOpen((v) => !v)
                setRoleError('')
              }}
              title={activeNodeRole ? `职责：${activeNodeRole}（点击编辑）` : `设置「${activeNode.depth === 0 ? 'Lead' : activeNode.alias}」职责`}
              className="ml-0.5 px-1.5 h-[20px] rounded-[4px] inline-flex items-center gap-1 min-w-0 max-w-[150px] hover:bg-[var(--hover)] transition-colors cursor-pointer"
              style={{
                background: roleEditorOpen ? 'var(--accent-soft)' : activeNodeRole ? 'var(--subtle)' : 'transparent',
                color: roleEditorOpen ? 'var(--accent)' : 'var(--text-3)'
              }}
            >
              {activeNodeRole && <span className="truncate text-[10px]">{activeNodeRole}</span>}
              <Pencil size={10} className="shrink-0" />
            </button>
          )}
        </div>

        {/* Global live status cycle badges */}
        <div className="flex items-center gap-1 shrink-0">
          {layout.stats.questionCount > 0 && (
            <button
              type="button"
              onClick={() => cycleToNext(layout.stats.questionKeysOrdered, questionCycleRef)}
              title="点击轮询跳转到待回答节点"
              className="h-[22px] px-1.5 rounded-[5px] border text-[10.5px] font-semibold inline-flex items-center gap-0.5 tabular-nums cursor-pointer transition-colors"
              style={{
                borderColor: 'color-mix(in srgb, var(--warn) 65%, transparent)',
                background: 'rgba(233, 163, 76, 0.16)',
                color: 'var(--warn)'
              }}
            >
              <span>?</span>
              <span>{layout.stats.questionCount} 待答</span>
            </button>
          )}

          {layout.stats.runningCount > 0 && (
            <button
              type="button"
              onClick={() => cycleToNext(layout.stats.runningKeysOrdered, runCycleRef)}
              title="点击轮询跳转到运行中节点"
              className="h-[22px] px-1.5 rounded-[5px] border text-[10.5px] font-medium inline-flex items-center gap-1 tabular-nums hover:bg-[var(--hover)] cursor-pointer transition-colors"
              style={{
                borderColor: 'color-mix(in srgb, var(--accent) 40%, var(--border))',
                background: 'var(--accent-soft)',
                color: 'var(--accent)'
              }}
            >
              <AccentSpinner size={8.5} stroke={1.6} />
              <span>{layout.stats.runningCount} 活跃</span>
            </button>
          )}

          {/* Expand / Collapse inline tree toggle */}
          <button
            type="button"
            onClick={toggleExpanded}
            title={expanded ? '收起内联树形节点图' : '展开内联树形节点图'}
            className="h-[22px] px-1.5 rounded-[5px] border text-[10.5px] font-medium inline-flex items-center gap-1 tabular-nums hover:bg-[var(--hover)] cursor-pointer transition-colors"
            style={{
              borderColor:
                !expanded && layout.stats.totalNodes > SMALL_TEAM_AUTO_EXPAND_LIMIT
                  ? 'color-mix(in srgb, var(--accent) 45%, var(--border-strong))'
                  : 'var(--border-strong)',
              background:
                expanded || layout.stats.totalNodes > SMALL_TEAM_AUTO_EXPAND_LIMIT
                  ? 'var(--raised)'
                  : 'transparent',
              color: 'var(--text-2)'
            }}
          >
            <span>{layout.stats.totalNodes} 节点</span>
            {expanded ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
          </button>

          {/* Fullscreen overlay button */}
          <button
            type="button"
            onClick={() => setOverlayOpen(true)}
            title="全屏查看团队拓扑图"
            aria-label="全屏查看团队拓扑图"
            className="w-[22px] h-[22px] rounded-[5px] border flex items-center justify-center hover:bg-[var(--hover)] cursor-pointer transition-colors"
            style={{ borderColor: 'var(--border-strong)', color: 'var(--text-2)' }}
          >
            <Maximize2 size={11} />
          </button>
        </div>
      </div>

      {roleEditorOpen && activeNode && !mobile && (
        <InlineRoleEditorBar
          node={activeNode}
          initialRole={activeNodeRole}
          isInferred={activeNodeRoleInferred}
          saving={roleSaving}
          error={roleError}
          onSave={(role) => void handleSaveActiveRole(role)}
          onCancel={() => {
            setRoleEditorOpen(false)
            setRoleError('')
          }}
        />
      )}

      {/* State 2: Inline LR SVG Tree Graph */}
      {expanded && (
        <div
          className="relative border-b flex flex-col"
          style={{ borderColor: 'var(--border)', background: 'var(--canvas)' }}
        >
          {showInlineToolbar && (
            <div
              className="px-2.5 py-1 border-b flex items-center justify-between gap-2 text-[10.5px]"
              style={{ borderColor: 'var(--border)', background: 'var(--shelf)' }}
            >
              <div className="flex items-center gap-1">
                {(
                  [
                    { id: 'all', label: `全部 ${layout.stats.totalNodes}` },
                    { id: 'running', label: `活跃 ${layout.stats.runningCount}` },
                    { id: 'question', label: `待答 ${layout.stats.questionCount}` }
                  ] as const
                ).map((tab) => {
                  const active = inlineFilter === tab.id
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setInlineFilter(tab.id)}
                      className="h-5 px-1.5 rounded-[4px] border font-medium transition-colors cursor-pointer"
                      style={{
                        borderColor: active
                          ? tab.id === 'question'
                            ? 'var(--warn)'
                            : 'var(--accent)'
                          : 'transparent',
                        background: active
                          ? tab.id === 'question'
                            ? 'rgba(233,163,76,0.16)'
                            : 'var(--accent-soft)'
                          : 'transparent',
                        color: active
                          ? tab.id === 'question'
                            ? 'var(--warn)'
                            : 'var(--accent)'
                          : 'var(--text-3)'
                      }}
                    >
                      {tab.label}
                    </button>
                  )
                })}
              </div>

              <div className="flex items-center gap-1.5 min-w-0">
                {layout.stats.maxDepth >= 2 && (
                  <button
                    type="button"
                    onClick={hasCollapsedAny ? expandAllBranches : collapseL2Branches}
                    className="px-1.5 py-0.5 rounded-[4px] hover:bg-[var(--hover)] shrink-0 cursor-pointer"
                    style={{ color: 'var(--text-3)' }}
                  >
                    {hasCollapsedAny ? '展开分支' : '收起 L2'}
                  </button>
                )}
                {activeNode && (
                  <span className="truncate font-mono text-[10px]" style={{ color: 'var(--text-3)' }}>
                    {activeNode.agent} · {machineLabel(activeNode.host)}
                  </span>
                )}
              </div>
            </div>
          )}

          <div
            ref={inlineScrollRef}
            className="overflow-y-auto overflow-x-auto"
            style={
              customHeight !== null
                ? { height: effectiveTopologyHeightLimit }
                : { maxHeight: effectiveTopologyHeightLimit }
            }
          >
            {inlineFilter !== 'all' && layout.matchedCount === 0 ? (
              <div
                className="h-[52px] px-3 flex items-center justify-center gap-2 text-[11px]"
                style={{ color: 'var(--text-3)' }}
              >
                <span>暂无符合当前筛选条件的节点</span>
                <button
                  type="button"
                  onClick={() => setInlineFilter('all')}
                  className="px-1.5 py-0.5 rounded-[4px] border hover:bg-[var(--hover)] cursor-pointer"
                  style={{ borderColor: 'var(--border-strong)', color: 'var(--text-1)' }}
                >
                  显示全部
                </button>
              </div>
            ) : (
              <TopologyCanvas
                layout={layout}
                variant="inline"
                onSelectNode={handleSelectNode}
                onToggleBranch={toggleBranch}
              />
            )}
          </div>

          {!mobile && (
            <div
              onMouseDown={startHeightResize}
              onDoubleClick={() => {
                setCustomHeight(null)
                writeSavedTopologyHeight(null)
              }}
              title="拖动调整高度，双击重置"
              className="absolute left-0 right-0 bottom-0 h-[6px] -mb-[3px] z-20 cursor-row-resize group flex items-center select-none"
            >
              <div
                className="h-[2px] w-full transition-colors group-hover:bg-[var(--accent)]/50"
                style={{
                  background: resizingHeight ? 'var(--accent)' : undefined
                }}
              />
            </div>
          )}
        </div>
      )}

      {/* State 3: Fullscreen Topology Overlay */}
      {overlayOpen && (
        <TeamTopologyOverlay
          team={team}
          selectedKey={activeNode?.sessionKey || null}
          runningKeys={runningKeys}
          pendingQuestionKeys={pendingQuestionKeys}
          collapsedKeys={collapsedKeys}
          sessionUpdatedAtByKey={sessionUpdatedAtByKey}
          sessionTitleByKey={sessionTitleByKey}
          onToggleBranch={toggleBranch}
          onExpandAll={expandAllBranches}
          onCollapseL2={collapseL2Branches}
          onSelectNode={handleSelectNode}
          onClose={() => setOverlayOpen(false)}
        />
      )}
    </div>
  )
}

export interface MobileTeamTopologyBarProps {
  team: AgentTeam
  currentKey: string
  onSelectKey: (key: string) => void
}

export const MobileTeamTopologyBar: React.FC<MobileTeamTopologyBarProps> = ({
  team,
  currentKey,
  onSelectKey
}) => {
  const { runningKeys, pendingQuestionKeys, sessions } = useWorkspaceStore(
    useShallow((s) => ({
      runningKeys: s.runningKeys,
      pendingQuestionKeys: s.pendingQuestionKeys,
      sessions: s.sessions
    }))
  )
  const sessionUpdatedAtByKey = useTeamActivityTimestamps(team, sessions, runningKeys, pendingQuestionKeys)
  const sessionTitleByKey = useTeamSessionTitles(team, sessions)
  const [sheetOpen, setSheetOpen] = useState(false)
  const [filter, setFilter] = useState<TopologyFilter>('all')
  const [collapsedKeys, setCollapsedKeys] = useState<Set<string>>(() => new Set())
  const questionCycleRef = useRef(0)

  useEffect(() => {
    setSheetOpen(false)
    setFilter('all')
    setCollapsedKeys(new Set())
  }, [team.id])

  // Register Android Back dismissal while mobile sheet is open
  useEffect(() => {
    if (!sheetOpen) return
    const dismiss = (): boolean => {
      setSheetOpen(false)
      return true
    }
    activeSheetDismissers.add(dismiss)
    return () => {
      activeSheetDismissers.delete(dismiss)
    }
  }, [sheetOpen])

  // Tour verification command support
  useEffect(() => {
    return window.onecode.onTourCommand(({ cmd, arg }) => {
      if (cmd !== 'topology') return
      if (arg === 'mobileSheet') setSheetOpen(true)
      else if (arg === 'collapse' || arg === 'reset') setSheetOpen(false)
    })
  }, [])

  const layout = useMemo(
    () =>
      layoutTeamTree(team, {
        selectedKey: currentKey,
        runningKeys,
        pendingQuestionKeys,
        collapsedKeys,
        filter,
        sessionUpdatedAtByKey,
        sessionTitleByKey
      }),
    [team, currentKey, runningKeys, pendingQuestionKeys, collapsedKeys, filter, sessionUpdatedAtByKey, sessionTitleByKey]
  )

  const chain = useMemo(() => getTeamAncestorChain(team, currentKey), [team, currentKey])
  const currentNode = chain[chain.length - 1] || team.nodes[0] || null
  const currentPathLabel = useMemo(() => {
    if (!chain.length) return 'Lead'
    if (chain.length === 1) return chain[0].depth === 0 ? 'Lead' : chain[0].alias
    const last = chain[chain.length - 1]
    const prev = chain[chain.length - 2]
    return `${prev.depth === 0 ? 'Lead' : prev.alias} › ${last.alias}`
  }, [chain])

  const toggleBranch = (key: string): void => {
    setCollapsedKeys((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const jumpNextQuestion = (): void => {
    const list = layout.stats.questionKeysOrdered
    if (!list.length) return
    const idx = questionCycleRef.current % list.length
    questionCycleRef.current = (idx + 1) % list.length
    triggerHaptic('light')
    onSelectKey(list[idx])
  }

  return (
    <>
      {/* 38px compact mobile bar */}
      <div
        data-no-swipe-back="true"
        className="h-[38px] px-3 border-b flex items-center gap-2 shrink-0"
        style={{ borderColor: 'var(--border)', background: 'var(--shelf)' }}
      >
        <button
          type="button"
          onClick={() => {
            triggerHaptic('light')
            setSheetOpen(true)
          }}
          className="flex-1 min-w-0 flex items-center gap-1.5 text-left"
        >
          {currentNode && <AgentMark agent={currentNode.agent} size={13} />}
          <span className="truncate text-[12px] font-medium" style={{ color: 'var(--text-1)' }}>
            {currentPathLabel}
          </span>
          {currentNode && runningKeys.has(currentNode.sessionKey) && (
            <AccentSpinner size={9.5} stroke={1.6} />
          )}
        </button>

        <div className="flex items-center gap-1.5 shrink-0">
          {layout.stats.questionCount > 0 && (
            <button
              type="button"
              onClick={jumpNextQuestion}
              className="h-6 px-1.5 rounded-full border text-[11px] font-semibold inline-flex items-center gap-0.5 tabular-nums"
              style={{
                borderColor: 'var(--warn)',
                background: 'rgba(233,163,76,0.16)',
                color: 'var(--warn)'
              }}
            >
              <span>?</span>
              <span>{layout.stats.questionCount}</span>
            </button>
          )}
          {layout.stats.runningCount > 0 && (
            <span
              className="h-6 px-1.5 rounded-full text-[11px] font-medium inline-flex items-center gap-1 tabular-nums"
              style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
            >
              <AccentSpinner size={8.5} stroke={1.6} />
              <span>{layout.stats.runningCount}</span>
            </span>
          )}
          <button
            type="button"
            onClick={() => {
              triggerHaptic('light')
              setSheetOpen(true)
            }}
            className="h-6 px-2 rounded-full border text-[11px] font-medium inline-flex items-center gap-1 tabular-nums"
            style={{
              borderColor: 'var(--border-strong)',
              background: 'var(--raised)',
              color: 'var(--text-1)'
            }}
          >
            <GitFork size={11} style={{ color: 'var(--accent)' }} />
            <span>树 · {layout.stats.totalNodes}</span>
            <ChevronDown size={11} />
          </button>
        </div>
      </div>

      {/* 65% height Bottom Sheet indented tree */}
      {sheetOpen &&
        createPortal(
          <div
            className="fixed inset-0 z-50 flex flex-col justify-end"
            style={{ background: 'rgba(8, 10, 16, 0.5)' }}
            onClick={(e) => {
              if (e.target === e.currentTarget) setSheetOpen(false)
            }}
          >
            <div
              className="w-full h-[65vh] max-h-[68vh] rounded-t-[16px] border-t flex flex-col overflow-hidden"
              style={{
                background: 'var(--canvas)',
                borderColor: 'var(--border-strong)',
                paddingBottom: 'env(safe-area-inset-bottom)'
              }}
            >
              {/* Drag handle */}
              <div className="pt-2 pb-1 flex justify-center shrink-0">
                <div className="w-9 h-1 rounded-full" style={{ background: 'var(--border-strong)' }} />
              </div>

              {/* Header */}
              <div
                className="px-4 py-2 border-b flex items-center justify-between gap-2 shrink-0"
                style={{ borderColor: 'var(--border)' }}
              >
                <div className="flex items-center gap-2 min-w-0">
                  <GitFork size={14} style={{ color: 'var(--accent)' }} />
                  <span className="text-[14px] font-semibold truncate">
                    团队节点树 · {layout.stats.totalNodes}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setSheetOpen(false)}
                  aria-label="关闭团队节点树"
                  className="w-8 h-8 rounded-[8px] flex items-center justify-center"
                  style={{ color: 'var(--text-2)' }}
                >
                  <X size={16} />
                </button>
              </div>

              {/* Filter pills */}
              <div
                className="px-4 py-2 border-b flex items-center gap-1.5 shrink-0"
                style={{ borderColor: 'var(--border)', background: 'var(--shelf)' }}
              >
                {(
                  [
                    { id: 'all', label: `全部 ${layout.stats.totalNodes}` },
                    { id: 'running', label: `活跃 ${layout.stats.runningCount}` },
                    { id: 'question', label: `待答 ${layout.stats.questionCount}` }
                  ] as const
                ).map((opt) => {
                  const active = filter === opt.id
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setFilter(opt.id)}
                      className="h-7 px-2.5 rounded-full border text-[12px] font-medium"
                      style={{
                        borderColor: active
                          ? opt.id === 'question'
                            ? 'var(--warn)'
                            : 'var(--accent)'
                          : 'var(--border)',
                        background: active
                          ? opt.id === 'question'
                            ? 'rgba(233,163,76,0.16)'
                            : 'var(--accent-soft)'
                          : 'var(--raised)',
                        color: active
                          ? opt.id === 'question'
                            ? 'var(--warn)'
                            : 'var(--accent)'
                          : 'var(--text-2)'
                      }}
                    >
                      {opt.label}
                    </button>
                  )
                })}
              </div>

              {/* Indented touch-friendly tree rows (min-h 44px) */}
              <div className="flex-1 overflow-y-auto px-2.5 py-2 space-y-1">
                {layout.flatRows.map((row) => {
                  const isLead = row.depth === 0
                  const active = row.key === currentKey
                  const hasSubQ = row.collapsed && row.subtreeQuestions > 0
                  const hasSubRun = row.collapsed && row.subtreeRunning > 0
                  const canCollapse = row.directChildCount > 0 && row.depth >= 1

                  return (
                    <div
                      key={row.key}
                      className="min-h-[44px] rounded-[10px] border flex items-stretch overflow-hidden"
                      style={{
                        marginLeft: Math.min(row.depth, 3) * 16,
                        borderColor: active
                          ? 'var(--accent)'
                          : row.hasQuestion || hasSubQ
                            ? 'var(--warn)'
                            : 'var(--border)',
                        background: active
                          ? 'var(--accent-soft)'
                          : row.hasQuestion || hasSubQ
                            ? 'rgba(233,163,76,0.12)'
                            : 'var(--raised)'
                      }}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          triggerHaptic('light')
                          onSelectKey(row.key)
                          setSheetOpen(false)
                        }}
                        className="flex-1 min-w-0 px-3 py-1.5 flex items-center gap-2 text-left"
                      >
                        {row.depth > 0 && (
                          <span className="text-[11px] font-mono shrink-0" style={{ color: 'var(--text-3)' }}>
                            └
                          </span>
                        )}
                        <AgentMark agent={row.node.agent} size={14} />
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span
                              className="truncate text-[13px]"
                              style={{
                                color: active ? 'var(--text-1)' : row.hasQuestion ? 'var(--warn)' : 'var(--text-1)',
                                fontWeight: active || isLead ? 600 : 500
                              }}
                            >
                              {isLead ? 'Lead' : row.node.alias}
                            </span>
                            <span
                              className="px-1.5 py-[1px] rounded-[4px] text-[10px] shrink-0"
                              style={{ background: 'var(--subtle)', color: 'var(--text-3)' }}
                            >
                              {isLead ? 'Lead' : `L${row.depth}`}
                            </span>
                          </div>
                          {row.role && (
                            <div className="text-[11px] truncate" style={{ color: 'var(--text-2)' }}>
                              {row.role}
                            </div>
                          )}
                          <div className="text-[10.5px] truncate" style={{ color: 'var(--text-3)' }}>
                            {row.latestDispatch
                              ? dispatchExcerpt(row.latestDispatch)
                              : `${row.node.agent}${row.node.project ? ` · ${folderName(row.node.project)}` : ''}`}
                          </div>
                        </div>

                        {row.isRunning && <AccentSpinner size={11} stroke={1.7} />}
                        {row.hasQuestion && (
                          <span
                            className="px-1.5 py-0.5 rounded-[5px] text-[11px] font-bold shrink-0"
                            style={{ background: 'rgba(233,163,76,0.2)', color: 'var(--warn)' }}
                          >
                            ? 待答
                          </span>
                        )}
                      </button>

                      {canCollapse && (
                        <button
                          type="button"
                          onClick={() => {
                            triggerHaptic('light')
                            toggleBranch(row.key)
                          }}
                          className="w-11 border-l flex items-center justify-center gap-0.5 shrink-0"
                          style={{
                            borderColor: 'var(--border)',
                            color: hasSubQ ? 'var(--warn)' : hasSubRun ? 'var(--accent)' : 'var(--text-3)'
                          }}
                        >
                          {row.collapsed ? (
                            <span className="text-[11px] font-semibold tabular-nums">
                              +{row.subtreeTotal}
                              {hasSubQ ? '?' : ''}
                            </span>
                          ) : (
                            <ChevronDown size={14} />
                          )}
                        </button>
                      )}
                    </div>
                  )
                })}
              </div>
            </div>
          </div>,
          document.body
        )}
    </>
  )
}
