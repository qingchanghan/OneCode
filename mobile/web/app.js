import {meters,activityRuns,activitySteps,runSummary,unwrapCommand,parseQuestionReplies} from './conversation.mjs'
import {inline as inlineMarkdown, plainText, render as renderMarkdown, codeTokens} from './markdown.mjs'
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
let forceFollowNextRefresh = false, forceScrollToLatest = () => {}
// Unsent text per conversation, persisted so it survives reloads and app restarts.
const drafts = (() => {
  let saved = {}
  try { saved = JSON.parse(localStorage.getItem('harnessdesk.drafts') || '{}') } catch {}
  const map = new Map(Object.entries(saved))
  const persist = () => { try { localStorage.setItem('harnessdesk.drafts', JSON.stringify(Object.fromEntries([...map].filter(([,v]) => v && v.trim())))) } catch {} }
  return {get: k => map.get(k), has: k => !!(map.get(k) || '').trim(),
    set(k, v) { map.set(k, v); persist() }, delete(k) { map.delete(k); persist() }}
})()
let pendingTexts = []
// A sent message shows at once, dimmed, until the native record contains it.
function pendingBubble(text) {
  const el=node('div',null,'message user pending'), body=node('div',null,'body')
  body.append(node('p',text)); el.append(body); el.title='已送达原生服务，等待写入记录'
  return el
}
const attachments = new Map()
const choicesByChat = new Map()
const expandedGroups = new Map()
const visibleDetails = new Set()
const axes = ['host','agent','project']
const storedOrder = (localStorage.getItem('harnessdesk.groupOrder') || '').split(',').filter(axis => axes.includes(axis))
let order = storedOrder.length ? [...new Set(storedOrder)] : ['host','agent']
let grouped = false
let agentFilter = localStorage.getItem('harnessdesk.agentFilter') || ''
let lastHistory, nativeInfo, catalogModels = []
const groupLabels = {host:'机器', agent:'Agent', project:'项目'}
function updateNavigation() {
  byId('groups').hidden = !grouped
  byId('listTitle').textContent = grouped ? '分组浏览' : '最近会话'
  for (const b of byId('libraryTabs').children) {
    b.setAttribute('aria-pressed', String((b.dataset.view === 'groups') === grouped))
  }
  for (const b of byId('groups').children) {
    const i = order.indexOf(b.dataset.group)
    b.setAttribute('aria-pressed', String(i >= 0))
    b.textContent = (i < 0 ? '' : (i + 1) + ' · ') + groupLabels[b.dataset.group]
  }
}
updateNavigation()
for (const b of byId('libraryTabs').children) b.onclick = () => {
  grouped = b.dataset.view === 'groups'
  updateNavigation(); renderList()
  byId('sessions').scrollTop = 0
}
for (const b of byId('groups').children) b.onclick = () => {
  const axis = b.dataset.group
  if (!order.includes(axis)) order.push(axis)
  else if (order.length > 1) order = order.filter(x => x !== axis)
  localStorage.setItem('harnessdesk.groupOrder', order.join(','))
  updateNavigation(); renderList()
}
function renderAgentFilter() {
  const present=['Codex','DeepSeek Harness','Claude Code','Antigravity'].filter(a=>sessions.some(s=>s.agent===a))
  const bar=byId('agentFilter')
  if (bar.dataset.signature===present.join()+'|'+agentFilter) return
  bar.dataset.signature=present.join()+'|'+agentFilter
  const chip=(label,value,agent)=>{
    const b=node('button',null,'chip')
    b.type='button'
    if (agent) b.append(agentMark(agent))
    b.append(document.createTextNode(label))
    b.setAttribute('aria-pressed',String(agentFilter===value))
    b.onclick=()=>{
      agentFilter=agentFilter===value?'':value
      localStorage.setItem('harnessdesk.agentFilter',agentFilter)
      bar.dataset.signature='';renderList()
    }
    return b
  }
  const all=chip('全部','')
  all.setAttribute('aria-pressed',String(!agentFilter))
  bar.replaceChildren(all,...present.map(a=>chip(a,a,a)))
}
function agentMark(agent) {
  const icon = node('span', null, 'mark '+({'Codex':'codex','DeepSeek Harness':'dsh','Claude Code':'claude','Antigravity':'agy'}[agent] || 'unknown'))
  icon.setAttribute('aria-hidden','true')
  return icon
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
  const surface = document.querySelector('dialog[open]') || document.body
  surface.append(byId('notice'))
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
  byId('clearSearch').hidden = !q
  const hour=Date.now()-3600000, hiddenSet=hiddenChats()
  const matches=sessions.filter(s=>(!String(s.title).startsWith('新会话（尚无消息）') || s.updated>hour || q) &&
    (q || !hiddenSet.has(draftKey(s))) &&
    (!agentFilter || s.agent===agentFilter) &&
    (!q || [s.title,s.project,s.agent,s.machine].join(' ').toLowerCase().includes(q)))
  renderAgentFilter()
  function append(parent, rows, level, path) {
    if (grouped && level < order.length) {
      const groups=new Map(), axis=order[level]
      for (const s of rows) {
        const name=(axis==='host'?s.machine:axis==='project'?s.machine+' · '+(s.project || '无项目'):s[axis]) || '无项目'
        if (!groups.has(name)) groups.set(name,[])
        groups.get(name).push(s)
      }
      let groupIndex = 0
      for (const [name,items] of groups) {
        const key=JSON.stringify([machine,...path,[axis,name]]), d=node('details')
        d.open = !!q || (expandedGroups.get(key) ?? (groupIndex === 0))
        groupIndex++
        const heading = node('summary')
        if (axis === 'agent') heading.append(agentMark(name))
        const label = axis === 'project' ? (items[0].project || '无项目') : name
        heading.append(document.createTextNode(label + ' · ' + items.length))
        d.append(heading)
        d.ontoggle = () => { if (!q && d.isConnected) expandedGroups.set(key, d.open) }
        append(d,items,level+1,[...path,[axis,name]]);parent.append(d)
      }
      return
    }
    let day = ''
    const today = new Date(), yesterday = new Date()
    yesterday.setDate(today.getDate() - 1)
    for (const s of rows) {
      const date = s.updated > 0 ? new Date(s.updated) : null
      const label = date?.toDateString() === today.toDateString() ? '今天' :
        date?.toDateString() === yesterday.toDateString() ? '昨天' : '更早'
      if (!grouped && day !== label) { parent.append(node('h3',label,'day')); day = label }
      const row=node('button',null,'row'+(active && draftKey(active)===draftKey(s)?' selected':''))
      const copy = node('span', null, 'rowCopy')
      const context = [!grouped || !order.includes('agent') ? s.agent : null,
        !grouped || !order.includes('project') ? (s.project.split('/').filter(Boolean).pop() || '无项目') : null,
        !grouped || !order.includes('host') ? s.machine : null].filter(Boolean)
      copy.append(node('strong',spaced((s.title || s.id).trim().split('\n')[0])))
      if (context.length || drafts.has(draftKey(s))) {
        const small=node('small',context.join(' · '))
        if (drafts.has(draftKey(s))) small.prepend(node('b','草稿 ','draftTag'))
        copy.append(small)
      }
      const tile=node('span',null,'agentTile'+(s.running?' running':'')); tile.append(agentMark(s.agent))
      row.append(tile, copy)
      if (s.running) row.append(node('time','回复中','live'))
      else if (date) row.append(node('time', rowStamp(date)))
      row.setAttribute('aria-label', [s.title || s.id,s.agent,s.machine].join('，'))
      row.onclick=()=>select(s); parent.append(row)
    }
  }
  append(list,matches,0,[])
  if (!list.childNodes.length) list.append(node('p',q ? '没有匹配的会话' : '暂无会话','day'))
  if (!q && hiddenSet.size) {
    const more=node('button','显示已隐藏的 '+hiddenSet.size+' 条会话','showHidden');more.type='button'
    more.onclick=()=>{localStorage.removeItem('harnessdesk.hidden');renderList()}
    list.append(more)
  }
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
    byId('led').classList.toggle('on', unavailable.length < targets.length)
    renderList()
    if(!unavailable.length) try {localStorage.setItem('harnessdesk.catalog',JSON.stringify({machine:selected,sessions}))} catch {}
  } catch (e) {
    byId('location').textContent = e.message
    byId('led').classList.remove('on')
  } finally { listBusy = false }
}
function controls() {
  const selector = byId('action'), old = selector.value
  const choices = []
  if (active && owner?.connected && cursor === undefined) {
    const cli=['Claude Code','Antigravity'].includes(active.agent)   // one turn at a time through the CLI
    if (owner.running && !cli && (active.agent !== 'Codex' || owner.turn)) choices.push(['steer','引导当前轮'])
    if (!owner.running || active.agent === 'DeepSeek Harness' || cli) choices.push(['send',owner.running && !cli?'排到下一轮':'发送消息'])
  }
  selector.replaceChildren(...choices.map(([value,text]) => new Option(text,value)))
  const mode = owner?.running ? 'running' : 'idle'
  if (selector.dataset.mode === mode && choices.some(([val]) => val===old)) selector.value=old
  selector.dataset.mode = mode
  selector.hidden = choices.length < 2
  const photo=active && attachments.get(draftKey(active))
  const cliBusy=active && ['Claude Code','Antigravity'].includes(active.agent) && owner?.running
  byId('send').disabled = !choices.length || submitting || cliBusy || (!textarea.value.trim() && !photo)
  textarea.hidden=byId('send').hidden=byId('turnOptions').hidden=byId('photoPick').hidden=!choices.length
  byId('turnOptions').disabled=submitting || owner?.running
  byId('photoPick').firstElementChild.textContent=photo?'已选图片':'＋ 图片'
  byId('removePhoto').hidden=!choices.length || !photo
  const saved = active && choicesByChat.get(draftKey(active))
  const name = nativeInfo?.models?.find(m => m.model === (saved?.model || nativeInfo?.model))?.label || saved?.model || nativeInfo?.model
  byId('turnOptions').textContent = [name || '模型设置', optionLabel(saved?.effort || nativeInfo?.effort)].filter(Boolean).join(' · ') + ' ⌄'
  byId('stop').hidden = !(active && owner?.connected && owner?.running && cursor === undefined)
  // While a reply runs, stop is the main button until something is typed; then sending takes over.
  const typed=!!textarea.value.trim() || !!photo
  byId('stop').classList.toggle('primary', !byId('stop').hidden && !typed)
  byId('send').classList.toggle('quiet', !byId('stop').hidden && !typed)
  const live=document.querySelector('#breadcrumb .liveState')
  if (live) { live.textContent=owner?.running ? '正在回复' : owner?.connected ? '已连接' : ''; live.classList.toggle('on', !!owner?.running) }
  byId('send').textContent = selector.value === 'steer' ? '↱' : '↑'
  byId('send').setAttribute('aria-label',selector.selectedOptions[0]?.text || '发送消息')
  byId('composer').hidden = !choices.length
  byId('owner').textContent = cursor !== undefined ? '正在浏览历史页' : owner?.connected ? (owner.running ? '当前轮正在执行' : '') : owner?.detail || '正在连接…'
  textarea.placeholder = owner?.running && selector.value === 'steer' ? '引导当前轮…' : '发消息给 ' + (active?.agent || 'Agent')

}
function optionLabel(value) {
  return {minimal:'最小',low:'低',medium:'中',high:'高',xhigh:'极高',max:'最大',priority:'快速',fast:'快速',ultrafast:'超快'}[value] || value
}
byId('action').onchange = controls
function copyButton(getText,label='复制') {
  const b=node('button','复制','copy')
  b.type='button';b.title=label;b.setAttribute('aria-label',label)
  b.onclick=async e=>{
    e.stopPropagation()
    try {
      const text=getText()
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text)
      else {
        const area=node('textarea');area.value=text;document.body.append(area);area.select()
        document.execCommand('copy');area.remove()
      }
      b.textContent='已复制';b.classList.add('done')
      setTimeout(()=>{b.textContent='复制';b.classList.remove('done')},1400)
    } catch { notice('复制失败，请长按选择文本') }
  }
  return b
}
function codeBlock(language,text) {
  const box=node('div',null,'code')
  const head=node('div',null,'codehead')
  head.append(node('span',language || '代码'),copyButton(()=>text,'复制代码'))
  let body
  if (['diff','patch'].includes((language||'').toLowerCase())) body=patch(text)
  else {
    body=node('pre')
    for (const t of codeTokens(text,language)) body.append(t.kind ? node('span',t.text,'tok-'+t.kind) : document.createTextNode(t.text))
  }
  box.append(head,body)
  if ((language||'').toLowerCase()==='html') {
    const more=node('details');more.append(node('summary','HTML 预览'))
    more.ontoggle=()=>{if(more.open && !more.querySelector('iframe')) more.append(htmlPreview(text))}
    box.append(more)
  }
  return box
}
function markdown(parent,text) {
  if (!String(text).trim()) return
  renderMarkdown(parent,text,{codeBlock})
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

function disclosure(id,title,cls) {
  const d=node('details',null,cls)
  d.open=visibleDetails.has(id)
  d.append(node('summary',title))
  d.ontoggle=()=>{
    if (!d.isConnected) return
    if (d.open) visibleDetails.add(id)
    else visibleDetails.delete(id)
  }
  return d
}
// "06:26" today, "昨天 22:10", "11月30日 14:05" otherwise.
function replyStamp(ms) {
  const d=new Date(ms), now=new Date(), y=new Date(now); y.setDate(now.getDate()-1)
  const hm=d.toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false})
  if (d.toDateString()===now.toDateString()) return hm
  if (d.toDateString()===y.toDateString()) return '昨天 '+hm
  return (d.getFullYear()===now.getFullYear()?'':d.getFullYear()+'年')+(d.getMonth()+1)+'月'+d.getDate()+'日 '+hm
}
/// Under the last message of each reply: copy the whole reply as Markdown, and when it was written.
function addReplyFooters(nodes, runs) {
  let texts=[], last=null
  const close=()=>{
    if (last!=null && texts.length) {
      const el=nodes[last.index], foot=node('div',null,'replyFoot'), all=texts.join('\n\n')
      foot.append(copyButton(()=>all,'复制整段回复（Markdown）'))
      if (last.at) { const t=node('time',replyStamp(last.at)); t.title=new Date(last.at).toLocaleString('zh-CN'); foot.append(t) }
      el.append(foot); el.querySelector(':scope > .msgactions')?.remove()
    }
    texts=[]; last=null
  }
  runs.forEach((run,index)=>{
    if (run.process) return
    const e=run.items[0]
    if (e.kind==='user') close()
    else if (e.kind==='assistant') { texts.push(e.text); last={index,at:e.at} }
  })
  close()
  return nodes
}
// DeepSeek Harness reports finished background jobs as user-role messages; they are not the user speaking.
function backgroundNotice(event) {
  if (event.kind!=='user' || !(event.text||'').startsWith('background job ')) return null
  const m=event.text.match(/^background job (\S+) \((?:\w+): ([\s\S]*)\) finished \[status: ([^,\]]+)(?:, exit code: (-?\d+))?\]/)
  return m ? {job:m[1],command:m[2],status:m[3],code:m[4]} : {job:event.text.split(' ')[2]||'',command:'',status:'',code:undefined}
}
function noticeRow(notice,event) {
  const ok=notice.status==='completed' && (notice.code ?? '0')==='0'
  const short=notice.job.length>16 ? notice.job.slice(0,13)+'…' : notice.job
  const state=notice.status==='completed' ? '已完成' : notice.status==='failed' ? '失败' : notice.status
  const card=disclosure('notice'+event.at,['后台任务状态更新',short,state,notice.code!=null?'退出码 '+notice.code:null].filter(Boolean).join(' · '),'notice'+(ok?'':' failed'))
  if (notice.command) card.append(node('pre','$ '+notice.command))
  return card
}
function bylineNode(model) {
  const author=node('div',null,'byline'); author.append(agentMark(active.agent),document.createTextNode(active.agent))
  if (model) { const chip=node('span',prettyModel(model),'modelChip'); chip.title=model; author.append(chip) }
  return author
}
// "claude-opus-5-5" → "Claude Opus 5.5", "gpt-6.2-astra" → "GPT-6.2 Astra".
function prettyModel(raw) {
  const name=String(raw).split('/').pop()
  if (/^gpt-/i.test(name)) { const [,v,...rest]=name.split('-'); return 'GPT-'+v+rest.map(w=>' '+w[0].toUpperCase()+w.slice(1)).join('') }
  if (/^claude-/i.test(name)) {
    const parts=name.split('-').slice(1), words=parts.filter(x=>isNaN(+x)).map(w=>w[0].toUpperCase()+w.slice(1)), nums=parts.filter(x=>!isNaN(+x)&&x.length<=2)
    return ['Claude',...words].join(' ')+(nums.length?' '+nums.join('.'):'')
  }
  // Other families: "gemini-4-neon" → "Gemini 4 Neon".
  if (name!==name.toLowerCase() || name.includes(' ')) return name
  return name.split('-').map(w=>w ? w[0].toUpperCase()+w.slice(1) : w).join(' ')
}
// A space between Chinese and Latin letters or digits, as in most titles.
function spaced(text) {
  return text.replace(/([\u3400-\u9fff])([A-Za-z0-9])/g,'$1 $2').replace(/([A-Za-z0-9])([\u3400-\u9fff])/g,'$1 $2')
}
// 550.1M, 12.4K: readable at a glance.
function compactCount(n) {
  if (!Number.isFinite(n)) return String(n)
  for (const [scale,suffix] of [[1e9,'B'],[1e6,'M'],[1e3,'K']]) if (Math.abs(n)>=scale) return (n/scale).toFixed(n/scale<10?1:0).replace(/\.0$/,'')+suffix
  return n.toLocaleString()
}
// 45 秒, 3 分 12 秒, 28 小时 59 分.
function duration(ms) {
  if (ms<60000) return Math.round(ms/1000)+' 秒'
  if (ms<3600000) return Math.floor(ms/60000)+' 分 '+Math.round(ms%60000/1000)+' 秒'
  if (ms<86400000) return Math.floor(ms/3600000)+' 小时 '+Math.floor(ms%3600000/60000)+' 分'
  return Math.floor(ms/86400000)+' 天 '+Math.floor(ms%86400000/3600000)+' 小时'
}
// "3 分钟前"; under 今天 / 昨天 headings only the time, older rows the date.
function rowStamp(date) {
  const seconds=(Date.now()-date.getTime())/1000
  if (seconds<60) return '刚刚'
  if (seconds<3600) return Math.floor(seconds/60)+' 分钟前'
  const y=new Date(); y.setDate(y.getDate()-1)
  if (seconds<86400*2 && (date.toDateString()===new Date().toDateString() || date.toDateString()===y.toDateString()))
    return date.toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false})
  return date.toLocaleDateString('zh-CN',{month:'numeric',day:'numeric'})
}
function codeLike(text) {
  if (text.split("'--").length>4 || text.split(' --').length>5) return true
  const rows=text.split('\n').map(r=>r.trim()).filter(Boolean)
  if (rows.length<2 && text.length<=160) return false
  const t=text.trim()
  if ((t.startsWith('{')&&t.endsWith('}'))||(t.startsWith('[')&&t.endsWith(']'))) return true
  const logLike=rows.filter(r=>/^(\[|\$ |--|\+ )/.test(r)||/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(r)||/\b(INFO|WARN|WARNING|ERROR|DEBUG|Traceback)\b/.test(r)).length
  return logLike>=rows.length*0.4
}
function timelineItems(events,start) {
  let awaitingByline = true
  const runs=activityRuns(events,start)
  // The agent's name heads its turn, above its tool steps; its model is the first one a reply names.
  const modelAfter=index=>{
    for (let i=index;i<runs.length;i++) {
      const items=runs[i].items
      if (!runs[i].process && items[0].kind==='user' && !backgroundNotice(items[0])) return null
      const found=items.find(e=>e.kind==='assistant' && e.model)
      if (found) return found.model
    }
    return null
  }
  return addReplyFooters(runs.map((run,index)=>{
    if (!run.process) {
      const event=run.items[0]
      const notice=backgroundNotice(event)
      if (notice) { awaitingByline=true; return noticeRow(notice,event) }
      const qa=parseQuestionReplies(event)
      if (qa) {
        awaitingByline=true
        const wrap=node('div',null,'qaTurn')
        const card=node('div',null,'qaCard')
        const head=node('div',null,'qaHead')
        head.append(node('strong',(current?.agent || 'Agent')+' 提问'), node('span','✓ 已回答','qaBadge'))
        card.append(head)
        for (const p of qa) card.append(node('p',p.question,'qaQ'))
        wrap.append(card)
        const ans=qa.map(p=>p.answer).filter(Boolean).join('\n')
        if (ans) wrap.append(renderEvent({...event, text:ans}))
        return wrap
      }
      if (event.kind==='user') awaitingByline=true
      const showsByline = event.kind==='assistant' && awaitingByline
      if (showsByline) awaitingByline=false
      return renderEvent({...event, showsByline, bylineModel: showsByline ? modelAfter(index) : null})
    }
    const leading=awaitingByline ? bylineNode(modelAfter(index)) : null
    awaitingByline=false
    const steps=activitySteps(run)
    const ms=run.items[0].turnDurationMs
    const failed=steps.some(({results,event})=>['failed','error','declined'].includes(results[results.length-1]?.toolStatus || event.toolStatus))
    const seconds=ms!=null ? duration(ms) : null
    const card=disclosure('run'+run.id,[runSummary(steps),failed?'有失败':null,seconds].filter(Boolean).join(' · '),'process')
    if (failed) card.classList.add('failed')
    for (const {id,event,results} of steps) {
      if (event.activityType === 'clock') continue
      const label=({diff:'编辑',goal:'目标',tool:'命令',summary:'思考',result:'工具结果'})[event.activityType || event.kind] || '步骤'
      const named=event.kind==='tool' && event.toolName
      const lowerTool=String(event.toolName || '').toLowerCase()
      const isTodo=lowerTool.includes('todo') || lowerTool.includes('plan')
      const parsed=event.command ? unwrapCommand(event.command, event.subject) : null
      let title=(event.summary && !/@exec|tools\./.test(event.summary) ? event.summary : null) || parsed?.title || event.subject || (named ? '' : event.text) || label
      title=String(title).split('\n').find(l=>l.trim()) || label
      if (event.kind==='summary') title=title.replace(/^#+\s*/,'').replace(/\*\*|__|`/g,'')
      const msStep=(event.at && results[results.length-1]?.at >= event.at) ? results[results.length-1].at - event.at : null
      const durTag=msStep>=5000 ? duration(msStep) : ''
      const tagLabel=isTodo ? '待办' : parsed?.kind==='wait' ? '等待' : event.diff || event.activityType==='diff' || /edit|write|patch/.test(lowerTool) ? '编辑' : /read|view/.test(lowerTool) ? '读取' : /grep|glob|search|find/.test(lowerTool) ? '搜索' : label
      const delta=event.diff && (event.added || event.removed) ? `${event.added ? '+'+event.added : ''} ${event.removed ? '−'+event.removed : ''}`.trim() : ''
      const detail=disclosure('step'+id,[tagLabel, title.slice(0,90), delta, durTag].filter(Boolean).join(' · '))
      const status=results[results.length-1]?.toolStatus || event.toolStatus
      if (event.activityType === 'diff' || event.diff) {
        detail.append(patch(event.diff || [event.text,...results.map(r=>r.text)].filter(Boolean).join('\n')))
      } else if (event.kind === 'summary') {
        // Reasoning summaries read as Markdown prose beside a thin rule, not monospace logs.
        const prose=node('div',null,'reasoningProse')
        markdown(prose,event.text)
        detail.append(prose)
      } else {
        const cleanCmd=parsed ? (parsed.shell ? '$ '+parsed.shell : null) : (event.subject && !/@exec|tools\./.test(event.subject) ? event.subject : null)
        const own=named && (event.text===event.toolName || event.text===event.command || event.text===event.subject) ? null : event.text
        const out=[own,...results.map(r=>r.text)].filter(Boolean).join('\n')
        const box=node('div',null,'stepBox')
        if (cleanCmd) {
          const bar=node('div',null,'stepCmd')
          const pre=node('pre',cleanCmd)
          const wrapBtn=node('button','换行','wrapToggle'); wrapBtn.type='button'
          wrapBtn.onclick=()=>{const on=box.classList.toggle('wrap'); wrapBtn.classList.toggle('on',on)}
          bar.append(pre,wrapBtn,copyButton(()=>parsed?.shell || cleanCmd,'复制命令'))
          box.append(bar)
        }
        if (out) {
          const lines=out.split('\n'), m=out.slice(-400).match(/(?:\[exit code:\s*(-?\d+)\]|(?:Exit code|exit code|exited with code):\s*(-?\d+))/)
          const code=m ? Number(m[1] ?? m[2]) : null
          const bad=status==='failed' || (code!=null && code!==0)
          const tag=code!=null ? '输出 · exit '+code : bad ? '输出 · 失败' : status==='inProgress' ? '输出 · 进行中' : status==='completed' ? '输出 · exit 0' : '输出'
          const outWrap=disclosure('out'+id,tag+' · '+lines.length+' 行','toolOut'+(bad?' failed':code===0?' ok':''))
          const limit=12, long=lines.length>limit
          const pre=node('pre',long ? lines.slice(0,limit).join('\n') : out,long ? 'folded' : '')
          outWrap.append(pre)
          if (long) {
            const more=node('button','展开剩余 '+(lines.length-limit)+' 行','moreOut'); more.type='button'
            more.onclick=()=>{const open=pre.classList.toggle('folded'); pre.textContent=open ? lines.slice(0,limit).join('\n') : out; more.textContent=open ? '展开剩余 '+(lines.length-limit)+' 行' : '收起'}
            outWrap.append(more)
          }
          box.append(outWrap)
        }
        detail.append(box)
      }
      card.append(detail)
    }
    if (!leading) return card
    // A <details> hides everything but its summary when closed, so the byline sits outside it.
    const head=node('div',null,'turnHead'); head.append(leading,card)
    return head
  }), runs)
}
function drawTasks(todos) {
  const dock = byId('taskDock')
  if (!dock) return
  if (!Array.isArray(todos) || !todos.length) { dock.hidden = true; dock.replaceChildren(); return }
  const done = todos.filter(t => t.status === 'completed' || t.status === 'done').length
  const active = todos.filter(t => t.status === 'in_progress' || t.status === 'inProgress').length
  const pending = todos.length - done - active
  const summary = done === todos.length ? `${done} 全部完成`
    : [done && `${done} 已完成`, active && `${active} 进行中`, pending && `${pending} 待开始`].filter(Boolean).join(' · ')
  const det = node('details', null, 'taskdock')
  if (done < todos.length) det.open = true
  const sum = node('summary', null, 'taskhead')
  sum.append(node('strong', '任务'), node('span', summary, 'tasksum'))
  det.append(sum)
  const list = node('div', null, 'tasklist')
  for (const t of todos) {
    const cls = t.status === 'completed' || t.status === 'done' ? 'done'
      : t.status === 'in_progress' || t.status === 'inProgress' ? 'active' : 'pending'
    const row = node('div', null, 'taskrow ' + cls)
    row.append(node('span', '', 'taskdot'), node('span', t.content, 'tasktext'))
    list.append(row)
  }
  det.append(list)
  dock.replaceChildren(det)
  dock.hidden = false
}

function drawMeters() {
  const panels=meters(lastHistory,nativeInfo)
  const meter=byId('meter'), signature=JSON.stringify(panels)
  if (meter.dataset.signature===signature) return
  meter.dataset.signature=signature
  meter.replaceChildren(...panels.map(p=>{
    const button=node('button',p.summary)
    button.setAttribute('aria-label',p.title+'，'+p.summary)
    button.onclick=()=>{
      byId('metricTitle').textContent=p.title
      byId('metricRows').replaceChildren(...p.rows.map(([key,value])=>{
        const row=node('div');row.append(node('dt',key),node('dd',value));return row
      }))
      byId('metricPanel').showModal()
    }
    return button
  }))
}
function patch(text) {
  const pre=node('pre',null,'patch')
  for (const line of text.split('\n')) {
    const type=line.startsWith('+') && !line.startsWith('+++') ? 'added' :
      line.startsWith('-') && !line.startsWith('---') ? 'removed' : ''
    pre.append(node('span',line+'\n',type))
  }
  return pre
}
byId('viewChanges').onclick=()=>{
  byId('patches').replaceChildren(...(lastHistory?.items || []).filter(e=>e.activityType==='diff').map(e=>patch(e.text)))
  byId('detailsPanel').close()
  byId('changes').showModal()
}
function renderEvent(event) {
  const goal = event.kind==='user' && /^<goal_round>[\s\S]*<\/goal_round>$/.test((event.text||'').trim())
  if (goal) {
    // Automatic goal continuation from the native client: a marker, not a typed message.
    const round=(event.text.match(/^Round:\s*(\S+)/m)||[])[1]
    const chip=node('div','↻ 自动继续目标'+(round?' · 第 '+round+' 轮':''),'goalRound'); chip.title=event.text
    return chip
  }
  const el = node('div',null,'message '+(event.kind==='user'?'user':'assistant'))
  if (event.kind === 'assistant' && event.showsByline !== false) el.append(bylineNode(event.bylineModel ?? event.model))
  const body = node('div',null,'body')
  const shown=event.kind==='user' ? displayText(event) : event.text
  // Pasted logs, argv dumps and JSON read as code.
  if (event.kind==='user' && codeLike(shown)) { body.classList.add('pasted'); body.append(node('pre',shown)) }
  else markdown(body,shown)
  el.append(body)
  const thread=active
  for(const ref of event.images || []) {
    const open=node('button','查看'+(ref.name || '图片'))
    open.type='button'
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
  const source=event.kind==='user' ? displayText(event) : event.text
  const actions=node('div',null,'msgactions')
  actions.append(copyButton(()=>source,'复制原文'))
  const asText=node('button','纯文本','copy');asText.type='button'
  asText.onclick=async()=>{try{await navigator.clipboard.writeText(plainText(source));notice('已复制纯文本')}catch{notice('复制失败')}}
  actions.append(asText)
  const compose=text=>{
    if(!owner?.connected || textarea.hidden) {notice('这条会话现在不能发送');return}
    textarea.value=textarea.value.trim()?textarea.value+'\n'+text:text
    textarea.dispatchEvent(new Event('input'));textarea.focus()
    textarea.setSelectionRange(textarea.value.length,textarea.value.length)
  }
  const quote=node('button','引用','copy');quote.type='button';quote.title='引用到输入框'
  quote.onclick=e=>{e.stopPropagation();compose(source.split('\n').map(l=>'> '+l).join('\n')+'\n\n')}
  actions.append(quote)
  if(event.kind==='user') {
    const edit=node('button','重新编辑','copy');edit.type='button'
    edit.onclick=e=>{e.stopPropagation();compose(source)}
    actions.append(edit)
  }
  el.append(actions)
  return el
}
function displayText(event) {
  const value=(event.text || '').trim()
  const open='<send_user_message_question_reply>', close='</send_user_message_question_reply>'
  if (value.startsWith(open) && value.endsWith(close)) {
    try {
      const rows=JSON.parse(value.slice(open.length,-close.length))
      const pairs=rows.map(r=>r && typeof r.question==='string' && typeof r.answer==='string' ? r.question+'\n'+r.answer : null)
      if (pairs.length && pairs.every(Boolean)) return pairs.join('\n\n')
    } catch {}
  }
  return event.text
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
    const follow = forceFollowNextRefresh || !latestSignature || timeline.scrollHeight-timeline.scrollTop-timeline.clientHeight<90
    if (requested===undefined) forceFollowNextRefresh = false
    if (sig!==latestSignature) {
      byId('events').replaceChildren(...timelineItems(data.items, data.start))
      if(!byId('findbar').hidden && byId('findText').value) byId('findText').dispatchEvent(new Event('input'))
      const recorded=new Set(data.items.filter(e=>e.kind==='user').slice(-6).map(e=>displayText(e).trim()))
      pendingTexts=pendingTexts.filter(p=>!recorded.has(p.text.trim()) && Date.now()-p.at<120000)
      if(requested===undefined) for(const p of pendingTexts) if(p.key===draftKey(s)) byId('events').append(pendingBubble(p.text))
      if (requested===undefined && follow) timeline.scrollTop=timeline.scrollHeight
      latestSignature=sig
    }
    lastHistory=data;pageStart=data.start
    byId('older').hidden=!data.start
    byId('latest').hidden=requested===undefined
    drawTasks(h.todos)
    drawMeters()
    if (requested===undefined && follow) requestAnimationFrame(()=>{timeline.scrollTop=timeline.scrollHeight})
  } catch(e) {if(active===s) notice(e.message)}
  finally {await status;loadingPage=false;clearTimeout(followTimer)
    if(active && !document.hidden) followTimer=setTimeout(()=>refresh(),active!==s || requested!==cursor?0:!requested && lastHistory?.revision?300:3000)
  }
}
function select(s) {
  if(active) drafts.set(draftKey(active),textarea.value)
  active=s;owner=null;nativeInfo=null;visibleDetails.clear();cursor=undefined;latestSignature='';lastHistory=null;byId('photo').value=''
  textarea.value=drafts.get(draftKey(s))||''
  byId('events').replaceChildren()
  byId('older').hidden=true;byId('latest').hidden=true;byId('meter').textContent='';delete byId('meter').dataset.signature
  for(const id of ['chathead','foot']) byId(id).hidden=false
  byId('empty').hidden=true
  byId('title').textContent=spaced(String(s.title||s.id))
  // Agent, machine and folder as matching chips, the connection state last.
  const crumbs=byId('breadcrumb'); crumbs.replaceChildren()
  for (const text of [s.agent,s.machine,(s.project||'').split('/').filter(Boolean).pop()].filter(Boolean)) crumbs.append(node('span',text,'crumb'))
  crumbs.append(node('span','','liveState'))
  document.body.classList.add('open')
  renderList();controls();void refresh()
  rpc({op:'info',agent:s.agent,id:s.id,target:s.target}).then(info => {
    if (active === s) { nativeInfo = info; controls(); drawMeters() }
  }).catch(() => {})
}
byId('back').addEventListener('click',()=>byId('findClose').click())
byId('back').onclick=()=>{document.body.classList.remove('open');if(active) drafts.set(draftKey(active),textarea.value);active=null;void loadList()}
byId('reload').onclick=loadList
byId('older').onclick=()=>{cursor=pageStart;latestSignature='';controls();void refresh()}
byId('latest').onclick=()=>{cursor=undefined;latestSignature='';controls();void refresh()}
byId('search').oninput=renderList
byId('clearSearch').onclick=()=>{byId('search').value='';renderList();byId('search').focus()}
byId('copyChat').onclick=async()=>{
  const rows=(lastHistory?.items || []).filter(e=>['user','assistant'].includes(e.kind) && !e.activityType)
  if(!rows.length) {notice('本页没有可复制的消息');return}
  const text=rows.map(e=>(e.kind==='user'?'**用户**':'**'+active.agent+'**')+'\n\n'+(e.kind==='user'?displayText(e):e.text)).join('\n\n---\n\n')
  try {await navigator.clipboard.writeText(text);notice('已复制本页对话')} catch {notice('复制失败，请长按选择文本')}
}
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
textarea.addEventListener('paste', e => {
  const item = [...(e.clipboardData?.items || [])].find(i => i.kind === 'file' && i.type.startsWith('image/'))
  if (!item || !active) return
  const file = item.getAsFile()
  if (!file) return
  e.preventDefault()
  attachments.set(draftKey(active), file)
  controls()
})
const withDefault=(el,items,defaultLabel)=>{
  el.replaceChildren(new Option(defaultLabel,''),...items.map(([label,id])=>new Option(label,id)))
}
function effectiveModel() {
  const value = byId('model').value
  if (value !== '') return catalogModels[Number(value)]
  return catalogModels.find(m => m.model === nativeInfo?.model && (!nativeInfo.provider || m.provider === nativeInfo.provider))
    || catalogModels.find(m => m.isDefault)
}
function choicesForModel(saved={}) {
  const model=effectiveModel()
  const efforts=model?.efforts || [], tiers=model?.tiers || []
  withDefault(byId('effort'),efforts.map(e=>[optionLabel(e),e]),'沿用')
  withDefault(byId('tier'),tiers.length?[['标准','__standard'],...tiers.map(e=>[optionLabel(e),e])]:[],'沿用')
  byId('effort').parentElement.hidden=!efforts.length;byId('tier').parentElement.hidden=!tiers.length
  byId('effort').value=saved.effort || '';byId('tier').value=saved.serviceTier || ''
}
byId('turnOptions').onclick=async()=>{
  const s=active
  if(!s) return
  try {
    const info=await rpc({op:'info',target:s.target,agent:s.agent,id:s.id})
    if(active!==s) return
    nativeInfo=info; catalogModels=info.models || []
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
  const m=effectiveModel()
  if(!m || ![byId('model'),byId('effort'),byId('tier')].some(el=>el.value)) {choicesByChat.delete(k);controls();return}
  choicesByChat.set(k,{model:m.model,provider:m.provider,effort:byId('effort').value || undefined,serviceTier:byId('tier').value || undefined});controls()
}
byId('details').onclick=async()=>{
  const s=active,h=lastHistory || {}, usage=h.usage || {}
  if(!s) return
  byId('viewChanges').hidden=!h.items?.some(e=>e.activityType==='diff')
  const lines=[s.machine,s.agent,s.project]
  for(const [k,label] of Object.entries({prompt:'输入 token',output:'输出 token',window:'上下文窗口',cached:'缓存读取',ttftMs:'TTFT (ms)',tokensPerSecond:'解码 (tok/s)',cost:'估算费用 '+(usage.currency || ''),unpriced:'未计价调用'})) {
    if(usage[k]!=null) lines.push(label+'  '+(k==='cost'||k==='price'?Number(usage[k]).toLocaleString(undefined,{maximumFractionDigits:4}):compactCount(Number(usage[k]))))
  }
  if(usage.prompt>0 && usage.cached!=null) lines.push('缓存命中  '+(100*usage.cached/usage.prompt).toFixed(1)+'%')
  byId('renameChat').hidden=!owner?.connected
  byId('detailsText').textContent=lines.join('\n');byId('detailsPanel').showModal()
  try {
    const info=await rpc({op:'info',agent:s.agent,id:s.id,target:s.target})
    if(active!==s) return
    if(info.context?.contextWindow) lines.push('上下文窗口  '+compactCount(info.context.contextWindow))
    if(info.context?.pressureTokens!=null) lines.push('最近上下文用量  '+compactCount(info.context.pressureTokens)+(info.context.contextWindow?'（'+Math.round(100*info.context.pressureTokens/info.context.contextWindow)+'%）':''))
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
  byId('createHost').onchange=()=>{byId('projectPath').value='';updateProjects()};byId('projectPath').value='';updateProjects();updateFirst();drawAgentCards();byId('create').showModal()
}
function updateProjects(){
  const here=sessions.filter(s=>s.target===byId('createHost').value && s.project).sort((a,b)=>b.updated-a.updated)
  const recent=[...new Set(here.map(s=>s.project))]
  byId('paths').replaceChildren(...[...recent].sort().map(p=>new Option(p,p)))
  if(!byId('projectPath').value && recent[0]) byId('projectPath').value=recent[0]
  // Most recently used projects on this machine, one tap to choose.
  const box=byId('recentProjects'); box.replaceChildren()
  for(const path of recent.slice(0,6)) {
    const b=node('button',null,'projectChip'+(byId('projectPath').value===path?' on':'')); b.type='button'
    // Keep the end of long paths, where the distinguishing folders are.
    b.append(node('strong',path.split('/').filter(Boolean).pop()||path),node('small',path.length>52?'…'+path.slice(-51):path))
    b.title=path
    b.onclick=()=>{byId('projectPath').value=path;updateProjects()}
    box.append(b)
  }
}
function drawAgentCards(){
  const box=byId('agentCards'), select=byId('createAgent'); box.replaceChildren()
  for(const option of select.options) {
    const b=node('button',null,'agentCard'+(select.value===option.value?' on':'')); b.type='button'
    b.setAttribute('role','radio'); b.setAttribute('aria-checked',String(select.value===option.value))
    b.append(agentMark(option.value),node('span',option.value))
    b.onclick=()=>{select.value=option.value;updateFirst();drawAgentCards()}
    box.append(b)
  }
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
textarea.addEventListener('input',()=>{if(active) drafts.set(draftKey(active),textarea.value)})
textarea.oninput=()=>{
  textarea.style.height='auto'
  textarea.style.height=Math.min(textarea.scrollHeight,160)+'px'
  controls()
}
textarea.onkeydown=e=>{
  if (e.key!=='Enter' || e.shiftKey || e.altKey || e.isComposing) return
  if (!matchMedia('(pointer:fine)').matches) return
  e.preventDefault()
  if (!byId('send').disabled) byId('composer').requestSubmit()
}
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
    if(active===s && textarea.value===text) {textarea.value=''; textarea.style.height=''}
    if(drafts.get(draftKey(s))===text) drafts.delete(draftKey(s))
    if(text.trim()) {
      pendingTexts.push({key:draftKey(s),text,at:Date.now()})
      if(active===s) byId('events').append(pendingBubble(text))
    }
    if(active===s) forceScrollToLatest()
    if(op!=='send') notice(op==='steer'?'已送达当前轮':'已加入队列')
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
    localStorage.removeItem('harnessdesk.catalog')
    await configure(u.hash.slice(1));byId('pairurl').value='';byId('pair').close();await loadList()
  } catch(e){notice(e.message)}
}
let fragment=location.hash.slice(1)
if(fragment) history.replaceState(null,'',location.pathname)
try {
  await configure(fragment || localStorage.getItem(storageKey) || '')
  // Show the last list at once; the relay answer replaces it.
  try {
    const saved=JSON.parse(localStorage.getItem('harnessdesk.catalog') || 'null')
    if(saved?.machine===machine && Array.isArray(saved.sessions)) {sessions=saved.sessions;renderList()}
  } catch {}
  await loadList()
} catch {byId('pair').showModal()}
setInterval(()=>{if(!document.hidden && key && !byId('pair').open){if(active) void refresh();else void loadList()}},4500)
document.addEventListener('visibilitychange',()=>{if(!document.hidden && key){if(active) void refresh();else void loadList()}})

// Keep the newest message in view when the composer or meters change height.
{
  const timeline=byId('timeline')
  let pinned=true
  const jump=node('button','↓','jumpLatest');jump.type='button';jump.hidden=true;jump.setAttribute('aria-label','回到最新')
  jump.onclick=()=>{pinned=true;jump.hidden=true;timeline.scrollTo({top:timeline.scrollHeight,behavior:'smooth'})}
  forceScrollToLatest=()=>{
    cursor=undefined
    pinned=true
    forceFollowNextRefresh=true
    jump.hidden=true
    const dist=timeline.scrollHeight-timeline.scrollTop-timeline.clientHeight
    timeline.scrollTo({top:timeline.scrollHeight,behavior:dist>120?'smooth':'auto'})
    requestAnimationFrame(()=>{if(pinned && cursor===undefined) timeline.scrollTop=timeline.scrollHeight})
  }
  byId('chat').append(jump)
  timeline.addEventListener('scroll',()=>{
    pinned=timeline.scrollHeight-timeline.scrollTop-timeline.clientHeight<90
    jump.hidden=pinned || cursor!==undefined
  })
  new ResizeObserver(()=>{if(pinned && cursor===undefined) timeline.scrollTop=timeline.scrollHeight}).observe(timeline)
}

byId('stop').onclick=async()=>{
  if(!active) return
  const s=active, b=byId('stop')
  b.disabled=true
  try {
    await rpc({op:'interrupt',agent:s.agent,id:s.id,target:s.target,expectedTurnId:owner?.turn})
    notice('已请求停止当前轮')
  } catch(e) {notice(e.message)} finally {b.disabled=false;void refresh()}
}

// Find in conversation: highlights the matching message and steps through matches, newest first.
{
  const bar=byId('findbar'), input=byId('findText'), count=byId('findCount')
  let hits=[], at=0
  const clear=()=>document.querySelectorAll('.message.findHit').forEach(e=>e.classList.remove('findHit'))
  const show=()=>{
    clear()
    count.textContent=input.value.trim()?(hits.length?`${at+1}/${hits.length}`:'无结果'):''
    const el=hits[at]; if(!el) return
    el.classList.add('findHit'); el.scrollIntoView({block:'center',behavior:'smooth'})
  }
  const search=()=>{
    const q=input.value.trim().toLowerCase()
    hits=q?[...document.querySelectorAll('#events .message')].filter(e=>e.textContent.toLowerCase().includes(q)):[]
    at=Math.max(0,hits.length-1); show()
  }
  input.oninput=search
  input.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();if(hits.length){at=(at-1+hits.length)%hits.length;show()}} if(e.key==='Escape') byId('findClose').click()}
  byId('findPrev').onclick=()=>{if(hits.length){at=(at-1+hits.length)%hits.length;show()}}
  byId('findNext').onclick=()=>{if(hits.length){at=(at+1)%hits.length;show()}}
  byId('findOpen').onclick=()=>{bar.hidden=false;input.focus();if(input.value) search()}
  byId('findClose').onclick=()=>{bar.hidden=true;input.value='';hits=[];clear();count.textContent=''}
}
// Rename writes the new title back to the native session.
byId('renameChat').onclick=async()=>{
  if(!active) return
  const s=active, title=prompt('新标题会写回原生会话',s.title||'')
  if(title==null || !title.trim() || title.trim()===s.title) return
  try {
    await rpc({op:'rename',agent:s.agent,id:s.id,target:s.target,text:title.trim()})
    s.title=title.trim(); if(active===s) byId('title').textContent=spaced(String(s.title))
    byId('detailsPanel').close(); notice('已重命名'); void loadList()
  } catch(e) {notice(e.message)}
}

// Hidden from OneCode's list only; search still finds them.
function hiddenChats() {try {return new Set(JSON.parse(localStorage.getItem('harnessdesk.hidden')||'[]'))} catch {return new Set()}}
byId('hideChat').onclick=()=>{
  if(!active) return
  const all=hiddenChats(); all.add(draftKey(active))
  localStorage.setItem('harnessdesk.hidden',JSON.stringify([...all]))
  byId('detailsPanel').close(); byId('back').click(); notice('已从列表隐藏')
}

// Settings: reachable machines, hidden conversations, forget this device.
byId('settingsOpen').onclick=async()=>{
  const list=byId('settingsMachines'); list.replaceChildren(node('p','正在读取机器…','hint'))
  byId('settingsPanel').showModal()
  try {await refreshHosts()} catch {}
  list.replaceChildren(...machines.map(m=>{
    const row=node('div',null,'machineRow')
    const dot=node('span',null,'led'+(m.online?' on':''))
    const count=sessions.filter(s=>s.target===m.id).length
    row.append(dot,node('span',m.name),node('small',m.online?count+' 个会话':'离线'))
    return row
  }))
  try {byId('settingsRelay').textContent='通过中转 '+new URL(location.href).host+' 连接。'} catch {}
  const hidden=hiddenChats().size
  byId('settingsShowHidden').textContent='显示已隐藏的会话（'+hidden+' 条）'; byId('settingsShowHidden').disabled=!hidden
}
byId('settingsShowHidden').onclick=()=>{localStorage.removeItem('harnessdesk.hidden');renderList();byId('settingsPanel').close()}
byId('settingsUnpair').onclick=()=>{
  if(!confirm('断开此设备？之后需要重新配对。')) return
  for(const k of [storageKey,'harnessdesk.catalog','harnessdesk.drafts','harnessdesk.hidden']) localStorage.removeItem(k)
  if(window.OneCodeNative?.unpair) {window.OneCodeNative.unpair();return}
  location.replace(location.origin+'/')
}
