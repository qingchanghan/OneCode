const present = n => typeof n === 'number' && Number.isFinite(n)
const number = n => n.toLocaleString('zh-CN',{maximumFractionDigits:1})
const pct = r => r > 0 && r < .005 ? '<1%' : r < 1 && r >= .995 ? '>99%' : Math.round(100*r)+'%'
const compact = n => Intl.NumberFormat('en',{notation:'compact',maximumFractionDigits:1}).format(n)
const tok = n => number(n)+' tok'
const duration = ms => ms < 60000 ? number(ms/1000)+' 秒' : Math.floor(ms/60000)+' 分 '+Math.floor(ms%60000/1000)+' 秒'
const cachedNames = {input:'未缓存输入',cacheRead:'缓存读取',cacheWrite:'缓存写入',cacheWriteUnknown:'缓存写入 · 时长未知',cacheWrite5m:'缓存写入 · 5 分钟',cacheWrite1h:'缓存写入 · 60 分钟',output:'输出'}
export function meters(history,info) {
  const m=history?.metrics || {}, u=history?.usage || {}, a=m.activity || {}, t=m.tokens || {}, c=m.context || {}
  const panels=[]
  function panel(title,summary,rows) {
    if (rows.length) panels.push({title,summary:summary || title,rows})
  }
  const activity=[]
  function add(rows,label,value,format=number) {
    if (present(value)) rows.push([label,format(value)])
  }
  add(activity,'轮次',a.turns); add(activity,'模型步数',a.steps)
  add(activity,'模型用时',a.llmMs,duration); add(activity,'工具用时',a.toolMs,duration)
  if (a.llmMs == null) add(activity,'已记录轮次总用时',a.turnMs,duration)
  const ttft=a.ttftSteps>0 && present(a.ttftMs) ? a.ttftMs/a.ttftSteps : u.ttftMs
  const tps=a.decodeMs>0 && present(a.decodeTokens) ? a.decodeTokens*1000/a.decodeMs : u.tokensPerSecond
  const approx=a.decodeBasis==='response' ? '≈ ' : ''
  add(activity,'平均首 Token 延迟',ttft,duration); add(activity,approx?'输出速度（含首 Token 等待）':'输出速度',tps,n=>approx+number(n)+' tok/s')
  panel('会话统计',present(a.turns)?a.turns+' 轮':present(tps)?number(tps)+' tok/s':null,activity)

  const tokens=[], total=t.total ?? (present(u.prompt) && present(u.output) ? u.prompt+u.output : null)
  const counts=t.counts || {}, read=counts.cacheRead ?? u.cached, prompt=t.prompt ?? u.prompt
  add(tokens,'累计用量',total,tok)
  if (present(read) && prompt>0 && read<=prompt) tokens.push(['缓存命中',pct(read/prompt)])
  const currency=t.currency || u.currency
  const money=n=> (currency || '')+' '+n.toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:n>0 && n<.01?5:2})
  for (const [key,label] of Object.entries(cachedNames)) {
    if (!present(counts[key])) continue
    const fee=t.fees?.[key], missing=t.missing?.includes(key)
    const detail=[tok(counts[key]), present(fee) && currency ? money(fee) : '', missing ? '部分未计价' : ''].filter(Boolean)
    tokens.push([label,detail.join(' · ')])
  }
  if (!Object.keys(counts).length) {
    add(tokens,'输入',u.prompt,tok);add(tokens,'未缓存输入',u.fresh,tok);add(tokens,'缓存读取',read,tok);add(tokens,'输出',u.output,tok)
  }
  if (currency) add(tokens,'估算费用',t.cost ?? u.cost,n=>money(n)+((t.unpriced ?? u.unpriced)>0?'（部分未计入）':''))
  panel('Token 用量',present(total)?compact(total)+' tok':null,tokens)

  const context=[], window=c.window ?? info?.context?.contextWindow ?? u.window
  const reported=[info?.context?.projectedTokens,info?.context?.pressureTokens].filter(n=>n>0)
  const parts=[c.systemTokens,c.toolsTokens,c.messageTokens]
  const sum=parts.filter(present).reduce((x,y)=>x+y,0)
  const used=c.used>0 ? c.used : reported[0] ?? (sum>0 ? sum : c.used)
  const estimated=c.source==='composition' || (sum>0 && !(c.used>0) && !reported.length)
  const ratio=window>0 && present(used) ? Math.min(1,used/window) : null
  add(context, estimated?'按当前分项估算':c.projected?'预计下次输入':'最近上下文用量',used,tok)
  add(context,'上下文窗口',window,tok)
  for(const [i,label] of ['系统提示词','工具定义','对话消息'].entries()) add(context,label,parts[i],n=>'≈ '+tok(n))
  panel('上下文占用',ratio!=null?'上下文 '+(estimated?'≈':'')+pct(ratio):null,context)
  return panels
}

