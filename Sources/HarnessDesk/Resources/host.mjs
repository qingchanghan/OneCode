// This file also runs on SSH hosts through stdin. Keep it self-contained.
import fs from 'node:fs'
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
    project: project || '', updated: Number(time) || 0, archived, subagent })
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
async function* records(file, compressed = false) {
  const input = compressed ? Readable.from(decompressedFrames(file)) : fs.createReadStream(file)
  const lines = createInterface({ input, crlfDelay: Infinity })
  try {
    for await (const line of lines) {
      if (!line.trim()) continue
      try { yield JSON.parse(line) } catch (e) { if (!(e instanceof SyntaxError)) throw e }
    }
  } finally { lines.close(); input.destroy() }
}
const visibleText = blocks => typeof blocks === 'string' ? blocks :
  (Array.isArray(blocks) ? blocks : []).filter(b => ['text','input_text','output_text'].includes(b?.type))
    .map(b => b.text).filter(text => typeof text === 'string').join('\n')
function safeTime(value) {
  const iso = typeof value === 'string' ? value : ''
  return Date.parse(iso) || (Number.isFinite(value) ? value : 0)
}
function scanCodex() {
  const db = entries(codex).map(e => e.name).filter(x => /^state_\d+\.sqlite$/.test(x))
    .sort((a,b) => Number(b.match(/\d+/)[0])-Number(a.match(/\d+/)[0]))[0]
  if (!db) return
  const location = path.join(codex,db)
  const columns = new Set(rows(location, 'PRAGMA table_info(threads)').map(row => row.name))
  const extra = ['source','agent_nickname','first_user_message','preview'].filter(name => columns.has(name))
  const fields = ['id','title','cwd','updated_at','rollout_path','archived',...extra].join(',')
  for (const r of rows(location,'SELECT '+fields+' FROM threads')) {
    let subagent = false
    try { const source = JSON.parse(r.source); subagent = source === 'subagent' || !!source?.subagent } catch { subagent = r.source === 'subagent' }
    const title = r.title || (subagent && r.agent_nickname) || r.first_user_message || r.preview
    add('Codex',r.id,title,r.cwd,r.updated_at*1000,r.rollout_path,!!r.archived,subagent)
  }
}
async function scanClaude() {
  const base = path.join(claude,'projects')
  for (const dir of entries(base).filter(e => e.isDirectory())) {
    for (const f of entries(path.join(base,dir.name)).filter(e => e.isFile() && e.name.endsWith('.jsonl'))) {
      const file = path.join(base,dir.name,f.name)
      let project = '', title = '', custom = ''
      for await (const r of records(file)) {
        if (r.cwd) project = r.cwd
        if (r.type === 'custom-title') custom = r.customTitle || custom
        if (!title && r.type === 'user' && !r.isMeta) title = visibleText(r.message?.content).trim()
        // Project and first user message are enough to list a long session.
        if (project && (title || custom)) break
      }
      add('Claude Code',f.name.slice(0,-6),custom || title,project,fs.statSync(file).mtimeMs,file)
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
      const record = readJSON(path.join(dsh,'storages','session_projcache','sessions',s.name+'.json'))?.record
      let cwd = record?.identity?.cwd
      if (!cwd) {
        for await (const r of records(file,file.endsWith('.zstd'))) { cwd = r.cwd; break }
      }
      add('DeepSeek Harness',s.name,record?.rows?.title?.val,cwd,fs.statSync(file).mtimeMs,file)
    }
  }
}
function scanAntigravity() {
  for (const product of ['antigravity','antigravity-cli','antigravity-ide']) {
    const dir = path.join(gemini,product)
    for (const r of rows(path.join(dir,'conversation_summaries.db'),'SELECT * FROM conversation_summaries')) {
      let project = ''
      try { const uri = JSON.parse(r.workspace_uris || '[]').find(u => typeof u==='string' && u.startsWith('file:')); if (uri) project = decodeURIComponent(new URL(uri).pathname) } catch {}
      // A CLI and desktop installation can have different content under the same ID.
      const id = product+':'+r.conversation_id
      const file = path.join(dir,'brain',r.conversation_id,'.system_generated','logs','transcript_full.jsonl')
      add('Antigravity',id,r.title,project,safeTime(r.last_modified_time ? r.last_modified_time.replace(' ','T').slice(0,23)+'Z' : ''),file)
    }
  }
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
    const u = record.data?.usage
    if (u) {
      const total = count(u.totalTokens), output = count(u.outputTokens), cached = count(u.cacheReadTokens)
      const fresh = count(u.inputTokens), write = count(u.cacheWriteTokens)
      let prompt
      if (total !== undefined && output !== undefined && total >= output) prompt = total-output
      else if ([fresh, cached, write].every(n => n !== undefined)) prompt = fresh+cached+write
      return {prompt, output, cached, fresh}
    }
  }
}

