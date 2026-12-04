import { createHighlighterCore, type HighlighterCore } from 'shiki/core'
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript'
import githubDark from 'shiki/themes/github-dark-default.mjs'
import githubLight from 'shiki/themes/github-light-default.mjs'
import langPython from 'shiki/langs/python.mjs'
import langTypescript from 'shiki/langs/typescript.mjs'
import langJavascript from 'shiki/langs/javascript.mjs'
import langTsx from 'shiki/langs/tsx.mjs'
import langBash from 'shiki/langs/bash.mjs'
import langSwift from 'shiki/langs/swift.mjs'
import langJson from 'shiki/langs/json.mjs'
import langYaml from 'shiki/langs/yaml.mjs'
import langMarkdown from 'shiki/langs/markdown.mjs'
import langCpp from 'shiki/langs/cpp.mjs'
import langRust from 'shiki/langs/rust.mjs'
import langGo from 'shiki/langs/go.mjs'
import langSql from 'shiki/langs/sql.mjs'
import langHtml from 'shiki/langs/html.mjs'
import langCss from 'shiki/langs/css.mjs'
import langDiff from 'shiki/langs/diff.mjs'
import langToml from 'shiki/langs/toml.mjs'

let instancePromise: Promise<HighlighterCore> | null = null
const htmlCache = new Map<string, string>()

const LANG_ALIASES: Record<string, string> = {
  py: 'python',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  ts: 'typescript',
  tsx: 'tsx',
  jsx: 'tsx',
  sh: 'bash',
  zsh: 'bash',
  shell: 'bash',
  yml: 'yaml',
  md: 'markdown',
  rs: 'rust',
  cpp: 'cpp',
  cc: 'cpp',
  c: 'cpp',
  cu: 'cpp',
  h: 'cpp',
  swift: 'swift',
  go: 'go',
  json: 'json',
  sql: 'sql',
  html: 'html',
  css: 'css',
  toml: 'toml',
  xml: 'html',
  diff: 'diff',
  patch: 'diff'
}

const SUPPORTED_LANGS = new Set([
  'python', 'typescript', 'javascript', 'tsx', 'bash', 'swift', 'json',
  'yaml', 'markdown', 'cpp', 'rust', 'go', 'sql', 'html', 'css', 'diff', 'toml'
])

function getHighlighter(): Promise<HighlighterCore> {
  if (!instancePromise) {
    instancePromise = createHighlighterCore({
      themes: [githubDark, githubLight],
      langs: [
        langPython, langTypescript, langJavascript, langTsx, langBash,
        langSwift, langJson, langYaml, langMarkdown, langCpp,
        langRust, langGo, langSql, langHtml, langCss, langDiff, langToml
      ],
      engine: createJavaScriptRegexEngine()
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
  if (!lang || !SUPPORTED_LANGS.has(lang) || code.length > 180_000) return null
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
  if (!lang || !SUPPORTED_LANGS.has(lang) || code.length > 60_000) return null
  const theme = dark ? 'github-dark-default' : 'github-light-default'
  const key = `${theme}:${lang}:${code.length}:${code.slice(0, 48)}:${code.slice(-32)}`
  const hit = htmlCache.get(key)
  if (hit) return hit
  try {
    const hl = await getHighlighter()
    const html = hl.codeToHtml(code, { lang: lang as never, theme })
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