export function activityRuns(events,start) {
  const runs=[]
  for (const [index,event] of events.entries()) {
    const process=!event.images?.length && (event.activityType || ['tool','activity','summary','attachment'].includes(event.kind))
    const last=runs[runs.length-1]
    if (process && last?.process && last.turn===event.turnId) last.items.push(event)
    else runs.push({id:start+index,turn:event.turnId,process:!!process,items:[event]})
  }
  return runs
}

export function activitySteps(run) {
  const steps=[], calls=new Map()
  run.items.forEach((event,offset)=>{
    if (event.activityType==='result' && calls.has(event.callID)) {
      calls.get(event.callID).results.push(event);return
    }
    const step={id:run.id+offset,event,results:[]}
    if (event.kind==='tool' && event.callID && event.activityType!=='result') calls.set(event.callID,step)
    steps.push(step)
  })
  return steps
}

/// One-line description of an activity run, matching the native clients.
export function runSummary(steps) {
  const contextNames = {instructions:'项目说明', environment:'运行环境', clock:'时间上下文', goal:'目标'}
  if (steps.length && steps.every(({event}) => contextNames[event.activityType])) {
    return [...new Set(steps.map(({event}) => contextNames[event.activityType]))].join(' · ')
  }
  const kinds = {commands:0, reads:0, edits:0, searches:0, web:0, thoughts:0, other:0}
  for (const {event} of steps) {
    const name=(event.toolName || '').toLowerCase()
    if (event.activityType==='diff' || /edit|write|patch|apply/.test(name)) kinds.edits++
    else if (/read|view|cat\b/.test(name)) kinds.reads++
    else if (/grep|glob|search|find|list|ls\b|director/.test(name)) kinds.searches++
    else if (/web|fetch|browser|http/.test(name)) kinds.web++
    else if (event.kind==='tool') kinds.commands++
    else if (event.kind==='summary') kinds.thoughts++
    else kinds.other++
  }
  const parts=[]
  if (kinds.commands) parts.push('运行 '+kinds.commands+' 条命令')
  if (kinds.edits) parts.push('修改 '+kinds.edits+' 个文件')
  if (kinds.reads) parts.push('读取 '+kinds.reads+' 个文件')
  if (kinds.searches) parts.push('搜索 '+kinds.searches+' 次')
  if (kinds.web) parts.push('访问网页 '+kinds.web+' 次')
  if (!parts.length && steps.length === 1) {
    const e = steps[0].event
    const label = e.activityType === 'clock' ? '时间上下文' : (e.summary || e.subject || e.command || e.text || '').split('\n').find(l => l.trim())
    if (label) return label.trim().slice(0, 60)
  }
  if (!parts.length && kinds.thoughts) parts.push('思考')
  if (kinds.other && parts.length<3) parts.push(parts.length ? '其他 '+kinds.other+' 步' : kinds.other+' 个步骤')
  return parts.slice(0,3).join(' · ') || '执行过程'
}