function codexContextKind(text) {
  const value = text.trim()
  const environmentEnd = '</environment_context>'
  if (value.startsWith('<environment_context>') && value.endsWith(environmentEnd) &&
      value.indexOf(environmentEnd) === value.length - environmentEnd.length) return 'environment'
  const instructionsEnd = '</INSTRUCTIONS>'
  if (value.startsWith('# AGENTS.md instructions') && value.includes('\n<INSTRUCTIONS>') &&
      value.endsWith(instructionsEnd) && value.indexOf(instructionsEnd) === value.length - instructionsEnd.length) return 'instructions'
}

function publicItems(agent,r) {
  const items = []
  const push = (kind,text,activityType) => {
    if (typeof text !== 'string' || !text.trim()) return
    if (agent === 'Codex' && kind === 'user') activityType = codexContextKind(text) || activityType
    items.push({kind,text,...(activityType ? {activityType} : {})})
  }
  function blocks(role,content,activityType) {
    if (typeof content === 'string') { push(role,content,activityType); return }
    for (const b of Array.isArray(content) ? content : []) {
      if (['text','input_text','output_text'].includes(b.type)) push(role,b.text,activityType)
      if (['image','input_image','image_url'].includes(b.type)) push('attachment','图片附件')
      if (['tool_use','toolCall','tool_call'].includes(b.type)) push('tool',b.name)
      if (b.type === 'tool_result') push('tool',visibleText(b.content),'result')
      if (agent === 'DeepSeek Harness' && role === 'assistant' && b.type === 'reasoning') push('summary',b.text,'reasoning')
    }
  }
  if (agent==='Codex') {
    const p = r.payload || {}
    if (r.type==='response_item') {
      if (p.type==='message' && ['user','assistant'].includes(p.role)) blocks(p.role,p.content,p.role === 'assistant' && p.phase === 'commentary' ? 'commentary' : undefined)
      if (p.type==='reasoning') for (const s of p.summary || []) push('summary',s.text)
      if (['function_call','custom_tool_call'].includes(p.type)) push('tool',p.name)
      if (['function_call_output','custom_tool_call_output'].includes(p.type)) push('tool',typeof p.output==='string' ? p.output : visibleText(p.output),'result')
    }
  } else if (agent==='Claude Code') {
    if (['user','assistant'].includes(r.type) && !r.isMeta) blocks(r.type,r.message?.content)
  } else if (agent==='DeepSeek Harness') {
    if (r.type==='user/message') blocks('user',r.data?.content)
    if (r.type==='assistant/message') {
      const content = r.data?.message?.content
      const doingWork = Array.isArray(content) && content.some(b => b.type === 'tool-call')
      blocks('assistant',content,doingWork ? 'commentary' : undefined)
    }
    if (r.type==='tool/call') push('tool',r.data?.name)
    if (r.type==='tool/result') push('tool',visibleText(r.data?.message?.content),'result')
  } else {
    if (r.type==='USER_INPUT') push('user',r.content?.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/)?.[1] || r.content)
    if (r.type==='PLANNER_RESPONSE') { push('assistant',r.content); for (const call of r.tool_calls || []) push('tool',call.name) }
    if (r.type==='GENERIC' && ['DONE','ERROR'].includes(r.status)) push('tool',r.error || r.content)
  }
  return items
}

