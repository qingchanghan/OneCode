import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { HtmlPreviewSession } from '../shared/types'

export interface RemoteFileBytesResult {
  path: string
  name?: string
  size: number
  data: string
  realRoot?: string | null
}

export interface RemoteFileProvider {
  readFileBytes(
    host: string,
    params: { path: string; root?: string; scopeRoot?: string; maxBytes?: number }
  ): Promise<RemoteFileBytesResult>
}

export interface HtmlPreviewServerOptions {
  maxSessions?: number
  sessionTtlMs?: number
  localMaxBytes?: number
  remoteMaxBytes?: number
  remoteCacheTtlMs?: number
  remoteCacheMaxBytes?: number
}

interface PreviewSessionRecord {
  previewId: string
  host: string
  resolvedPath: string
  scopeDir: string
  entryRelPath: string
  lastAccessed: number
}

interface RemoteCacheEntry {
  buf: Buffer
  mime: string
  expiresAt: number
}

const DEFAULT_MAX_SESSIONS = 32
const DEFAULT_SESSION_TTL_MS = 2 * 60 * 60 * 1000 // 2 hours
const DEFAULT_LOCAL_MAX_BYTES = 50 * 1024 * 1024 // 50 MB
const DEFAULT_REMOTE_MAX_BYTES = 25 * 1024 * 1024 // 25 MB
const DEFAULT_REMOTE_CACHE_TTL_MS = 8 * 1000 // 8 seconds
const DEFAULT_REMOTE_CACHE_MAX_BYTES = 64 * 1024 * 1024 // 64 MB

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.csv': 'text/csv; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav'
}

export function getMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase()
  return MIME_BY_EXT[ext] || 'application/octet-stream'
}

function expandLocalHome(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '~') return os.homedir()
  if (trimmed.startsWith('~/')) return path.join(os.homedir(), trimmed.slice(2))
  return trimmed
}

function isLocalPathInsideDir(target: string, scopeDir: string): boolean {
  const rel = path.relative(scopeDir, target)
  if (rel === '') return true
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return false
  const prefix = scopeDir.endsWith(path.sep) ? scopeDir : scopeDir + path.sep
  return target.startsWith(prefix)
}

function isPosixPathInsideDir(target: string, scopeDir: string): boolean {
  const rel = path.posix.relative(scopeDir, target)
  if (rel === '') return true
  if (rel === '..' || rel.startsWith('../') || path.posix.isAbsolute(rel)) return false
  const prefix = scopeDir.endsWith('/') ? scopeDir : scopeDir + '/'
  return target.startsWith(prefix)
}

function encodePathSegments(relPosixPath: string): string {
  return relPosixPath
    .split('/')
    .filter((seg) => seg.length > 0)
    .map((seg) => encodeURIComponent(seg))
    .join('/')
}

const SECURITY_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer'
}

function sendPlain(
  res: http.ServerResponse,
  status: number,
  message: string,
  extraHeaders?: Record<string, string>
): void {
  if (res.headersSent || res.writableEnded) return
  const body = Buffer.from(message, 'utf8')
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': String(body.length),
    ...(extraHeaders || {})
  })
  res.end(body)
}

function classifyRemoteErrorStatus(err: unknown): number {
  const msg = err instanceof Error ? err.message : String(err)
  if (/作用域|拒绝|越界|forbidden|eacces|eperm/i.test(msg)) return 403
  if (/不存在|已移动|无法下载目录|enoent|enotdir|not found/i.test(msg)) return 404
  if (/超过|too large|payload/i.test(msg)) return 413
  return 502
}

/**
 * On-demand 127.0.0.1 HTTP static preview proxy for local and remote HTML projects.
 * Protected by a per-process random token (timing-safe comparison), session-scoped LRU registry,
 * strict traversal/symlink containment checks, and bounded remote byte caching.
 */
export class HtmlPreviewServer {
  private readonly remoteProvider?: RemoteFileProvider
  private readonly token: string
  private readonly tokenBuf: Buffer
  private readonly maxSessions: number
  private readonly sessionTtlMs: number
  private readonly localMaxBytes: number
  private readonly remoteMaxBytes: number
  private readonly remoteCacheTtlMs: number
  private readonly remoteCacheMaxBytes: number

