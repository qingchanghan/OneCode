import { createHighlighter, type Highlighter } from 'shiki'

let instancePromise: Promise<Highlighter> | null = null
const htmlCache = new Map<string, string>()

const LANG_ALIASES: Record<string, string> = {
  py: 'python',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  ts: 'typescript',
  tsx: 'tsx',
  jsx: 'jsx',
  sh: 'bash',
  zsh: 'bash',
  shell: 'bash',
  yml: 'yaml',
  md: 'markdown',
  rs: 'rust',
  cpp: 'cpp',
  cc: 'cpp',
  c: 'c',
  cu: 'cpp',
  h: 'cpp',
  swift: 'swift',
  go: 'go',
  json: 'json',
  sql: 'sql',
  html: 'html',
  css: 'css',
  toml: 'toml',
  xml: 'xml',
  diff: 'diff',
  patch: 'diff'
}

const PRELOAD_LANGS = [
  'python', 'typescript', 'javascript', 'tsx', 'bash', 'swift', 'json',
  'yaml', 'markdown', 'cpp', 'rust', 'go', 'sql', 'html', 'css', 'diff', 'toml'
]

function getHighlighter(): Promise<Highlighter> {
  if (!instancePromise) {
    instancePromise = createHighlighter({
      themes: ['github-dark-default', 'github-light-default'],
      langs: PRELOAD_LANGS
    })
  }
  return instancePromise
}

export async function highlightCodeLines(
  code: string,
  rawLang: string,
  dark: boolean
): Promise<Array<Array<{ content: string; color?: string }>> | null> {
  const lang = LANG_ALIASES[rawLang.toLowerCase()] || rawLang.toLowerCase()
  if (!lang || !PRELOAD_LANGS.includes(lang) || code.length > 180_000) return null
  const theme = dark ? 'github-dark-default' : 'github-light-default'
  try {
    const hl = await getHighlighter()
    const { tokens } = hl.codeToTokens(code, { lang: lang as never, theme })
    return tokens.map((line) => line.map((t) => ({ content: t.content, color: t.color })))
  } catch {
    return null
  }
}

export async function highlightCode(code: string, rawLang: string, dark: boolean): Promise<string | null> {
  const lang = LANG_ALIASES[rawLang.toLowerCase()] || rawLang.toLowerCase()
  if (!lang || !PRELOAD_LANGS.includes(lang) || code.length > 60_000) return null
  const theme = dark ? 'github-dark-default' : 'github-light-default'
  const key = `${theme}:${lang}:${code.length}:${code.slice(0, 48)}:${code.slice(-32)}`
  const hit = htmlCache.get(key)
  if (hit) return hit
  try {
    const hl = await getHighlighter()
    const html = hl.codeToHtml(code, { lang, theme })
    if (htmlCache.size > 400) {
      const first = htmlCache.keys().next().value
      if (first) htmlCache.delete(first)
    }
    htmlCache.set(key, html)
    return html
  } catch {
    return null
  }
}
