import React, { useEffect, useState } from 'react'
import { Check, Copy, Eye, Code2, Maximize2, Minimize2, WrapText } from 'lucide-react'
import { useWorkspaceStore } from '../../stores/workspace'
import { highlightCode } from './shiki'

interface CodeBlockProps {
  language: string
  code: string
  isStreaming?: boolean
}

export const CodeBlock: React.FC<CodeBlockProps> = React.memo(({ language, code, isStreaming = false }) => {
  const dark = useWorkspaceStore((s) => s.dark)
  const readingSize = useWorkspaceStore((s) => s.settings.readingSize)
  const [highlighted, setHighlighted] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [wrap, setWrap] = useState(false)
  const [wide, setWide] = useState(false)
  const [previewHtml, setPreviewHtml] = useState(false)

  const lang = (language || '').trim().toLowerCase()
  const isHtml = lang === 'html' || lang === 'htm'
  const isDiff = lang === 'diff' || lang === 'patch'
  const hasLongLine = React.useMemo(() => code.split('\n').some((l) => l.length > 88), [code])

  useEffect(() => {
    let alive = true
    if (isStreaming || isDiff || !lang) {
      setHighlighted(null)
      return
    }
    void highlightCode(code, lang, dark).then((html) => {
      if (alive) setHighlighted(html)
    })
    return () => {
      alive = false
    }
  }, [code, lang, dark, isDiff, isStreaming])

  const copy = (): void => {
    void window.onecode.copyText(code)
    setCopied(true)
    setTimeout(() => setCopied(false), 1400)
  }

  return (
    <div
      className="my-3 rounded-[10px] border overflow-hidden transition-[margin] duration-150"
      style={{
        background: 'var(--code-bg)',
        borderColor: 'var(--border)',
        marginLeft: wide ? 'calc(-1 * min(180px, 14vw))' : undefined,
        marginRight: wide ? 'calc(-1 * min(180px, 14vw))' : undefined
      }}
    >
      <div
        className="h-[31px] px-3 flex items-center justify-between border-b text-[11.5px]"
        style={{ borderColor: 'var(--border)', color: 'var(--text-3)' }}
      >
        <span className="font-mono">{lang || '代码'}</span>
        <div className="flex items-center gap-1.5">
          {isHtml && (
            <button
              onClick={() => setPreviewHtml((v) => !v)}
              className="px-1.5 h-[22px] rounded-[5px] inline-flex items-center gap-1 hover:bg-[var(--hover)]"
              style={{ color: previewHtml ? 'var(--accent)' : 'var(--text-2)' }}
            >
              {previewHtml ? <Code2 size={11} /> : <Eye size={11} />}
              <span>{previewHtml ? '源码' : '预览'}</span>
            </button>
          )}
          {!previewHtml && hasLongLine && (
            <button
              onClick={() => setWide((v) => !v)}
              title={wide ? '恢复标准列宽' : '宽屏展开'}
              className="px-1.5 h-[22px] rounded-[5px] inline-flex items-center gap-1 hover:bg-[var(--hover)]"
              style={{
                color: wide ? 'var(--accent)' : 'var(--text-3)',
                background: wide ? 'var(--accent-soft)' : undefined
              }}
            >
              {wide ? <Minimize2 size={10.5} /> : <Maximize2 size={10.5} />}
              <span>{wide ? '标准宽' : '宽屏'}</span>
            </button>
          )}
          {!previewHtml && (
            <button
              onClick={() => setWrap((v) => !v)}
              title={wrap ? '取消自动换行' : '自动换行'}
              className="px-1.5 h-[22px] rounded-[5px] inline-flex items-center gap-1 hover:bg-[var(--hover)]"
              style={{
                color: wrap ? 'var(--accent)' : 'var(--text-3)',
                background: wrap ? 'var(--accent-soft)' : undefined
              }}
            >
              <WrapText size={11} />
              <span>{wrap ? '已换行' : '换行'}</span>
            </button>
          )}
          <button
            onClick={copy}
            className="px-1.5 h-[22px] rounded-[5px] inline-flex items-center gap-1 hover:bg-[var(--hover)]"
            style={{ color: copied ? 'var(--ok)' : 'var(--text-2)' }}
          >
            {copied ? <Check size={11} /> : <Copy size={11} />}
            <span>{copied ? '已复制' : '复制'}</span>
          </button>
        </div>
      </div>

      {previewHtml ? (
        <iframe
          sandbox=""
          srcDoc={code}
          className="w-full h-[280px] border-0 bg-white"
          title="HTML 预览"
        />
      ) : isDiff ? (
        <pre
          className={`p-3 overflow-x-auto font-mono leading-[1.55] m-0 ${wrap ? 'whitespace-pre-wrap break-all' : 'whitespace-pre'}`}
          style={{ fontSize: Math.max(11.5, readingSize - 1) }}
        >
          {code.split('\n').map((line, i) => (
            <div
              key={i}
              style={{
                color: line.startsWith('+')
                  ? 'var(--ok)'
                  : line.startsWith('-')
                    ? 'var(--error)'
                    : line.startsWith('@@')
                      ? 'var(--accent)'
                      : 'var(--text-1)'
              }}
            >
              {line || ' '}
            </div>
          ))}
        </pre>
      ) : highlighted ? (
        <div
          className={`shiki-code overflow-x-auto p-3 leading-[1.58] [&_pre]:!bg-transparent [&_pre]:!m-0 [&_pre]:!p-0 [&_code]:font-mono ${
            wrap ? '[&_pre]:whitespace-pre-wrap [&_pre]:break-words' : ''
          }`}
          style={{ fontSize: Math.max(11.5, readingSize - 1) }}
          dangerouslySetInnerHTML={{ __html: highlighted }}
        />
      ) : (
        <pre
          className={`p-3 overflow-x-auto font-mono leading-[1.58] m-0 ${wrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'}`}
          style={{ fontSize: Math.max(11.5, readingSize - 1), color: 'var(--text-1)' }}
        >
          <code>{code}</code>
        </pre>
      )}
    </div>
  )
})
