export type ParsedMarkdownLink =
  | { kind: 'external'; url: string }
  | { kind: 'anchor'; anchor: string; normalizedAnchor: string }
  | { kind: 'file'; path: string; rawPath: string; line?: number; endLine?: number; fragment?: string }

const EXTERNAL_SCHEME_RE = /^(https?:|mailto:)/i
const UNSAFE_OR_NON_FILE_SCHEME_RE = /^(javascript:|vbscript:|data:|blob:|tel:)/i
const LINE_FRAGMENT_RE = /^L(\d+)(?:-L?(\d+))?$/i
const COLON_LINE_SUFFIX_RE = /^(.+?):(\d+)(?:-(\d+))?$/

function safeDecodeURIComponent(value: string): string {
  if (!value.includes('%')) return value
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/**
 * Generates a GitHub-style heading slug compatible with both Unicode (e.g. Chinese)
 * and ASCII headings.
 */
export function slugifyHeading(text: string): string {
  return (text || '')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]+/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
}

/**
 * Normalizes a `#anchor` string (decodes percent-encoding, strips leading `#`, and slugifies).
 */
export function normalizeHeadingAnchor(rawAnchor: string): string {
  const withoutHash = (rawAnchor || '').trim().replace(/^#+/, '')
  return slugifyHeading(safeDecodeURIComponent(withoutHash))
}

function normalizePosixSegments(input: string): string {
  const slashNorm = (input || '').replace(/\\/g, '/').trim()
  if (!slashNorm) return ''

  let prefix = ''
  let body = slashNorm

  if (body === '~' || body === '~/') return '~'
  if (body.startsWith('~/')) {
    prefix = '~/'
    body = body.slice(2)
  } else if (/^[A-Za-z]:\//.test(body) || /^[A-Za-z]:$/.test(body)) {
    prefix = body.slice(0, 2) + '/'
    body = body.slice(2).replace(/^\/+/, '')
  } else if (body.startsWith('/')) {
    prefix = '/'
    body = body.slice(1)
  }

  const stack: string[] = []
  for (const rawSeg of body.split('/')) {
    if (!rawSeg || rawSeg === '.') continue
    if (rawSeg === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') {
        stack.pop()
      } else if (!prefix) {
        stack.push('..')
      }
      continue
    }
    stack.push(rawSeg)
  }

  if (prefix === '~/') {
    return stack.length ? `~/${stack.join('/')}` : '~'
  }
  if (prefix) {
    return stack.length ? `${prefix}${stack.join('/')}` : prefix
  }
  return stack.join('/') || '.'
}

export function isAbsoluteLikePath(rawPath: string): boolean {
  const p = (rawPath || '').replace(/\\/g, '/').trim()
  return p.startsWith('/') || p === '~' || p.startsWith('~/') || /^[A-Za-z]:(?:\/|$)/.test(p)
}

/**
 * Resolves a relative or absolute POSIX path against `baseDir` (e.g. parent directory of the
 * currently previewed Markdown file), normalizing `.` and `..` segments cleanly.
 */
export function resolvePosixPath(baseDir: string | null | undefined, targetPath: string): string {
  const cleanTarget = (targetPath || '').replace(/\\/g, '/').trim()
  if (!cleanTarget) return ''
  if (isAbsoluteLikePath(cleanTarget)) {
    return normalizePosixSegments(cleanTarget)
  }
  const cleanBase = (baseDir || '').replace(/\\/g, '/').trim()
  if (!cleanBase) {
    return normalizePosixSegments(cleanTarget)
  }
  const normBase = normalizePosixSegments(cleanBase)
  const joined = normBase.endsWith('/') ? `${normBase}${cleanTarget}` : `${normBase}/${cleanTarget}`
  return normalizePosixSegments(joined)
}

function stripFileScheme(raw: string): string {
  if (/^file:\/\/localhost\//i.test(raw)) {
    return raw.slice('file://localhost'.length)
  }
  if (/^file:\/\//i.test(raw)) {
    return raw.slice('file://'.length)
  }
  return raw
}

/**
 * Classifies and parses any Markdown `href`:
 * - External URLs (`https://`, `http://`, `mailto:`) -> `{ kind: 'external', url }`
 * - Same-document anchors (`#section-title`) -> `{ kind: 'anchor', anchor, normalizedAnchor }`
 * - Local/remote file or directory links (relative, `./`, `../`, `/abs`, `~/`, `file:///...`,
 *   with `#L10`, `#L10-L20`, `:10`, `:10-20`, or non-line `#heading` / `?query`) -> `{ kind: 'file', ... }`
 *   with percent-decoding, line range extraction, non-line fragment/query stripping, and optional
 *   POSIX resolution against `baseDir`.
 */
export function classifyMarkdownHref(
  rawHref: string | null | undefined,
  baseDir?: string | null
): ParsedMarkdownLink | null {
  if (!rawHref) return null
  const clean = rawHref.replace(/^<|>$/g, '').trim()
  if (!clean) return null

  if (EXTERNAL_SCHEME_RE.test(clean)) {
    return { kind: 'external', url: clean }
  }
  if (UNSAFE_OR_NON_FILE_SCHEME_RE.test(clean)) {
    return null
  }

  if (clean.startsWith('#')) {
    const rawAnchor = safeDecodeURIComponent(clean.slice(1)).trim()
    return {
      kind: 'anchor',
      anchor: rawAnchor,
      normalizedAnchor: slugifyHeading(rawAnchor)
    }
  }

  const noScheme = stripFileScheme(clean)
  const hashIdx = noScheme.indexOf('#')
  const beforeHash = hashIdx >= 0 ? noScheme.slice(0, hashIdx) : noScheme
  const hashPart = hashIdx >= 0 ? noScheme.slice(hashIdx + 1) : ''

  let line: number | undefined
  let endLine: number | undefined
  let fragment: string | undefined

  if (hashPart) {
    const lineMatch = hashPart.match(LINE_FRAGMENT_RE)
    if (lineMatch) {
      line = Number(lineMatch[1])
      if (lineMatch[2]) endLine = Number(lineMatch[2])
    } else {
      fragment = safeDecodeURIComponent(hashPart)
    }
  }

  // Strip query string (e.g. `?v=1`, `?raw=1`) to prevent remote readFile ENOENT
  const queryIdx = beforeHash.indexOf('?')
  let pathPart = queryIdx >= 0 ? beforeHash.slice(0, queryIdx) : beforeHash

  if (line === undefined) {
    const colonMatch = pathPart.match(COLON_LINE_SUFFIX_RE)
    if (colonMatch) {
      pathPart = colonMatch[1]
      line = Number(colonMatch[2])
      if (colonMatch[3]) endLine = Number(colonMatch[3])
    }
  }

  const decodedRawPath = safeDecodeURIComponent(pathPart).trim()
  if (!decodedRawPath) return null

  const resolvedPath = baseDir ? resolvePosixPath(baseDir, decodedRawPath) : normalizePosixSegments(decodedRawPath)
  if (!resolvedPath) return null

  return {
    kind: 'file',
    path: resolvedPath,
    rawPath: decodedRawPath,
    ...(line !== undefined ? { line } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
    ...(fragment ? { fragment } : {})
  }
}