// Newer Codex versions retain completed conversations in the paginated store
// after retiring their JSONL. Only read fields shown in the native transcript.
function codexStoredHistory(id, limit, before) {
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
    // Binary image data and private reasoning content never leave the database.
    const page = db.prepare("SELECT CASE WHEN item_type='reasoning' THEN json_object('type',item_type,'summary',json_extract(item_json,'$.summary')) " +
      "WHEN item_type IN ('imageView','imageGeneration') THEN json_object('type',item_type) " +
      "ELSE item_json END AS item FROM thread_items WHERE "+where+" ORDER BY rollout_ordinal LIMIT ? OFFSET ?")
    const items = page.all(...params,end-start,start).map(row => codexStoredItem(JSON.parse(row.item)))
    return {items,total,start,warnings}
  })
}
function codexStoredItem(item) {
  const textOf = content => (Array.isArray(content) ? content : []).map(block =>
    ['image','localImage'].includes(block?.type) ? '图片附件' : block?.text).filter(t => typeof t === 'string').join('\n')
  let kind = 'tool', text, activityType
  switch (item.type) {
    case 'userMessage':
      kind='user'; text=textOf(item.content)
      activityType=codexContextKind(text)
      break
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
  if (typeof text!=='string' || !text.trim()) text = item.type
  return {kind,text:text.slice(0,12000),truncated:text.length>12000,...(activityType ? {activityType} : {})}
}

async function main() {
  const request = JSON.parse(Buffer.from(process.argv.at(-1),'base64').toString())
  if (request.op==='folders') {
    let dir = request.path || home
    if (dir==='~' || dir.startsWith('~/')) dir = path.join(home,dir.slice(1))
    if (!path.isAbsolute(dir)) throw new Error('请输入绝对目录')
    dir = fs.realpathSync(dir)
    const folders = entries(dir).filter(e => e.isDirectory() && !e.name.startsWith('.'))
      .map(e => e.name).sort((a,b) => a.localeCompare(b))
    return {path:dir,parent:path.dirname(dir),folders}
  }
  const viewing = request.op==='history'
  if (!viewing && request.op!=='list') throw new Error('Unknown operation')
  if (viewing && !Object.hasOwn(scanners,request.agent)) throw new Error('Unknown agent')
  for (const [agent,scan] of Object.entries(scanners)) {
    if (viewing && agent!==request.agent) continue
    try { await scan() } catch(e) { if (viewing) throw e; warnings.push(agent+' · '+e.message) }
  }
  if (!viewing) return {sessions:catalog.sort((a,b)=>b.updated-a.updated),warnings}
  const file = locations.get(request.agent+'/'+request.id)
  if (!locations.has(request.agent+'/'+request.id)) throw new Error('会话不在这台主机的索引中')
  // Keep the newest page; only public display fields leave the host.
  const limit = Number.isInteger(request.limit) ? Math.max(1, Math.min(request.limit, 300)) : 300
  const items = []
  const before = Number.isSafeInteger(request.before) && request.before >= 0 ? request.before : Infinity
  if (!file || !fs.existsSync(file)) {
    if (request.agent === 'Codex') {
      const stored = codexStoredHistory(request.id,limit,before)
      if (stored) return stored
      throw new Error('Codex 有此会话的索引，但当前主机没有保存可读取的正文。')
    }
    throw new Error('原生索引中有此会话，当前找不到可读取的正文文件')
  }
  let total = 0, usage
  for await (const r of records(file,file.endsWith('.zstd'))) {
    const sample = reportedUsage(request.agent,r)
    if (sample && Object.values(sample).some(n => n !== undefined)) usage = sample
    for (const item of publicItems(request.agent,r)) {
      if (total++ >= before) continue
      if (items.length===limit) items.shift()
      items.push({...item,text:item.text.slice(0,12000),truncated:item.text.length>12000})
    }
  }
  return {items,total,start:Math.max(0,Math.min(total,before)-items.length),usage,warnings}
}
try { console.log(JSON.stringify(await main())) }
catch(e) { console.error(e.message); process.exitCode=1 }