  private server: http.Server | null = null
  private port = 0
  private startPromise: Promise<number> | null = null
  private sessions = new Map<string, PreviewSessionRecord>()
  private remoteCache = new Map<string, RemoteCacheEntry>()
  private remoteCacheBytes = 0

  constructor(
    remoteProvider?: RemoteFileProvider,
    options: HtmlPreviewServerOptions = {}
  ) {
    this.remoteProvider = remoteProvider
    this.token = crypto.randomBytes(24).toString('hex')
    this.tokenBuf = Buffer.from(this.token, 'utf8')
    this.maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS
    this.sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS
    this.localMaxBytes = options.localMaxBytes ?? DEFAULT_LOCAL_MAX_BYTES
    this.remoteMaxBytes = options.remoteMaxBytes ?? DEFAULT_REMOTE_MAX_BYTES
    this.remoteCacheTtlMs = options.remoteCacheTtlMs ?? DEFAULT_REMOTE_CACHE_TTL_MS
    this.remoteCacheMaxBytes = options.remoteCacheMaxBytes ?? DEFAULT_REMOTE_CACHE_MAX_BYTES
  }

  getPort(): number {
    return this.port
  }

  isRunning(): boolean {
    return this.server !== null && this.port > 0
  }

  async createSession(params: { host: string; path: string; root?: string }): Promise<HtmlPreviewSession> {
    const host = (params.host || 'local').trim() || 'local'
    const rawPath = (params.path || '').trim()
    const rawRoot = (params.root || '').trim()
    if (!rawPath) throw new Error('文件路径为空')

    let resolvedPath: string
    let scopeDir: string
    let entryRelPath: string

    if (host === 'local') {
      const expandedRoot = rawRoot ? expandLocalHome(rawRoot) : ''
      let candidate = this.resolveLocalCandidate(rawPath, expandedRoot)
      if (!fs.existsSync(candidate) && rawPath.includes('%')) {
        try {
          const decoded = decodeURIComponent(rawPath)
          if (decoded && decoded !== rawPath) {
            const alt = this.resolveLocalCandidate(decoded, expandedRoot)
            if (fs.existsSync(alt)) candidate = alt
          }
        } catch {}
      }
      if (!fs.existsSync(candidate)) {
        throw new Error(`文件不存在或已移动：${rawPath}`)
      }
      resolvedPath = fs.realpathSync(candidate)
      const st = fs.statSync(resolvedPath)
      if (!st.isFile()) {
        throw new Error('目标不是常规文件，无法预览 HTML')
      }

      let resolvedRoot = ''
      if (expandedRoot && fs.existsSync(expandedRoot)) {
        try {
          const rr = fs.realpathSync(expandedRoot)
          if (fs.statSync(rr).isDirectory()) resolvedRoot = rr
        } catch {}
      }

      if (resolvedRoot && isLocalPathInsideDir(resolvedPath, resolvedRoot)) {
        scopeDir = resolvedRoot
        entryRelPath = path.relative(resolvedRoot, resolvedPath).split(path.sep).join('/')
      } else {
        scopeDir = path.dirname(resolvedPath)
        entryRelPath = path.basename(resolvedPath)
      }
    } else {
      if (!this.remoteProvider) {
        throw new Error('未配置远端文件读取通道')
      }
      const res = await this.remoteProvider.readFileBytes(host, {
        path: rawPath,
        ...(rawRoot ? { root: rawRoot } : {}),
        maxBytes: this.remoteMaxBytes
      })
      if (!res || typeof res.path !== 'string' || !res.path) {
        throw new Error(`无法解析远端文件路径：${rawPath}`)
      }
      resolvedPath = path.posix.normalize(res.path)
      const candidateRoot = res.realRoot
        ? path.posix.normalize(res.realRoot)
        : rawRoot && rawRoot.startsWith('/')
          ? path.posix.normalize(rawRoot)
          : ''

      if (candidateRoot && isPosixPathInsideDir(resolvedPath, candidateRoot)) {
        scopeDir = candidateRoot
        entryRelPath = path.posix.relative(candidateRoot, resolvedPath)
      } else {
        scopeDir = path.posix.dirname(resolvedPath)
        entryRelPath = path.posix.basename(resolvedPath)
      }
    }

    const port = await this.ensureStarted()
    const previewId = crypto.randomBytes(8).toString('hex')
    this.registerSession({
      previewId,
      host,
      resolvedPath,
      scopeDir,
      entryRelPath,
      lastAccessed: Date.now()
    })

    const encodedEntry = encodePathSegments(entryRelPath)
    const url = `http://127.0.0.1:${port}/${this.token}/${previewId}/${encodedEntry}`
    return {
      url,
      previewId,
      resolvedPath,
      scopeDir,
      host
    }
  }

