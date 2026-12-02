import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const worker=fileURLToPath(new URL('../Sources/HarnessDesk/Resources/host.mjs',import.meta.url))
test('DeepSeek multi-frame histories and pagination preserve native message order', t => {
  const home=mkdtempSync(join(tmpdir(),'harnessdesk-test-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const folder=join(home,'sessions','project','session-alpha')
  mkdirSync(folder,{recursive:true})
  const header={type:'session',id:'session-alpha',cwd:'/work/project'}
  const messages=Array.from({length:304},(_,i)=>({type:'user/message',data:{content:[{type:'text',text:'item '+i}]}}))
  const meter={type:'assistant/message',data:{usage:{inputTokens:4,cacheReadTokens:90,totalTokens:110,outputTokens:10}}}
  const frame=rows=>zstdCompressSync(rows.map(row=>JSON.stringify(row)+'\n').join(''))
  writeFileSync(join(folder,'session.v4.jsonl.zstd'),Buffer.concat([frame([header]),frame(messages.slice(0,2)),frame([...messages.slice(2),meter])]))
  const run=req=>JSON.parse(execFileSync(process.execPath,['--no-warnings',worker,Buffer.from(JSON.stringify(req)).toString('base64')],{env:{...process.env,HOME:home,DSH_HOME:home,CODEX_HOME:home,CLAUDE_CONFIG_DIR:home,ANTIGRAVITY_GEMINI_DIR:home}}))
  const index=run({op:'list'})
  assert.equal(index.sessions.length,1)
  assert.equal(index.sessions[0].project,'/work/project')
  const req={op:'history',agent:'DeepSeek Harness',id:'session-alpha'}
  const last=run(req)
  assert.equal(last.start,4)
  assert.equal(last.total,304)
  assert.deepEqual(last.usage,{prompt:100,output:10,cached:90,fresh:4,unpriced:1})
  assert.equal(last.items.at(-1).text,'item 303')
  assert.deepEqual(run({...req,before:last.start}).items.map(x=>x.text),['item 0','item 1','item 2','item 3'])
})

test('DeepSeek progress and tool output remain distinct from the final reply', t => {
  const home = mkdtempSync(join(tmpdir(), 'harnessdesk-steps-'))
  t.after(() => rmSync(home, {recursive:true, force:true}))
  const dir = join(home, 'sessions', 'repo', 'test')
  mkdirSync(dir, {recursive:true})
  const rows = [
    {type:'session',cwd:'/repo'},
    {type:'turn/start',time:1200,data:{turn:4}},
    {type:'user/message',data:{content:'start'}},
    {type:'assistant/message',data:{message:{content:[{type:'text',text:'looking'},{type:'tool-call',name:'read'}]}}},
    {type:'tool/call',data:{name:'read'}},
    {type:'tool/result',data:{message:{content:[{type:'text',text:'result'}]}}},
    {type:'assistant/message',data:{message:{content:[{type:'reasoning',text:'shown summary'},{type:'text',text:'finished'}]}}},
    {type:'turn/end',time:14000,data:{turn:4}}
  ]
  writeFileSync(join(dir,'session.v4.jsonl'), rows.map(x=>JSON.stringify(x)).join('\n'))
  const req = {op:'history',agent:'DeepSeek Harness',id:'test'}
  const {items} = JSON.parse(execFileSync(process.execPath,['--no-warnings',worker,Buffer.from(JSON.stringify(req)).toString('base64')],{env:{...process.env,DSH_HOME:home}}))
  assert.ok(items.every(e=>e.turnDurationMs===12800 && e.turnId==='4'))
  assert.deepEqual(items.map(e=>[e.kind,e.activityType||'',e.text]),[
    ['user','','start'],['assistant','commentary','looking'],['tool','','read'],['tool','result','result'],['summary','reasoning','shown summary'],['assistant','','finished']
  ])
})

test('Codex database-only conversations can be opened and paged with public reasoning only', async t => {
  const {DatabaseSync} = await import('node:sqlite')
  const home = mkdtempSync(join(tmpdir(), 'harnessdesk-codex-'))
  t.after(() => rmSync(home,{recursive:true,force:true}))
  const state = new DatabaseSync(join(home,'state_5.sqlite'))
  state.exec("CREATE TABLE threads(id,title,cwd,updated_at,rollout_path,archived)")
  state.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?)').run('target','example','/repo',1,join(home,'removed.jsonl'),0)
  state.close()
  const db = new DatabaseSync(join(home,'thread_history_1.sqlite'))
  db.exec("CREATE TABLE thread_items(thread_id,rollout_ordinal,item_type,item_json); CREATE TABLE thread_turns(thread_id)")
  const insert = db.prepare('INSERT INTO thread_items VALUES(?,?,?,?)')
  const sequence = [
    {type:'userMessage',content:[{type:'text',text:'# AGENTS.md instructions for /repo\n<INSTRUCTIONS>\nProject rules\n</INSTRUCTIONS>'}]},
    {type:'userMessage',content:[{type:'text',text:'<environment_context>\n<cwd>/repo</cwd>\n</environment_context>'}]},
    {type:'userMessage',content:[{type:'text',text:'start'}]},
    {type:'reasoning',summary:[],content:['private']},
    {type:'reasoning',summary:['visible'],content:['private']},
    {type:'commandExecution',command:'pwd',aggregatedOutput:'/repo'},
    {type:'agentMessage',text:'finished',phase:'final_answer'}
  ]
  sequence.forEach((v,i) => insert.run('target',i,v.type,JSON.stringify(v)))
  insert.run('other',0,'agentMessage',JSON.stringify({type:'agentMessage',text:'other thread'}))
  db.close()
  const run = before => JSON.parse(execFileSync(process.execPath,['--no-warnings',worker,
    Buffer.from(JSON.stringify({op:'history',agent:'Codex',id:'target',limit:2,before})).toString('base64')],
    {env:{...process.env,CODEX_HOME:home}}))
  const last = run()
  assert.equal(last.total,6)
  assert.equal(last.start,4)
  assert.deepEqual(run(2).items.map(v=>v.activityType), ['instructions','environment'])
  assert.deepEqual(last.items.map(v=>v.text),['pwd\n/repo','finished'])
  assert.deepEqual(run(last.start).items.map(v=>v.text),['start','visible'])
  assert.ok(last.items.every(v=>v.turnDurationMs===undefined))
  // Whole-conversation search uses the same indices as the pages.
  const found = JSON.parse(execFileSync(process.execPath,['--no-warnings',worker,
    Buffer.from(JSON.stringify({op:'search',agent:'Codex',id:'target',query:'FINISH'})).toString('base64')],
    {env:{...process.env,CODEX_HOME:home}}))
  assert.deepEqual(found.hits.map(h=>[h.index,h.kind]),[[5,'assistant']])
  assert.equal(found.total,last.total)
  const modern = new DatabaseSync(join(home,'thread_history_1.sqlite'))
  modern.exec("ALTER TABLE thread_items ADD COLUMN turn_id; ALTER TABLE thread_turns ADD COLUMN turn_id; ALTER TABLE thread_turns ADD COLUMN duration_ms")
  modern.prepare('UPDATE thread_items SET turn_id=?').run('turn-1')
  const turn = modern.prepare('INSERT INTO thread_turns VALUES(?,?,?)')
  turn.run('other','turn-1',99)
  turn.run('target','turn-1',16000)
  modern.close()
  const timed = run()
  assert.equal(timed.start,last.start)
  assert.deepEqual(timed.metrics.activity,{turns:1,turnMs:16000})
  assert.deepEqual(timed.items.map(v=>[v.text,v.turnId,v.turnDurationMs]),last.items.map(v=>[v.text,'turn-1',16000]))
})

test('provider-specific prices preserve context tiers, cache lifetimes and billed retries', t => {
  const home=mkdtempSync(join(tmpdir(),'harnessdesk-prices-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const dir=join(home,'sessions','project','example')
  mkdirSync(dir,{recursive:true})
  const call=req=>JSON.parse(execFileSync(process.execPath,['--no-warnings',worker,Buffer.from(JSON.stringify(req)).toString('base64')],
    {env:{...process.env,DSH_HOME:home,HARNESSDESK_HOME:home}}))
  const model={provider:'test',model:'demo'}
  const price={currency:'CNY',input:1,output:2,cacheRead:0.1,cacheWrite:3,cacheWrite5m:4,cacheWrite1h:6}
  call({op:'priceSave',...model,price:{...price,tiers:[{...price,abovePromptTokens:8,input:10}]}})
  const usage={inputTokens:7,outputTokens:2,cacheWriteTokens:3,cacheWrite1hTokens:1}
  const attempt={type:'assistant/attempt',data:{turn:'t',step:1,usage}}
  const rows=[{type:'session',cwd:'/project'}, {type:'request/header',data:{header:{config:model}}},
    attempt,{type:'llm/retry-started',data:{turn:'t',step:1}},attempt,{...attempt,type:'assistant/message'},
    {type:'goal/change',data:{goal:{objective:'finish review',phase:'active'}}}]
  const file=join(dir,'session.v4.jsonl')
  const query={op:'history',agent:'DeepSeek Harness',id:'example'}
  const save=()=>writeFileSync(file,rows.map(r=>JSON.stringify(r)).join('\n'))
  save()
  const full=call(query)
  assert.deepEqual(full.goal,{objective:'finish review',status:'active'})
  assert.ok(Math.abs(full.usage.cost-(70+4+8+6)*2/1e6)<1e-12)
  assert.equal(full.usage.unpriced,undefined)
  assert.deepEqual(full.metrics.tokens.counts,{input:14,output:4,cacheRead:0,cacheWrite5m:4,cacheWrite1h:2})
  assert.equal(full.metrics.tokens.total,24)
  assert.equal(full.metrics.tokens.prompt,20)
  assert.equal(full.metrics.tokens.fees.cacheWrite5m,16/1e6)
  delete usage.cacheWrite1hTokens
  save()
  const partial=call(query).usage
  assert.equal(partial.unpriced,2)
  const {tokens}=call(query).metrics
  assert.equal(tokens.total,24)
  assert.equal(tokens.counts.cacheWriteUnknown,6)
  assert.deepEqual(tokens.missing,['cacheWriteUnknown'])
  assert.equal(tokens.fees.cacheWriteUnknown,undefined)
  assert.ok(Math.abs(partial.cost-74*2/1e6)<1e-12)
})

test('an append to a watched transcript wakes the reader and returns the new revision', async t => {
  const {execFile}=await import('node:child_process')
  const {promisify}=await import('node:util')
  const {appendFileSync}=await import('node:fs')
  const run=promisify(execFile)
  const home=mkdtempSync(join(tmpdir(),'harnessdesk-watch-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const dir=join(home,'sessions','p','live')
  mkdirSync(dir,{recursive:true})
  const file=join(dir,'session.v4.jsonl')
  writeFileSync(file,JSON.stringify({type:'session',cwd:'/work'})+'\n')
  const read=async after=>JSON.parse((await run(process.execPath,['--no-warnings',worker,
    Buffer.from(JSON.stringify({op:'history',id:'live',agent:'DeepSeek Harness',after})).toString('base64')],
    {env:{...process.env,DSH_HOME:home}})).stdout)
  const first=await read()
  const update=read(first.revision)
  await new Promise(resolve=>setTimeout(resolve,250))
  appendFileSync(file,JSON.stringify({type:'user/message',data:{content:'native append'}})+'\n')
  const changed=await update
  assert.notEqual(changed.revision,first.revision)
  assert.equal(changed.items.at(-1).text,'native append')
})

test('full-session statistics survive paging and distinguish average TTFT, weighted decode speed and context', t => {
  const home=mkdtempSync(join(tmpdir(),'harnessdesk-meter-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const dir=join(home,'sessions','p','meter')
  mkdirSync(dir,{recursive:true})
  const rows=[{type:'session',cwd:'/p'},{type:'request/context',data:{contextWindow:2000}}]
  for (const [turn,start,first,end,out] of [[1,100,200,1200,100],[2,2000,2500,5500,900]]) {
    const data={turn,step:1}
    rows.push({type:'user/message',data:{content:'turn'}},{type:'step/start',time:start,data},
      {type:'assistant/attempt',data:{...data,stream:[{type:'chunk',time:first,chunk:{type:'text-delta',text:'a'}},
        {type:'chunk',time:end,chunk:{type:'usage',usage:{inputTokens:800,outputTokens:out,cacheReadTokens:100}}}]}},
      {type:'assistant/message',time:end,data:{...data,usage:{inputTokens:800,outputTokens:out,cacheReadTokens:100}}},
      {type:'tool/call',time:end,data:{callId:'call'}},
      {type:'tool/result',time:end+10,data:{message:{source:{callId:'call'}}}},
      {type:'step/end',time:end+10,data})
  }
  writeFileSync(join(dir,'session.v4.jsonl'),rows.map((r,i)=>JSON.stringify({...r,seq:i})).join('\n'))
  const query=(extra={})=>JSON.parse(execFileSync(process.execPath,['--no-warnings',worker,Buffer.from(JSON.stringify(
    {op:'history',agent:'DeepSeek Harness',id:'meter',limit:1,...extra})).toString('base64')],{env:{...process.env,DSH_HOME:home}})).metrics
  const expected=query()
  assert.deepEqual(query({before:1}),expected)
  assert.deepEqual(expected.activity,{turns:2,steps:2,llmMs:4600,toolMs:20,ttftMs:600,ttftSteps:2,decodeMs:4000,decodeTokens:1000})
  assert.equal(expected.tokens.total,2800)
  assert.equal(expected.tokens.unpriced,2)
  assert.equal(expected.tokens.cost,undefined)
  assert.deepEqual(expected.context,{used:900,window:2000})
  const cache=join(home,'storages','session_projcache','sessions')
  mkdirSync(cache,{recursive:true})
  const snapshot=seq=>writeFileSync(join(cache,'meter.json'),JSON.stringify({record:{rows:{
    contextPressure:{seq,val:{contextWindow:2000,pressureTokens:900,sampledSurfaceTokens:100,surfaceTokens:121}},
    contextBreakdown:{seq,val:{breakdown:{systemTokens:80,toolsTokens:40,messageTokens:801}}}}}}))
  snapshot(0)
  assert.deepEqual(query().context,expected.context)
  snapshot(rows.length-1)
  assert.deepEqual(query().context,{used:921,projected:true,window:2000,systemTokens:80,toolsTokens:40,messageTokens:801})
})

test('Claude settlements replace chunks of the same response; Codex uses the native cumulative token counter', async t => {
  const home=mkdtempSync(join(tmpdir(),'harnessdesk-native-meter-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const run=agent=>JSON.parse(execFileSync(process.execPath,['--no-warnings',worker,Buffer.from(JSON.stringify({
    op:'history',agent,id:'session',limit:1})).toString('base64')],{env:{...process.env,CODEX_HOME:home,CLAUDE_CONFIG_DIR:home}})).metrics
  const save=(file,events)=>writeFileSync(file,events.map(e=>JSON.stringify(e)).join('\n'))
  const dir=join(home,'projects','example')
  mkdirSync(dir,{recursive:true})
  const msg=(id,output)=>({type:'assistant',message:{id,content:'reply',usage:{
    input_tokens:1,cache_read_input_tokens:7,cache_creation_input_tokens:2,output_tokens:output}}})
  save(join(dir,'session.jsonl'),[{type:'user',cwd:'/project',uuid:'u',message:{content:'start'}},
    msg('one',1),msg('one',6),msg('two',3),{type:'system',subtype:'turn_duration',durationMs:3000}])
  const claude=run('Claude Code')
  assert.deepEqual(claude.activity,{turns:1,steps:2,turnMs:3000})
  assert.deepEqual(claude.tokens,{counts:{input:2,cacheRead:14,cacheWrite:4,output:9},prompt:20,total:29})
  const {DatabaseSync}=await import('node:sqlite')
  const db=new DatabaseSync(join(home,'state_1.sqlite'))
  const file=join(home,'test.jsonl')
  db.exec('CREATE TABLE threads(id,title,cwd,updated_at,rollout_path,archived)')
  db.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?)').run('session','session','/project',0,file,0)
  db.close()
  const info={model_context_window:1000,last_token_usage:{input_tokens:20,output_tokens:5,cached_input_tokens:10},
    total_token_usage:{input_tokens:105,output_tokens:25,cached_input_tokens:50,total_tokens:130}}
  const sample={type:'event_msg',payload:{type:'token_count',info}}
  save(file,[{type:'turn_context',payload:{turn_id:'t'}},sample,sample])
  const codex=run('Codex')
  assert.equal(codex.tokens.total,130)
  assert.equal(codex.tokens.counts.input,55)
  assert.deepEqual(codex.context,{used:20,window:1000})
})

test('an empty DSH attempt cannot clear context when the native breakdown still describes a prompt', t => {
  const home=mkdtempSync(join(tmpdir(),'harnessdesk-context-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const dir=join(home,'sessions','p','thread'), cache=join(home,'storages','session_projcache','sessions')
  mkdirSync(dir,{recursive:true}); mkdirSync(cache,{recursive:true})
  const rows=[{type:'session',cwd:'/p'},{type:'request/context',data:{contextWindow:1000000}},
    {type:'assistant/message',data:{turn:39,step:8,usage:{inputTokens:487143,outputTokens:219}}},
    {type:'user/message',data:{source:{kind:'time-context'},content:'Test clock'}},
    {type:'assistant/attempt',data:{turn:40,step:1,usage:{inputTokens:0,outputTokens:0,totalTokens:0}}}]
  writeFileSync(join(dir,'session.v4.jsonl'),rows.map((r,seq)=>JSON.stringify({...r,seq})).join('\n'))
  const query=()=>JSON.parse(execFileSync(process.execPath,['--no-warnings',worker,Buffer.from(JSON.stringify(
    {op:'history',agent:'DeepSeek Harness',id:'thread'})).toString('base64')],{env:{...process.env,DSH_HOME:home}}))
  function snap(pressure,breakdown) {
    writeFileSync(join(cache,'thread.json'),JSON.stringify({record:{rows:{
      contextPressure:{seq:4,val:{pressureTokens:pressure,contextWindow:1000000,surfaceTokens:38,sampledSurfaceTokens:38}},
      contextBreakdown:{seq:4,val:{breakdown}}}}}))
  }
  const parts={systemTokens:1407,toolsTokens:6902,messageTokens:252962}
  snap(0,parts)
  const h=query()
  assert.equal(h.metrics.context.used,261271)
  assert.equal(h.metrics.context.source,'composition')
  assert.ok(h.items.some(i=>i.activityType==='clock'))
  snap(0,{systemTokens:1407})
  assert.equal(query().metrics.context.used,487143)
  snap(0,{systemTokens:0,toolsTokens:0,messageTokens:0})
  assert.equal(query().metrics.context.used,0)
  snap(1234,parts)
  assert.equal(query().metrics.context.used,1234)
})

test('Git changes enumerate the selected workspace, index and merge-base, with literal paths and rename diffs', t => {
  const dir=mkdtempSync(join(tmpdir(),'harnessdesk-worktree-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const git=(...args)=>execFileSync('git',['-C',dir,'-c','user.name=Fixture','-c','user.email=f@example.invalid',...args],{stdio:'pipe'})
  const call=(scope,fields={})=>JSON.parse(execFileSync(process.execPath,['--no-warnings',worker,
    Buffer.from(JSON.stringify({op:'changes',scope,path:dir,...fields})).toString('base64')]))
  git('init','-b','main')
  writeFileSync(join(dir,'before.txt'),'first\nsecond\nthird\nlast\n')
  git('add','.');git('commit','-m','base');git('switch','-c','feature')
  git('mv','before.txt','after.txt')
  writeFileSync(join(dir,'after.txt'),'first\nsecond\nthird\nchanged\n')
  git('add','.');git('commit','-m','rename')
  const branch=call('branch',{base:'refs/heads/main'})
  assert.equal(branch.branch,'feature')
  assert.deepEqual(branch.files.map(f=>[f.path,f.previous,f.added,f.removed]),[['after.txt','before.txt',1,1]])
  assert.match(call('branch',{base:branch.base,file:'after.txt'}).patch,/^-last\n\+changed/m)
  const pathWithSpaces='[cache] hits.txt'
  writeFileSync(join(dir,pathWithSpaces),'example\n')
  assert.equal(call('staged').files.length,0)
  assert.equal(call('working').files[0].untracked,true)
  assert.match(call('working',{file:pathWithSpaces}).patch,/\+example/)
  git('add','--',':(literal)'+pathWithSpaces)
  assert.equal(call('staged').files[0].added,1)
  assert.throws(()=>call('working',{file:'../outside'}))
})

test('tool calls keep their arguments across DSH, Codex custom tools and argv shells', t => {
  const home=mkdtempSync(join(tmpdir(),'harnessdesk-tools-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const dir=join(home,'sessions','p','tools')
  mkdirSync(dir,{recursive:true})
  writeFileSync(join(dir,'session.v4.jsonl'),[{type:'session',cwd:'/p'},
    {type:'tool/call',data:{callId:'a',name:'bash',arguments:JSON.stringify({description:'Check repo',command:'git status -sb'})}},
    {type:'tool/call',data:{callId:'b',name:'read',arguments:JSON.stringify({file_path:'/p/a.swift'})}},
    {type:'tool/call',data:{callId:'c',name:'skill',arguments:JSON.stringify({name:'tars-stages'})}}].map(r=>JSON.stringify(r)).join('\n'))
  const run=(agent,id,env)=>JSON.parse(execFileSync(process.execPath,['--no-warnings',worker,Buffer.from(JSON.stringify({op:'history',agent,id})).toString('base64')],{env:{...process.env,...env}})).items
  const dsh=run('DeepSeek Harness','tools',{DSH_HOME:home})
  assert.deepEqual(dsh.map(i=>[i.toolName,i.command,i.subject,i.summary]),[
    ['bash','git status -sb',undefined,'Check repo'],['read',undefined,'/p/a.swift',undefined],['skill',undefined,'tars-stages',undefined]])
})

test('Codex output speed is estimated per model response and labelled as including first-token wait', async t => {
  const {DatabaseSync}=await import('node:sqlite')
  const home=mkdtempSync(join(tmpdir(),'harnessdesk-codex-tps-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const file=join(home,'rollout.jsonl')
  const db=new DatabaseSync(join(home,'state_1.sqlite'))
  db.exec('CREATE TABLE threads(id,title,cwd,updated_at,rollout_path,archived)')
  db.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?)').run('s','s','/p',0,file,0)
  db.close()
  const at=s=>new Date(Date.UTC(2026,10,30,0,0,s)).toISOString()
  const usage=out=>({input_tokens:100,cached_input_tokens:0,output_tokens:out,total_tokens:100+out})
  const rows=[
    {timestamp:at(0),type:'event_msg',payload:{type:'task_started',turn_id:'t'}},
    {timestamp:at(0),type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'go'}]}},
    {timestamp:at(3),type:'response_item',payload:{type:'reasoning',summary:[]}},
    {timestamp:at(4),type:'response_item',payload:{type:'custom_tool_call',name:'exec',call_id:'c1',input:'text(await tools.exec_command({cmd:`ls -la`}))'}},
    {timestamp:at(4),type:'token_usage_record',payload:{usage:usage(200)}},
    {timestamp:at(6),type:'response_item',payload:{type:'custom_tool_call_output',call_id:'c1',output:'files'}},
    {timestamp:at(6),type:'event_msg',payload:{type:'token_count',info:{last_token_usage:usage(200),total_token_usage:usage(200)}}},
    {timestamp:at(8),type:'response_item',payload:{type:'function_call',name:'shell',call_id:'c2',arguments:JSON.stringify({command:['bash','-lc','pwd']})}},
    {timestamp:at(8),type:'token_usage_record',payload:{usage:usage(100)}},
    {timestamp:at(9),type:'response_item',payload:{type:'function_call_output',call_id:'c2',output:'/p'}},
    {timestamp:at(13),type:'response_item',payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'done'}]}},
    {timestamp:at(13),type:'token_usage_record',payload:{usage:usage(300)}},
  ]
  writeFileSync(file,rows.map(r=>JSON.stringify(r)).join('\n'))
  const h=JSON.parse(execFileSync(process.execPath,['--no-warnings',worker,Buffer.from(JSON.stringify({op:'history',agent:'Codex',id:'s'})).toString('base64')],{env:{...process.env,CODEX_HOME:home}}))
  const a=h.metrics.activity
  assert.equal(a.decodeBasis,'response')
  assert.equal(a.decodeTokens,600)
  assert.equal(a.decodeMs,4000+2000+4000)
  assert.equal(a.steps,3)
  assert.equal(a.toolMs,2000+1000)
  const tools=h.items.filter(i=>i.kind==='tool' && !i.activityType)
  assert.deepEqual(tools.map(i=>[i.toolName,i.subject,i.command]),[
    ['exec','ls -la','text(await tools.exec_command({cmd:`ls -la`}))'],['shell',undefined,'pwd']])
})

test('unnamed sessions are titled by their first real message, and empty ones say so', t => {
  const home=mkdtempSync(join(tmpdir(),'harnessdesk-titles-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const write=(name,rows)=>{const dir=join(home,'sessions','p',name);mkdirSync(dir,{recursive:true});writeFileSync(join(dir,'session.v4.jsonl'),rows.map(r=>JSON.stringify(r)).join('\n'))}
  write('session-named',[{type:'session',cwd:'/p'},
    {type:'user/message',data:{source:{kind:'time-context'},content:'Time sampled…'}},
    {type:'user/message',data:{content:[{type:'text',text:'修复登录页\n第二行'}]}}])
  write('session-empty',[{type:'session',cwd:'/p'}])
  const index=JSON.parse(execFileSync(process.execPath,['--no-warnings',worker,Buffer.from(JSON.stringify({op:'list'})).toString('base64')],{env:{...process.env,HOME:home,DSH_HOME:home,CODEX_HOME:home,CLAUDE_CONFIG_DIR:home,ANTIGRAVITY_GEMINI_DIR:home}}))
  const titles=Object.fromEntries(index.sessions.map(s=>[s.id,s.title]))
  assert.equal(titles['session-named'],'修复登录页')
  assert.equal(titles['session-empty'],'新会话（尚无消息）')
})

test('the newest page resumes from a checkpoint after the transcript grows, matching a full read', t => {
  const home=mkdtempSync(join(tmpdir(),'harnessdesk-resume-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const dir=join(home,'projects','example'), file=join(dir,'session.jsonl')
  mkdirSync(dir,{recursive:true})
  const turn=(n)=>[
    {type:'user',cwd:'/project',uuid:'u'+n,timestamp:'2026-12-01T00:00:0'+(n%10)+'Z',message:{content:'question '+n}},
    {type:'assistant',message:{id:'m'+n,content:[{type:'text',text:'answer '+n},{type:'tool_use',id:'t'+n,name:'Bash',input:{command:'ls '+n}}],
      usage:{input_tokens:1,cache_read_input_tokens:2,cache_creation_input_tokens:0,output_tokens:n}}},
    {type:'user',message:{content:[{type:'tool_result',tool_use_id:'t'+n,content:'out '+n}]}},
    {type:'system',subtype:'turn_duration',durationMs:1000+n}]
  const write=(turns)=>writeFileSync(file,turns.flatMap(turn).map(e=>JSON.stringify(e)).join('\n')+'\n')
  const read=(cache)=>JSON.parse(execFileSync(process.execPath,['--no-warnings',worker,Buffer.from(JSON.stringify({op:'history',agent:'Claude Code',id:'session'})).toString('base64')],
    {env:{...process.env,CLAUDE_CONFIG_DIR:home,XDG_CACHE_HOME:join(home,'cache'),...(cache?{}:{ONECODE_NO_HISTORY_CACHE:'1'})}}))
  const shape=d=>({items:d.items,total:d.total,start:d.start,metrics:d.metrics,usage:d.usage})
  write([1,2,3])
  assert.deepEqual(shape(read(true)),shape(read(false)))          // first read writes the checkpoint
  write([1,2,3,4,5])                                                // the transcript grows
  const resumed=read(true)
  assert.deepEqual(shape(resumed),shape(read(false)))
  assert.equal(resumed.total,20)
  writeFileSync(file,turn(9).map(e=>JSON.stringify(e)).join('\n')+'\n')  // rewritten: the checkpoint must not apply
  assert.deepEqual(shape(read(true)),shape(read(false)))
})

test('a smaller page shares the checkpoint and equals a full read of that size', t => {
  const home=mkdtempSync(join(tmpdir(),'harnessdesk-resume-limit-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const dir=join(home,'projects','example'), file=join(dir,'session.jsonl')
  mkdirSync(dir,{recursive:true})
  const lines=n=>Array.from({length:n},(_,i)=>[{type:'user',cwd:'/p',uuid:'u'+i,message:{content:'q'+i}},{type:'assistant',message:{id:'m'+i,content:'a'+i}}]).flat()
  writeFileSync(file,lines(40).map(e=>JSON.stringify(e)).join('\n')+'\n')
  const read=(limit,cache)=>JSON.parse(execFileSync(process.execPath,['--no-warnings',worker,Buffer.from(JSON.stringify({op:'history',agent:'Claude Code',id:'session',limit})).toString('base64')],
    {env:{...process.env,CLAUDE_CONFIG_DIR:home,XDG_CACHE_HOME:join(home,'cache'),...(cache?{}:{ONECODE_NO_HISTORY_CACHE:'1'})}}))
  read(undefined,true)
  for (const limit of [10,60]) {
    const a=read(limit,true), b=read(limit,false)
    assert.deepEqual([a.items,a.total,a.start],[b.items,b.total,b.start])
    assert.equal(a.items.length,limit)
  }
})
