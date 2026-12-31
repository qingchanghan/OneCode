import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  Columns2,
  Copy,
  FileCode2,
  FileText,
  Folder,
  GitFork,
  Globe,
  Image as ImageIcon,
  Maximize2,
  Minimize2,
  Plus,
  X
} from 'lucide-react'
import {
  computeTabDisplayLabels,
  type DockActiveView,
  type FileTab
} from '../../lib/fileTabsLogic'
import { triggerHaptic } from '../../mobile-bridge'

export interface RightWorkspaceTabBarProps {
  tabs: FileTab[]
  activeView: DockActiveView
  activeTabId: string | null
  showWorkersTab?: boolean
  workerCount?: number
  activeWorkerRunningCount?: number
  showSideBySideToggle?: boolean
  sideBySide?: boolean
  expanded?: boolean
  showExpandToggle?: boolean
  showCloseButton?: boolean
  mobile?: boolean
  onSelectWorkers?: () => void
  onSelectTab: (tabId: string) => void
  onCloseTab: (tabId: string) => void
  onCloseOtherTabs: (tabId: string) => void
  onCloseRightTabs: (tabId: string) => void
  onCloseAllTabs: () => void
  onAddDirectoryTab?: () => void
  onToggleSideBySide?: () => void
  onToggleExpand?: () => void
  onClosePanel?: () => void
}

const CODE_EXT_RE = /\.(py|ts|tsx|js|jsx|mjs|cjs|css|scss|less|cu|c|cc|cpp|h|hpp|rs|go|sh|zsh|bash|json|yaml|yml|toml|sql|swift|kt|java|rb|php|xml|vue|svelte)$/i
const HTML_EXT_RE = /\.html?$/i
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i

