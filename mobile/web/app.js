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
let token, key, sessions = [], active, hostName = '', owner, pageStart = 0
let cursor, latestSignature, submitting = false, notification, listBusy = false, loadingPage = false
const drafts = new Map()
const attachments = new Map()
const choicesByChat = new Map()
const expandedGroups = new Set()
let order = (localStorage.getItem('harnessdesk.groupOrder') || '').split(',').filter(k=>['host','agent','project'].includes(k))
let lastHistory, catalogModels=[]
const groupLabels={host:'机器',agent:'Agent',project:'项目'}
function buttons() {
  for (const b of byId('groups').children) {
    const k=b.dataset.group, i=order.indexOf(k)
    b.setAttribute('aria-pressed',String(k==='recent'?!order.length:i>=0))
    b.textContent=k==='recent'?'最近':(i>=0?(i+1)+' · ':'')+groupLabels[k]
  }
}
buttons()
for(const b of byId('groups').children) b.onclick=()=>{
  const k=b.dataset.group
  order=k==='recent'?[]:order.includes(k)?order.filter(x=>x!==k):[...order,k]
  localStorage.setItem('harnessdesk.groupOrder',order.join(','));buttons();renderList()
}
let machines=[], followTimer
let machine=localStorage.getItem('harnessdesk.host') || '*'
const draftKey=s=>[s.target,s.agent,s.id].join('/')
async function refreshHosts(){
  const r=await fetch('/hosts',{headers:{Authorization:'Bearer '+token},redirect:'error'})
  if(!r.ok) return
  const {hosts}=await r.json()
  machines=hosts
  byId('machine').replaceChildren(new Option('全部机器','*'),...hosts.map(h=>new Option(h.name+(h.online?'':' · 离线'),h.id)))
  if(machine!=='*' && !hosts.some(h=>h.id===machine)) machine='*'
  byId('machine').value=machine
}
byId('machine').onchange=()=>{
  if(active) drafts.set(draftKey(active),textarea.value)
  machine=byId('machine').value;localStorage.setItem('harnessdesk.host',machine)
  active=null; owner=null; sessions=[]; document.body.classList.remove('open'); renderList(); controls()
  byId('foot').hidden=byId('chathead').hidden=true; byId('empty').hidden=false
  void loadList()
}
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
  const matches=sessions.filter(s=>!q || [s.title,s.project,s.agent,s.machine].join(' ').toLowerCase().includes(q))
  function append(parent, rows, level, path) {
    if (level < order.length) {
      const groups=new Map(), axis=order[level]
      for (const s of rows) {
        const name=(axis==='host'?s.machine:axis==='project'?s.machine+' · '+(s.project || '无项目'):s[axis]) || '无项目'
        if (!groups.has(name)) groups.set(name,[])
        groups.get(name).push(s)
      }
      for (const [name,items] of groups) {
        const key=JSON.stringify([machine,...path,[axis,name]]), d=node('details')
        d.open=!!q || expandedGroups.has(key)
        d.append(node('summary',name+' · '+items.length))
        d.ontoggle=()=>{if (!q) { if(d.open) expandedGroups.add(key); else expandedGroups.delete(key) }}
        append(d,items,level+1,[...path,[axis,name]]);parent.append(d)
      }
      return
    }
    for (const s of rows) {
      const row=node('button',null,'row'+(active && draftKey(active)===draftKey(s)?' selected':''))
      row.append(node('strong',s.title || s.id),node('small',s.agent+'  ·  '+(s.project.split('/').filter(Boolean).pop() || '无项目')+'  ·  '+s.machine))
      row.onclick=()=>select(s); parent.append(row)
    }
  }
  append(list,matches,0,[])
  if (!list.childNodes.length) list.append(node('p','没有匹配的会话','location'))
  byId('sessions').replaceChildren(list)
}
async function loadList() {
  if (listBusy || !key) return
  listBusy = true
  try {
    await refreshHosts()
    const selected=machine
    const targets=selected==='*'?machines.filter(x=>x.online):machines.filter(x=>x.id===selected)
    if(!targets.length) throw Error('开发机离线')
    const lists=await Promise.allSettled(targets.map(async host=>{
      const data=await rpc({op:'list',target:host.id})
      return data.sessions.map(s=>({...s,target:host.id,machine:data.host}))
    }))
    if(machine!==selected) return
    sessions=lists.flatMap(x=>x.status==='fulfilled'?x.value:[]).sort((a,b)=>b.updated-a.updated)
    hostName=selected==='*'?'全部机器':targets[0].name
    const unavailable=targets.filter((_,i)=>lists[i].status==='rejected').map(h=>h.name)
    byId('location').textContent = [hostName,sessions.length+' 条会话',unavailable.length?unavailable.join('、')+' 暂不可用':''].filter(Boolean).join('  ·  ')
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
  const photo=active && attachments.get(draftKey(active))
  byId('send').disabled = !choices.length || submitting || (!textarea.value.trim() && !photo)
  textarea.hidden=byId('send').hidden=byId('turnOptions').hidden=byId('photoPick').hidden=!choices.length
  byId('turnOptions').disabled=submitting || owner?.running
  byId('photoPick').firstChild.textContent=photo?photo.name:'图片'
  byId('removePhoto').hidden=!choices.length || !photo
  byId('owner').textContent = owner?.detail || (owner?.connected ? (owner.running?'正在工作':'就绪'):'正在连接…')
}
function markdown(parent,text) {
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    const heading=/^(#{1,4})\s+(.+)$/.exec(line)
    const bullet=/^\s*(?:[-*+] |(\d+[.)]) )(.+)$/.exec(line)
    const p=node(heading?'h'+Math.min(4,heading[1].length+1):'p')
    const content=heading?heading[2]:bullet?(bullet[1] || '•')+' '+bullet[2]:line
    for(const piece of content.split(/(\*\*[^*]+\*\*|`[^`]+`)/g)) {
      if(piece.startsWith('**') && piece.endsWith('**')) p.append(node('strong',piece.slice(2,-2)))
      else if(piece.startsWith('`') && piece.endsWith('`')) p.append(node('code',piece.slice(1,-1)))
      else p.append(document.createTextNode(piece))
    }
    parent.append(p)
  }
}
function htmlPreview(html) {
  const frame=node('iframe')
  frame.title='HTML 预览';frame.setAttribute('sandbox','');frame.referrerPolicy='no-referrer'
  const template=node('template');template.innerHTML=html
  const allowed=new Set('div span p h1 h2 h3 h4 main section article header footer nav strong b em i pre code ul ol li blockquote br hr table thead tbody tr th td details summary img'.split(' '))
  const copy=(source,parent)=>{
    for(const child of source.childNodes) {
      if(child.nodeType===Node.TEXT_NODE) {parent.append(document.createTextNode(child.data));continue}
      if(child.nodeType!==Node.ELEMENT_NODE || !allowed.has(child.localName)) continue
      const el=node(child.localName)
      if(child.localName==='img') {
        const src=child.getAttribute('src') || ''
        if(!/^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(src)) continue
        el.src=src;el.alt=child.getAttribute('alt') || ''
      }
      copy(child,el);parent.append(el)
    }
  }
  const body=node('div');copy(template.content,body)
  frame.srcdoc='<meta http-equiv="Content-Security-Policy" content="default-src '+ "'none'; img-src data:; base-uri 'none'; form-action 'none'" +'">'+body.innerHTML
  return frame
}

function renderEvent(event) {
  if (!event.images?.length && (event.activityType || ['tool','activity','summary','attachment'].includes(event.kind))) {
    const d = node('details')
    d.append(node('summary',(({diff:'文件修改',goal:'目标',tool:'工具',summary:'思考摘要',attachment:'附件'})[event.activityType || event.kind] || '执行过程')+' · '+event.text.split('\n')[0].slice(0,60)),node('pre',event.text))
    return d
  }
  const el = node('div',null,'message '+(event.kind==='user'?'user':'assistant'))
  const fences=/\x60{3}([^\n\x60]*)\n([\s\S]*?)\x60{3}/g
  let pos=0
  for (const match of event.text.matchAll(fences)) {
    markdown(el,event.text.slice(pos,match.index))
    el.append(node('pre',match[2]))
    if(match[1].trim().toLowerCase()==='html') {
      const more=node('details');more.append(node('summary','HTML 预览'))
      more.ontoggle=()=>{if(more.open && !more.querySelector('iframe')) more.append(htmlPreview(match[2]))}
      el.append(more)
    }
    pos=match.index+match[0].length
  }
  markdown(el,event.text.slice(pos))
  const thread=active
  for(const ref of event.images || []) {
    const open=node('button','查看'+(ref.name || '图片'))
    open.onclick=async()=>{
      open.disabled=true
      try {
        const record=await rpc({op:ref.nativeId?'attachment':'image',agent:thread.agent,id:thread.id,target:thread.target,
          index:ref.index,part:ref.part,attachmentId:ref.nativeId})
        if(!['image/jpeg','image/png','image/webp','image/gif'].includes(record.mediaType)) throw Error('图片格式不支持')
        const img=node('img');img.alt=ref.name || '原生图片';img.className='transcript-image'
        img.src='data:'+record.mediaType+';base64,'+record.data;open.replaceWith(img)
      } catch(e) {open.disabled=false;notice(e.message)}
    }
    el.append(open)
  }
  if (event.truncated) el.append(node('small',' 原生记录预览已截断'))
  return el
}
async function refresh(s = active) {
  if (!s || loadingPage) return
  const requested = cursor, args = {agent:s.agent,id:s.id,target:s.target}
  const status = rpc({...args,op:'status'}).then(value=>{
    if (active===s) {owner=value;controls()}
  }).catch(e=>{if(active===s){owner={detail:e.message};controls()}})
  loadingPage = true
  try {
    const data = await rpc({...args,op:'history',before:requested,after:requested===undefined?lastHistory?.revision:undefined})
    if (active!==s || requested!==cursor) return
    const timeline=byId('timeline'), sig=JSON.stringify(data.items)
    const follow = !latestSignature || timeline.scrollHeight-timeline.scrollTop-timeline.clientHeight<90
    if (sig!==latestSignature) {
      byId('events').replaceChildren(...data.items.map(renderEvent))
      if (requested===undefined && follow) timeline.scrollTop=timeline.scrollHeight
      latestSignature=sig
    }
    lastHistory=data;pageStart=data.start
    byId('older').hidden=!data.start
    byId('latest').hidden=requested===undefined
    const u=data.usage || {}
    byId('meter').textContent=[['输入',u.prompt],['输出',u.output],['上下文窗口',u.window]].filter(([,v])=>v!=null).map(([k,v])=>k+' '+v.toLocaleString()).join('  ·  ')
  } catch(e) {if(active===s) notice(e.message)}
  finally {await status;loadingPage=false;clearTimeout(followTimer)
    if(active && !document.hidden) followTimer=setTimeout(()=>refresh(),active!==s || requested!==cursor?0:!requested && lastHistory?.revision?300:3000)
  }
}
function select(s) {
  if(active) drafts.set(draftKey(active),textarea.value)
  active=s;owner=null;cursor=undefined;latestSignature='';lastHistory=null;byId('photo').value=''
  textarea.value=drafts.get(draftKey(s))||''
  byId('events').replaceChildren()
  byId('older').hidden=true;byId('latest').hidden=true;byId('meter').textContent=''
  for(const id of ['chathead','foot']) byId(id).hidden=false
  byId('empty').hidden=true
  byId('title').textContent=s.title||s.id
  byId('breadcrumb').textContent=s.machine+'  /  '+s.agent
  document.body.classList.add('open')
  renderList();controls();void refresh()
}
byId('back').onclick=()=>{document.body.classList.remove('open');if(active) drafts.set(draftKey(active),textarea.value);active=null;void loadList()}
byId('reload').onclick=loadList
byId('older').onclick=()=>{cursor=pageStart;latestSignature='';void refresh()}
byId('latest').onclick=()=>{cursor=undefined;latestSignature='';void refresh()}
byId('search').oninput=renderList
for(const b of document.querySelectorAll('[data-close]')) b.onclick=()=>b.closest('dialog').close()
byId('photo').onchange=e=>{
  if(!active) return
  const file=e.target.files[0]
  if(!file) return
  if(file.size>6*1024*1024 || !['image/jpeg','image/png','image/webp','image/gif'].includes(file.type)) {
    notice('请选择 6 MiB 以内的 PNG、JPEG、WebP 或 GIF');return
  }
  if(attachments.has(draftKey(active))) attachments.delete(draftKey(active))
  attachments.set(draftKey(active),file);controls()
}
byId('removePhoto').onclick=()=>{if(active) attachments.delete(draftKey(active));byId('photo').value='';controls()}
const withDefault=(el,items,defaultLabel)=>{
  el.replaceChildren(new Option(defaultLabel,''),...items.map(([label,id])=>new Option(label,id)))
}
function choicesForModel(saved={}) {
  const model=catalogModels[Number(byId('model').value)]
  const selected=byId('model').value!==''
  const efforts=selected?model?.efforts || []:[], tiers=selected?model?.tiers || []:[]
  withDefault(byId('effort'),efforts.map(e=>[e,e]),'沿用')
  withDefault(byId('tier'),tiers.length?[['标准','__standard'],...tiers.map(e=>[e,e])]:[],'沿用')
  byId('effort').disabled=!efforts.length;byId('tier').disabled=!tiers.length
  byId('effort').value=saved.effort || '';byId('tier').value=saved.serviceTier || ''
}
byId('turnOptions').onclick=async()=>{
  const s=active
  if(!s) return
  try {
    const info=await rpc({op:'info',target:s.target,agent:s.agent,id:s.id})
    if(active!==s) return
    catalogModels=info.models
    const saved=choicesByChat.get(draftKey(s)) || {}
    withDefault(byId('model'),catalogModels.map((m,i)=>[(m.provider?m.provider+' / ':'')+m.label,String(i)]),'沿用原生模型')
    const i=catalogModels.findIndex(m=>m.model===saved.model && m.provider===saved.provider)
    byId('model').value=i>=0?String(i):'';choicesForModel(saved);byId('options').showModal()
  } catch(e) {notice(e.message)}
}
byId('model').onchange=()=>choicesForModel()
byId('options').onclose=()=>{
  if(!active) return
  const k=draftKey(active)
  if(byId('model').value==='') {choicesByChat.delete(k);return}
  const m=catalogModels[Number(byId('model').value)]
  choicesByChat.set(k,{model:m.model,provider:m.provider,effort:byId('effort').value || undefined,serviceTier:byId('tier').value || undefined})
}
byId('details').onclick=async()=>{
  const s=active,h=lastHistory || {}, usage=h.usage || {}
  if(!s) return
  const lines=[s.machine,s.agent,s.project]
  for(const [k,label] of Object.entries({prompt:'输入 token',output:'输出 token',window:'上下文窗口',cached:'缓存读取',ttftMs:'TTFT (ms)',tokensPerSecond:'解码 (tok/s)',cost:'估算费用 '+(usage.currency || ''),unpriced:'未计价调用'})) {
    if(usage[k]!=null) lines.push(label+'  '+Number(usage[k]).toLocaleString(undefined,{maximumFractionDigits:8}))
  }
  if(usage.prompt>0 && usage.cached!=null) lines.push('缓存命中  '+(100*usage.cached/usage.prompt).toFixed(1)+'%')
  byId('detailsText').textContent=lines.join('\n');byId('detailsPanel').showModal()
  try {
    const info=await rpc({op:'info',agent:s.agent,id:s.id,target:s.target})
    if(active!==s) return
    if(info.context?.contextWindow) lines.push('上下文窗口  '+info.context.contextWindow)
    if(info.context?.pressureTokens!=null) lines.push('最近上下文用量  '+info.context.pressureTokens)
    const goal=info.goal || h.goal
    if(goal) lines.push('目标  '+goal.objective+' · '+goal.status)
    if(info.plan || h.quota?.plan) lines.push('订阅  '+(info.plan || h.quota.plan))
    for(const item of info.limits || h.quota?.limits || []) lines.push((item.label || (item.windowDurationMins || '')+' 分钟')+'  '+item.usedPercent+'% 已用')
    lines.push(...info.notes || [])
    byId('detailsText').textContent=lines.join('\n')
  } catch(e) {byId('detailsText').textContent=lines.concat(e.message).join('\n')}
}
const updateFirst=()=>{const needs=['Antigravity','Claude Code'].includes(byId('createAgent').value)
  byId('firstLabel').hidden=!needs;byId('firstMessage').required=needs}
byId('createAgent').onchange=updateFirst
byId('newchat').onclick=()=>{
  byId('createHost').replaceChildren(...machines.filter(h=>h.online).map(h=>new Option(h.name,h.id)))
  if(machine!=='*') byId('createHost').value=machine
  byId('createHost').onchange=()=>{byId('projectPath').value='';updateProjects()};updateProjects();updateFirst();byId('create').showModal()
}
function updateProjects(){
  byId('paths').replaceChildren(...[...new Set(sessions.filter(s=>s.target===byId('createHost').value).map(s=>s.project).filter(Boolean))].sort().map(p=>new Option(p,p)))
}
byId('createForm').onsubmit=async e=>{
  e.preventDefault()
  const submit=e.submitter,target=byId('createHost').value,agent=byId('createAgent').value,project=byId('projectPath').value.trim()
  if(submit.disabled) return;submit.disabled=true
  try {
    const result=await rpc({op:'create',target,agent,project,text:byId('firstMessage').required?byId('firstMessage').value:''})
    byId('create').close();byId('firstMessage').value=''
    if(machine===target || machine==='*') {await loadList();select(sessions.find(s=>s.target===target && s.agent===agent && s.id===result.id) || {id:result.id,title:'新会话',target,agent,project,machine:machines.find(h=>h.id===target)?.name || target})}
    if(result.notice) notice(result.notice)
  } catch(e) {notice(e.message)} finally {submit.disabled=false}
}
textarea.oninput=controls
byId('composer').onsubmit=async e=>{
  e.preventDefault()
  if(byId('send').disabled || !active) return
  const s=active,text=textarea.value,op=byId('action').value,turn=owner.turn
  submitting=true;controls()
  try {
    const k=draftKey(s), file=attachments.get(k), options=op==='send' && !owner?.running?choicesByChat.get(k):undefined
    let images
    if(file) {
      const data=await new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(r.result.split(',')[1]);r.onerror=reject;r.readAsDataURL(file)})
      images=[{name:file.name,mediaType:file.type,data}]
    }
    const result=await rpc({op,agent:s.agent,id:s.id,target:s.target,text,expectedTurnId:turn,images,options})
    if(!result.accepted) throw Error('原生服务尚未确认')
    if(file===attachments.get(k)) attachments.delete(k)
    if(options) choicesByChat.delete(k)
    if(active===s) byId('photo').value=''
    if(active===s && textarea.value===text) textarea.value=''
    if(drafts.get(draftKey(s))===text) drafts.delete(draftKey(s))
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
