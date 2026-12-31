// This file also runs on SSH hosts through stdin. Keep it self-contained.
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import {createHash,randomUUID} from 'node:crypto'
import path from 'node:path'
import os from 'node:os'
import { createInterface } from 'node:readline'
import { zstdDecompressSync } from 'node:zlib'
import { Readable } from 'node:stream'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

const home = os.homedir()
const root = (variable, fallback) => process.env[variable] || path.join(home, fallback)
const codex = root('CODEX_HOME', '.codex')
const claude = root('CLAUDE_CONFIG_DIR', '.claude')
const dsh = root('DSH_HOME', '.dsh')
const gemini = root('ANTIGRAVITY_GEMINI_DIR', '.gemini')
const warnings = []
const catalog = []
const locations = new Map()
const storedTokenTotals = new Map()

function entries(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }) }
  catch (e) { if (e.code === 'ENOENT') return []; throw e }
}
function add(agent, id, title, project, time, file, archived = null, subagent = false) {
  if (!id) return
  const key = [agent, id].join('/')
  if (locations.has(key)) return
  locations.set(key, file)
  catalog.push({ agent, id, title: String(title || id).slice(0, 180),
    project: project || '', updated: Number(time) || 0,
    archived: typeof archived === 'boolean' ? archived : null,
    subagent: Boolean(subagent) })
}
function withDatabase(file, operation) {
  // Some retired WAL databases no longer have sidecars. Immutable reads are
  // only used if normal read-only access fails and there is no live WAL.
  function read(location) {
    const db = new DatabaseSync(location, { readOnly: true })
    try { return operation(db) } finally { db.close() }
  }
  try { return read(file) }
  catch (e) {
    if (fs.existsSync(file + '-wal')) throw e
    const uri = pathToFileURL(file); uri.search = 'immutable=1'
    return read(uri.href)
  }
}
function rows(file, query) {
  return fs.existsSync(file) ? withDatabase(file, db => db.prepare(query).all()) : []
}
// DSH appends independent Zstandard frames. Node 22 stops after the first
// frame. Walk RFC 8878 frame/block headers so memory scales with one frame.
function* decompressedFrames(file) {
  const fd = fs.openSync(file,'r')
  try {
    const end = fs.fstatSync(fd).size
    const read = (at,size) => {
      const buf = Buffer.alloc(size)
      if (fs.readSync(fd,buf,0,size,at)!==size) throw new Error('压缩记录读取不完整')
      return buf
    }
    let at=0
    while (at+5<=end) {
      const start=at, header=read(at,5), magic=header.readUInt32LE(0)
      if (magic>=0x184d2a50 && magic<=0x184d2a5f) {
        if (at+8>end) return
        at += 8+read(at+4,4).readUInt32LE(0)
        continue
      }
      if (magic!==0xfd2fb528) throw new Error('无法识别 DSH 压缩记录')
      const desc=header[4], single=Boolean(desc & 32)
      at+=5+(single?0:1)+[0,1,2,4][desc & 3]+[single?1:0,2,4,8][desc>>6]
      let last=false
      while (!last) {
        if (at+3>end) return
        const block=read(at,3).readUIntLE(0,3), type=(block>>1)&3
        if (type===3) throw new Error('无效的 Zstandard 块')
        last=Boolean(block&1)
        at+=3+(type===1?1:block>>3)
      }
      if (desc&4) at+=4
      if (at>end) return  // A live writer may still be appending this frame.
      if (at-start>128*1024*1024) throw new Error('单个压缩帧超过读取上限')
      yield zstdDecompressSync(read(start,at-start),{maxOutputLength:256*1024*1024})
    }
  } finally { fs.closeSync(fd) }
}
async function* records(file, compressed = false, light = null, from = 0, pos = null) {
  if (!compressed) { yield* plainRecords(file, light, from, pos); return }
  const input = Readable.from(decompressedFrames(file))
  const lines = createInterface({ input, crlfDelay: Infinity })
  try {
    for await (const line of lines) {
      if (!line.trim()) continue
      if (light && line.length > 2000) {
        const quick = light(line.slice(0, 240))
        if (quick === null) continue
        if (quick) { yield quick; continue }
      }
      try { yield JSON.parse(line) } catch (e) { if (!(e instanceof SyntaxError)) throw e }
    }
  } finally { lines.close(); input.destroy() }
}
// JSONL straight from bytes: readline spends most of its time building strings for
// multi-megabyte lines, so split on newline bytes and let `light` look at a line's
// head before the whole line is decoded.
const SECRET = Buffer.from(',"encrypted_content":')
/// `from` starts at a byte offset (a line start); `pos.offset` tracks the end of the last
/// complete line handed out, and `pos.partial` is set if the file ends mid-line.
async function* plainRecords(file, light, from = 0, pos = null) {
  const handle = await fs.promises.open(file, 'r')
  const size = 8 << 20
  let carry = Buffer.alloc(0), base = from
  try {
    for (;;) {
      const chunk = Buffer.allocUnsafe(size)
      const {bytesRead} = await handle.read(chunk, 0, size, base + carry.length)
      const data = carry.length ? Buffer.concat([carry, chunk.subarray(0, bytesRead)]) : chunk.subarray(0, bytesRead)
      let start = 0
      for (;;) {
        const end = data.indexOf(10, start)
        if (end < 0) break
        const record = line(data, start, end)
        start = end + 1
        if (pos) pos.offset = base + start
        if (record !== undefined) yield record
      }
      base += start
      carry = Buffer.from(data.subarray(start))
      if (bytesRead === 0) {
        if (carry.length) {
          if (pos) pos.partial = true
          const record = line(carry, 0, carry.length); if (record !== undefined) yield record
        }
        return
      }
    }
  } finally { await handle.close() }
  function line(data, start, end) {
    if (end - start < 2) return undefined
    if (light && end - start > 2000) {
      const quick = light(data.toString('utf8', start, start + 240))
      if (quick === null) return undefined
      if (quick) return quick
      // Codex reasoning: everything after the summary is an encrypted blob nobody here can read.
      if (quick === false) {
        const cut = data.indexOf(SECRET, start)
        if (cut > 0 && cut < end) {
          try { return JSON.parse(data.toString('utf8', start, cut) + '}}') } catch {}
        }
      }
    }
    try { return JSON.parse(data.toString('utf8', start, end)) } catch (e) { if (!(e instanceof SyntaxError)) throw e }
    return undefined
  }
}
// Codex rollouts: item_completed duplicates response items and is unused here; compacted
// records carry the whole replaced history, of which only the time matters.
function codexLight(head) {
  if (/^\{"timestamp":"[^"]*","type":"event_msg","payload":\{"type":"item_completed"/.test(head)) return null
  if (/^\{"timestamp":"[^"]*","type":"world_state"/.test(head)) return null
  const compacted = head.match(/^\{"timestamp":"([^"]*)","type":"compacted"/)
  if (compacted) return {timestamp: compacted[1], type: 'compacted'}
  if (/^\{"timestamp":"[^"]*","type":"response_item","payload":\{"type":"reasoning"/.test(head)) return false
  return undefined
}
const visibleText = blocks => typeof blocks === 'string' ? blocks :
  (Array.isArray(blocks) ? blocks : []).filter(b => ['text','input_text','output_text'].includes(b?.type))
    .map(b => b.text).filter(text => typeof text === 'string').join('\n')
function safeTime(value) {
  const iso = typeof value === 'string' ? value : ''
  return Date.parse(iso) || (Number.isFinite(value) ? value : 0)
}
const GENERIC_TITLE = /^(greeting|nice to meet you|hello|hi|hey|test|你好|您好|回复问候|问候|打招呼|新会话|新会话（尚无消息）|new chat|untitled)[!！.。…]*$/i
const SYSTEM_TITLE = /^(?:the approval policy changed|current runtime context|this is an automatically generated checkpoint|the available skill catalog changed|time sampled while preparing|background job \S+ |# agents\.md instructions|## primary request|<\/?(?:system-reminder|environment_context|user_instructions|permissions|collaboration_mode|turn_aborted|goal_round|send_user_message_question_reply|external_codex_apps_|compacted-summary))/i
const isSystemText = t => SYSTEM_TITLE.test(String(t || '').trim())
const isGenericTitle = t => !t || GENERIC_TITLE.test(String(t).trim()) || isSystemText(t) || /·\s*新会话/.test(String(t))
// Sessions the native client never named (or named only from a greeting/system message) get their first substantive user prompt.
async function firstUserLine(agent, file, compressed = false) {
  if (!file || !fs.existsSync(file)) return ''
  let seen = 0, fallback = ''
  try {
    for await (const r of records(file, compressed)) {
      if (++seen > 800) break
      let text = ''
      if (agent === 'Codex') {
        const p = r.payload || {}
        if (r.type === 'response_item' && p.type === 'message' && p.role === 'user') {
          text = visibleText(p.content)
          if (codexContextKind(text) || isSystemText(text)) text = ''
        }
      } else if (agent === 'Claude Code') {
        if (r.type === 'user' && !r.isMeta) text = visibleText(r.message?.content)
      } else if (r.type === 'user/message') {
        const kind = r.data?.source?.kind
        if (kind && kind !== 'user') continue
        text = visibleText(r.data?.content)
      }
      if (!text || isSystemText(text)) continue
      text = text.replace(/^# Files mentioned by the user:[\s\S]*?## My request:\n/, '').trim()
      const line = text.split('\n').find(l => l.trim() && !isSystemText(l))?.trim().slice(0, 180) || ''
      if (!line || isSystemText(line)) continue
      if (!fallback) fallback = line
      if (!GENERIC_TITLE.test(line) && line.replace(/\s+/g, '').length >= 5) return line
    }
  } catch {}
  return fallback
}
async function scanCodex() {
  const db = entries(codex).map(e => e.name).filter(x => /^state_\d+\.sqlite$/.test(x))
    .sort((a,b) => Number(b.match(/\d+/)[0])-Number(a.match(/\d+/)[0]))[0]
  if (!db) return
  const location = path.join(codex,db)
  const columns = new Set(rows(location, 'PRAGMA table_info(threads)').map(row => row.name))
  const extra = ['source','agent_nickname','first_user_message','preview','tokens_used','name'].filter(name => columns.has(name))
  const fields = ['id','title','cwd','updated_at','rollout_path','archived',...extra].join(',')
  for (const r of rows(location,'SELECT '+fields+' FROM threads')) {
    if (validCount(r.tokens_used) && r.tokens_used>0) storedTokenTotals.set(r.id,r.tokens_used)
    let subagent = false
    try { const source = JSON.parse(r.source); subagent = source === 'subagent' || !!source?.subagent } catch { subagent = r.source === 'subagent' }
    // `name` is the user's rename (thread/name/set); `title` is the generated one.
    let title = r.name || r.title || (subagent && r.agent_nickname) || r.first_user_message || r.preview
    if (!r.name && (!title || title === r.id || isGenericTitle(title))) {
      title = await firstUserLine('Codex', r.rollout_path, String(r.rollout_path || '').endsWith('.zst')) || title || '新会话（尚无消息）'
    }
    add('Codex',r.id,title,r.cwd,r.updated_at*1000,r.rollout_path,!!r.archived,subagent)
  }
}
/**
 * Claude Code's open TUI periodically appends non-chat housekeeping records (`agent-setting`, `mode`,
 * `permission-mode`, `atis-latch`, `cost-state`, `system: away_summary`) that bump file `mtimeMs`
 * even when no real messages were exchanged. Read the last 64 KB tail to extract the timestamp of
 * the latest actual `user`/`assistant` message so idle Claude sessions never jump to "刚刚" or spam unread.
 */
function claudeLastMessageTime(file, fallbackMs) {
  let fd
  try {
    const st = fs.statSync(file)
    const win = Math.min(st.size, 131072)
    if (win <= 0) return fallbackMs
    const buf = Buffer.alloc(win)
    fd = fs.openSync(file, 'r')
    fs.readSync(fd, buf, 0, win, st.size - win)
    const lines = buf.toString('utf8').split('\n')
    for (let i = lines.length - 1; i >= (st.size > win ? 1 : 0); i--) {
      const ln = lines[i].trim()
      if (!ln || (!ln.includes('"user"') && !ln.includes('"assistant"'))) continue
      try {
        const r = JSON.parse(ln)
        if ((r.type === 'user' && !r.isMeta) || r.type === 'assistant') {
          const ts = safeTime(r.timestamp)
          if (ts > 0) return ts
        }
      } catch {}
    }
  } catch {} finally {
    if (fd !== undefined) try { fs.closeSync(fd) } catch {}
  }
  return fallbackMs
}
const SUMMARY_CACHE_MAX = 1000
const claudeSummaryCache = new Map()
const dshSummaryCache = new Map()
function setBoundedCache(map, key, val, max = SUMMARY_CACHE_MAX) {
  if (map.has(key)) map.delete(key)
  while (map.size >= max) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
  map.set(key, val)
}

async function scanClaude() {
  const base = path.join(claude,'projects')
  for (const dir of entries(base).filter(e => e.isDirectory())) {
    for (const f of entries(path.join(base,dir.name)).filter(e => e.isFile() && e.name.endsWith('.jsonl'))) {
      const file = path.join(base,dir.name,f.name)
      let st
      try { st = fs.statSync(file) } catch { continue }
      const hit = claudeSummaryCache.get(file)
      if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
        setBoundedCache(claudeSummaryCache, file, hit)
        add('Claude Code',f.name.slice(0,-6),hit.title,hit.project,hit.updated,file)
        continue
      }
      let project = '', title = '', custom = '', scanned = 0
      for await (const r of records(file)) {
        if (++scanned > 600) break
        if (r.cwd) project = r.cwd
        if (r.type === 'custom-title') custom = r.customTitle || custom
        if (r.type === 'user' && !r.isMeta) {
          const line = visibleText(r.message?.content).trim().split('\n').find(l => l.trim() && !isSystemText(l))?.trim() || ''
          if (line && !isSystemText(line)) {
            if (!title) title = line
            if (!isGenericTitle(line) && line.replace(/\s+/g, '').length >= 5) { title = line; if (project || custom) break }
          }
        }
        if (project && custom) break
      }
      const finalTitle = custom || title
      const updated = claudeLastMessageTime(file, st.mtimeMs)
      setBoundedCache(claudeSummaryCache, file, { mtimeMs: st.mtimeMs, size: st.size, title: finalTitle, project, updated })
      add('Claude Code',f.name.slice(0,-6),finalTitle,project,updated,file)
    }
  }
}
function readJSON(file) {
  try { return JSON.parse(fs.readFileSync(file,'utf8')) }
  catch (e) { if (e.code==='ENOENT' || e instanceof SyntaxError) return null; throw e }
}
async function scanDsh() {
  const base = path.join(dsh,'sessions')
  for (const project of entries(base).filter(e => e.isDirectory())) {
    for (const s of entries(path.join(base,project.name)).filter(e => e.isDirectory())) {
      const dir = path.join(base,project.name,s.name)
      const candidates = entries(dir).map(e => e.name).filter(n => /^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/.test(n))
      const version = n => Number(n.match(/\.v(\d+)/)?.[1] || 0)
      candidates.sort((a,b) => version(b)-version(a))
      if (!candidates.length) continue
      const file = path.join(dir,candidates[0])
      let st
      try { st = fs.statSync(file) } catch { continue }
      const projFile = path.join(dsh,'storages','session_projcache','sessions',s.name+'.json')
      let projSig = ''
      try { const pst = fs.statSync(projFile); projSig = `${pst.mtimeMs}:${pst.size}` } catch {}
      const sig = `${st.mtimeMs}:${st.size}|${projSig}`
      const hit = dshSummaryCache.get(file)
      if (hit && hit.sig === sig) {
        setBoundedCache(dshSummaryCache, file, hit)
        add('DeepSeek Harness',s.name,hit.title,hit.cwd,hit.updated,file)
        continue
      }
      const record = readJSON(projFile)?.record
      let cwd = record?.identity?.cwd
      if (!cwd) {
        for await (const r of records(file,file.endsWith('.zstd'))) { cwd = r.cwd; break }
      }
      let title = record?.rows?.title?.val
      if (!title || title === s.name || isGenericTitle(title)) {
        title = await firstUserLine('DeepSeek Harness', file, file.endsWith('.zstd')) || title || '新会话（尚无消息）'
      }
      setBoundedCache(dshSummaryCache, file, { sig, title, cwd, updated: st.mtimeMs })
      add('DeepSeek Harness',s.name,title,cwd,st.mtimeMs,file)
    }
  }
}
async function scanAntigravity() {
  const seenIds = new Set()
  for (const product of ['antigravity','antigravity-cli','antigravity-ide']) {
    const dir = path.join(gemini,product)
    for (const r of rows(path.join(dir,'conversation_summaries.db'),'SELECT * FROM conversation_summaries')) {
      let project = ''
      try { const uri = JSON.parse(r.workspace_uris || '[]').find(u => typeof u==='string' && u.startsWith('file:')); if (uri) project = decodeURIComponent(new URL(uri).pathname) } catch {}
      // A CLI and desktop installation can have different content under the same ID.
      const id = product+':'+r.conversation_id
      seenIds.add(id)
      const file = path.join(dir,'brain',r.conversation_id,'.system_generated','logs','transcript_full.jsonl')
      add('Antigravity',id,r.title,project,safeTime(r.last_modified_time ? r.last_modified_time.replace(' ','T').slice(0,23)+'Z' : ''),file,null,Boolean(r.parent_conversation_id))
    }
  }
  // Merge live language_server trajectories not yet flushed into conversation_summaries.db (e.g. freshly created sessions)
  const live = await antigravityLiveRpc('GetAllCascadeTrajectories', {})
  const trajs = live?.trajectorySummaries
  if (trajs && typeof trajs === 'object') {
    const dir = path.join(gemini, 'antigravity')
    for (const [cid, t] of Object.entries(trajs)) {
      const id = 'antigravity:' + cid
      if (seenIds.has(id) || !t || typeof t !== 'object') continue
      let project = ''
      const ws0 = Array.isArray(t.workspaces) ? t.workspaces[0] : null
      const uri = ws0?.workspaceFolderAbsoluteUri || ws0?.gitRootAbsoluteUri
      if (typeof uri === 'string' && uri.startsWith('file:')) {
        try { project = decodeURIComponent(new URL(uri).pathname) } catch {}
      }
      const title = t.annotations?.title || t.summary || '新会话'
      const updated = safeTime(t.lastModifiedTime || t.createdTime) || Date.now()
      const file = path.join(dir, 'brain', cid, '.system_generated', 'logs', 'transcript_full.jsonl')
      add('Antigravity', id, title, project, updated, file)
    }
  }
}
const AGY_RPC_MAX_BYTES = 64 * 1024 * 1024
const AGY_TRAJ_CACHE_TTL_MS = 2000
const AGY_TRAJ_CACHE_MAX = 16
const agyTrajCache = new Map()
const AGY_MEDIA_MAX_COUNT = 8
const AGY_MEDIA_MAX_RAW_LEN = 16 * 1024 * 1024
const AGY_MEDIA_MAX_B64_LEN = 12 * 1024 * 1024
const AGY_MIME_ALIASES = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'image/x-png': 'image/png',
  'image/x-ms-bmp': 'image/bmp'
}
const AGY_VALID_MIME_RE = /^image\/(png|jpeg|webp|gif|bmp)$/

function agyNormImageMime(rawMime) {
  const low = String(rawMime || '').split(';', 1)[0].trim().toLowerCase()
  const norm = AGY_MIME_ALIASES[low] || low
  return AGY_VALID_MIME_RE.test(norm) ? norm : ''
}

function agyCollectMediaCandidates(ui) {
  const rawList = Array.isArray(ui?.media) ? ui.media.slice(0, AGY_MEDIA_MAX_COUNT) : []
  const out = []
  for (let idx = 0; idx < rawList.length; idx++) {
    const m = rawList[idx]
    if (!m || typeof m !== 'object') continue
    const rawData = typeof (m.inlineData ?? m.inline_data) === 'string' ? (m.inlineData ?? m.inline_data) : ''
    if (!rawData || rawData.length > AGY_MEDIA_MAX_RAW_LEN) continue
    let startOffset = 0
    let headMime = ''
    const head = rawData.slice(0, 160)
    const dm = head.match(/^\s*data:([^;,]+)(?:;[^,]*)?;base64,/i)
    if (dm) {
      headMime = dm[1]
      startOffset = dm[0].length
    }
    const mediaType = agyNormImageMime(m.mimeType || m.mime_type || headMime)
    if (!mediaType) continue
    let hasPayload = false
    for (let i = startOffset; i < rawData.length; i++) {
      const c = rawData.charCodeAt(i)
      if (c !== 32 && c !== 10 && c !== 13 && c !== 9) { hasPayload = true; break }
    }
    if (!hasPayload) continue
    out.push({
      name: String(m.description || `图片 ${idx + 1}`).slice(0, 120),
      mediaType,
      rawData,
      startOffset
    })
  }
  return out
}

function agyExtractMediaMeta(ui) {
  return agyCollectMediaCandidates(ui).map(({ name, mediaType }) => ({ name, mediaType }))
}

function agyDecodeMediaPart(ui, partIndex) {
  const cand = agyCollectMediaCandidates(ui)[partIndex]
  if (!cand) return null
  const payloadStr = cand.startOffset ? cand.rawData.slice(cand.startOffset) : cand.rawData
  const stripped = payloadStr.replace(/\s+/g, '')
  if (!stripped || stripped.length > AGY_MEDIA_MAX_B64_LEN || stripped.length % 4 === 1) return null
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(stripped)) return null
  if (stripped.includes('=') && stripped.length % 4 !== 0) return null
  const data = stripped.length % 4 === 0 ? stripped : stripped + '='.repeat(4 - (stripped.length % 4))
  return { data, mediaType: cand.mediaType }
}

function antigravityLiveRpc(method, body = {}) {
  const daemonDir = path.join(gemini, 'antigravity', 'daemon')
  const files = entries(daemonDir).filter(e => e.name.endsWith('.json'))
    .map(e => { const p = path.join(daemonDir, e.name); try { return { p, m: fs.statSync(p).mtimeMs } } catch { return null } })
    .filter(Boolean).sort((a, b) => b.m - a.m)
  let picked = null
  for (const f of files) {
    const d = readJSON(f.p)
    if (!d || !d.csrfToken || (!d.httpsPort && !d.httpPort)) continue
    if (Number.isInteger(d.pid) && d.pid > 0) {
      try { process.kill(d.pid, 0) } catch { continue }
    }
    picked = d; break
  }
  if (!picked) return Promise.resolve(null)
  const payload = JSON.stringify(body)
  const isHttps = Boolean(picked.httpsPort)
  const mod = isHttps ? https : http
  const opts = {
    hostname: '127.0.0.1',
    port: picked.httpsPort || picked.httpPort,
    path: '/exa.language_server_pb.LanguageServerService/' + method,
    method: 'POST',
    timeout: 6000,
    ...(isHttps ? { rejectUnauthorized: false } : {}),
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
      'X-Codeium-Csrf-Token': picked.csrfToken,
      'Connect-Protocol-Version': '1'
    }
  }
  return new Promise(resolve => {
    let settled = false
    const finish = val => {
      if (settled) return
      settled = true
      resolve(val)
    }
    const req = mod.request(opts, res => {
      const chunks = []
      let totalBytes = 0
      res.on('data', c => {
        totalBytes += c.length
        if (totalBytes > AGY_RPC_MAX_BYTES) {
          req.destroy()
          finish(null)
          return
        }
        chunks.push(c)
      })
      res.on('end', () => {
        if (settled || res.statusCode !== 200) return finish(null)
        try { finish(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch { finish(null) }
      })
      res.on('error', () => finish(null))
    })
    req.on('error', () => finish(null))
    req.on('timeout', () => { req.destroy(); finish(null) })
    req.end(payload)
  })
}

function antigravityGetTrajectory(id) {
  const rawId = id.replace(/^antigravity(?:-(?:cli|ide))?:/, '')
  const now = Date.now()
  const cached = agyTrajCache.get(rawId)
  if (cached && now - cached.at < AGY_TRAJ_CACHE_TTL_MS) return cached.promise
  if (cached) agyTrajCache.delete(rawId)
  while (agyTrajCache.size >= AGY_TRAJ_CACHE_MAX) {
    const oldest = agyTrajCache.keys().next().value
    if (oldest === undefined) break
    agyTrajCache.delete(oldest)
  }
  const promise = antigravityLiveRpc('GetCascadeTrajectory', { cascadeId: rawId }).then(res => {
    if (!res) {
      const cur = agyTrajCache.get(rawId)
      if (cur && cur.promise === promise) agyTrajCache.delete(rawId)
    }
    return res
  })
  agyTrajCache.set(rawId, { at: now, promise })
  return promise
}

function antigravityExtractLiveMediaMap(res) {
  const map = new Map()
  const steps = res?.trajectory?.steps
  if (!Array.isArray(steps)) return map
  for (let idx = 0; idx < steps.length; idx++) {
    const s = steps[idx]
    if (s?.type !== 'CORTEX_STEP_TYPE_USER_INPUT') continue
    const ui = s.userInput || {}
    const mediaRefs = agyExtractMediaMeta(ui)
    if (!mediaRefs.length) continue
    const stepIdx = Number.isInteger(s.stepIndex) ? s.stepIndex : Number.isInteger(s.step_index) ? s.step_index : idx
    const txt = ui.userResponse || (Array.isArray(ui.items) ? ui.items.map(x => x?.text || '').join('\n') : '')
    const cleanTxt = (txt.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/)?.[1] || txt).trim()
    map.set(stepIdx, { stepIdx, ui, mediaRefs, cleanTxt, at: safeTime(s?.metadata?.createdAt) || undefined })
  }
  return map
}

function antigravityBuildLiveEvents(tr) {
  const all = []
  let turns = 0
  const push = (kind, txt, activityType, meta = {}, at) => {
    if (typeof txt !== 'string' || !txt.trim()) return
    all.push({ kind, text: txt.slice(0, 65536), truncated: txt.length > 65536, ...meta, ...(activityType ? { activityType } : {}), ...(at ? { at } : {}) })
  }
  for (const s of tr.steps) {
    const t = s?.type
    const at = safeTime(s?.metadata?.createdAt) || undefined
    if (t === 'CORTEX_STEP_TYPE_USER_INPUT') {
      turns++
      const ui = s.userInput || {}
      const txt = ui.userResponse || (Array.isArray(ui.items) ? ui.items.map(x => x?.text || '').join('\n') : '')
      const cleanTxt = txt.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/)?.[1] || txt
      const mediaRefs = agyExtractMediaMeta(ui)
      if (cleanTxt && cleanTxt.trim()) {
        push('user', cleanTxt, undefined, mediaRefs.length ? { images: mediaRefs, _agyUi: ui } : {}, at)
      } else if (mediaRefs.length) {
        all.push({ kind: 'user', text: '', truncated: false, images: mediaRefs, _agyUi: ui, ...(at ? { at } : {}) })
      }
    } else if (t === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE') {
      const pr = s.plannerResponse || {}
      if (typeof pr.thinking === 'string' && pr.thinking.trim()) push('summary', pr.thinking, 'reasoning', {}, at)
      const calls = Array.isArray(pr.toolCalls) ? pr.toolCalls : []
      const reply = pr.response || pr.modifiedResponse || ''
      if (typeof reply === 'string' && reply.trim()) push('assistant', reply, calls.length ? 'commentary' : undefined, {}, at)
      for (const c of calls) {
        const nm = c?.name || 'tool'
        push('tool', nm, undefined, toolMeta(nm, c?.argumentsJson ?? c?.args ?? c?.arguments, c?.id), at)
      }
    } else if (t === 'CORTEX_STEP_TYPE_RUN_COMMAND') {
      const rc = s.runCommand || {}
      if (rc.commandLine) push('tool', 'run_command', undefined, toolMeta('run_command', { CommandLine: rc.commandLine, Cwd: rc.cwd }), at)
      const out = rc.combinedOutput?.full || rc.output || ''
      if (typeof out === 'string' && out.trim()) push('tool', out, 'result', { toolStatus: s.status === 'CORTEX_STEP_STATUS_ERROR' ? 'failed' : undefined }, at)
    } else if (t === 'CORTEX_STEP_TYPE_VIEW_FILE') {
      const vf = s.viewFile || {}
      if (vf.absolutePathUri || vf.path) push('tool', 'read_file', undefined, toolMeta('read_file', { Path: String(vf.absolutePathUri || vf.path).replace(/^file:\/\//, '') }), at)
    } else if (t === 'CORTEX_STEP_TYPE_CODE_ACTION') {
      const ca = s.codeAction || {}
      const f = String(ca.actionSpec?.targetFile || ca.targetFile || '').replace(/^file:\/\//, '')
      if (f) push('tool', 'edit', undefined, toolMeta('edit', { TargetFile: f }), at)
    } else if (t === 'CORTEX_STEP_TYPE_ERROR_MESSAGE') {
      const em = s.errorMessage?.error || {}
      const msg = [em.userErrorMessage, em.modelErrorMessage].filter(Boolean).join('\n')
      if (msg) push('assistant', `⚠️ Antigravity 错误：${msg}`, undefined, {}, at)
    }
  }
  return { all, turns }
}

function antigravityLiveImageFromTraj(res, index, part) {
  const tr = res?.trajectory
  if (!tr || !Array.isArray(tr.steps)) return null
  const { all } = antigravityBuildLiveEvents(tr)
  const ev = all[index]
  if (!ev || !ev._agyUi) return null
  return agyDecodeMediaPart(ev._agyUi, part)
}

async function antigravityLiveHistory(id, limit, before, request = { op: 'history' }) {
  const res = await antigravityGetTrajectory(id)
  const tr = res?.trajectory
  if (!tr || !Array.isArray(tr.steps)) return null
  const { all, turns } = antigravityBuildLiveEvents(tr)
  const total = all.length
  if (request.op === 'image') {
    const ev = all[request.index]
    if (!ev || !ev._agyUi) throw new Error('原生记录未包含图片数据')
    const decoded = agyDecodeMediaPart(ev._agyUi, request.part)
    if (!decoded) throw new Error('此图片字节未保存在原生记录中')
    return decoded
  }
  const end = Math.min(total, before)
  const start = Math.max(0, end - limit)
  const items = all.slice(start, end).map((ev, i) => {
    const { _agyUi, ...cleanEv } = ev
    return imagePage(cleanEv, start + i, request)
  })
  const rev = createHash('sha256').update(JSON.stringify([res.status, total, items.at(-1)?.text?.slice(-120) || '', items.at(-1)?.images?.length || 0])).digest('hex')
  return { items, total, start, revision: rev, warnings: [], todos: [], pendingQuestions: [], metrics: { activity: turns ? { turns } : {} } }
}

const scanners = {'Codex':scanCodex,'Claude Code':scanClaude,'DeepSeek Harness':scanDsh,'Antigravity':scanAntigravity}

function reportedUsage(agent, record) {
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined
  if (agent === 'Codex' && record.type === 'event_msg' && record.payload?.type === 'token_count') {
    const info = record.payload.info
    const u = info?.last_token_usage
    if (u) return {prompt:count(u.input_tokens), output:count(u.output_tokens),
      cached:count(u.cached_input_tokens), window:count(info.model_context_window)}
  }
  if (agent === 'Claude Code' && record.type === 'assistant') {
    const u = record.message?.usage
    if (u) {
      const fresh = count(u.input_tokens), cached = count(u.cache_read_input_tokens), write = count(u.cache_creation_input_tokens)
      const prompt = fresh !== undefined && cached !== undefined && write !== undefined ? fresh+cached+write : undefined
      return {prompt, output:count(u.output_tokens), cached, fresh}
    }
  }
  if (agent === 'DeepSeek Harness' && record.type === 'assistant/message') {
    const u = settlementUsage(record.data)
    if (u) {
      const total = count(u.totalTokens), output = count(u.outputTokens), cached = count(u.cacheReadTokens)
      const fresh = count(u.inputTokens), write = count(u.cacheWriteTokens)
      let prompt
      if (total !== undefined && output !== undefined && total >= output) prompt = total-output
      else if (fresh!=null && (cached!=null || u.cacheReadTokens==null) && (write!=null || u.cacheWriteTokens==null)) prompt = fresh+(cached ?? 0)+(write ?? 0)
      return {prompt, output, cached, fresh}
    }
  }
  if (agent === 'Antigravity' && record.type === 'PLANNER_RESPONSE') {
    const fresh = count(record.input_tokens), cached = count(record.cache_read_tokens), output = count(record.output_tokens)
    if (fresh !== undefined || cached !== undefined || output !== undefined) {
      const prompt = (fresh ?? 0) + (cached ?? 0)
      const mod = String(record.model || '').toLowerCase()
      const window = mod.includes('claude') ? 200_000 : 1_000_000
      return {prompt, output, cached: cached ?? 0, fresh: fresh ?? 0, window}
    }
  }
}

function codexContextKind(text) {
  const value = text.trim()
  const environmentEnd = '</environment_context>'
  if (value.startsWith('<environment_context>') && value.endsWith(environmentEnd) &&
      value.indexOf(environmentEnd) === value.length - environmentEnd.length) return 'environment'
  if (/^<external_codex_apps_[a-z_]+>[\s\S]*<\/external_codex_apps_[a-z_]+>$/.test(value)) return 'environment'
  const instructionsEnd = '</INSTRUCTIONS>'
  if (value.startsWith('# AGENTS.md instructions') && value.includes('\n<INSTRUCTIONS>') &&
      value.endsWith(instructionsEnd) && value.indexOf(instructionsEnd) === value.length - instructionsEnd.length) return 'instructions'
}

const PRICE_RATE_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite', 'cacheWrite5m', 'cacheWrite1h']
const FORBIDDEN_RATE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function cordisProfilePath() {
  return path.join(dsh, 'profiles', process.platform === 'darwin' ? 'desktop' : 'web', 'cordis.patch.yml')
}
function pricesDir() {
  return path.join(settingsDir(), 'prices')
}
function fallbackPricesFile() {
  return path.join(settingsDir(), 'prices-fallback.json')
}

function sanitizePriceSpec(raw, fallbackCurrency) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const currency = typeof raw.currency === 'string' && /^[A-Z]{3}$/.test(raw.currency)
    ? raw.currency
    : (typeof fallbackCurrency === 'string' && /^[A-Z]{3}$/.test(fallbackCurrency) ? fallbackCurrency : null)
  if (!currency) return null
  if (!Number.isFinite(raw.input) || raw.input < 0 || !Number.isFinite(raw.output) || raw.output < 0) return null
  const out = { currency }
  for (const k of PRICE_RATE_FIELDS) {
    if (raw[k] == null) continue
    if (!Number.isFinite(raw[k]) || raw[k] < 0) return null
    out[k] = raw[k]
  }
  if (typeof raw.requireCacheWriteUsage === 'boolean') {
    out.requireCacheWriteUsage = raw.requireCacheWriteUsage
  }
  if (Array.isArray(raw.tiers)) {
    const cleanTiers = []
    for (const t of raw.tiers) {
      if (!t || typeof t !== 'object' || Array.isArray(t)) continue
      if (!Number.isSafeInteger(t.abovePromptTokens) || t.abovePromptTokens < 0) continue
      const tier = { abovePromptTokens: t.abovePromptTokens }
      let valid = true
      for (const k of PRICE_RATE_FIELDS) {
        if (t[k] == null) continue
        if (!Number.isFinite(t[k]) || t[k] < 0) { valid = false; break }
        tier[k] = t[k]
      }
      if (valid) cleanTiers.push(tier)
    }
    if (cleanTiers.length) out.tiers = cleanTiers
  }
  return out
}

function sanitizeRatesMap(rawRates, defaultCurrency) {
  const out = Object.create(null)
  if (!rawRates || typeof rawRates !== 'object' || Array.isArray(rawRates)) return out
  for (const provider of Object.keys(rawRates).sort()) {
    if (!provider || provider.length > 256 || FORBIDDEN_RATE_KEYS.has(provider)) continue
    const models = rawRates[provider]
    if (!models || typeof models !== 'object' || Array.isArray(models)) continue
    const cleanModels = Object.create(null)
    for (const model of Object.keys(models).sort()) {
      if (!model || model.length > 256 || FORBIDDEN_RATE_KEYS.has(model)) continue
      const spec = sanitizePriceSpec(models[model], defaultCurrency)
      if (spec) cleanModels[model] = spec
    }
    if (Object.keys(cleanModels).length) out[provider] = cleanModels
  }
  return out
}

let nativePrices
let fallbackPrices
let cachedPriceVersion = null
let priceReloadNonce = 0
let lastPriceStatAt = 0
let lastPriceStatVer = null
const PRICE_VERSION_TTL_MS = 500
const resolvedPrices = new Map()

function statSigShort(filePath) {
  try {
    const s = fs.statSync(filePath, { bigint: true })
    return `${s.ino}:${s.size}:${s.mtimeNs}`
  } catch {
    return ''
  }
}

function getPriceVersion(force = false) {
  const now = Date.now()
  if (!force && lastPriceStatVer !== null && now - lastPriceStatAt < PRICE_VERSION_TTL_MS) {
    return lastPriceStatVer
  }
  const dir = pricesDir()
  const parts = [
    String(priceReloadNonce),
    statSigShort(cordisProfilePath()),
    statSigShort(fallbackPricesFile()),
    statSigShort(dir)
  ]
  try {
    const names = fs.readdirSync(dir).filter(n => n.endsWith('.json')).sort()
    for (const n of names) {
      parts.push(n + '=' + statSigShort(path.join(dir, n)))
    }
  } catch {}
  lastPriceStatVer = createHash('sha1').update(parts.join('|')).digest('hex')
  lastPriceStatAt = now
  return lastPriceStatVer
}

function invalidatePriceCache() {
  priceReloadNonce++
  lastPriceStatAt = 0
  lastPriceStatVer = null
  nativePrices = undefined
  fallbackPrices = undefined
  resolvedPrices.clear()
  cachedPriceVersion = null
}

function ensureFreshPrices(force = false) {
  const ver = getPriceVersion(force)
  if (cachedPriceVersion !== ver) {
    nativePrices = undefined
    fallbackPrices = undefined
    resolvedPrices.clear()
    cachedPriceVersion = ver
  }
  return ver
}

function loadNativePricingDoc() {
  if (nativePrices === undefined) {
    nativePrices = {}
    const profile = cordisProfilePath()
    if (fs.existsSync(profile)) {
      try {
        const parser = createRequire(profile)('yaml')
        const doc = parser.parse(fs.readFileSync(profile, 'utf8'))
        nativePrices = (Array.isArray(doc) ? doc.find(v => v?.id === 'ui-chat')?.config?.modelPricing : null) || {}
      } catch {
        const script = "import json,sys,yaml; doc=yaml.safe_load(open(sys.argv[1])); print(json.dumps(next((x.get('config',{}).get('modelPricing',{}) for x in doc if isinstance(x,dict) and x.get('id')=='ui-chat'),{})))"
        for (const py of ['python3.9', 'python3']) {
          const run = spawnSync(py, ['-c', script, profile], { encoding: 'utf8', timeout: 3000, maxBuffer: 262144 })
          if (run.status === 0) { try { nativePrices = JSON.parse(run.stdout) || {} } catch {} break }
        }
      }
    }
  }
  return nativePrices
}

function nativePrice(provider, model) {
  const doc = loadNativePricingDoc()
  const rates = doc?.rates
  if (!rates || typeof rates !== 'object' || !Object.hasOwn(rates, provider)) return null
  const models = rates[provider]
  if (!models || typeof models !== 'object' || !Object.hasOwn(models, model)) return null
  return sanitizePriceSpec(models[model], doc.currency)
}

function loadFallbackPricingDoc() {
  if (fallbackPrices === undefined) {
    const raw = readJSON(fallbackPricesFile())
    fallbackPrices = sanitizeRatesMap(raw?.rates, raw?.currency)
  }
  return fallbackPrices
}

function fallbackPrice(provider, model) {
  const rates = loadFallbackPricingDoc()
  if (!rates || !Object.hasOwn(rates, provider)) return null
  const models = rates[provider]
  if (!models || !Object.hasOwn(models, model)) return null
  return models[model] || null
}

function resolvePrice(provider, model) {
  ensureFreshPrices()
  const key = JSON.stringify([provider, model])
  if (!resolvedPrices.has(key)) {
    const manual = readJSON(priceFile(provider, model))
    resolvedPrices.set(key, manual ?? nativePrice(provider, model) ?? fallbackPrice(provider, model))
  }
  return resolvedPrices.get(key)
}

function exportSanitizedPrices() {
  ensureFreshPrices(true)
  const doc = loadNativePricingDoc()
  const merged = sanitizeRatesMap(doc?.rates, doc?.currency)
  const dir = pricesDir()
  try {
    for (const name of fs.readdirSync(dir).filter(n => n.endsWith('.json')).sort()) {
      const full = path.join(dir, name)
      const raw = readJSON(full)
      if (!raw || typeof raw.provider !== 'string' || typeof raw.model !== 'string') continue
      if (FORBIDDEN_RATE_KEYS.has(raw.provider) || FORBIDDEN_RATE_KEYS.has(raw.model)) continue
      try {
        if (priceFile(raw.provider, raw.model) !== full) continue
      } catch {
        continue
      }
      const spec = sanitizePriceSpec(raw)
      if (!spec) continue
      if (!Object.hasOwn(merged, raw.provider)) merged[raw.provider] = Object.create(null)
      merged[raw.provider][raw.model] = spec
    }
  } catch {}
  const rates = sanitizeRatesMap(merged)
  const version = createHash('sha256').update(JSON.stringify(rates)).digest('hex').slice(0, 16)
  return { version, rates }
}

function syncFallbackPrices(request) {
  const cleanRates = sanitizeRatesMap(request?.rates, request?.currency)
  let count = 0
  for (const models of Object.values(cleanRates)) count += Object.keys(models).length
  const target = fallbackPricesFile()
  const serialized = JSON.stringify({ rates: cleanRates })
  let prev = null
  try {
    if (fs.existsSync(target)) prev = fs.readFileSync(target, 'utf8')
  } catch {}
  let changed = false
  if (prev !== serialized) {
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
    const tmp = target + '.' + randomUUID()
    try {
      fs.writeFileSync(tmp, serialized, { mode: 0o600, flag: 'wx' })
      fs.renameSync(tmp, target)
    } finally {
      fs.rmSync(tmp, { force: true })
    }
    invalidatePriceCache()
    changed = true
  }
  return { ok: true, changed, count, priceVersion: getPriceVersion(true) }
}
const validCount = n => Number.isSafeInteger(n) && n>=0
function settlementUsage(data) {
  if (data?.usage) return data.usage
  const stream=data?.stream
  if (!Array.isArray(stream)) return
  for (let i=stream.length-1;i>=0;i--) {
    const chunk=stream[i].chunk
    if (chunk?.type==='usage' && chunk.usage) return chunk.usage
  }
}

function pricedAttempt(u,route) {
  let p
  if (route?.provider && route.model) {
    p = resolvePrice(route.provider, route.model)
  }
  const reads=u.cacheReadTokens ?? 0, writes=u.cacheWriteTokens ?? 0
  if (![u.inputTokens,u.outputTokens,reads,writes].every(validCount)) return {partial:true}
  const prompt=u.inputTokens+reads+writes
  const tier=(p?.tiers || []).filter(t=>prompt>t.abovePromptTokens).sort((a,b)=>b.abovePromptTokens-a.abovePromptTokens)[0] || p
  const timed=tier?.cacheWrite5m!=null || tier?.cacheWrite1h!=null
  const five=u.cacheWrite5mTokens
  const hour=u.cacheWrite1hTokens ?? (validCount(five)?writes-five:undefined)
  const split=validCount(hour) && hour<=writes && (five==null || validCount(five) && five+hour===writes)
  const counts={input:u.inputTokens,output:u.outputTokens,cacheRead:reads}
  if (split) { counts.cacheWrite5m=writes-hour; counts.cacheWrite1h=hour }
  else counts[timed?'cacheWriteUnknown':'cacheWrite']=writes
  const fees={}
  let partial=!tier || !!(p?.requireCacheWriteUsage && u.cacheWriteTokens==null)
  if (u.totalTokens!=null && u.totalTokens!==prompt+u.outputTokens) partial=true
  for (const [key,n] of Object.entries(counts)) {
    if (!n) continue
    const rate=tier?.[!timed && ['cacheWrite5m','cacheWrite1h'].includes(key)?'cacheWrite':key]
    if (!Number.isFinite(rate) || rate<0) { partial=true;continue }
    fees[key]=n*rate/1e6
  }
  const cost=Object.values(fees).reduce((a,b)=>a+b,0)
  return {counts,fees,cost,currency:p?.currency,known:!!p && (Object.keys(fees).length>0 || prompt+u.outputTokens===0),partial}
}

// Token counts survive missing rates and mixed currencies. Monetary subtotals
// use one currency and explicitly mark rows with incomplete pricing.
function billingTotals(entries) {
  const counts={},fees={},missing=new Set()
  let currency, cost, unpriced=0
  for (const entry of entries) {
    if (entry.known && currency==null) currency=entry.currency
    const compatible=entry.known && currency===entry.currency
    if (entry.partial || !compatible) unpriced++
    if (compatible) cost=(cost ?? 0)+entry.cost
    for (const [k,n] of Object.entries(entry.counts || {})) {
      counts[k]=(counts[k] ?? 0)+n
      if (compatible && entry.fees[k]!=null) fees[k]=(fees[k] ?? 0)+entry.fees[k]
      else if (n>0) missing.add(k)
    }
  }
  const total=Object.keys(counts).length?Object.values(counts).reduce((a,b)=>a+b,0):undefined
  return {total,prompt:total==null?undefined:total-counts.output,counts,fees,missing:[...missing],currency,cost,unpriced:unpriced || undefined}
}

// Native projection rows carry their own event cursors; a lagging cache
// must never replace a newer reading obtained directly from the transcript.
function normalizeTodos(list) {
  if (!Array.isArray(list)) return []
  const normStatus = s => s==='completed' || s==='done' ? 'completed' : s==='in_progress' || s==='inProgress' ? 'in_progress' : 'pending'
  return list.map(x => ({
    content: String(x?.content || x?.step || '').trim(),
    status: normStatus(x?.status)
  })).filter(x => x.content).slice(0, 60)
}
function normalizeQuestionBatch(source, callId, rawQuestions, state, toolName) {
  if (!callId || !Array.isArray(rawQuestions) || !rawQuestions.length) return null
  const questions = rawQuestions.map((q, idx) => {
    const prompt = String(q?.question || q?.title || '').trim()
    const options = Array.isArray(q?.options)
      ? q.options.map(o => typeof o === 'string'
          ? { label: o.trim() }
          : { label: String(o?.label || o?.title || '').trim(), ...(o?.description ? { description: String(o.description).trim() } : {}) }
        ).filter(o => o.label)
      : []
    return {
      id: String(q?.id || `q${idx}`),
      ...(q?.header ? { header: String(q.header).trim() } : {}),
      question: prompt,
      ...(q?.multiSelect || q?.multi_select ? { multiSelect: true } : {}),
      options
    }
  }).filter(q => q.question)
  if (!questions.length) return null
  return {
    source,
    callId: String(callId),
    ...(toolName ? { toolName: String(toolName) } : {}),
    ...(state ? { state: String(state) } : {}),
    questions
  }
}
function deepseekProjection(id,seq,lastPrompt,emptyAttempt,todosSeq=-1) {
  const rows=readJSON(path.join(dsh,'storages','session_projcache','sessions',id+'.json'))?.record?.rows
  const atHead=k=>seq>=0 && rows?.[k]?.seq===seq ? rows[k].val:undefined
  const raw=atHead('sessionStats')
  const activity=raw && Object.fromEntries(['turns','steps','llmMs','toolMs','ttftMs','ttftSteps','decodeMs','decodeTokens']
    .filter(k=>validCount(raw[k])).map(k=>[k,raw[k]]))
  const cp=atHead('contextPressure'), cb=atHead('contextBreakdown')
  let context
  if (cp) {
    const used=cp.pressureTokens, projected=[used,cp.surfaceTokens,cp.sampledSurfaceTokens].every(validCount)
      ? Math.max(0,used+cp.surfaceTokens-cp.sampledSurfaceTokens):undefined
    const composition=cb?.breakdown ?? cb ?? {}
    context={used:projected ?? used,projected:projected!=null,window:cp.contextWindow}
    for (const k of ['systemTokens','toolsTokens','messageTokens']) if (validCount(composition[k])) context[k]=composition[k]
    // An interrupted attempt can publish an all-zero usage sample while the
    // native transcript still carries the complete prompt. Avoid anchoring a
    // projection to that sample, even if a small surface delta has since landed.
    const parts=[context.systemTokens,context.toolsTokens,context.messageTokens]
    const nonempty=parts.some(n=>n>0)
    if ((!validCount(used) || used===0 || context.used===0) && (nonempty || (emptyAttempt && !parts.every(n=>n===0)))) {
      if (nonempty && parts.every(validCount)) {
        context.used=parts.reduce((a,b)=>a+b,0)
        context.source='composition'
      } else {
        context.used=lastPrompt
        context.source=lastPrompt!=null?'previous':'unavailable'
      }
      context.projected=false
    }
  }
  const hasTodos=Boolean(rows?.todos && Number.isSafeInteger(rows.todos.seq) && rows.todos.seq >= todosSeq)
  const todos=hasTodos ? normalizeTodos(rows.todos.val) : undefined
  const rawUq=rows?.userQuestions?.val
  const uqActive=Array.isArray(rawUq?.questions?.active) ? rawUq.questions.active : (Array.isArray(rawUq?.active) ? rawUq.active : null)
  const hasQuestions=Boolean(uqActive && (rawUq?.timed === true || uqActive.length > 0))
  const pendingQuestions=hasQuestions
    ? uqActive.map(q => normalizeQuestionBatch('dsh', q?.callId, q?.questions, q?.state, 'ask_user_question')).filter(Boolean)
    : undefined
  return {activity,context,usage:atHead('tokenUsage')?.totals,hasTodos,todos,hasQuestions,pendingQuestions}
}
function quotaSnapshot(agent) {
  const provider = {'Claude Code':'claude',Antigravity:'antigravity'}[agent]
  if (!provider) throw new Error('不支持的订阅来源')
  if (agent==='Claude Code') {
    const snapshot=readJSON(path.join(settingsDir(),'claude-quota.json'))
    if (Number.isSafeInteger(snapshot?.fetchedAt) && Array.isArray(snapshot.limits)) {
      const now=Date.now()/1000,age=now-snapshot.fetchedAt
      const limits=snapshot.limits.filter(w=>Number.isFinite(w.usedPercent) && w.resetsAt>now)
      if (age>=-60 && age<=3600 && limits.length)
        return {models:[],limits,notes:['Claude Code statusLine · '+new Date(snapshot.fetchedAt*1000).toISOString()]}
    }
  }
  const directory = process.platform==='darwin'
    ? path.join(home,'Library','Application Support','com.sunstory.openusage')
    : path.join(process.env.XDG_DATA_HOME || path.join(home,'.local','share'),'com.sunstory.openusage')
  const row = readJSON(path.join(directory,'usage-api-cache.json'))?.snapshots?.[provider]
  const fetched = Date.parse(row?.fetchedAt)
  if (!Number.isFinite(fetched)) return {models:[],notes:['这台机器还没有此 Agent 的订阅额度快照']}
  const age = Date.now()-fetched, asOf=new Date(fetched).toISOString()
  if (age < -60000 || age > 3600000) return {models:[],notes:['最近一次额度同步 '+asOf+'，等待新的 OpenUsage 数据']}
  const limits=(row.lines || []).filter(x=>x.type==='progress' && Number.isFinite(x.used) && x.used>=0 && Number.isFinite(x.limit) && x.limit>0
    && (!x.resetsAt || Date.parse(x.resetsAt)>Date.now()))
    .map(x=>({label:typeof x.label==='string'?x.label.slice(0,64):undefined,usedPercent:100*x.used/x.limit,
      windowDurationMins:Number.isFinite(x.periodDurationMs)?Math.round(x.periodDurationMs/60000):undefined,
      resetsAt:x.resetsAt?Math.floor(Date.parse(x.resetsAt)/1000):undefined}))
  return {models:[],plan:typeof row.plan==='string'?row.plan.slice(0,80):undefined,limits,notes:['OpenUsage · '+asOf]}
}

function settingsDir() { return process.env.HARNESSDESK_HOME || path.join(process.env.XDG_STATE_HOME || path.join(home,'.local','state'),'harnessdesk') }
function priceFile(provider,model) {
  if (![provider,model].every(v=>typeof v==='string' && v.length && v.length<=256)) throw new Error('模型标识无效')
  const key=createHash('sha256').update(JSON.stringify([provider,model])).digest('hex')
  return path.join(settingsDir(),'prices',key+'.json')
}
function imageBlock(block) {
  if (!block || typeof block !== 'object') return
  const ref = block.attachment
  if (ref?.attachmentId && /^image\/(png|jpeg|jpg|webp|gif)$/.test(ref.mediaType)) {
    const mediaType = ref.mediaType === 'image/jpg' ? 'image/jpeg' : ref.mediaType
    return {name:ref.name || '图片', mediaType, nativeId:ref.attachmentId}
  }
  const src = block.source
  const uri = typeof block.image_url === 'string' ? block.image_url : block.image_url?.url || block.url
  const data = typeof uri === 'string' ? uri.match(/^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/) : null
  const rawMime = data?.[1] || src?.media_type
  const mediaType = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime
  const rawBytes = data?.[2] || (src?.type === 'base64' && src.data)
  const bytes = typeof rawBytes === 'string' ? rawBytes.replace(/\s+/g, '') : null
  if (typeof bytes === 'string' && bytes.length > 0 && bytes.length <= 8*1024*1024 && /^image\/(png|jpeg|webp|gif)$/.test(mediaType))
    return {name:'图片', mediaType, data:bytes}
  if (['localImage', 'local_image'].includes(block.type) && typeof block.path === 'string' && block.path.trim()) {
    const p = block.path.trim()
    if (path.isAbsolute(p)) {
      const ext = path.extname(p).toLowerCase()
      const mimeMap = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' }
      const localMime = mimeMap[ext]
      if (localMime) {
        try {
          const st = fs.statSync(p)
          if (st.isFile() && st.size <= 6*1024*1024) {
            return {name:path.basename(p) || '图片', mediaType:localMime, localPath:p}
          }
        } catch {}
      }
    }
  }
}

function firstToken(stream) {
  for (const record of Array.isArray(stream) ? stream : []) {
    if (record.type === 'chunk') {
      const c = record.chunk
      if ((['text-delta','reasoning-delta'].includes(c?.type) && c.text) ||
          (c?.type === 'tool-call-delta' && (c.argumentsDelta || c.name != null))) return record.time
    } else {
      let time = record.time0
      if (record.type === 'tool-call-chunks' && record.name != null) return time
      const parts = record.texts || record.args || []
      for (let i=0;i<parts.length;i++) {
        if (i) time += record.dt?.[i-1]
        if (parts[i]) return time
      }
    }
  }
}

// Latest-page reads of large append-only transcripts resume from a checkpoint saved at the
// end of the previous read, instead of parsing the whole file again.
const HISTORY_CACHE_VERSION = 13
// Primary user/assistant messages allow long reports (up to 120K chars); raw tool logs stay capped at 12K.
const messageTextLimit = (kind, activityType) =>
  ((kind === 'assistant' || kind === 'user') && (!activityType || activityType === 'commentary')) ? 120000 : 12000
let historyCacheDir
/// First writable of $XDG_CACHE_HOME, ~/.cache and a private folder in the temp directory
/// (some shared machines give users a home they cannot write to).
function cacheDir() {
  if (historyCacheDir !== undefined) return historyCacheDir
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'user'
  const candidates = [process.env.XDG_CACHE_HOME, path.join(os.homedir(), '.cache'), path.join(os.tmpdir(), 'onecode-' + uid)]
  for (const base of candidates.filter(Boolean)) {
    const dir = path.join(base, base.includes('onecode-') ? 'history' : path.join('onecode', 'history'))
    try {
      fs.mkdirSync(dir, {recursive: true, mode: 0o700})
      fs.accessSync(dir, fs.constants.W_OK)
      if (base.includes('onecode-') && fs.statSync(base).uid !== uid) continue   // not ours: someone else's folder
      return historyCacheDir = dir
    } catch {}
  }
  return historyCacheDir = null
}
function historyCachePath(agent, file) {
  const dir = cacheDir()
  return dir && path.join(dir, createHash('sha1').update(agent + '\0' + file).digest('hex') + '.json')
}
function fileFingerprint(file, offset) {
  // The first and last 4 KB before the offset: a rewritten or truncated file will not match.
  const fd = fs.openSync(file, 'r')
  try {
    const head = Buffer.alloc(Math.min(4096, offset)), tail = Buffer.alloc(Math.min(4096, offset))
    fs.readSync(fd, head, 0, head.length, 0)
    fs.readSync(fd, tail, 0, tail.length, offset - tail.length)
    return createHash('sha1').update(head).update(tail).digest('hex')
  } finally { fs.closeSync(fd) }
}
function loadHistoryCheckpoint(agent, file, expectedPriceVersion = null) {
  try {
    const where = historyCachePath(agent, file)
    if (!where) return null
    const saved = JSON.parse(fs.readFileSync(where, 'utf8'))
    if (saved.version !== HISTORY_CACHE_VERSION) return null
    if (agent === 'DeepSeek Harness' && saved.priceVersion !== (expectedPriceVersion ?? getPriceVersion())) return null
    const size = fs.statSync(file).size
    if (size < saved.offset || fileFingerprint(file, saved.offset) !== saved.fingerprint) return null
    return saved
  } catch { return null }
}
function saveHistoryCheckpoint(agent, file, offset, state, priceVersion = null) {
  try {
    const target = historyCachePath(agent, file)
    if (!target) return
    const staging = target + '.' + process.pid
    const payload = {
      version: HISTORY_CACHE_VERSION,
      offset,
      fingerprint: fileFingerprint(file, offset),
      ...(agent === 'DeepSeek Harness' ? { priceVersion: priceVersion ?? getPriceVersion() } : {}),
      state
    }
    fs.writeFileSync(staging, JSON.stringify(payload), {mode: 0o600})
    fs.renameSync(staging, target)
    // Keep the 300 most recently used checkpoints.
    const dir = path.dirname(target), files = fs.readdirSync(dir).filter(n => n.endsWith('.json'))
    if (files.length > 300) {
      files.map(n => [n, fs.statSync(path.join(dir, n)).mtimeMs]).sort((a, b) => a[1] - b[1])
        .slice(0, files.length - 300).forEach(([n]) => fs.rmSync(path.join(dir, n), {force: true}))
    }
  } catch {}
}

function imagePage(event, index, request) {
  const {images, ...rest} = event
  if (!images?.length) return rest
  if (request.op==='image' && index===request.index) {
    const img = images[request.part]
    if (img?.data) return {data:img.data,mediaType:img.mediaType}
    if (img?.localPath && img?.mediaType && fs.existsSync(img.localPath)) {
      try {
        const st = fs.statSync(img.localPath)
        if (st.isFile() && st.size <= 6*1024*1024) {
          return {data:fs.readFileSync(img.localPath).toString('base64'),mediaType:img.mediaType}
        }
      } catch {}
    }
    throw new Error('此图片字节未保存在原生记录中')
  }
  return {...rest, images:images.map((img,part)=>({name:img.name,nativeId:img.nativeId,index,part}))}
}

// Native tools name their arguments differently: DSH stores a JSON string in
// `arguments`, Codex custom tools keep raw code or patches in `input`, older
// Codex shells pass argv arrays. `command` is runnable text; `subject` is the
// file, pattern, URL or query a non-shell tool worked on.
function buildEditDiff(oldStr, newStr) {
  const a = String(oldStr ?? '').split('\n'), b = String(newStr ?? '').split('\n')
  let pre = 0, suf = 0
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++
  const rem = a.slice(pre, a.length - suf), add = b.slice(pre, b.length - suf)
  const before = a.slice(Math.max(0, pre - 2), pre).map(l => ' ' + l)
  const after = a.slice(a.length - suf, a.length - suf + 2).map(l => ' ' + l)
  const lines = [...before, ...rem.map(l => '-' + l), ...add.map(l => '+' + l), ...after]
  return { added: add.length, removed: rem.length, diff: lines.slice(0, 200).join('\n').slice(0, 8000) }
}

function toolMeta(name,args,id) {
  const raw=args
  if (typeof args==='string') { try { args=JSON.parse(args) } catch { args=undefined } }
  if (args==null || typeof args!=='object' || Array.isArray(args)) args={}
  const text=v=>typeof v==='string' && v.trim() ? v : undefined
  const lower = String(name || '').toLowerCase()
  let command=args.cmd ?? args.command ?? args.CommandLine ?? args.script
  if (Array.isArray(command)) {
    const argv=command.filter(v=>typeof v==='string')
    command=argv.length>=3 && /(^|\/)(ba|z|da|k)?sh$/.test(argv[0]) && /^-\w*c$/.test(argv[1]) ? argv.slice(2).join(' ') : argv.join(' ')
  }
  command=text(command)
  if (!command && typeof raw==='string' && text(raw) && !Object.keys(args).length && !/^\s*[{[]/.test(raw)) command=raw
  const list=v=>Array.isArray(v) ? text(v.filter(x=>typeof x==='string').join(' · ')) : undefined
  let subject=[args.file_path,args.filePath,args.path,args.Path,args.TargetFile,args.AbsolutePath,args.DirectoryPath,
    args.SearchPath,args.SearchDirectory,args.pattern,args.Pattern,args.query,args.Query,list(args.queries),
    args.url,args.Url,args.uri,args.cd,args.Cwd,args.skill,args.objective,args.focus,args.prompt].map(text).find(Boolean) ?? (name==='skill' ? text(args.name) : undefined)
  let summary=text(args.toolSummary) ?? text(args.description) ?? text(args.title)
  let diff, added, removed, todos, questionBatch
  // Todo / plan updates: show "更新待办 · x/y 完成" + formatted checklist instead of generic edit.
  const todoItems = Array.isArray(args.todos) ? args.todos : Array.isArray(args.plan) ? args.plan : null
  if (lower === 'request_user_input_async' || lower === 'request_user_input' || lower === 'ask_user_question') {
    const src = lower === 'ask_user_question' ? 'dsh' : 'codex'
    questionBatch = normalizeQuestionBatch(src, id, args.questions, 'open', name)
    if (questionBatch?.questions[0]?.question) {
      summary = questionBatch.questions[0].question.slice(0, 180)
      subject = questionBatch.questions.map(q => q.question).join('\n')
    }
  } else if (todoItems && (lower.includes('todo') || lower.includes('plan'))) {
    const normStatus = s => s==='completed' || s==='done' ? 'completed' : s==='in_progress' || s==='inProgress' ? 'in_progress' : 'pending'
    todos = todoItems.map(x => ({
      content: String(x?.content || x?.step || '').trim(),
      status: normStatus(x?.status)
    })).filter(x => x.content).slice(0, 60)
    const done = todos.filter(x => x.status === 'completed').length
    summary = `更新待办 · ${done}/${todos.length} 完成`
    subject = todos.map(x => (x.status==='completed'?'✓ ':x.status==='in_progress'?'◌ ':'○ ') + x.content).join('\n')
  } else if (typeof args.old_string === 'string' || typeof args.new_string === 'string') {
    const d = buildEditDiff(args.old_string ?? '', args.new_string ?? '')
    diff = d.diff; added = d.added; removed = d.removed
  } else if (typeof args.TargetContent === 'string' || typeof args.ReplacementContent === 'string') {
    const d = buildEditDiff(args.TargetContent ?? '', args.ReplacementContent ?? '')
    diff = d.diff; added = d.added; removed = d.removed
  } else if (typeof args.CodeContent === 'string' && args.TargetFile) {
    const lines = args.CodeContent.split('\n')
    added = lines.length; removed = 0
    diff = lines.slice(0, 120).map(l => '+' + l).join('\n').slice(0, 8000)
  } else if (typeof args.content === 'string' && (args.file_path || args.filePath || args.path) && (lower === 'write' || lower.includes('write_file'))) {
    const lines = args.content.split('\n')
    added = lines.length; removed = 0
    diff = lines.slice(0, 120).map(l => '+' + l).join('\n').slice(0, 8000)
  } else if (lower.includes('patch') && (typeof args.patch === 'string' || typeof raw === 'string')) {
    const p = typeof args.patch === 'string' ? args.patch : raw
    const pl = p.split('\n')
    added = pl.filter(l => l.startsWith('+') && !l.startsWith('+++')).length
    removed = pl.filter(l => l.startsWith('-') && !l.startsWith('---')).length
    diff = p.slice(0, 8000)
  }
  // Codex `exec` scripts wrap shell commands in tools.exec_command({cmd:"…"}).
  // Surface the shell lines as the step title; the full script stays in `command`.
  let shell
  if (command && /\bexec_command\s*\(/.test(command)) {
    const literal=/(["'`])((?:\\[\s\S]|(?!\1)[^\\])*)\1/g
    const unquote=m=>m[1]==='"' ? (()=>{ try { return JSON.parse('"'+m[2]+'"') } catch { return m[2] } })() : m[2].replace(/\\(.)/g,'$1')
    let found=[...command.matchAll(/\bcmd\s*:\s*(["'`])((?:\\[\s\S]|(?!\1)[^\\])*)\1/g)].map(unquote)
    // ["git status","git log"].map(cmd=>tools.exec_command({cmd,…}))
    const list=!found.length && command.match(/\[((?:\s*(["'`])(?:\\[\s\S]|(?!\2)[^\\])*\2\s*,?)+)\s*\]\s*\.map\(/)
    if (list) found=[...list[1].matchAll(literal)].map(unquote)
    if (found.length) shell=found.join(' ; ')
  }
  return {callID:typeof id==='string'?id:undefined,toolName:typeof name==='string'?name:undefined,
    command:command?.slice(0,12000),subject:(command?shell:subject)?.slice(0,1200),summary:summary?.slice(0,300),
    ...(diff != null ? {diff, added, removed} : {}), ...(todos ? {todos} : {}),
    ...(questionBatch ? {questionBatch} : {})}
}
function publicItems(agent,r) {
  const items = []
  // When the record was written (DeepSeek Harness: ms in `time`; Codex/Claude: ISO `timestamp`; Antigravity: `created_at`).
  const at = Number.isFinite(r.time) && r.time > 0 ? r.time : (safeTime(r.timestamp) || safeTime(r.created_at) || undefined)
  const push = (kind,text,activityType,meta={}) => {
    if (typeof text !== 'string' || !text.trim()) return
    if (agent === 'Codex' && kind === 'user') activityType = codexContextKind(text) || activityType
    // Some providers embed a signature in call IDs (tens of KB); only pairing matters, so shorten them.
    if (typeof meta.callID === 'string' && meta.callID.length > 64) meta = {...meta, callID: 'h' + createHash('sha1').update(meta.callID).digest('hex').slice(0, 20)}
    items.push({kind,text,...meta,...(activityType ? {activityType} : {}),...(at ? {at} : {})})
  }
  function blocks(role,content,activityType) {
    if (typeof content === 'string') { push(role,content,activityType); return }
    const arr = Array.isArray(content) ? content : []
    if (role === 'user') {
      const startLen = items.length
      const userImages = []
      let sawImageBlock = false
      for (const b of arr) {
        if (!b || typeof b !== 'object') continue
        if (['text','input_text','output_text'].includes(b.type)) push(role,b.text,activityType)
        if (['image','input_image','image_url','local_image','localImage'].includes(b.type)) {
          sawImageBlock = true
          const image = imageBlock(b)
          if (image) userImages.push(image)
        }
        if (['tool_use','toolCall','tool_call'].includes(b.type)) push('tool',b.name,undefined,toolMeta(b.name,b.input,b.id))
        if (b.type === 'tool_result') push('tool',visibleText(b.content),'result',{callID:b.tool_use_id,toolStatus:b.is_error===true?'failed':undefined})
      }
      if (sawImageBlock) {
        const hostUser = items.slice(startLen).find(it => it.kind === 'user' && !it.activityType && !isSystemText(it.text))
        if (hostUser) {
          if (userImages.length) {
            hostUser.images = [...(hostUser.images || []), ...userImages]
          }
        } else {
          items.push({
            kind: 'user',
            text: userImages.length ? '' : '图片附件',
            ...(userImages.length ? { images: userImages } : {}),
            ...(activityType ? { activityType } : {}),
            ...(at ? { at } : {})
          })
        }
      }
      return
    }
    for (const b of arr) {
      if (!b || typeof b !== 'object') continue
      if (['text','input_text','output_text'].includes(b.type)) push(role,b.text,activityType)
      if (['image','input_image','image_url','local_image','localImage'].includes(b.type)) {
        const image=imageBlock(b)
        items.push({kind:'attachment',text:image?.name || '图片附件', images:image ? [image] : [], ...(at ? {at} : {})})
      }
      if (['tool_use','toolCall','tool_call'].includes(b.type)) push('tool',b.name,undefined,toolMeta(b.name,b.input,b.id))
      if (b.type === 'tool_result') push('tool',visibleText(b.content),'result',{callID:b.tool_use_id,toolStatus:b.is_error===true?'failed':undefined})
      if (agent === 'DeepSeek Harness' && role === 'assistant' && b.type === 'reasoning') push('summary',b.text,'reasoning')
    }
  }
  if (agent==='Codex') {
    const p = r.payload || {}
    if (r.type==='event_msg' && p.type==='patch_apply_end' && p.success !== false) {
      for (const [file,change] of Object.entries(p.changes || {}))
        push('tool', [file,change.unified_diff || change.content].filter(Boolean).join('\n'),'diff')
    }
    if (r.type==='response_item') {
      if (p.type==='message' && ['user','assistant'].includes(p.role)) blocks(p.role,p.content,p.role === 'assistant' && p.phase === 'commentary' ? 'commentary' : undefined)
      if (p.type==='reasoning') for (const s of p.summary || []) push('summary',s.text)
      if (['function_call','custom_tool_call'].includes(p.type)) push('tool',p.name,undefined,toolMeta(p.name,p.arguments ?? p.input,p.call_id))
      if (p.type==='local_shell_call') push('tool','shell',undefined,toolMeta('shell',p.action,p.call_id))
      if (p.type==='web_search_call' && typeof p.action?.query==='string') push('tool','web_search',undefined,{toolName:'web_search',subject:p.action.query.slice(0,600)})
      if (['function_call_output','custom_tool_call_output'].includes(p.type)) push('tool',typeof p.output==='string' ? p.output : visibleText(p.output),'result',{callID:p.call_id})
    }
  } else if (agent==='Claude Code') {
    if (['user','assistant'].includes(r.type) && !r.isMeta) blocks(r.type,r.message?.content)
  } else if (agent==='DeepSeek Harness') {
    if (r.type==='goal/change') {
      const g=r.data?.goal
      push('activity',[r.data?.operation,g?.objective,g?.phase].filter(Boolean).join(' · '),'goal')
    }
    if (r.type==='user/message') {
      const skind = r.data?.source?.kind
      const joined = visibleText(r.data?.content)
      if (skind === 'compaction' || skind === 'compaction-checkpoint' || skind === 'checkpoint' ||
          /^\s*This is an automatically generated checkpoint/i.test(joined) ||
          /<compacted-summary>[\s\S]*<\/compacted-summary>/i.test(joined)) {
        const inner = joined.match(/<compacted-summary>([\s\S]*?)<\/compacted-summary>/i)?.[1]?.trim() || joined.trim()
        push('activity', inner, 'compaction')
      } else {
        blocks('user',r.data?.content,skind==='time-context'?'clock':undefined)
      }
    }
    if (r.type==='assistant/message') {
      const content = r.data?.message?.content
      const doingWork = Array.isArray(content) && content.some(b => b.type === 'tool-call')
      blocks('assistant',content,doingWork ? 'commentary' : undefined)
    }
    if (r.type==='tool/call') push('tool',r.data?.name,undefined,toolMeta(r.data?.name,r.data?.args ?? r.data?.arguments,r.data?.callId))
    if (r.type==='tool/result') {
      const cid = r.data?.message?.toolCallId ?? r.data?.message?.source?.callId ?? r.data?.callId
      push('tool',visibleText(r.data?.message?.content),'result',{callID:cid,toolStatus:r.data?.isError===true?'failed':undefined})
    }
  } else {
    if (r.type==='USER_INPUT') push('user',r.content?.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/)?.[1] || r.content)
    if (r.type==='PLANNER_RESPONSE') {
      if (typeof r.thinking === 'string' && r.thinking.trim()) push('summary', r.thinking, 'reasoning')
      const calls = Array.isArray(r.tool_calls) ? r.tool_calls : []
      if (typeof r.content === 'string' && r.content.trim()) {
        push('assistant', r.content, calls.length ? 'commentary' : undefined)
      }
      for (const call of calls) {
        push('tool', call.name, undefined, toolMeta(call.name, call.args ?? call.arguments ?? call.input, call.id))
      }
    }
    if (r.type==='GENERIC' && ['DONE','ERROR'].includes(r.status)) {
      push('tool', r.error || r.content, 'result', {toolStatus: r.status==='ERROR' ? 'failed' : undefined})
    }
  }
  return items
}

// Newer Codex versions retain completed conversations in the paginated store
// after retiring their JSONL. Only read fields shown in the native transcript.
/// Whole-conversation search for Codex threads kept only in its SQLite store. Indices follow the
/// same filter and order as codexStoredHistory, so a hit can be paged to exactly.
function codexStoredSearch(id, needle) {
  const versions = entries(codex).map(e => e.name).filter(n => /^thread_history_\d+\.sqlite$/.test(n))
    .sort((a,b) => Number(b.match(/\d+/)[0]) - Number(a.match(/\d+/)[0]))
  if (!versions.length) return null
  return withDatabase(path.join(codex, versions[0]), db => {
    const kinds = ['userMessage','agentMessage','plan','commandExecution','mcpToolCall','dynamicToolCall',
      'webSearch','fileChange','imageView','imageGeneration','collabAgentToolCall','subAgentActivity','contextCompaction']
    const where = "thread_id=? AND (item_type IN (" + kinds.map(() => '?').join(',') +
      ") OR (item_type='reasoning' AND json_array_length(item_json,'$.summary')>0))"
    if (!db.prepare('SELECT 1 FROM thread_items WHERE thread_id=? LIMIT 1').get(id)) return null
    const hits = []
    let index = 0, total = 0
    for (const row of db.prepare("SELECT item_type AS type, CASE WHEN item_type IN ('userMessage','agentMessage') THEN item_json END AS item FROM thread_items WHERE "+where+" ORDER BY rollout_ordinal").iterate(id,...kinds)) {
      total++
      const at = index++
      if (!row.item || hits.length >= 500) continue
      const item = codexStoredItem(JSON.parse(row.item))
      if ((item.kind !== 'user' && item.kind !== 'assistant') || item.activityType) continue
      const position = item.text.toLowerCase().indexOf(needle)
      if (position >= 0) hits.push({index: at, kind: item.kind, snippet: item.text.slice(Math.max(0, position - 30), position + needle.length + 50).replace(/\s+/g, ' ')})
    }
    return {hits, total, truncated: hits.length >= 500}
  })
}

function codexStoredHistory(id, limit, before, request) {
  const versions = entries(codex).map(e => e.name).filter(n => /^thread_history_\d+\.sqlite$/.test(n))
    .sort((a,b) => Number(b.match(/\d+/)[0]) - Number(a.match(/\d+/)[0]))
  if (!versions.length) return null
  return withDatabase(path.join(codex, versions[0]), db => {
    db.exec('BEGIN')
    const exists = db.prepare('SELECT 1 FROM thread_items WHERE thread_id=? LIMIT 1').get(id)
    if (!exists) {
      if (db.prepare('SELECT 1 FROM thread_turns WHERE thread_id=? LIMIT 1').get(id)) return {items:[],total:0,start:0,warnings}
      return null
    }
    const kinds = ['userMessage','agentMessage','plan','commandExecution','mcpToolCall','dynamicToolCall',
      'webSearch','fileChange','imageView','imageGeneration','collabAgentToolCall','subAgentActivity','contextCompaction']
    const where = "thread_id=? AND (item_type IN (" + kinds.map(() => '?').join(',') +
      ") OR (item_type='reasoning' AND json_array_length(item_json,'$.summary')>0))"
    const params = [id,...kinds]
    const {total} = db.prepare('SELECT count(*) AS total FROM thread_items WHERE '+where).get(...params)
    const end = Math.min(total,before), start = Math.max(0,end-limit)
    // Older stores lack timing columns. Their page boundaries and item ordinals
    // must stay identical, including when a page is used to retrieve an image.
    const itemColumns = db.prepare('PRAGMA table_info(thread_items)').all().map(c => c.name)
    const turnColumns = db.prepare('PRAGMA table_info(thread_turns)').all().map(c => c.name)
    const withTurns = itemColumns.includes('turn_id') && ['turn_id','duration_ms'].every(k => turnColumns.includes(k))
    const turnFields = withTurns ? 'turn_id,(SELECT t.duration_ms FROM thread_turns t WHERE t.thread_id=thread_items.thread_id AND t.turn_id=thread_items.turn_id) AS duration,' : ''
    const page = db.prepare("SELECT "+turnFields+"CASE WHEN item_type='reasoning' THEN json_object('type',item_type,'summary',json_extract(item_json,'$.summary')) " +
      "WHEN item_type IN ('imageView','imageGeneration') THEN json_object('type',item_type) " +
      "ELSE item_json END AS item FROM thread_items WHERE "+where+" ORDER BY rollout_ordinal LIMIT ? OFFSET ?")
    const items = page.all(...params,end-start,start).map((row,i) => {
      const item=codexStoredItem(JSON.parse(row.item))
      if (row.turn_id != null) item.turnId=String(row.turn_id)
      if (Number.isSafeInteger(row.duration) && row.duration>=0) item.turnDurationMs=row.duration
      return imagePage(item,start+i,request)
    })
    if (request.op==='image') {
      if (items[0]?.data) return items[0]
      throw new Error('原生记录未包含图片数据')
    }
    const time=turnColumns.includes('duration_ms')?',sum(duration_ms) AS ms':''
    const turns=turnColumns.includes('thread_id')
      ? db.prepare('SELECT count(*) AS n'+time+' FROM thread_turns WHERE thread_id=?').get(id)
      : {}
    const used=storedTokenTotals.get(id)
    return {items,total,start,warnings,metrics:{activity:{turns:turns.n || undefined,turnMs:turns.ms ?? undefined},tokens:used==null?undefined:{total:used}}}
  })
}
function codexStoredItem(item) {
  const textOf = content => (Array.isArray(content) ? content : []).map(block =>
    ['image','localImage'].includes(block?.type) ? '图片附件' : block?.text).filter(t => typeof t === 'string').join('\n')
  let kind = 'tool', text, activityType, images
  switch (item.type) {
    case 'userMessage': {
      kind='user'
      const contentArr = Array.isArray(item.content) ? item.content : []
      images=contentArr.map(imageBlock).filter(Boolean)
      const isImgBlock = block => ['image','input_image','image_url','localImage','local_image'].includes(block?.type)
      const plainText = contentArr.filter(block => !isImgBlock(block)).map(block => block?.text).filter(t => typeof t === 'string' && t.trim()).join('\n')
      if (plainText) {
        text = plainText
      } else if (images.length > 0) {
        text = ''
      } else if (contentArr.some(isImgBlock)) {
        text = '图片附件'
      } else {
        text = ''
      }
      activityType=codexContextKind(text)
      break
    }
    case 'agentMessage': kind='assistant'; text=item.text; if (item.phase==='commentary') activityType='commentary'; break
    case 'reasoning': kind='summary'; text=item.summary.filter(t => typeof t==='string').join('\n'); break
    case 'plan': kind='summary'; text=item.text; break
    case 'commandExecution': text=[item.command,item.aggregatedOutput].filter(Boolean).join('\n'); break
    case 'fileChange': activityType='diff'; text=(item.changes || []).map(f=>[f.path,f.diff].filter(Boolean).join('\n')).join('\n'); break
    case 'mcpToolCall': text=[item.tool,textOf(item.result?.content),item.error?.message].filter(Boolean).join('\n'); break
    case 'dynamicToolCall': text=[item.tool,textOf(item.contentItems)].filter(Boolean).join('\n'); break
    case 'webSearch': text=item.query || '网页搜索'; break
    case 'imageView': case 'imageGeneration': kind='attachment'; text='图片附件'; break
    case 'collabAgentToolCall': text=item.tool; break
    case 'subAgentActivity': text=item.kind; break
    case 'contextCompaction': text='压缩上下文'; break
  }
  if ((typeof text!=='string' || !text.trim()) && !(kind==='user' && images?.length)) text = item.type
  const meta=item.type==='commandExecution'?{toolName:'Shell',command:typeof item.command==='string'?item.command.slice(0,12000):undefined,
    toolStatus:Number.isInteger(item.exitCode)?(item.exitCode===0?'completed':'failed'):item.status}:undefined
  const cap=messageTextLimit(kind,activityType)
  return {kind,...meta,text:text.slice(0,cap),truncated:text.length>cap,images,...(activityType ? {activityType} : {})}
}

async function sourceRevision(file, agent, after, noWait = false) {
  // SQLite may publish a new turn in the WAL before checkpointing the database.
  const files = file && fs.existsSync(file) ? [file] : agent==='Codex'
    ? entries(codex).map(e=>e.name).filter(n=>/^thread_history_\d+\.sqlite$/.test(n))
      .flatMap(n=>[path.join(codex,n),path.join(codex,n)+'-wal'])
    : []
  const revision = () => createHash('sha256').update(JSON.stringify([
    files.map(f=>{
      try {const s=fs.statSync(f,{bigint:true});return [s.ino,s.size,s.mtimeNs].map(String)}
      catch {return null}
    }),
    agent==='DeepSeek Harness' ? getPriceVersion(true) : null
  ])).digest('hex')
  const initial=revision()
  if (noWait || !files.length || after!==initial) return initial
  return await new Promise(resolve=>{
    const watchers=[]
    let done=false
    const finish=()=>{
      if (done) return
      done=true;clearTimeout(timer);for(const w of watchers) w.close()
      resolve(revision())
    }
    const timer=setTimeout(finish,2800)
    for (const f of files) {
      try {watchers.push(fs.watch(f,finish).on('error',finish))} catch {}
    }
    if(revision()!==initial) finish()
  })
}

function gitChanges(request) {
  const dir=request.path
  if (typeof dir!=='string' || !path.isAbsolute(dir)) {
    return {branch:'',bases:[],files:[],errorKind:'missing',checkedPath:String(dir||''),note:'会话未记录项目路径'}
  }
  if (!fs.existsSync(dir)) {
    return {branch:'',bases:[],files:[],errorKind:'missing',checkedPath:dir,note:'项目目录不存在或已移动'}
  }
  const env={...process.env,GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0',LC_ALL:'C'}
  function git(cwd,args,{optional=false,patch=false,noIndex=false,input}={}) {
    const r=spawnSync('git',['--literal-pathspecs','-c','core.fsmonitor=false','-c','color.ui=false','-C',cwd,...args],
      {env,input,encoding:'utf8',maxBuffer:patch?2*1024*1024:8*1024*1024,timeout:12000})
    if (patch && r.error?.code==='ENOBUFS') return {text:r.stdout || '',truncated:true}
    if (r.status!==0 && !(noIndex && r.status===1)) {
      if (optional) return ''
      throw new Error(r.error?.code==='ETIMEDOUT'?'读取 Git 变更超时':(r.stderr || r.error?.message || 'Git 无法读取此工作区').trim().slice(0,380))
    }
    return patch?{text:r.stdout,truncated:false}:r.stdout
  }
  const root=git(dir,['rev-parse','--show-toplevel'],{optional:true}).trimEnd()
  if (!root) {
    return {branch:'',bases:[],files:[],errorKind:'not_git',checkedPath:dir,note:'该目录可访问，但不属于 Git 仓库'}
  }
  const branch=git(root,['symbolic-ref','-q','--short','HEAD'],{optional:true}).trim()
  const head=git(root,['rev-parse','--verify','HEAD'],{optional:true}).trim()
  const upstream=git(root,['rev-parse','--symbolic-full-name','@{upstream}'],{optional:true}).trim()
  const remoteHead=git(root,['symbolic-ref','refs/remotes/origin/HEAD'],{optional:true}).trim()

  const pickBase=()=>{
    // Cap refs to 40 most recently committed branches so huge repos (900+ branches) never stall menus or SSH.
    const recent=git(root,['for-each-ref','--sort=-committerdate','--count=40','--format=%(refname)','refs/heads','refs/remotes'],{optional:true}).trim().split('\n').filter(Boolean)
    const priority=[request.base,remoteHead,upstream,'refs/remotes/origin/main','refs/remotes/origin/master','refs/remotes/origin/hi-main','refs/heads/main','refs/heads/master'].filter(Boolean)
    const existingPriority=priority.filter(ref=>git(root,['rev-parse','--verify','-q',ref],{optional:true}).trim())
    const seen=new Set(), others=[]
    for (const r of [...existingPriority,...recent]) {
      if (!r || r==='refs/heads/'+branch || r.endsWith('/HEAD') || seen.has(r)) continue
      seen.add(r); others.push(r)
    }
    const base=[request.base,remoteHead,'refs/remotes/origin/main','refs/remotes/origin/master','refs/remotes/origin/hi-main','refs/heads/main','refs/heads/master',upstream,...others].find(r=>others.includes(r))
    return {others,base}
  }

  const flags=['diff','--no-ext-diff','--no-textconv','--find-renames','--no-color']
  // Fast single-file patch path: skip full-repo numstat, for-each-ref and untracked file scanning.
  if (request.file!=null) {
    const filePath=String(request.file)
    // Reject path traversal outside the repository root.
    const resolvedFile=path.resolve(root,filePath)
    if (!filePath || path.isAbsolute(filePath) || (resolvedFile!==root && !resolvedFile.startsWith(root+path.sep))) {
      throw new Error('无效的文件路径')
    }
    if (filePath.endsWith('/')) return {patch:'未跟踪的目录或嵌套仓库，请在对应的仓库查看变更。',truncated:false}
    const context=Number(request.context ?? 3)
    if (![3,20,10000].includes(context)) throw new Error('无效的上下文行数')
    const unified='--unified='+context
    const runPatch=(scopeFlags)=>{
      let result=git(root,[...flags,...scopeFlags,unified,'--',filePath],{patch:true})
      // Renamed files need both old and new paths so `--find-renames` emits a rename diff instead of a full add.
      if (!result.text || result.text.includes('\nnew file mode ')) {
        const ns=git(root,[...flags,...scopeFlags,'--name-status','-z','--'],{optional:true}).split('\0')
        for (let i=0;i<ns.length;i++) {
          const st=ns[i]
          if (/^[RC]\d*/.test(st)) {
            const oldName=ns[++i], newName=ns[++i]
            if (newName===filePath && oldName) {
              result=git(root,[...flags,...scopeFlags,unified,'--',oldName,filePath],{patch:true})
              break
            }
          } else if (st) { i++ }
        }
      }
      const lines=result.text.split('\n')
      return {patch:lines.slice(0,2000).join('\n').slice(0,180000),truncated:result.truncated || lines.length>2000 || result.text.length>180000}
    }
    if (request.scope==='working') {
      const tracked=git(root,['ls-files','--error-unmatch','--',filePath],{optional:true}).trim()
      if (!tracked) {
        if (!fs.existsSync(resolvedFile)) throw new Error('此文件的变更已更新，请刷新列表')
        const result=git(root,['diff','--no-index','--no-ext-diff','--no-textconv',unified,'--','/dev/null',filePath],{noIndex:true,patch:true})
        const lines=result.text.split('\n')
        return {patch:lines.slice(0,2000).join('\n').slice(0,180000),truncated:result.truncated || lines.length>2000 || result.text.length>180000}
      }
      return runPatch([head || git(root,['hash-object','-t','tree','--stdin'],{input:''}).trim()])
    }
    if (request.scope==='staged') return runPatch(['--cached'])
    if (request.scope==='branch') {
      const {base}=pickBase()
      if (!head || !base) throw new Error('该仓库缺少可比较的分支')
      if (request.base && request.base!==base) throw new Error('基准分支已不存在')
      const mb=git(root,['merge-base',head,base]).trim()
      return runPatch([mb,head])
    }
    throw new Error('未知比较范围')
  }

  const {others,base}=pickBase()
  const response={branch:branch || head.slice(0,9) || '尚无提交',bases:others,base,checkedPath:dir,files:[]}
  switch (request.scope) {
    case 'working': flags.push(head || git(root,['hash-object','-t','tree','--stdin'],{input:''}).trim()); break
    case 'staged': flags.push('--cached'); break
    case 'branch':
      if (!head || !base) return {...response,note:'该仓库缺少可比较的分支'}
      if (request.base && request.base!==base) throw new Error('基准分支已不存在')
      flags.push(git(root,['merge-base',head,base]).trim(),head)
      break
    default: throw new Error('未知比较范围')
  }
  const stats=git(root,[...flags,'--numstat','-z','--']).split('\0')
  for (let i=0;i<stats.length;i++) {
    const m=stats[i].match(/^(\d+|-)\t(\d+|-)\t([\s\S]*)$/)
    if (!m) continue
    let name=m[3], previous
    if (!name) { previous=stats[++i];name=stats[++i] }
    response.files.push({path:name,previous,added:m[1]==='-'?null:Number(m[1]),removed:m[2]==='-'?null:Number(m[2]),binary:m[1]==='-'})
    if (response.files.length>=400) { response.note='变更文件过多，已显示前 400 个'; break }
  }
  if (request.scope==='working' && response.files.length<400) {
    // --directory collapses untracked build/worktree directories into 1 entry instead of thousands of files.
    const newFiles=git(root,['ls-files','--others','--exclude-standard','--directory','-z']).split('\0').filter(Boolean)
    let counted=0
    const cacheNoise = new Set(['.ruff_cache/','__pycache__/','.pytest_cache/','.mypy_cache/','.DS_Store'])
    for (const name of newFiles) {
      if (cacheNoise.has(name)) continue
      if (response.files.length>=400) { response.note='变更文件过多，已显示前 400 个'; break }
      const entry={path:name,untracked:true}
      if (!name.endsWith('/') && counted<80) {
        counted++
        try {
          const full=path.join(root,name), size=fs.statSync(full).size
          if (size<=512*1024) {
            const data=fs.readFileSync(full)
            if (data.includes(0)) entry.binary=true
            else { entry.added=data.length ? data.toString('utf8').split('\n').length-(data.at(-1)===10?1:0) : 0; entry.removed=0 }
          }
        } catch {}
      }
      response.files.push(entry)
    }
  }
  return response
}

function resolveRemotePath(request) {
  let raw=String(request.path || '').trim()
  if (!raw) throw new Error('文件路径为空')
  if (raw.includes('%')) {
    try {
      const dec=decodeURIComponent(raw)
      if (dec) raw=dec
    } catch {}
  }
  if (raw==='~') raw=os.homedir()
  else if (raw.startsWith('~/')) raw=path.join(os.homedir(),raw.slice(2))
  let target=path.isAbsolute(raw) ? raw : (request.root ? path.resolve(request.root,raw) : path.resolve(raw))
  if (!fs.existsSync(target) && request.root && !path.isAbsolute(raw)) {
    const base=path.basename(raw)
    // Fast git index lookup finds files at any depth (e.g. python/sglang/srt/models/dots.py) in ~20 ms.
    const r=spawnSync('git',['-C',request.root,'ls-files'],{encoding:'utf8',maxBuffer:8*1024*1024,timeout:4000})
    if (r.status===0 && r.stdout) {
      const files=r.stdout.split('\n')
      const hit=files.find(f=>f===raw || f.endsWith('/'+raw)) || files.find(f=>path.basename(f)===base)
      if (hit) {
        const candidate=path.join(request.root,hit)
        if (fs.existsSync(candidate)) target=candidate
      }
    }
    if (!fs.existsSync(target)) {
      // Also check sibling workspace folders when a session moved repos (e.g. harnessdesk -> OneCode).
      const parentDir=path.dirname(request.root)
      if (parentDir && parentDir!==request.root && fs.existsSync(parentDir)) {
        try {
          for (const sib of fs.readdirSync(parentDir,{withFileTypes:true})) {
            if (!sib.isDirectory() || sib.name.startsWith('.')) continue
            const candidate=path.join(parentDir,sib.name,raw)
            if (fs.existsSync(candidate)) { target=candidate; break }
          }
        } catch {}
      }
    }
    if (!fs.existsSync(target)) {
      const stack=[[request.root,0]]
      while (stack.length) {
        const [dir,depth]=stack.pop()
        if (depth>5) continue
        let entries=[]; try { entries=fs.readdirSync(dir,{withFileTypes:true}) } catch { continue }
        for (const e of entries) {
          if (e.name.startsWith('.') || e.name==='node_modules' || e.name==='.build') continue
          const full=path.join(dir,e.name)
          if (e.isFile() && (full.endsWith('/'+raw) || e.name===base)) { target=full; stack.length=0; break }
          if (e.isDirectory() && depth<5) stack.push([full,depth+1])
        }
      }
    }
  }
  if (!fs.existsSync(target)) throw new Error('文件不存在或已移动：'+raw)
  return target
}

function readFilePreview(request) {
  const target=resolveRemotePath(request)
  const st=fs.statSync(target)
  if (st.isDirectory()) {
    const rawEntries=fs.readdirSync(target,{withFileTypes:true})
      .filter(e=>e.name!=='.DS_Store')
      .sort((a,b)=>{
        const ah=a.name.startsWith('.')?1:0, bh=b.name.startsWith('.')?1:0
        if (ah!==bh) return ah-bh
        const ad=a.isDirectory()?0:1, bd=b.isDirectory()?0:1
        if (ad!==bd) return ad-bd
        return a.name.localeCompare(b.name)
      })
      .slice(0,300)
    const entries=rawEntries.map(e=>e.name+(e.isDirectory()?'/':''))
    const items=rawEntries.map(e=>{
      let size=null, mtime=null
      try {
        const s=fs.statSync(path.join(target,e.name))
        size=e.isDirectory()?null:s.size
        mtime=Math.round(s.mtimeMs)
      } catch {}
      return {name:e.name, isDir:e.isDirectory(), size, mtime}
    })
    return {kind:'dir',path:target,entries,items}
  }
  const ext=path.extname(target).toLowerCase()
  const imageTypes={'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.gif':'image/gif','.bmp':'image/bmp','.svg':'image/svg+xml'}
  if (imageTypes[ext]) {
    if (st.size>15*1024*1024) throw new Error('图片超过 15 MB，请直接点击下载')
    return {kind:'image',path:target,mediaType:imageTypes[ext],size:st.size,data:fs.readFileSync(target).toString('base64')}
  }
  if (ext==='.pdf') {
    if (st.size>25*1024*1024) return {kind:'binary',path:target,size:st.size}
    return {kind:'pdf',path:target,mediaType:'application/pdf',size:st.size,data:fs.readFileSync(target).toString('base64')}
  }
  const limit=512*1024
  const fd=fs.openSync(target,'r')
  try {
    const len=Math.min(st.size,limit), buf=Buffer.alloc(len)
    if (len>0) fs.readSync(fd,buf,0,len,0)
    if (buf.subarray(0,4096).includes(0)) return {kind:'binary',path:target,size:st.size}
    const text=buf.toString('utf8')
    return {kind:'text',path:target,text,truncated:st.size>limit,size:st.size}
  } finally { fs.closeSync(fd) }
}

function expandHomeDir(raw) {
  const s = String(raw || '').trim()
  if (s === '~') return os.homedir()
  if (s.startsWith('~/')) return path.join(os.homedir(), s.slice(2))
  return s
}

function isPathInsideScope(realTarget, realScopeDir) {
  const rel = path.relative(realScopeDir, realTarget)
  if (rel === '') return true
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return false
  const scopePrefix = realScopeDir.endsWith(path.sep) ? realScopeDir : realScopeDir + path.sep
  return realTarget.startsWith(scopePrefix)
}

function readFileBytes(request) {
  const scopeRaw = request.scopeRoot ? expandHomeDir(request.scopeRoot) : ''
  let realScope = null
  if (scopeRaw) {
    if (!fs.existsSync(scopeRaw)) throw new Error('作用域目录不存在：' + request.scopeRoot)
    realScope = fs.realpathSync(scopeRaw)
    if (!fs.statSync(realScope).isDirectory()) throw new Error('作用域路径不是目录：' + request.scopeRoot)
  }
  const target = resolveRemotePath(realScope && !request.root ? { ...request, root: realScope } : request)
  const realTarget = fs.realpathSync(target)
  if (realScope && !isPathInsideScope(realTarget, realScope)) {
    throw new Error('拒绝访问作用域之外的文件：' + String(request.path || ''))
  }
  const st = fs.statSync(realTarget)
  if (!st.isFile()) throw new Error('无法下载目录，请选择具体文件')
  const hardMax = 25 * 1024 * 1024
  const reqMax = Number(request.maxBytes)
  const maxBytes = Number.isFinite(reqMax) && reqMax > 0
    ? Math.min(Math.floor(reqMax), hardMax)
    : 8 * 1024 * 1024
  if (st.size > maxBytes) {
    throw new Error('文件超过 ' + Math.round(maxBytes / (1024 * 1024)) + ' MB，请在 Mac 桌面端直接流式下载')
  }
  let realRoot = null
  if (request.root) {
    try {
      const expandedRoot = expandHomeDir(request.root)
      if (expandedRoot && fs.existsSync(expandedRoot)) {
        const rr = fs.realpathSync(expandedRoot)
        if (fs.statSync(rr).isDirectory()) realRoot = rr
      }
    } catch {}
  }
  const result = {
    path: realTarget,
    name: path.basename(target),
    size: st.size,
    data: fs.readFileSync(realTarget).toString('base64')
  }
  if (realRoot) result.realRoot = realRoot
  return result
}

async function searchAllSessions(query) {
  const needle = String(query || '').trim().toLowerCase()
  if (!needle) return {hits:[], scanned:0}
  await scanAgents(Object.keys(scanners), false)
  const sessions = [...catalog].sort((a,b) => (b.updated || 0) - (a.updated || 0)).slice(0, 120)
  const hits = []
  let scanned = 0
  const deadline = Date.now() + 5500
  for (const s of sessions) {
    if (hits.length >= 40 || Date.now() > deadline) break
    scanned++
    const file = locations.get(s.agent + '/' + s.id)
    if (!file || !fs.existsSync(file)) {
      if (s.agent === 'Codex') {
        const res = codexStoredSearch(s.id, needle)
        if (res?.hits?.length) {
          const first = res.hits[res.hits.length - 1]
          hits.push({agent:s.agent, id:s.id, title:s.title, project:s.project || '', updated:s.updated || 0,
            snippet:first.snippet, count:res.hits.length})
        }
      }
      continue
    }
    try {
      // Fast raw text prefilter on uncompressed files so non-matching JSONLs skip JSON parsing completely.
      if (!file.endsWith('.zstd')) {
        const st = fs.statSync(file)
        if (st.size <= 16 * 1024 * 1024) {
          const raw = fs.readFileSync(file, 'utf8')
          if (!raw.toLowerCase().includes(needle)) continue
        }
      }
      let matchCount = 0, bestSnippet = ''
      for await (const r of records(file, file.endsWith('.zstd'))) {
        if (Date.now() > deadline) break
        for (const item of publicItems(s.agent, r)) {
          if ((item.kind !== 'user' && item.kind !== 'assistant') || item.activityType) continue
          const low = item.text.toLowerCase()
          const at = low.indexOf(needle)
          if (at >= 0) {
            matchCount++
            bestSnippet = item.text.slice(Math.max(0, at - 28), at + needle.length + 52).replace(/\s+/g, ' ').trim()
          }
        }
      }
      if (matchCount > 0) {
        hits.push({agent:s.agent, id:s.id, title:s.title, project:s.project || '', updated:s.updated || 0,
          snippet:bestSnippet, count:matchCount})
      }
    } catch {}
  }
  return {hits, scanned, truncated: hits.length >= 40 || Date.now() > deadline}
}

// In --daemon mode, cache per-agent location maps briefly so rapid list/history/image/search calls skip rescanning disk.
const daemonIndexCache = new Map()
const INDEX_TTL_MS = 15_000
const LIST_INDEX_TTL_MS = 1_500
// Bounded LRU cache for non-checkpointable transcripts (.zstd DSH & Antigravity with live media) to avoid repeated full decompression/parsing.
const parsedHistoryLru = new Map()
const HISTORY_MEM_CACHE_MAX = 8

async function scanAgents(agentList, forceRefresh = false, ttlMs = INDEX_TTL_MS) {
  warnings.length = 0; catalog.length = 0; locations.clear(); storedTokenTotals.clear()
  const now = Date.now()
  for (const agent of agentList) {
    const scan = scanners[agent]
    if (!scan) continue
    const hit = !forceRefresh && daemonIndexCache.get(agent)
    if (hit && now - hit.at < ttlMs) {
      for (const s of hit.catalog) catalog.push(s)
      for (const [k, v] of hit.locations) locations.set(k, v)
      for (const [k, v] of hit.storedTokenTotals) storedTokenTotals.set(k, v)
      for (const w of hit.warnings) warnings.push(w)
      continue
    }
    const prevCat = catalog.length, prevWarn = warnings.length
    const beforeLoc = new Set(locations.keys()), beforeTok = new Set(storedTokenTotals.keys())
    try {
      await scan()
    } catch (e) {
      if (agentList.length === 1 && !forceRefresh) throw e
      warnings.push(agent + ' · ' + e.message)
    }
    const agentCat = catalog.slice(prevCat)
    const agentWarn = warnings.slice(prevWarn)
    const agentLoc = new Map()
    for (const [k, v] of locations) if (!beforeLoc.has(k)) agentLoc.set(k, v)
    const agentTok = new Map()
    for (const [k, v] of storedTokenTotals) if (!beforeTok.has(k)) agentTok.set(k, v)
    daemonIndexCache.set(agent, {at: Date.now(), catalog: agentCat, locations: agentLoc, warnings: agentWarn, storedTokenTotals: agentTok})
  }
}

async function handle(request) {
  if (request.op==='changes') return gitChanges(request)
  if (request.op==='readFile') return readFilePreview(request)
  if (request.op==='fileBytes') return readFileBytes(request)
  if (request.op==='searchAll') return await searchAllSessions(request.query)
  if (request.op==='quota') return quotaSnapshot(request.agent)
  if (request.op==='priceExport') return exportSanitizedPrices()
  if (request.op==='priceSyncFallback') return syncFallbackPrices(request)
  if (request.op==='priceRead' || request.op==='priceSave') {
    ensureFreshPrices(true)
    const file=priceFile(request.provider,request.model)
    if (request.op==='priceSave') {
      const p=request.price
      if (!/^[A-Z]{3}$/.test(p?.currency) ||
          !['input','output','cacheRead','cacheWrite'].every(k=>Number.isFinite(p[k]) && p[k]>=0)) throw new Error('单价须为非负数，币种使用三位代码')
      const optionalRates=['cacheWrite5m','cacheWrite1h']
      if (!optionalRates.every(k=>p[k]==null || Number.isFinite(p[k]) && p[k]>=0)) throw new Error('缓存时长单价无效')
      if (p.tiers!=null && (!Array.isArray(p.tiers) || p.tiers.some(t=>
        !Number.isSafeInteger(t?.abovePromptTokens) || t.abovePromptTokens<0 ||
        !['input','output','cacheRead','cacheWrite',...optionalRates].every(k=>t[k]==null || Number.isFinite(t[k]) && t[k]>=0)))) throw new Error('上下文阶梯价格无效')
      const next={...fallbackPrice(request.provider,request.model),...nativePrice(request.provider,request.model),...readJSON(file),...p,provider:request.provider,model:request.model}
      for (const k of optionalRates) if (p[k]===null) delete next[k]
      fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700})
      const tmp=file+'.'+randomUUID()
      try { fs.writeFileSync(tmp,JSON.stringify(next),{mode:0o600,flag:'wx'}); fs.renameSync(tmp,file) }
      finally { fs.rmSync(tmp,{force:true}) }
      invalidatePriceCache()
    }
    return {price:resolvePrice(request.provider,request.model)}
  }
  if (request.op==='folders') {
    let dir = request.path || home
    if (dir==='~' || dir.startsWith('~/')) dir = path.join(home,dir.slice(1))
    if (!path.isAbsolute(dir)) throw new Error('请输入绝对目录')
    dir = fs.realpathSync(dir)
    const folders = entries(dir).filter(e => e.isDirectory() && !e.name.startsWith('.'))
      .map(e => e.name).sort((a,b) => a.localeCompare(b))
    return {path:dir,parent:path.dirname(dir),folders}
  }
  const viewing = ['image','history','search'].includes(request.op)
  if (request.op==='search' && (typeof request.query!=='string' || !request.query.trim() || request.query.length>200)) throw new Error('请输入 200 字以内的搜索词')
  if (request.op==='image' && (!Number.isSafeInteger(request.index) || request.index<0 || !Number.isSafeInteger(request.part) || request.part<0)) throw new Error('附件序号无效')
  if (!viewing && request.op!=='list') throw new Error('Unknown operation')
  if (viewing && !Object.hasOwn(scanners,request.agent)) throw new Error('Unknown agent')
  await scanAgents(
    viewing ? [request.agent] : Object.keys(scanners),
    request.op === 'list' && request.force === true,
    request.op === 'list' ? LIST_INDEX_TTL_MS : INDEX_TTL_MS
  )
  if (!viewing) return {sessions:catalog.sort((a,b)=>b.updated-a.updated),warnings:[...warnings]}
  let file = locations.get(request.agent+'/'+request.id)
  if (!locations.has(request.agent+'/'+request.id)) {
    await scanAgents([request.agent], true)
    file = locations.get(request.agent+'/'+request.id)
  }
  if (!locations.has(request.agent+'/'+request.id)) {
    if (request.agent === 'Antigravity' && (request.op === 'history' || request.op === 'image')) {
      const liveHist = await antigravityLiveHistory(request.id, Number.isInteger(request.limit) ? Math.max(1, Math.min(request.limit, 300)) : 300, Number.isSafeInteger(request.before) && request.before >= 0 ? request.before : Infinity, request)
      if (liveHist) {
        if (request.op === 'history' && request.after && liveHist.revision === request.after) return { unchanged: true, revision: liveHist.revision }
        return liveHist
      }
    }
    throw new Error('会话不在这台主机的索引中')
  }
  const daemonMode = process.argv.includes('--daemon') || process.env.ONECODE_DAEMON === '1'
  const revision=request.op==='history'?await sourceRevision(file,request.agent,request.after,daemonMode):undefined
  // Keep the newest page; only public display fields leave the host.
  const limit = Number.isInteger(request.limit) ? Math.max(1, Math.min(request.limit, 300)) : 300
  const items = []
  const before = Number.isSafeInteger(request.before) && request.before >= 0 ? request.before : Infinity
  if (!file || !fs.existsSync(file)) {
    if (request.agent === 'Antigravity' && (request.op === 'history' || request.op === 'image')) {
      const liveHist = await antigravityLiveHistory(request.id, limit, before, request)
      if (liveHist) {
        if (request.op === 'history' && request.after && liveHist.revision === request.after) return { unchanged: true, revision: liveHist.revision }
        return liveHist
      }
    }
    if (request.agent === 'Codex') {
      if (request.op==='search') {
        const found = codexStoredSearch(request.id, request.query.trim().toLowerCase())
        if (found) return found
        throw new Error('Codex 有此会话的索引，但当前主机没有保存可读取的正文。')
      }
      const stored = codexStoredHistory(request.id,request.op==='image'?1:limit,request.op==='image'?request.index+1:before,request)
      if (stored) return request.op==='history'?{...stored,revision}:stored
      throw new Error('Codex 有此会话的索引，但当前主机没有保存可读取的正文。')
    }
    throw new Error('原生索引中有此会话，当前找不到可读取的正文文件')
  }
  let total=0, usage, timing, route, lastStep, quota, goal, dshWindow, ownedFrom=0, latestTodos=[], todosTurn=0, latestTurn=0, pendingQuestions=[]
  let replyModel
  const hits=[], needle=request.op==='search'?request.query.trim().toLowerCase():''
  let activeTurn, turnStart, lastPrompt, emptyAttempt=false
  const durations=new Map()
  const costs=new Map(), turns=new Set(), calls=new Map(), claudeUsage=new Map()
  let tokens, maxSeq=-1
  const activity={}
  const addTime=(k,n)=>{ if (Number.isFinite(n) && n>=0) activity[k]=(activity[k] ?? 0)+n }
  // Codex rollouts carry no first-token time. A model response spans from the
  // input that triggered it (user message, tool output) to its last output item;
  // its output tokens arrive in the following per-response usage record. The
  // resulting speed includes time-to-first-token, so it is labelled an estimate.
  const cx={boundary:undefined,start:undefined,end:undefined,calls:new Map()}
  const snapshot=()=>({replyModel,total,usage,timing,route,lastStep,quota,goal,dshWindow,ownedFrom,latestTodos,todosTurn,latestTurn,pendingQuestions,activeTurn,turnStart,lastPrompt,emptyAttempt,
    tokens,maxSeq,activity,items,durations:[...durations],costs:[...costs],turns:[...turns],calls:[...calls],claudeUsage:[...claudeUsage],
    cx:{boundary:cx.boundary,start:cx.start,end:cx.end,calls:[...cx.calls]}})
  const restore=st=>{
    ({replyModel,total,usage,timing,route,lastStep,quota,goal,dshWindow,ownedFrom,latestTodos,todosTurn,latestTurn,activeTurn,turnStart,lastPrompt,emptyAttempt,tokens,maxSeq}=st)
    pendingQuestions = Array.isArray(st.pendingQuestions) ? st.pendingQuestions : []
    Object.assign(activity,st.activity); items.splice(0,items.length,...st.items)
    for (const [k,v] of st.durations) durations.set(k,v)
    for (const [k,v] of st.costs) costs.set(k,v)
    for (const v of st.turns) turns.add(v)
    for (const [k,v] of st.calls) calls.set(k,v)
    for (const [k,v] of st.claudeUsage) claudeUsage.set(k,v)
    Object.assign(cx,{boundary:st.cx.boundary,start:st.cx.start,end:st.cx.end}); for (const [k,v] of st.cx.calls) cx.calls.set(k,v)
  }
  const agyLiveRes = (request.agent === 'Antigravity' && (request.op === 'history' || request.op === 'image'))
    ? await antigravityGetTrajectory(request.id)
    : null
  const agyLiveMediaSteps = agyLiveRes ? antigravityExtractLiveMediaMap(agyLiveRes) : new Map()
  const agyLivePendingSteps = [...agyLiveMediaSteps.keys()].sort((a, b) => a - b)
  const agyMatchedSteps = new Set()
  let agyPendingCursor = 0
  const readPriceVersion = request.agent === 'DeepSeek Harness' ? ensureFreshPrices(true) : null
  const useMemHistoryLru = request.op === 'history' && !process.env.ONECODE_NO_HISTORY_CACHE && (file.endsWith('.zstd') || (request.agent === 'Antigravity' && agyLiveMediaSteps.size > 0))
  let memHistoryKey = null
  let memHistorySig = null
  if (useMemHistoryLru) {
    let fileSig = ''
    try { const st = fs.statSync(file, { bigint: true }); fileSig = `${st.ino}:${st.size}:${st.mtimeNs}` } catch {}
    let projSig = ''
    if (request.agent === 'DeepSeek Harness') {
      try {
        const ps = fs.statSync(path.join(dsh, 'storages', 'session_projcache', 'sessions', request.id + '.json'), { bigint: true })
        projSig = `${ps.ino}:${ps.size}:${ps.mtimeNs}`
      } catch {}
    }
    const agySig = agyLiveMediaSteps.size > 0
      ? agyLivePendingSteps.map(s => `${s}:${agyLiveMediaSteps.get(s).mediaRefs.length}`).join(',')
      : ''
    memHistoryKey = `${request.agent}\u001f${request.id}\u001f${limit}\u001f${before}`
    memHistorySig = `${fileSig}|${projSig}|${readPriceVersion || ''}|${agySig}`
    const memHit = parsedHistoryLru.get(memHistoryKey)
    if (memHit && memHit.sig === memHistorySig) {
      parsedHistoryLru.delete(memHistoryKey)
      parsedHistoryLru.set(memHistoryKey, memHit)
      return memHit.result
    }
  }
  // Only the default newest page of an uncompressed file is checkpointed.
  // Skip checkpointing when live Antigravity media is merged so event indices stay 100% consistent with `op === 'image'`.
  const resumable=request.op==='history' && before===Infinity && !file.endsWith('.zstd') && !process.env.ONECODE_NO_HISTORY_CACHE && agyLiveMediaSteps.size===0
  // A checkpoint always holds the newest 300 events, so phones asking for fewer share it.
  const keep=resumable?300:limit
  const pos={offset:0}
  let from=0
  if (resumable) {
    const saved=loadHistoryCheckpoint(request.agent,file,readPriceVersion)
    if (saved) { restore(saved.state); from=saved.offset; pos.offset=from }
  }
  const codexOutputs=new Set(['reasoning','function_call','custom_tool_call','local_shell_call','web_search_call'])
  function codexTiming(r) {
    const t=safeTime(r.timestamp), p=r.payload || {}
    if (!t) return
    const usage=r.type==='token_usage_record' ? p.usage : r.type==='event_msg' && p.type==='token_count' ? p.info?.last_token_usage : undefined
    if (usage) {
      const ms=cx.end-cx.start, out=usage.output_tokens
      if (cx.start!=null && ms>0 && ms<=15*60000 && validCount(out) && out>0) {
        addTime('llmMs',ms); addTime('steps',1); addTime('decodeMs',ms); addTime('decodeTokens',out)
        activity.decodeBasis='response'
      }
      cx.start=cx.end=undefined
      cx.boundary=Math.max(cx.boundary ?? t,t)
      return
    }
    if (r.type==='event_msg' && ['task_started','turn_aborted'].includes(p.type)) { cx.boundary=t; cx.start=cx.end=undefined; return }
    if (r.type==='compacted') { cx.boundary=t; return }
    if (r.type!=='response_item') return
    if (['function_call','custom_tool_call','local_shell_call'].includes(p.type) && p.call_id) cx.calls.set(p.call_id,t)
    if (['function_call_output','custom_tool_call_output'].includes(p.type)) {
      if (cx.calls.has(p.call_id)) { addTime('toolMs',t-cx.calls.get(p.call_id)); cx.calls.delete(p.call_id) }
      cx.boundary=t; return
    }
    if (p.type==='message' && p.role==='user') { cx.boundary=t; return }
    if (codexOutputs.has(p.type) || (p.type==='message' && p.role==='assistant')) {
      if (cx.start==null) cx.start=cx.boundary ?? t
      cx.end=t
    }
  }
  function acceptItem(item) {
    const agyStepIdx = item._agyStepIdx
    if (agyStepIdx !== undefined) delete item._agyStepIdx
    if (Array.isArray(item.todos)) { latestTodos=item.todos; todosTurn=latestTurn; delete item.todos }
    if (item.questionBatch) {
      if (request.agent==='Codex' || request.agent==='DeepSeek Harness') {
        const batch = { ...item.questionBatch, matchId: item.callID || item.questionBatch.callId }
        pendingQuestions = [...pendingQuestions.filter(q => q.callId !== batch.callId && q.matchId !== batch.matchId), batch]
      }
      delete item.questionBatch
    }
    if (request.agent==='DeepSeek Harness' && item.kind==='tool' && item.activityType==='result' && item.callID && pendingQuestions.length) {
      const resTxt = String(item.text || '')
      if (!resTxt.includes('TOOL_OUTCOME_UNKNOWN') && !resTxt.includes('"pending"')) {
        pendingQuestions = pendingQuestions.filter(q => q.callId !== item.callID && q.matchId !== item.callID)
      }
    }
    if (item.kind==='user' && !item.activityType && request.agent!=='DeepSeek Harness') {
      latestTurn++
      if (latestTodos.length && latestTodos.every(t => t.status==='completed') && latestTurn>todosTurn) latestTodos=[]
      if (request.agent==='Codex' && pendingQuestions.length) {
        const m = item.text.trim().match(/^<send_user_message_question_reply>([\s\S]+?)<\/send_user_message_question_reply>$/)
        if (m) {
          try {
            const replies = JSON.parse(m[1])
            const answeredIds = new Set()
            for (const rep of Array.isArray(replies) ? replies : []) {
              if (typeof rep?.questionItemId === 'string') {
                try {
                  const parsed = JSON.parse(rep.questionItemId)
                  if (Array.isArray(parsed) && typeof parsed[1] === 'string') answeredIds.add(parsed[1])
                } catch {}
              }
            }
            pendingQuestions = answeredIds.size
              ? pendingQuestions.filter(q => !answeredIds.has(q.callId))
              : []
          } catch { pendingQuestions = [] }
        } else if (!item.text.trim().startsWith('<')) {
          // A subsequent direct human message supersedes any earlier unanswered async prompt
          pendingQuestions = []
        }
      }
    }
    if (item.kind==='assistant' && replyModel) item.model=String(replyModel).slice(0,80)
    const index=total++
    if (request.op==='search') {
      // Whole-conversation search over what the transcript shows as messages.
      if ((item.kind==='user' || item.kind==='assistant') && !item.activityType && hits.length<500) {
        const at=item.text.toLowerCase().indexOf(needle)
        if (at>=0) hits.push({index,kind:item.kind,snippet:item.text.slice(Math.max(0,at-30),at+needle.length+50).replace(/\s+/g,' ')})
      }
      return null
    }
    if (request.op==='image') {
      if (index===request.index) {
        if (agyStepIdx != null && agyLiveMediaSteps.has(agyStepIdx)) {
          const decoded = agyDecodeMediaPart(agyLiveMediaSteps.get(agyStepIdx).ui, request.part)
          if (decoded) return { imageResult: decoded }
        }
        if (agyStepIdx == null && item.images?.length) {
          const result=imagePage(item,index,request)
          if (result.data) return { imageResult: result }
        }
        if (request.agent==='Antigravity' && agyLiveRes) {
          const fallback = antigravityLiveImageFromTraj(agyLiveRes, request.index, request.part)
          if (fallback) return { imageResult: fallback }
        }
        throw new Error(agyStepIdx != null ? '此图片字节未保存在原生记录中' : '此事件没有内嵌图片')
      }
      return null
    }
    if (index>=before) return null
    if (items.length===keep) items.shift()
    if (activeTurn!=null) item.turnId=String(activeTurn)
    const cap=messageTextLimit(item.kind,item.activityType)
    items.push({...imagePage(item,index,request),text:item.text.slice(0,cap),truncated:item.text.length>cap})
    return null
  }
  for await (const r of records(file,file.endsWith('.zstd'),request.agent==='Codex'?codexLight:null,from,pos)) {
    if (request.agent==='Antigravity' && agyLiveMediaSteps.size > 0 && Number.isInteger(r.step_index)) {
      while (agyPendingCursor < agyLivePendingSteps.length && agyLivePendingSteps[agyPendingCursor] < r.step_index) {
        const missedStep = agyLivePendingSteps[agyPendingCursor++]
        if (agyMatchedSteps.has(missedStep)) continue
        agyMatchedSteps.add(missedStep)
        const entry = agyLiveMediaSteps.get(missedStep)
        const hit = acceptItem({
          kind: 'user',
          text: entry.cleanTxt || (entry.mediaRefs?.length ? '' : '图片附件'),
          images: entry.mediaRefs,
          _agyStepIdx: missedStep,
          ...(entry.at ? { at: entry.at } : {})
        })
        if (hit?.imageResult) return hit.imageResult
      }
    }
    if (validCount(r.seq)) maxSeq=Math.max(maxSeq,r.seq)
    if (request.agent==='Codex') {
      const all=r.type==='event_msg' && r.payload?.type==='token_count' && r.payload.info?.total_token_usage
      if (all && validCount(all.total_tokens)) {
        const counts={output:all.output_tokens,cacheRead:all.cached_input_tokens}
        if ([all.input_tokens,all.cached_input_tokens].every(validCount) && all.input_tokens>=all.cached_input_tokens)
          counts.input=all.input_tokens-all.cached_input_tokens
        tokens={total:all.total_tokens,prompt:all.input_tokens,counts}
      }
      if (r.type==='turn_context' || (r.type==='event_msg' && r.payload?.type==='task_started')) {
        if (r.payload?.turn_id!=null) { activeTurn=r.payload.turn_id; turns.add(activeTurn) }
      } else if (r.type==='event_msg' && r.payload?.type==='task_complete') {
        const id=r.payload.turn_id, ms=r.payload.duration_ms
        if (id!=null && Number.isSafeInteger(ms) && ms>=0) durations.set(String(id),ms)
        if (activeTurn===id) activeTurn=undefined
      }
      codexTiming(r)
    } else if (request.agent==='DeepSeek Harness') {
      if (r.type==='step/end') { addTime('steps',1); if (r.data?.turn!=null) turns.add(r.data.turn) }
      if (r.type==='tool/call' && r.data?.callId && validCount(r.time)) calls.set(r.data.callId,r.time)
      if (r.type==='tool/result') {
        const callId=r.data?.message?.source?.callId
        if (calls.has(callId)) { addTime('toolMs',r.time-calls.get(callId)); calls.delete(callId) }
      }
      if (r.type==='turn/end') calls.clear()
      if (r.type==='turn/start') { activeTurn=r.data?.turn; turnStart=r.time; latestTodos=[]; todosTurn=validCount(r.seq)?r.seq:maxSeq }
      if (r.type==='todo/write') { latestTodos=normalizeTodos(r.data?.todos); todosTurn=validCount(r.seq)?r.seq:maxSeq }
      if (r.type==='turn/end' && activeTurn!=null && activeTurn===r.data?.turn) {
        if (Number.isSafeInteger(turnStart) && Number.isSafeInteger(r.time) && r.time>=turnStart) {
          durations.set(String(activeTurn),r.time-turnStart)
        }
        activeTurn=undefined
      }
      if (r.type==='turn/end') {
        pendingQuestions = pendingQuestions.filter(q => q.state === 'continued')
      }
    } else if (request.agent==='Claude Code') {
      const content=r.message?.content
      if (r.type==='user' && !r.isMeta && (typeof content==='string' || Array.isArray(content) && content.some(b=>b?.type==='text' || b?.type==='image'))) { activeTurn=r.uuid; if (r.uuid) turns.add(r.uuid) }
      if (r.type==='system' && r.subtype==='turn_duration' && activeTurn!=null) {
        if (Number.isSafeInteger(r.durationMs) && r.durationMs>=0) durations.set(String(activeTurn),r.durationMs)
        activeTurn=undefined
      }
    }
    if (request.agent==='Antigravity' && r.type==='USER_INPUT') addTime('turns',1)
    const sample = reportedUsage(request.agent,r)
    if (request.agent==='Claude Code' && sample && (r.message?.id || r.uuid)) {
      claudeUsage.set(r.message?.id || r.uuid,r.message.usage)
    }
    if (request.agent==='Antigravity' && sample && r.type==='PLANNER_RESPONSE') {
      const k = r.step_index != null ? 'agy:' + r.step_index : 'agy:' + claudeUsage.size
      claudeUsage.set(k, { input_tokens: sample.fresh ?? 0, cache_read_input_tokens: sample.cached ?? 0, output_tokens: sample.output ?? 0 })
    }
    if (r.type==='request/context') dshWindow=Number.isSafeInteger(r.data?.contextWindow) && r.data.contextWindow>0?r.data.contextWindow:undefined
    if (r.type==='step/start') timing={turn:r.data?.turn,step:r.data?.step,start:r.time}
    if (r.type==='session') ownedFrom=r.inheritedEventCount ?? 0
    if (r.type==='request/header') route=r.data?.header?.config ?? r.data?.config
    // The model behind each reply: DSH request headers, Codex turn contexts, Claude assistant records, Antigravity planner responses.
    if (route?.model) replyModel=route.model
    if (r.type==='turn_context' && typeof r.payload?.model==='string') replyModel=r.payload.model
    if (r.type==='assistant' && typeof r.message?.model==='string' && !r.message.model.startsWith('<')) replyModel=r.message.model
    if (request.agent==='Antigravity' && r.type==='PLANNER_RESPONSE' && typeof r.model==='string' && r.model) replyModel=r.model
    if (r.type==='llm/retry-started' && lastStep?.step===JSON.stringify([r.data?.turn,r.data?.step])) lastStep=null
    if (r.type==='assistant/attempt' && timing && timing.turn===r.data?.turn && timing.step===r.data?.step)
      timing.first ??= firstToken(r.data?.stream)
    if (sample && Object.values(sample).some(n => n !== undefined)) {
      usage = sample
    }
    if (r.type==='assistant/message' && timing && timing.turn===r.data?.turn && timing.step===r.data?.step) {
      const first=timing.first ?? firstToken(r.data?.stream)
      addTime('llmMs',r.time-timing.start)
      if (Number.isFinite(first) && first>=timing.start && r.time>=first) {
        addTime('ttftMs',first-timing.start); addTime('ttftSteps',1)
        if (sample) usage.ttftMs=first-timing.start
        if (sample?.output!=null && r.time>first) {
          addTime('decodeMs',r.time-first); addTime('decodeTokens',sample.output)
          usage.tokensPerSecond=sample.output*1000/(r.time-first)
        }
      }
      timing=undefined
    }
    if (request.agent==='DeepSeek Harness' && ['assistant/attempt','assistant/message'].includes(r.type) &&
        (r.seq==null || r.seq>=ownedFrom)) {
      const u=settlementUsage(r.data)
      if (u) {
        emptyAttempt=u.inputTokens===0 && u.outputTokens===0 && !(u.cacheReadTokens || u.cacheWriteTokens || u.totalTokens)
        if (sample?.prompt>0) lastPrompt=sample.prompt
        const step=JSON.stringify([r.data.turn,r.data.step]), source=r.data.message?.source
        const entry=pricedAttempt(u,source?.kind==='model'?source:route)
        const same=lastStep?.step===step && r.data.step!=null
        const slot=same?lastStep.slot:costs.size
        costs.set(slot,entry); lastStep={step,slot}
      }
    }
    if (r.type==='goal/change') goal=r.data?.goal ? {objective:r.data.goal.objective,status:r.data.goal.phase} : null
    if (r.type==='todo/write') { latestTodos=normalizeTodos(r.data?.todos); todosTurn=latestTurn }
    if (r.type==='compaction/end' || r.type==='compaction/summary' || r.type==='compacted') { latestTodos=[] }
    if (r.type==='turn/start' || r.type==='step/start') {
      if (Number.isFinite(r.data?.turn)) latestTurn=Math.max(latestTurn, r.data.turn)
    }
    if (r.type==='user/message' && (!r.data?.source?.kind || r.data.source.kind==='user')) {
      latestTurn++
      // Once the user moves on to a new turn after all previous tasks completed, clear the old checklist.
      if (latestTodos.length && latestTodos.every(t => t.status==='completed') && latestTurn>todosTurn) latestTodos=[]
    }
    if (r.type==='event_msg' && r.payload?.type==='token_count' && r.payload.rate_limits) {
      const rl=r.payload.rate_limits
      quota={plan:rl.plan_type,detail:r.timestamp?'历史快照 · '+r.timestamp:undefined,limits:[rl.primary,rl.secondary].filter(x=>Number.isFinite(x?.used_percent))
        .map(x=>({usedPercent:x.used_percent,windowDurationMins:x.window_minutes,resetsAt:x.resets_at}))}
    }
    if (r.type==='rate_limit_event' && r.rate_limit_info) {
      const x=r.rate_limit_info
      quota={plan:'Claude Code',detail:[x.rateLimitType,x.status].filter(Boolean).join(' · ')}
    }
    const emitted = publicItems(request.agent,r)
    if (request.agent==='Antigravity' && agyLiveMediaSteps.size > 0 && r.type==='USER_INPUT') {
      let matchedEntry = null
      if (Number.isInteger(r.step_index) && agyLiveMediaSteps.has(r.step_index)) {
        matchedEntry = agyLiveMediaSteps.get(r.step_index)
      } else if (!Number.isInteger(r.step_index) && emitted.length) {
        const uText = String(emitted[0]?.text || '').trim()
        for (const [sIdx, entry] of agyLiveMediaSteps.entries()) {
          if (!agyMatchedSteps.has(sIdx) && uText && entry.cleanTxt === uText) {
            matchedEntry = entry
            break
          }
        }
      }
      if (matchedEntry) {
        agyMatchedSteps.add(matchedEntry.stepIdx)
        while (agyPendingCursor < agyLivePendingSteps.length && agyLivePendingSteps[agyPendingCursor] <= matchedEntry.stepIdx) {
          agyPendingCursor++
        }
        const userItem = emitted.find(x => x.kind === 'user')
        if (userItem) {
          userItem.images = matchedEntry.mediaRefs
          userItem._agyStepIdx = matchedEntry.stepIdx
        } else {
          const at = safeTime(r.created_at) || matchedEntry.at
          emitted.push({
            kind: 'user',
            text: matchedEntry.cleanTxt || (matchedEntry.mediaRefs?.length ? '' : '图片附件'),
            images: matchedEntry.mediaRefs,
            _agyStepIdx: matchedEntry.stepIdx,
            ...(at ? { at } : {})
          })
        }
      }
    }
    for (const item of emitted) {
      const hit = acceptItem(item)
      if (hit?.imageResult) return hit.imageResult
    }
  }
  if (request.agent==='Antigravity' && agyLiveMediaSteps.size > 0) {
    while (agyPendingCursor < agyLivePendingSteps.length) {
      const tailStep = agyLivePendingSteps[agyPendingCursor++]
      if (agyMatchedSteps.has(tailStep)) continue
      agyMatchedSteps.add(tailStep)
      const entry = agyLiveMediaSteps.get(tailStep)
      const hit = acceptItem({
        kind: 'user',
        text: entry.cleanTxt || (entry.mediaRefs?.length ? '' : '图片附件'),
        images: entry.mediaRefs,
        _agyStepIdx: tailStep,
        ...(entry.at ? { at: entry.at } : {})
      })
      if (hit?.imageResult) return hit.imageResult
    }
  }
  if (request.op==='search') return {hits,total,truncated:hits.length>=500}
  if (request.op==='image') {
    if (request.agent==='Antigravity' && agyLiveRes) {
      const fallback = antigravityLiveImageFromTraj(agyLiveRes, request.index, request.part)
      if (fallback) return fallback
    }
    throw new Error('找不到图片事件')
  }
  // Save before the derived fields below are applied; skip files that end mid-line (still being written)
  // or if DSH prices changed mid-scan (e.g. external edit to cordis.patch.yml) to avoid mixed-price checkpoints.
  if (resumable && !pos.partial && pos.offset>from && (readPriceVersion === null || getPriceVersion(true) === readPriceVersion)) {
    saveHistoryCheckpoint(request.agent,file,pos.offset,snapshot(),readPriceVersion)
  }
  if (items.length>limit) items.splice(0,items.length-limit)
  for (const item of items) {
    if (durations.has(item.turnId)) item.turnDurationMs=durations.get(item.turnId)
  }
  if (usage && dshWindow) usage.window=dshWindow
  if (durations.size) activity.turnMs=Array.from(durations.values()).reduce((a,b)=>a+b,0)
  if (turns.size) activity.turns=turns.size
  let context=usage && {used:usage.prompt,window:usage.window}
  if (claudeUsage.size) {
    activity.steps=claudeUsage.size
    const counts={}
    for (const u of claudeUsage.values()) {
      for (const [k,v] of Object.entries({input:u.input_tokens,output:u.output_tokens,cacheRead:u.cache_read_input_tokens,cacheWrite:u.cache_creation_input_tokens})) {
        if (validCount(v)) counts[k]=(counts[k] ?? 0)+v
      }
    }
    const prompt=counts.input!=null?counts.input+(counts.cacheRead ?? 0)+(counts.cacheWrite ?? 0):undefined
    tokens={counts,prompt,total:prompt!=null && counts.output!=null?prompt+counts.output:undefined}
  }
  if (request.agent==='DeepSeek Harness') {
    const native=deepseekProjection(request.id,maxSeq,lastPrompt,emptyAttempt,todosTurn)
    Object.assign(activity,native.activity)
    // DSH's own session projection is authoritative for todos (e.g. null after compaction).
    if (native.hasTodos) latestTodos=native.todos
    if (native.hasQuestions) pendingQuestions=native.pendingQuestions
    if (native.context) context=native.context
    else if (emptyAttempt && (!context || !context.used)) {
      context={used:lastPrompt,window:dshWindow,source:lastPrompt!=null?'previous':'unavailable'}
    }
    if (costs.size) {
      tokens=billingTotals(costs.values())
      usage ??= {}
      if (tokens.cost!=null) Object.assign(usage,{cost:tokens.cost,currency:tokens.currency})
      if (tokens.unpriced) usage.unpriced=tokens.unpriced
    }
    // Forks may inherit context; billing only covers newly incurred calls.
    if (!ownedFrom && native.usage) {
      const u=native.usage
      if ([u.uncachedInputTokens,u.outputTokens,u.cacheReadTokens,u.cacheWriteTokens].every(validCount)) {
        const prompt=u.uncachedInputTokens+u.cacheReadTokens+u.cacheWriteTokens
        tokens ??= {counts:{input:u.uncachedInputTokens,cacheRead:u.cacheReadTokens,cacheWrite:u.cacheWriteTokens,output:u.outputTokens}}
        tokens.prompt=prompt;tokens.total=prompt+u.outputTokens
      }
    }
  }
  const finalRevision = (revision && agyLiveMediaSteps.size > 0)
    ? createHash('sha256').update(JSON.stringify([revision, agyLivePendingSteps.map(s => [s, agyLiveMediaSteps.get(s).mediaRefs.length])])).digest('hex')
    : revision
  const historyResult = {items,total,start:Math.max(0,Math.min(total,before)-items.length),usage,warnings:[...warnings],goal,quota,revision:finalRevision,
    todos:latestTodos,
    pendingQuestions,
    metrics:{activity,tokens,context}}
  if (useMemHistoryLru && memHistoryKey && memHistorySig) {
    if (parsedHistoryLru.has(memHistoryKey)) parsedHistoryLru.delete(memHistoryKey)
    while (parsedHistoryLru.size >= HISTORY_MEM_CACHE_MAX) {
      const oldest = parsedHistoryLru.keys().next().value
      if (oldest === undefined) break
      parsedHistoryLru.delete(oldest)
    }
    parsedHistoryLru.set(memHistoryKey, { sig: memHistorySig, result: historyResult })
  }
  return historyResult
}

async function runDaemon() {
  const subs = new Map() // key -> {close()}
  const closeSub = key => { const s = subs.get(key); if (s) { s.close(); subs.delete(key) } }
  let exiting = false
  let heartbeatTimer = null
  const exitCleanly = () => {
    if (exiting) return
    exiting = true
    if (heartbeatTimer) clearInterval(heartbeatTimer)
    for (const k of [...subs.keys()]) closeSub(k)
    process.exit(0)
  }
  process.stdout.on('error', exitCleanly)
  process.stdout.on('close', exitCleanly)
  const send = obj => {
    if (exiting || process.stdout.destroyed || !process.stdout.writable) {
      exitCleanly()
      return
    }
    try {
      process.stdout.write(JSON.stringify(obj) + '\n', err => {
        if (err && (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED' || err.code === 'ECONNRESET')) {
          exitCleanly()
        }
      })
    } catch {
      exitCleanly()
    }
  }
  let chain = Promise.resolve()
  const serialized = fn => {
    const next = chain.then(fn, fn)
    chain = next.then(() => {}, () => {})
    return next
  }

  async function subscribe(req) {
    const key = req.agent + '/' + req.id
    closeSub(key)
    const limit = Number.isInteger(req.limit) ? Math.max(1, Math.min(req.limit, 300)) : 300
    let lastRev = req.after || null
    let lastBodyHash = null
    let closed = false, timer = null, pushing = false, pending = false
    const watchFiles = await serialized(async () => {
      await scanAgents([req.agent], false)
      let f = locations.get(key)
      if (!locations.has(key)) { await scanAgents([req.agent], true); f = locations.get(key) }
      if (f && fs.existsSync(f)) return [f]
      if (req.agent === 'Codex') {
        return entries(codex).map(e => e.name).filter(n => /^thread_history_\d+\.sqlite$/.test(n))
          .flatMap(n => [path.join(codex, n), path.join(codex, n) + '-wal']).filter(p => fs.existsSync(p))
      }
      return []
    })
    const pushIfChanged = async () => {
      if (closed) return
      if (pushing) { pending = true; return }
      pushing = true
      try {
        // Short-circuit before running full history parse if file & price revision have not moved
        if (req.agent !== 'Antigravity' && watchFiles.length > 0 && lastRev !== null) {
          const quickRev = await sourceRevision(watchFiles[0], req.agent, lastRev, true)
          if (quickRev === lastRev) {
            pushing = false
            if (pending && !closed) { pending = false; schedule() }
            return
          }
        }
        const data = await serialized(() => handle({op:'history', agent:req.agent, id:req.id, limit}))
        if (!closed && data && data.revision !== lastRev) {
          const { revision: _ignoredRev, ...payloadBody } = data
          const bodyHash = createHash('sha1').update(JSON.stringify(payloadBody)).digest('hex')
          lastRev = data.revision
          if (lastBodyHash === null || bodyHash !== lastBodyHash) {
            lastBodyHash = bodyHash
            send({event:'history', agent:req.agent, id:req.id, data})
          }
        }
      } catch {}
      pushing = false
      if (pending && !closed) { pending = false; schedule() }
    }
    const schedule = () => {
      if (closed || timer) return
      timer = setTimeout(() => { timer = null; void pushIfChanged() }, 280)
    }
    const watchers = []
    for (const wf of watchFiles) {
      try { watchers.push(fs.watch(wf, schedule).on('error', () => {})) } catch {}
    }
    // Lightweight stat fallback (1.5 s) catches NFS / rotated files / newly created WALs / DSH price updates without polling history.
    const statSig = () => {
      const base = watchFiles.map(wf => { try { const st = fs.statSync(wf); return `${st.size}:${st.mtimeMs}` } catch { return '' } }).join('|')
      return req.agent === 'DeepSeek Harness' ? base + '#p:' + getPriceVersion(true) : base
    }
    let lastSig = statSig()
    const interval = setInterval(() => {
      if (closed) return
      const sig = statSig()
      if (sig !== lastSig) { lastSig = sig; schedule() }
    }, 1500)
    subs.set(key, {
      close() {
        closed = true
        if (timer) clearTimeout(timer)
        clearInterval(interval)
        for (const w of watchers) try { w.close() } catch {}
      }
    })
    // Push an immediate snapshot if the file is already ahead of `after`.
    void pushIfChanged()
    return {subscribed: true}
  }

  let lastActivityAt = Date.now()
  const heartbeatTimeoutSec = Number(process.env.ONECODE_HEARTBEAT_TIMEOUT_SEC || 0)
  if (Number.isFinite(heartbeatTimeoutSec) && heartbeatTimeoutSec > 0) {
    const timeoutMs = heartbeatTimeoutSec * 1000
    const checkMs = Math.min(5000, Math.max(100, Math.floor(timeoutMs / 4)))
    heartbeatTimer = setInterval(() => {
      if (Date.now() - lastActivityAt >= timeoutMs) {
        exitCleanly()
      }
    }, checkMs)
  }

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  send({ready: true})
  rl.on('line', line => {
    lastActivityAt = Date.now()
    const trimmed = line.trim()
    if (!trimmed) return
    let msg
    try { msg = JSON.parse(trimmed) } catch { return }
    const id = msg.id, req = msg.req || {}
    if (req.op === 'ping') { send({id, ok:true, value:{ok:true, pong:true, ts:Date.now()}}); return }
    if (req.op === 'subscribe') {
      subscribe(req).then(v => send({id, ok:true, value:v}), e => send({id, ok:false, error:e?.message || String(e)}))
      return
    }
    if (req.op === 'unsubscribe') {
      closeSub(req.agent + '/' + req.id)
      send({id, ok:true, value:{unsubscribed:true}})
      return
    }
    const run = ['changes','readFile','fileBytes','quota','priceRead','priceExport','folders'].includes(req.op)
      ? Promise.resolve().then(() => handle(req))
      : serialized(() => handle(req))
    run.then(value => send({id, ok:true, value}), e => send({id, ok:false, error:e?.message || String(e)}))
  })
  rl.on('close', exitCleanly)
}

if (process.argv.includes('--daemon') || process.env.ONECODE_DAEMON === '1') {
  runDaemon()
} else {
  const request = JSON.parse(Buffer.from(process.argv.at(-1),'base64').toString())
  try { console.log(JSON.stringify(await handle(request))) }
  catch(e) { console.error(e.message); process.exitCode=1 }
}