export function resolveTabIconKind(tab: Pick<FileTab, 'isDirectory' | 'target'>): 'dir' | 'html' | 'image' | 'code' | 'file' {
  if (tab.isDirectory) return 'dir'
  const clean = (tab.target.path || '').replace(/[?#].*$/, '')
  if (clean.endsWith('/')) return 'dir'
  if (HTML_EXT_RE.test(clean)) return 'html'
  if (IMAGE_EXT_RE.test(clean)) return 'image'
  if (CODE_EXT_RE.test(clean)) return 'code'
  return 'file'
}

function renderTabIcon(tab: FileTab, isActive: boolean): React.ReactNode {
  const kind = resolveTabIconKind(tab)
  const color = kind === 'dir' ? 'var(--accent)' : isActive ? 'var(--text-1)' : 'var(--text-3)'
  switch (kind) {
    case 'dir':
      return <Folder size={12.5} className="shrink-0" style={{ color }} />
    case 'html':
      return <Globe size={12.5} className="shrink-0" style={{ color: isActive ? 'var(--accent)' : 'var(--text-3)' }} />
    case 'image':
      return <ImageIcon size={12.5} className="shrink-0" style={{ color }} />
    case 'code':
      return <FileCode2 size={12.5} className="shrink-0" style={{ color }} />
    default:
      return <FileText size={12.5} className="shrink-0" style={{ color }} />
  }
}

export const RightWorkspaceTabBar: React.FC<RightWorkspaceTabBarProps> = ({
  tabs,
  activeView,
  activeTabId,
  showWorkersTab = false,
  workerCount = 0,
  activeWorkerRunningCount = 0,
  showSideBySideToggle = false,
  sideBySide = false,
  expanded = false,
  showExpandToggle = false,
  showCloseButton = false,
  mobile = false,
  onSelectWorkers,
  onSelectTab,
  onCloseTab,
  onCloseOtherTabs,
  onCloseRightTabs,
  onCloseAllTabs,
  onAddDirectoryTab,
  onToggleSideBySide,
  onToggleExpand,
  onClosePanel
}) => {
  const stripRef = useRef<HTMLDivElement>(null)
  const tabElMapRef = useRef<Map<string, HTMLDivElement>>(new Map())
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; tab: FileTab; index: number } | null>(null)

  const labels = useMemo(() => computeTabDisplayLabels(tabs), [tabs])

  // Auto-scroll active file tab into view when switched or newly opened
  useEffect(() => {
    if (activeView !== 'file' || !activeTabId) return
    const el = tabElMapRef.current.get(activeTabId)
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' })
    }
  }, [activeView, activeTabId, tabs.length])

  // Convert vertical mouse wheel into smooth horizontal scrolling on the tab strip
  useEffect(() => {
    const strip = stripRef.current
    if (!strip) return
    const onWheel = (e: WheelEvent): void => {
      if (strip.scrollWidth <= strip.clientWidth) return
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        e.preventDefault()
        strip.scrollLeft += e.deltaY
      }
    }
    strip.addEventListener('wheel', onWheel, { passive: false })
    return () => strip.removeEventListener('wheel', onWheel)
  }, [])

  // Dismiss context menu on outside click, Escape, or window blur
  useEffect(() => {
    if (!ctxMenu) return
    const onDown = (): void => setCtxMenu(null)
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setCtxMenu(null)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    window.addEventListener('blur', onDown)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('blur', onDown)
    }
  }, [ctxMenu])

  const workersActive = activeView === 'workers'

  const menuPos = useMemo(() => {
    if (!ctxMenu) return null
    const maxW = typeof window !== 'undefined' ? window.innerWidth : 1200
    const maxH = typeof window !== 'undefined' ? window.innerHeight : 800
    return {
      left: Math.max(8, Math.min(ctxMenu.x, maxW - 168)),
      top: Math.max(8, Math.min(ctxMenu.y, maxH - 196))
    }
  }, [ctxMenu])

  return (
    <div
      className="h-[36px] px-1.5 border-b flex items-center gap-1 shrink-0 select-none relative"
      style={{ background: 'var(--shelf)', borderColor: 'var(--border)' }}
    >
      {/* Pinned unclosable Workers Tab (Team merged 3-column mode) */}
      {showWorkersTab && (
        <>
          <button
            type="button"
            onClick={() => {
              triggerHaptic('light')
              onSelectWorkers?.()
            }}
            title="切换到 Agent Team Workers 视图"
            aria-selected={workersActive}
            className="relative h-[28px] px-2.5 rounded-[7px] inline-flex items-center gap-1.5 text-[12px] font-medium whitespace-nowrap shrink-0 transition-colors hover:bg-[var(--hover)]"
            style={{
              background: workersActive ? 'var(--canvas)' : 'transparent',
              color: workersActive ? 'var(--text-1)' : 'var(--text-2)',
              boxShadow: workersActive ? 'inset 0 0 0 1px var(--border)' : undefined
            }}
          >
            <GitFork
              size={12.5}
              className="shrink-0"
              style={{ color: workersActive ? 'var(--accent)' : 'var(--text-3)' }}
            />
            <span>Workers</span>
            {(workerCount > 0 || activeWorkerRunningCount > 0) && (
              <span
                className="px-1.5 h-[16px] rounded-full inline-flex items-center gap-1 text-[10.5px] font-semibold tabular-nums leading-none"
                style={{
                  background: activeWorkerRunningCount > 0 ? 'var(--accent-soft)' : 'var(--subtle)',
                  color: activeWorkerRunningCount > 0 ? 'var(--accent)' : 'var(--text-2)'
                }}
                title={
                  activeWorkerRunningCount > 0
                    ? `${activeWorkerRunningCount} 个 Worker 正在执行 / 共 ${workerCount} 个`
                    : `共 ${workerCount} 个 Worker`
                }
              >
                {activeWorkerRunningCount > 0 && (
                  <span
                    className="w-1.5 h-1.5 rounded-full animate-pulse shrink-0"
                    style={{ background: 'var(--accent)' }}
                  />
                )}
                <span>{activeWorkerRunningCount > 0 ? activeWorkerRunningCount : workerCount}</span>
              </span>
            )}
            {workersActive && (
              <span
                className="absolute left-2 right-2 -bottom-[4px] h-[2px] rounded-full"
                style={{ background: 'var(--accent)' }}
              />
            )}
          </button>
          <div className="w-[1px] h-4 shrink-0 mx-0.5" style={{ background: 'var(--border-strong)' }} />
        </>
      )}

      {/* Horizontally scrollable file tabs + compact "+" directory button */}
      <div
        ref={stripRef}
        role="tablist"
        aria-label="已打开文件标签"
        className="flex-1 min-w-0 h-full flex items-center gap-1 overflow-x-auto [&::-webkit-scrollbar]:hidden"
      >
        {tabs.map((tab, idx) => {
          const isActive = activeView === 'file' && activeTabId === tab.id
          const label = labels[tab.id] || tab.target.path.split('/').pop() || tab.target.path
          return (
            <div
              key={tab.id}
              ref={(el) => {
                if (el) tabElMapRef.current.set(tab.id, el)
                else tabElMapRef.current.delete(tab.id)
              }}
              role="tab"
              tabIndex={0}
              aria-selected={isActive}
              title={tab.target.host && tab.target.host !== 'local' ? `[${tab.target.host}] ${tab.target.path}` : tab.target.path}
              onClick={() => {
                triggerHaptic('light')
                onSelectTab(tab.id)
              }}
              onKeyDown={(e) => {
                if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                  e.preventDefault()
                  onSelectTab(tab.id)
                }
              }}
              onMouseDown={(e) => {
                if (e.button === 1) {
                  // Prevent browser middle-click autoscroll icon
                  e.preventDefault()
                }
              }}
              onAuxClick={(e) => {
                if (e.button === 1) {
                  e.preventDefault()
                  e.stopPropagation()
                  onCloseTab(tab.id)
                }
              }}
              onContextMenu={(e) => {
                e.preventDefault()
                e.stopPropagation()
                setCtxMenu({ x: e.clientX, y: e.clientY, tab, index: idx })
              }}
              className={`group/tab relative h-[28px] pl-2 pr-1 rounded-[7px] inline-flex items-center gap-1.5 text-[11.5px] max-w-[190px] whitespace-nowrap shrink-0 cursor-default transition-colors ${
                isActive ? 'font-medium' : 'hover:bg-[var(--hover)]'
              }`}
              style={{
                background: isActive ? 'var(--canvas)' : 'transparent',
                color: isActive ? 'var(--text-1)' : 'var(--text-2)',
                boxShadow: isActive ? 'inset 0 0 0 1px var(--border)' : undefined
              }}
            >
              {renderTabIcon(tab, isActive)}
              <span className="truncate max-w-[136px]">{label}</span>
              <button
                type="button"
                aria-label={`关闭 ${label}`}
                title="关闭标签（中键）"
                onClick={(e) => {
                  e.stopPropagation()
                  triggerHaptic('light')
                  onCloseTab(tab.id)
                }}
                onMouseDown={(e) => e.stopPropagation()}
                className={`w-[18px] h-[18px] rounded-[4px] flex items-center justify-center shrink-0 hover:bg-[var(--hover)] transition-opacity ${
                  mobile
                    ? 'opacity-75'
                    : isActive
                      ? 'opacity-75 hover:opacity-100'
                      : 'opacity-0 group-hover/tab:opacity-100 focus-visible:opacity-100'
                }`}
                style={{ color: 'var(--text-3)' }}
              >
                <X size={11} />
              </button>
              {isActive && (
                <span
                  className="absolute left-2 right-2 -bottom-[4px] h-[2px] rounded-full"
                  style={{ background: 'var(--accent)' }}
                />
              )}
            </div>
          )
        })}

        {onAddDirectoryTab && (
          <button
            type="button"
            onClick={() => {
              triggerHaptic('light')
              onAddDirectoryTab()
            }}
            title="浏览项目目录（新标签）"
            aria-label="浏览项目目录"
            className="w-6 h-6 rounded-[6px] flex items-center justify-center hover:bg-[var(--hover)] shrink-0 transition-colors"
            style={{ color: 'var(--text-3)' }}
          >
            <Plus size={13} />
          </button>
        )}
      </div>

      {/* Far-right Dock Controls */}
      <div className="flex items-center gap-0.5 pl-1 shrink-0">
        {showSideBySideToggle && onToggleSideBySide && !mobile && (
          <button
            type="button"
            onClick={() => {
              triggerHaptic('light')
              onToggleSideBySide()
            }}
            title={sideBySide ? '合并为三栏统一标签栏' : '宽屏并排拆分（四栏）'}
            aria-label={sideBySide ? '合并为三栏统一标签栏' : '宽屏并排拆分'}
            className="w-7 h-7 rounded-[6px] flex items-center justify-center hover:bg-[var(--hover)] shrink-0 transition-colors"
            style={{
              background: sideBySide ? 'var(--accent-soft)' : undefined,
              color: sideBySide ? 'var(--accent)' : 'var(--text-2)'
            }}
          >
            <Columns2 size={13.5} />
          </button>
        )}
        {showExpandToggle && onToggleExpand && !mobile && (
          <button
            type="button"
            onClick={onToggleExpand}
            title={expanded ? '还原面板宽度' : '全屏展开'}
            aria-label={expanded ? '还原面板宽度' : '全屏展开'}
            className="w-7 h-7 rounded-[6px] flex items-center justify-center hover:bg-[var(--hover)] shrink-0"
            style={{ color: 'var(--text-2)' }}
          >
            {expanded ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </button>
        )}
        {showCloseButton && onClosePanel && (
          <button
            type="button"
            onClick={() => {
              triggerHaptic('light')
              onClosePanel()
            }}
            title="收起面板（保留已开标签）"
            aria-label="收起面板"
            className="w-7 h-7 rounded-[6px] flex items-center justify-center hover:bg-[var(--hover)] shrink-0"
            style={{ color: 'var(--text-2)' }}
          >
            <X size={13.5} />
          </button>
        )}
      </div>

      {/* Tab Right-Click Context Menu */}
      {ctxMenu && menuPos && (
        <div
          onMouseDown={(e) => e.stopPropagation()}
          className="fixed z-50 w-[160px] rounded-[9px] p-1 border text-[12px]"
          style={{
            left: menuPos.left,
            top: menuPos.top,
            background: 'var(--raised)',
            borderColor: 'var(--border-strong)',
            boxShadow: 'var(--shadow-float)',
            color: 'var(--text-1)'
          }}
        >
          <button
            type="button"
            onClick={() => {
              onCloseTab(ctxMenu.tab.id)
              setCtxMenu(null)
            }}
            className="w-full px-2.5 py-1.5 rounded-[6px] text-left hover:bg-[var(--hover)]"
          >
            关闭当前
          </button>
          <button
            type="button"
            disabled={tabs.length <= 1}
            onClick={() => {
              onCloseOtherTabs(ctxMenu.tab.id)
              setCtxMenu(null)
            }}
            className="w-full px-2.5 py-1.5 rounded-[6px] text-left hover:bg-[var(--hover)] disabled:opacity-40"
          >
            关闭其他
          </button>
          <button
            type="button"
            disabled={ctxMenu.index >= tabs.length - 1}
            onClick={() => {
              onCloseRightTabs(ctxMenu.tab.id)
              setCtxMenu(null)
            }}
            className="w-full px-2.5 py-1.5 rounded-[6px] text-left hover:bg-[var(--hover)] disabled:opacity-40"
          >
            关闭右侧
          </button>
          <button
            type="button"
            onClick={() => {
              onCloseAllTabs()
              setCtxMenu(null)
            }}
            className="w-full px-2.5 py-1.5 rounded-[6px] text-left hover:bg-[var(--hover)]"
          >
            关闭全部
          </button>
          <div className="my-1 border-t" style={{ borderColor: 'var(--border)' }} />
          <button
            type="button"
            onClick={() => {
              void window.onecode.copyText(ctxMenu.tab.target.path)
              setCtxMenu(null)
            }}
            className="w-full px-2.5 py-1.5 rounded-[6px] flex items-center gap-1.5 text-left hover:bg-[var(--hover)]"
          >
            <Copy size={12} style={{ color: 'var(--text-3)' }} />
            <span>复制路径</span>
          </button>
        </div>
      )}
    </div>
  )
}
