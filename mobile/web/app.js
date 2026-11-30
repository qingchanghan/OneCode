import {exchange, importKey, PairingError} from './transport.mjs'
const byId = id => document.getElementById(id)
const node = (tag, text, cls) => {
  const el = document.createElement(tag)
  if (text != null) el.textContent = text
  if (cls) el.className = cls
  return el
}
const storageKey = 'harnessdesk.pair.v1'
const textarea = document.querySelector('textarea')
let token, key, sessions = [], active, filter = '全部', hostName = '', owner, pageStart = 0
let cursor, latestSignature, submitting = false, notification, listBusy = false, loadingPage = false
const drafts = new Map()
function notice(message) {
  clearTimeout(notification)
  byId('notice').textContent = message
  byId('notice').hidden = false
  notification = setTimeout(() => byId('notice').hidden = true, 5500)
}
async function configure(fragment) {
  const p = new URLSearchParams(fragment)
  const t = p.get('t'), k = p.get('k')
  if (![t,k].every(v => /^[A-Za-z0-9_-]{43}$/.test(v || ''))) throw Error('配对链接格式有误')
  key = await importKey(k)
  token = t
  localStorage.setItem(storageKey,p.toString())
}
async function rpc(command) {
  try { return await exchange(location.origin,token,key,command) }
  catch(e) {
    if(e instanceof PairingError && !byId('pair').open) byId('pair').showModal()
    throw e
  }
}
function renderList() {
  const list = document.createDocumentFragment()
  const q = byId('search').value.trim().toLowerCase()
  for (const s of sessions) {
    if (filter !== '全部' && s.agent !== filter) continue
    if (q && ![s.title,s.project,s.agent].join(' ').toLowerCase().includes(q)) continue
    const row = node('button',null,'row'+(active?.id===s.id?' selected':''))
    row.append(node('strong',s.title || s.id),node('small',s.agent+'  ·  '+(s.project.split('/').filter(Boolean).pop() || hostName)))
    row.onclick = () => select(s)
    list.append(row)
  }
  if (!list.childNodes.length) list.append(node('p','没有匹配的会话','location'))
  byId('sessions').replaceChildren(list)
}
async function loadList() {
  if (listBusy || !key) return
  listBusy = true
  try {
    const data = await rpc({op:'list'})
    sessions = data.sessions; hostName = data.host
    byId('location').textContent = hostName+'  ·  '+sessions.length+' 条会话'
    byId('led').classList.add('on')
    renderList()
  } catch (e) {
    byId('location').textContent = e.message
    byId('led').classList.remove('on')
  } finally { listBusy = false }
}
function controls() {
  const selector = byId('action'), old = selector.value
  const choices = []
  if (active && owner?.connected) {
    if (owner.running && (active.agent !== 'Codex' || owner.turn)) choices.push(['steer','引导当前轮'])
    if (!owner.running || active.agent === 'DeepSeek Harness') choices.push(['send',owner.running?'排到下一轮':'发送消息'])
  }
  selector.replaceChildren(...choices.map(([value,text]) => new Option(text,value)))
  if (choices.some(([val]) => val===old)) selector.value=old
  selector.hidden = !choices.length
  byId('send').disabled = !choices.length || submitting || !textarea.value.trim()
  byId('owner').textContent = owner?.detail || (owner?.connected ? (owner.running?'正在工作':'就绪'):'正在连接…')
}
function renderEvent(event) {
  if (['tool','summary','attachment'].includes(event.kind)) {
    const d = node('details')
    d.append(node('summary',({tool:'工具',summary:'思考摘要',attachment:'附件'})[event.kind]+' · '+event.text.split('\n')[0].slice(0,60)),node('pre',event.text))
    return d
  }
  const el = node('div',null,'message '+(event.kind==='user'?'user':'assistant'))
  const parts = event.text.split(/\x60\x60\x60[^\n\x60]*\n([\s\S]*?)\x60\x60\x60/g)
  parts.forEach((part,i) => el.append(i%2 ? node('pre',part) : document.createTextNode(part)))
  if (event.truncated) el.append(node('small',' 原生记录预览已截断'))
  return el
}
async function refresh(s = active) {
  if (!s || loadingPage) return
  const requested = cursor, args = {agent:s.agent,id:s.id}
  const status = rpc({...args,op:'status'}).then(value=>{
    if (active===s) {owner=value;controls()}
  }).catch(e=>{if(active===s){owner={detail:e.message};controls()}})
  loadingPage = true
  try {
    const data = await rpc({...args,op:'history',before:requested})
    if (active!==s || requested!==cursor) return
    const timeline=byId('timeline'), sig=JSON.stringify(data.items)
    const follow = !latestSignature || timeline.scrollHeight-timeline.scrollTop-timeline.clientHeight<90
    if (sig!==latestSignature) {
      byId('events').replaceChildren(...data.items.map(renderEvent))
      if (requested===undefined && follow) timeline.scrollTop=timeline.scrollHeight
      latestSignature=sig
    }
    pageStart=data.start
    byId('older').hidden=!data.start
    byId('latest').hidden=requested===undefined
    const u=data.usage || {}
    byId('meter').textContent=[['输入',u.prompt],['输出',u.output],['上下文窗口',u.window]].filter(([,v])=>v!=null).map(([k,v])=>k+' '+v.toLocaleString()).join('  ·  ')
  } catch(e) {if(active===s) notice(e.message)}
  finally {await status;loadingPage=false;if(active && (active!==s || requested!==cursor)) void refresh()}
}
function select(s) {
  if(active) drafts.set(active.id,textarea.value)
  active=s;owner=null;cursor=undefined;latestSignature=''
  textarea.value=drafts.get(s.id)||''
  byId('events').replaceChildren()
  byId('older').hidden=true;byId('latest').hidden=true;byId('meter').textContent=''
  for(const id of ['chathead','foot']) byId(id).hidden=false
  byId('empty').hidden=true
  byId('title').textContent=s.title||s.id
  byId('breadcrumb').textContent=hostName+'  /  '+s.agent
  document.body.classList.add('open')
  renderList();controls();void refresh()
}
byId('back').onclick=()=>{document.body.classList.remove('open');if(active) drafts.set(active.id,textarea.value);active=null;void loadList()}
byId('reload').onclick=loadList
byId('older').onclick=()=>{cursor=pageStart;latestSignature='';void refresh()}
byId('latest').onclick=()=>{cursor=undefined;latestSignature='';void refresh()}
byId('search').oninput=renderList
for(const b of byId('filters').children) b.onclick=()=>{
  filter=b.textContent
  for(const item of byId('filters').children) item.setAttribute('aria-pressed',String(item===b))
  renderList()
}
textarea.oninput=controls
byId('composer').onsubmit=async e=>{
  e.preventDefault()
  if(byId('send').disabled || !active) return
  const s=active,text=textarea.value,op=byId('action').value,turn=owner.turn
  submitting=true;controls()
  try {
    const result=await rpc({op,agent:s.agent,id:s.id,text,expectedTurnId:turn})
    if(!result.accepted) throw Error('原生服务尚未确认')
    if(active===s && textarea.value===text) textarea.value=''
    if(drafts.get(s.id)===text) drafts.delete(s.id)
    notice(op==='steer'?'原生服务已接收引导':'原生服务已接收消息')
  } catch(e) {notice(e.message)}
  finally {submitting=false;controls();void refresh()}
}
byId('pairform').onsubmit=async e=>{
  e.preventDefault()
  try {
    const input=byId('pairurl').value.trim()
    let u
    if(input.startsWith('HD1.')) {
      const parts=input.split('.')
      if(parts.length!==4 || !/^[A-Za-z0-9_-]+$/.test(parts[1])) throw Error('连接令牌格式有误')
      const address=new TextDecoder('utf-8',{fatal:true}).decode(Uint8Array.from(atob(parts[1].replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0)))
      u=new URL(address)
      if(u.protocol!=='https:' || u.pathname!=='/' || u.search || u.hash || u.username || u.password) throw Error('中转地址无效')
      u.hash=new URLSearchParams({t:parts[2],k:parts[3]}).toString()
    } else { u=new URL(input) }
    if(u.origin!==location.origin) throw Error('请选择这台中转的配对链接')
    await configure(u.hash.slice(1));byId('pairurl').value='';byId('pair').close();await loadList()
  } catch(e){notice(e.message)}
}
let fragment=location.hash.slice(1)
if(fragment) history.replaceState(null,'',location.pathname)
try {
  await configure(fragment || localStorage.getItem(storageKey) || '')
  await loadList()
} catch {byId('pair').showModal()}
setInterval(()=>{if(!document.hidden && key && !byId('pair').open){if(active) void refresh();else void loadList()}},4500)
document.addEventListener('visibilitychange',()=>{if(!document.hidden && key){if(active) void refresh();else void loadList()}})