  async dispose(): Promise<void> {
    this.sessions.clear()
    this.remoteCache.clear()
    this.remoteCacheBytes = 0
    const srv = this.server
    this.server = null
    this.port = 0
    this.startPromise = null
    if (!srv) return
    await new Promise<void>((resolve) => {
      try {
        srv.closeAllConnections?.()
      } catch {}
      srv.close(() => resolve())
    })
  }

  async close(): Promise<void> {
    await this.dispose()
  }

  private resolveLocalCandidate(rawPath: string, expandedRoot: string): string {
    const expanded = expandLocalHome(rawPath)
    if (path.isAbsolute(expanded)) return expanded
    if (expandedRoot) return path.resolve(expandedRoot, expanded)
    return path.resolve(expanded)
  }

  private async ensureStarted(): Promise<number> {
    if (this.server && this.port > 0) return this.port
    if (this.startPromise) return this.startPromise

    this.startPromise = new Promise<number>((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        void this.handleRequest(req, res).catch(() => {
          sendPlain(res, 500, 'Internal Server Error')
        })
      })
      srv.on('error', (err) => {
        this.startPromise = null
        reject(err)
      })
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address()
        if (!addr || typeof addr === 'string') {
          srv.close()
          this.startPromise = null
          reject(new Error('无法绑定本地预览端口'))
          return
        }
        this.server = srv
        this.port = addr.port
        resolve(addr.port)
      })
    })
    return this.startPromise
  }

  private verifyToken(candidate: string): boolean {
    if (!candidate) return false
    const candBuf = Buffer.from(candidate, 'utf8')
    if (candBuf.length !== this.tokenBuf.length) return false
    return crypto.timingSafeEqual(candBuf, this.tokenBuf)
  }

  private pruneExpiredSessions(now = Date.now()): void {
    for (const [id, rec] of this.sessions.entries()) {
      if (now - rec.lastAccessed > this.sessionTtlMs) {
        this.sessions.delete(id)
      }
    }
  }

  private registerSession(rec: PreviewSessionRecord): void {
    this.pruneExpiredSessions(rec.lastAccessed)
    while (this.sessions.size >= this.maxSessions) {
      const oldestKey = this.sessions.keys().next().value
      if (oldestKey === undefined) break
      this.sessions.delete(oldestKey)
    }
    this.sessions.set(rec.previewId, rec)
  }

  private getSession(previewId: string): PreviewSessionRecord | null {
    const rec = this.sessions.get(previewId)
    if (!rec) return null
    const now = Date.now()
    if (now - rec.lastAccessed > this.sessionTtlMs) {
      this.sessions.delete(previewId)
      return null
    }
    rec.lastAccessed = now
    // Refresh LRU position
    this.sessions.delete(previewId)
    this.sessions.set(previewId, rec)
    return rec
  }

  private getRemoteCached(cacheKey: string, now = Date.now()): RemoteCacheEntry | null {
    const entry = this.remoteCache.get(cacheKey)
    if (!entry) return null
    if (now >= entry.expiresAt) {
      this.remoteCache.delete(cacheKey)
      this.remoteCacheBytes = Math.max(0, this.remoteCacheBytes - entry.buf.length)
      return null
    }
    // Refresh LRU position
    this.remoteCache.delete(cacheKey)
    this.remoteCache.set(cacheKey, entry)
    return entry
  }

  private setRemoteCached(cacheKey: string, buf: Buffer, mime: string, now = Date.now()): void {
    const existing = this.remoteCache.get(cacheKey)
    if (existing) {
      this.remoteCache.delete(cacheKey)
      this.remoteCacheBytes = Math.max(0, this.remoteCacheBytes - existing.buf.length)
    }
    if (buf.length > this.remoteCacheMaxBytes) return

    // Prune expired first
    for (const [k, v] of this.remoteCache.entries()) {
      if (now >= v.expiresAt) {
        this.remoteCache.delete(k)
        this.remoteCacheBytes = Math.max(0, this.remoteCacheBytes - v.buf.length)
      }
    }
    // Evict LRU entries until space is available
    while (this.remoteCacheBytes + buf.length > this.remoteCacheMaxBytes && this.remoteCache.size > 0) {
      const oldestKey = this.remoteCache.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.remoteCache.get(oldestKey)
      this.remoteCache.delete(oldestKey)
      if (oldest) {
        this.remoteCacheBytes = Math.max(0, this.remoteCacheBytes - oldest.buf.length)
      }
    }

    this.remoteCache.set(cacheKey, {
      buf,
      mime,
      expiresAt: now + this.remoteCacheTtlMs
    })
    this.remoteCacheBytes += buf.length
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const hostHeader = typeof req.headers.host === 'string' ? req.headers.host.trim().toLowerCase() : ''
    if (hostHeader && hostHeader !== `127.0.0.1:${this.port}` && hostHeader !== '127.0.0.1') {
      sendPlain(res, 403, 'Forbidden')
      return
    }

    const method = (req.method || 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') {
      sendPlain(res, 405, 'Method Not Allowed', { Allow: 'GET, HEAD' })
      return
    }

    const rawUrl = req.url || '/'
    const qIdx = rawUrl.indexOf('?')
    const rawPathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl
    const rawQuery = qIdx >= 0 ? rawUrl.slice(qIdx + 1) : ''
    const searchParams = new URLSearchParams(rawQuery)
    const forceReload = searchParams.has('_oc_reload')

    if (!rawPathname.startsWith('/')) {
      sendPlain(res, 400, 'Bad Request')
      return
    }

    const rawSegments = rawPathname.slice(1).split('/')
    const candidateToken = rawSegments[0] || ''
    if (!this.verifyToken(candidateToken)) {
      sendPlain(res, 403, 'Forbidden')
      return
    }

    const previewId = rawSegments[1] || ''
    if (!previewId) {
      sendPlain(res, 404, 'Not Found')
      return
    }

    const session = this.getSession(previewId)
    if (!session) {
      sendPlain(res, 404, 'Not Found')
      return
    }

    const relRawSegments = rawSegments.slice(2)
    if (relRawSegments.length === 0) {
      sendPlain(res, 404, 'Not Found')
      return
    }

    // Reject absolute-path smuggling such as /<token>/<id>//etc/passwd
    if (relRawSegments[0] === '') {
      sendPlain(res, 403, 'Forbidden')
      return
    }

    const cleanSegments: string[] = []
    for (let i = 0; i < relRawSegments.length; i++) {
      const rawSeg = relRawSegments[i]
      let decoded: string
      try {
        decoded = decodeURIComponent(rawSeg)
      } catch {
        sendPlain(res, 400, 'Bad Request')
        return
      }
      if (decoded.includes('\0')) {
        sendPlain(res, 403, 'Forbidden')
        return
      }
      if (decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
        sendPlain(res, 403, 'Forbidden')
        return
      }
      if (i === 0 && /^[a-zA-Z]:/.test(decoded)) {
        sendPlain(res, 403, 'Forbidden')
        return
      }
      if (decoded === '' || decoded === '.') continue
      cleanSegments.push(decoded)
    }

    if (cleanSegments.length === 0) {
      sendPlain(res, 404, 'Not Found')
      return
    }

    if (session.host === 'local') {
      this.serveLocalFile(res, method, session, cleanSegments)
    } else {
      await this.serveRemoteFile(res, method, session, cleanSegments, forceReload)
    }
  }

  private serveLocalFile(
    res: http.ServerResponse,
    method: 'GET' | 'HEAD',
    session: PreviewSessionRecord,
    cleanSegments: string[]
  ): void {
    const candidate = path.resolve(session.scopeDir, ...cleanSegments)
    if (!isLocalPathInsideDir(candidate, session.scopeDir)) {
      sendPlain(res, 403, 'Forbidden')
      return
    }

    let realTarget: string
    try {
      realTarget = fs.realpathSync(candidate)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        sendPlain(res, 404, 'Not Found')
      } else if (code === 'EACCES' || code === 'EPERM') {
        sendPlain(res, 403, 'Forbidden')
      } else {
        sendPlain(res, 500, 'Internal Server Error')
      }
      return
    }

    if (!isLocalPathInsideDir(realTarget, session.scopeDir)) {
      sendPlain(res, 403, 'Forbidden')
      return
    }

    let st: fs.Stats
    try {
      st = fs.statSync(realTarget)
    } catch {
      sendPlain(res, 404, 'Not Found')
      return
    }

    if (!st.isFile()) {
      sendPlain(res, 404, 'Not Found')
      return
    }

    if (st.size > this.localMaxBytes) {
      sendPlain(res, 413, 'Payload Too Large')
      return
    }

    const headers: Record<string, string> = {
      ...SECURITY_HEADERS,
      'Content-Type': getMimeType(realTarget),
      'Content-Length': String(st.size)
    }

    if (method === 'HEAD') {
      try {
        fs.accessSync(realTarget, fs.constants.R_OK)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code
        if (code === 'EACCES' || code === 'EPERM') sendPlain(res, 403, 'Forbidden')
        else if (code === 'ENOENT' || code === 'ENOTDIR') sendPlain(res, 404, 'Not Found')
        else sendPlain(res, 500, 'Internal Server Error')
        return
      }
      res.writeHead(200, headers)
      res.end()
      return
    }

    const stream = fs.createReadStream(realTarget)
    stream.once('open', () => {
      if (res.writableEnded || res.destroyed) {
        if (!stream.destroyed) stream.destroy()
        return
      }
      res.writeHead(200, headers)
      stream.pipe(res)
    })
    stream.on('error', (err) => {
      const code = (err as NodeJS.ErrnoException)?.code
      if (!res.headersSent) {
        if (code === 'EACCES' || code === 'EPERM') {
          sendPlain(res, 403, 'Forbidden')
        } else if (code === 'ENOENT' || code === 'ENOTDIR') {
          sendPlain(res, 404, 'Not Found')
        } else {
          sendPlain(res, 500, 'Internal Server Error')
        }
      } else if (!res.destroyed) {
        res.destroy(err)
      }
    })
    res.on('close', () => {
      if (!stream.destroyed) stream.destroy()
    })
  }

  private async serveRemoteFile(
    res: http.ServerResponse,
    method: 'GET' | 'HEAD',
    session: PreviewSessionRecord,
    cleanSegments: string[],
    forceReload: boolean
  ): Promise<void> {
    if (!this.remoteProvider) {
      sendPlain(res, 502, 'Bad Gateway')
      return
    }

    const candidate = path.posix.resolve(session.scopeDir, ...cleanSegments)
    if (!isPosixPathInsideDir(candidate, session.scopeDir)) {
      sendPlain(res, 403, 'Forbidden')
      return
    }

    const cacheKey = `${session.host}\u001f${session.scopeDir}\u001f${candidate}`
    if (!forceReload) {
      const hit = this.getRemoteCached(cacheKey)
      if (hit) {
        const headers: Record<string, string> = {
          ...SECURITY_HEADERS,
          'Content-Type': hit.mime,
          'Content-Length': String(hit.buf.length)
        }
        res.writeHead(200, headers)
        if (method === 'HEAD') res.end()
        else res.end(hit.buf)
        return
      }
    }

    let result: RemoteFileBytesResult
    try {
      result = await this.remoteProvider.readFileBytes(session.host, {
        path: candidate,
        scopeRoot: session.scopeDir,
        maxBytes: this.remoteMaxBytes
      })
    } catch (err) {
      const status = classifyRemoteErrorStatus(err)
      const label =
        status === 403
          ? 'Forbidden'
          : status === 404
            ? 'Not Found'
            : status === 413
              ? 'Payload Too Large'
              : 'Bad Gateway'
      sendPlain(res, status, label)
      return
    }

    const buf = Buffer.from(result.data || '', 'base64')
    if (buf.length > this.remoteMaxBytes) {
      sendPlain(res, 413, 'Payload Too Large')
      return
    }

    const mime = getMimeType(result.path || candidate)
    this.setRemoteCached(cacheKey, buf, mime)

    const headers: Record<string, string> = {
      ...SECURITY_HEADERS,
      'Content-Type': mime,
      'Content-Length': String(buf.length)
    }
    res.writeHead(200, headers)
    if (method === 'HEAD') res.end()
    else res.end(buf)
  }
}
