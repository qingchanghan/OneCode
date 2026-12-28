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

test('Antigravity disk transcript merges live media, inserts pure-image steps, caches trajectory RPC, and handles flush-race image fallback', async t => {
  const http = await import('node:http')
  const { spawn } = await import('node:child_process')
  const { DatabaseSync } = await import('node:sqlite')

  const home = mkdtempSync(join(tmpdir(), 'harnessdesk-agy-media-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))

  const pngB64 = Buffer.from('\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR', 'latin1').toString('base64')
  const jpgB64 = Buffer.from('\xff\xd8\xff\xe0\x00\x10JFIF', 'latin1').toString('base64')
  const pureImgB64 = Buffer.from('\x89PNG\r\n\x1a\nPUREIMG', 'latin1').toString('base64')

  const cid = 'cid-media-merge-1'
  const cidBad = 'cid-media-bad-b64'
  const trajCalls = { [cid]: 0, [cidBad]: 0 }

  const trajectories = {
    [cid]: {
      status: 'CASCADE_RUN_STATUS_IDLE',
      trajectory: {
        steps: [
          {
            type: 'CORTEX_STEP_TYPE_USER_INPUT',
            metadata: { createdAt: '2026-12-17T08:00:00Z' },
            userInput: {
              items: [{ text: '看这两张截图' }],
              media: [
                { mimeType: 'image/pjpeg', inlineData: jpgB64, description: '图一' },
                { mimeType: 'image/x-png', inlineData: ` data:image/x-png;base64,${pngB64.slice(0, 6)}\n${pngB64.slice(6)} `, description: '图二' }
              ]
            }
          },
          {
            type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
            metadata: { createdAt: '2026-12-17T08:00:05Z' },
            plannerResponse: { response: '已收到第一轮' }
          },
          {
            type: 'CORTEX_STEP_TYPE_USER_INPUT',
            metadata: { createdAt: '2026-12-17T08:01:00Z' },
            userInput: {
              items: [],
              media: Array.from({ length: 10 }, (_, i) => ({
                mimeType: 'image/x-ms-bmp',
                inlineData: pureImgB64,
                description: `纯图-${i + 1}`
              }))
            }
          },
          {
            type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
            metadata: { createdAt: '2026-12-17T08:01:05Z' },
            plannerResponse: { response: '已收到纯图' }
          }
        ]
      }
    },
    [cidBad]: {
      status: 'CASCADE_RUN_STATUS_IDLE',
      trajectory: {
        steps: [
          {
            type: 'CORTEX_STEP_TYPE_USER_INPUT',
            userInput: {
              items: [{ text: '坏图测试' }],
              media: [{ mimeType: 'image/png', inlineData: '!!!not-valid-base64!!!' }]
            }
          }
        ]
      }
    }
  }

  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      let body = {}
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {}
      if (req.url?.endsWith('/GetAllCascadeTrajectories')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ trajectorySummaries: {} }))
        return
      }
      if (req.url?.endsWith('/GetCascadeTrajectory')) {
        const id = body.cascadeId
        if (id in trajCalls) trajCalls[id]++
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(trajectories[id] || {}))
        return
      }
      res.writeHead(404)
      res.end()
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const port = server.address().port

  const agyDir = join(home, 'antigravity')
  mkdirSync(join(agyDir, 'daemon'), { recursive: true })
  writeFileSync(
    join(agyDir, 'daemon', 'ls_test.json'),
    JSON.stringify({ pid: process.pid, httpPort: port, csrfToken: 'test-csrf' })
  )

  // Prepare conversation_summaries.db + disk transcript_full.jsonl (without any media field, and omitting pure-image step 2)
  const db = new DatabaseSync(join(agyDir, 'conversation_summaries.db'))
  db.exec('CREATE TABLE conversation_summaries(conversation_id TEXT, title TEXT, workspace_uris TEXT, last_modified_time TEXT, parent_conversation_id TEXT)')
  db.prepare('INSERT INTO conversation_summaries VALUES(?,?,?,?,?)').run(cid, '带图会话', '["file:///repo"]', '2026-12-17 08:01:05', null)
  db.prepare('INSERT INTO conversation_summaries VALUES(?,?,?,?,?)').run(cidBad, '坏图会话', '["file:///repo"]', '2026-12-17 08:02:00', null)
  db.close()

  const logDir = join(agyDir, 'brain', cid, '.system_generated', 'logs')
  mkdirSync(logDir, { recursive: true })
  // Note extra GENERIC step at disk index 2 shifts step 2's disk index to 3 while live event index is 2 (flush-race test)
  const diskRows = [
    { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-17T08:00:00Z', content: '<USER_REQUEST>\n看这两张截图\n</USER_REQUEST>' },
    { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-17T08:00:05Z', content: '已收到第一轮' },
    { step_index: 1, type: 'GENERIC', status: 'DONE', created_at: '2026-12-17T08:00:06Z', content: 'tool done' },
    { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-17T08:01:05Z', content: '已收到纯图' }
  ]
  writeFileSync(join(logDir, 'transcript_full.jsonl'), diskRows.map(r => JSON.stringify(r)).join('\n') + '\n')

  const badLogDir = join(agyDir, 'brain', cidBad, '.system_generated', 'logs')
  mkdirSync(badLogDir, { recursive: true })
  writeFileSync(
    join(badLogDir, 'transcript_full.jsonl'),
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n坏图测试\n</USER_REQUEST>' }) + '\n'
  )

  // Spawn host.mjs in --daemon mode to verify both C-P1-1 merge/fallback and C-P2-1 2s trajectory cache
  const proc = spawn(process.execPath, ['--no-warnings', worker, '--daemon'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, HOME: home, ANTIGRAVITY_GEMINI_DIR: home, DSH_HOME: home, CODEX_HOME: home, CLAUDE_CONFIG_DIR: home }
  })
  t.after(() => proc.kill())

  let buf = ''
  const pending = new Map()
  let readyResolve
  const readyP = new Promise(r => { readyResolve = r })
  proc.stdout.on('data', chunk => {
    buf += chunk.toString('utf8')
    let nl = buf.indexOf('\n')
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (line) {
        const msg = JSON.parse(line)
        if (msg.ready) readyResolve()
        else if (pending.has(msg.id)) {
          const { resolve, reject } = pending.get(msg.id)
          pending.delete(msg.id)
          if (msg.ok) resolve(msg.value)
          else reject(new Error(msg.error))
        }
      }
      nl = buf.indexOf('\n')
    }
  })
  await readyP

  let nextId = 1
  const call = req => new Promise((resolve, reject) => {
    const id = nextId++
    pending.set(id, { resolve, reject })
    proc.stdin.write(JSON.stringify({ id, req }) + '\n')
  })

  // 1. Disk history merges step 0 images AND inserts missing pure-image step 2 (capped at 8 images)
  const hist = await call({ op: 'history', agent: 'Antigravity', id: `antigravity:${cid}` })
  assert.equal(hist.items.length, 5)
  assert.equal(hist.items[0].kind, 'user')
  assert.equal(hist.items[0].text.trim(), '看这两张截图')
  assert.deepEqual(hist.items[0].images, [
    { name: '图一', index: 0, part: 0 },
    { name: '图二', index: 0, part: 1 }
  ])
  assert.equal(hist.items[0]._agyStepIdx, undefined)

  // Missing pure-image step 2 inserted right before step 3 at index 3, capped to 8 items
  assert.equal(hist.items[3].kind, 'user')
  assert.equal(hist.items[3].text, '')
  assert.equal(hist.items[3].images.length, 8)
  assert.equal(hist.items[3].images[0].index, 3)
  assert.equal(hist.items[3].images[0].part, 0)

  // 2. op=image resolves step 0 parts with MIME alias normalization and data-URL/whitespace stripping
  const img0 = await call({ op: 'image', agent: 'Antigravity', id: `antigravity:${cid}`, index: 0, part: 0 })
  assert.deepEqual(img0, { data: jpgB64, mediaType: 'image/jpeg' })
  const img1 = await call({ op: 'image', agent: 'Antigravity', id: `antigravity:${cid}`, index: 0, part: 1 })
  assert.deepEqual(img1, { data: pngB64, mediaType: 'image/png' })

  // 3. op=image resolves inserted pure-image step at disk index 3 (normalizing image/x-ms-bmp -> image/bmp)
  const imgPure = await call({ op: 'image', agent: 'Antigravity', id: `antigravity:${cid}`, index: 3, part: 0 })
  assert.deepEqual(imgPure, { data: pureImgB64, mediaType: 'image/bmp' })

  // 4. Flush-race fallback: pre-flush live index 2 (now disk GENERIC tool result) resolves step 2's image via live trajectory
  const imgRace = await call({ op: 'image', agent: 'Antigravity', id: `antigravity:${cid}`, index: 2, part: 0 })
  assert.deepEqual(imgRace, { data: pureImgB64, mediaType: 'image/bmp' })

  // 5. Short-TTL trajectory cache prevented duplicate GetCascadeTrajectory RPCs across history + 4 image reads
  assert.equal(trajCalls[cid], 1)

  // 6. Invalid base64 charset is rejected cleanly on op=image
  await assert.rejects(
    call({ op: 'image', agent: 'Antigravity', id: `antigravity:${cidBad}`, index: 0, part: 0 }),
    /此图片字节未保存在原生记录中/
  )
})

test('Antigravity disk transcript degrades silently when language_server is unavailable', async t => {
  const { DatabaseSync } = await import('node:sqlite')
  const home = mkdtempSync(join(tmpdir(), 'harnessdesk-agy-offline-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const agyDir = join(home, 'antigravity')
  mkdirSync(agyDir, { recursive: true })
  const cid = 'cid-offline-1'
  const db = new DatabaseSync(join(agyDir, 'conversation_summaries.db'))
  db.exec('CREATE TABLE conversation_summaries(conversation_id TEXT, title TEXT, workspace_uris TEXT, last_modified_time TEXT, parent_conversation_id TEXT)')
  db.prepare('INSERT INTO conversation_summaries VALUES(?,?,?,?,?)').run(cid, '离线会话', '["file:///repo"]', '2026-12-17 09:00:00', null)
  db.close()
  const logDir = join(agyDir, 'brain', cid, '.system_generated', 'logs')
  mkdirSync(logDir, { recursive: true })
  writeFileSync(
    join(logDir, 'transcript_full.jsonl'),
    [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n离线消息\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: '离线回复' }
    ].map(r => JSON.stringify(r)).join('\n') + '\n'
  )
  const hist = JSON.parse(execFileSync(
    process.execPath,
    ['--no-warnings', worker, Buffer.from(JSON.stringify({ op: 'history', agent: 'Antigravity', id: `antigravity:${cid}` })).toString('base64')],
    { env: { ...process.env, HOME: home, ANTIGRAVITY_GEMINI_DIR: home, DSH_HOME: home, CODEX_HOME: home, CLAUDE_CONFIG_DIR: home } }
  ))
  assert.deepEqual(hist.items.map(x => [x.kind, x.text.trim()]), [['user', '离线消息'], ['assistant', '离线回复']])
})

test('pure-image and mixed user messages produce user events with timestamps and exact image indexing across Codex, Claude Code, and DSH', async t => {
  const { DatabaseSync } = await import('node:sqlite')
  const home = mkdtempSync(join(tmpdir(), 'harnessdesk-pure-img-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))

  const pngA = Buffer.from('\x89PNG\r\n\x1a\nIMG_A', 'latin1').toString('base64')
  const jpgB = Buffer.from('\xff\xd8\xff\xe0IMG_B', 'latin1').toString('base64')
  const pngC = Buffer.from('\x89PNG\r\n\x1a\nIMG_C', 'latin1').toString('base64')

  const run = req => JSON.parse(execFileSync(
    process.execPath,
    ['--no-warnings', worker, Buffer.from(JSON.stringify(req)).toString('base64')],
    {
      env: {
        ...process.env,
        HOME: home,
        DSH_HOME: home,
        CODEX_HOME: home,
        CLAUDE_CONFIG_DIR: home,
        ANTIGRAVITY_GEMINI_DIR: home,
        ONECODE_NO_HISTORY_CACHE: '1'
      }
    }
  ))

  // 1) Codex JSONL: pure single input_image, pure multi input_image, and mixed [image, text, image]
  const codexRollout = join(home, 'rollout-codex-img.jsonl')
  const codexId = 'codex-img-session-1'
  const t1 = '2026-12-28T08:21:32.658Z'
  const t2 = '2026-12-28T08:22:00.000Z'
  const t3 = '2026-12-28T08:23:00.000Z'
  const codexLines = [
    {
      timestamp: t1,
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_image', image_url: `data:image/png;base64,${pngA}` }]
      }
    },
    {
      timestamp: '2026-12-28T08:21:35.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: '收到纯图' }]
      }
    },
    {
      timestamp: t2,
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_image', image_url: `data:image/png;base64,${pngA}` },
          { type: 'input_text', text: '对比这两张图' },
          { type: 'input_image', image_url: `data:image/jpeg;base64,${jpgB}` }
        ]
      }
    },
    {
      timestamp: t3,
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: '<environment_context>\n<cwd>/repo</cwd>\n</environment_context>' },
          { type: 'input_image', image_url: `data:image/png;base64,${pngC}` }
        ]
      }
    }
  ]
  writeFileSync(codexRollout, codexLines.map(r => JSON.stringify(r)).join('\n') + '\n')
  const stateDb = new DatabaseSync(join(home, 'state_5.sqlite'))
  stateDb.exec('CREATE TABLE threads(id TEXT, title TEXT, cwd TEXT, updated_at INTEGER, rollout_path TEXT, archived INTEGER, source TEXT)')
  stateDb.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?)').run(codexId, 'Codex 纯图测试', '/repo', 1798446180, codexRollout, 0, 'cli')
  stateDb.close()

  const codexHist = run({ op: 'history', agent: 'Codex', id: codexId })
  assert.equal(codexHist.items.length, 5)
  // Event 0: pure image user message with timestamp and empty text
  assert.equal(codexHist.items[0].kind, 'user')
  assert.equal(codexHist.items[0].text, '')
  assert.equal(codexHist.items[0].at, Date.parse(t1))
  assert.deepEqual(codexHist.items[0].images, [{ name: '图片', index: 0, part: 0 }])
  assert.deepEqual(run({ op: 'image', agent: 'Codex', id: codexId, index: 0, part: 0 }), {
    data: pngA,
    mediaType: 'image/png'
  })

  // Event 1: assistant reply
  assert.equal(codexHist.items[1].kind, 'assistant')

  // Event 2: mixed [image, text, image] -> single user event with both images in order, no duplicate attachment
  assert.equal(codexHist.items[2].kind, 'user')
  assert.equal(codexHist.items[2].text, '对比这两张图')
  assert.equal(codexHist.items[2].at, Date.parse(t2))
  assert.deepEqual(codexHist.items[2].images, [
    { name: '图片', index: 2, part: 0 },
    { name: '图片', index: 2, part: 1 }
  ])
  assert.deepEqual(run({ op: 'image', agent: 'Codex', id: codexId, index: 2, part: 0 }), {
    data: pngA,
    mediaType: 'image/png'
  })
  assert.deepEqual(run({ op: 'image', agent: 'Codex', id: codexId, index: 2, part: 1 }), {
    data: jpgB,
    mediaType: 'image/jpeg'
  })

  // Event 3 & 4: environment_context stays context, image gets its own pure-image user event (not attached to context!)
  assert.equal(codexHist.items[3].kind, 'user')
  assert.equal(codexHist.items[3].activityType, 'environment')
  assert.equal(codexHist.items[3].images, undefined)
  assert.equal(codexHist.items[4].kind, 'user')
  assert.equal(codexHist.items[4].text, '')
  assert.equal(codexHist.items[4].at, Date.parse(t3))
  assert.deepEqual(codexHist.items[4].images, [{ name: '图片', index: 4, part: 0 }])
  assert.deepEqual(run({ op: 'image', agent: 'Codex', id: codexId, index: 4, part: 0 }), {
    data: pngC,
    mediaType: 'image/png'
  })

  // 2) Codex SQLite: pure localImage resolves bytes from block.path with text: '', missing file falls back to '图片附件'
  const localPngPath = join(home, 'shot.png')
  writeFileSync(localPngPath, Buffer.from(pngC, 'base64'))
  const sqlId = 'codex-sqlite-local-img'
  const histDb = new DatabaseSync(join(home, 'thread_history_1.sqlite'))
  histDb.exec('CREATE TABLE thread_turns(thread_id TEXT, turn_id TEXT, duration_ms INTEGER)')
  histDb.exec('CREATE TABLE thread_items(thread_id TEXT, rollout_ordinal INTEGER, item_type TEXT, item_json TEXT, turn_id TEXT)')
  histDb.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?)').run(
    sqlId, 0, 'userMessage', JSON.stringify({ type: 'userMessage', content: [{ type: 'localImage', path: localPngPath }] }), '1'
  )
  histDb.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?)').run(
    sqlId, 1, 'userMessage', JSON.stringify({ type: 'userMessage', content: [{ type: 'localImage', path: join(home, 'missing.png') }] }), '2'
  )
  histDb.close()
  const stateDb2 = new DatabaseSync(join(home, 'state_5.sqlite'))
  stateDb2.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?)').run(sqlId, 'Codex SQLite 纯图', '/repo', 1798446190, '', 0, 'cli')
  stateDb2.close()

  const sqlHist = run({ op: 'history', agent: 'Codex', id: sqlId })
  assert.equal(sqlHist.items[0].kind, 'user')
  assert.equal(sqlHist.items[0].text, '')
  assert.deepEqual(sqlHist.items[0].images, [{ name: 'shot.png', index: 0, part: 0 }])
  assert.deepEqual(run({ op: 'image', agent: 'Codex', id: sqlId, index: 0, part: 0 }), {
    data: pngC,
    mediaType: 'image/png'
  })
  assert.equal(sqlHist.items[1].kind, 'user')
  assert.equal(sqlHist.items[1].text, '图片附件')
  assert.equal(sqlHist.items[1].images, undefined)

  // 3) Claude Code: pure base64 image user message
  const claudeDir = join(home, 'projects', 'demo')
  mkdirSync(claudeDir, { recursive: true })
  const claudeId = 'claude-img-1'
  const claudeTs = '2026-12-28T08:25:00.000Z'
  writeFileSync(
    join(claudeDir, `${claudeId}.jsonl`),
    [
      {
        type: 'user',
        uuid: 'u1',
        timestamp: claudeTs,
        cwd: '/repo',
        message: {
          role: 'user',
          content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: pngA } }]
        }
      },
      {
        type: 'assistant',
        uuid: 'a1',
        timestamp: '2026-12-28T08:25:02.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: '看到了' }] }
      }
    ].map(r => JSON.stringify(r)).join('\n') + '\n'
  )
  const claudeHist = run({ op: 'history', agent: 'Claude Code', id: claudeId })
  assert.equal(claudeHist.items[0].kind, 'user')
  assert.equal(claudeHist.items[0].text, '')
  assert.equal(claudeHist.items[0].at, Date.parse(claudeTs))
  assert.deepEqual(claudeHist.items[0].images, [{ name: '图片', index: 0, part: 0 }])
  assert.deepEqual(run({ op: 'image', agent: 'Claude Code', id: claudeId, index: 0, part: 0 }), {
    data: pngA,
    mediaType: 'image/png'
  })

  // 4) DeepSeek Harness: pure image user/message (attachment ref + inline image_url)
  const dshDir = join(home, 'sessions', 'repo', 'dsh-img-1')
  mkdirSync(dshDir, { recursive: true })
  const dshAt = 1798446400000
  writeFileSync(
    join(dshDir, 'session.v4.jsonl'),
    [
      { type: 'session', id: 'dsh-img-1', cwd: '/repo' },
      {
        type: 'user/message',
        time: dshAt,
        data: {
          content: [
            { type: 'image', attachment: { attachmentId: 'att-42', mediaType: 'image/png', name: 'paste.png' } },
            { type: 'image', image_url: `data:image/jpeg;base64,${jpgB}` }
          ]
        }
      }
    ].map(r => JSON.stringify(r)).join('\n') + '\n'
  )
  const dshHist = run({ op: 'history', agent: 'DeepSeek Harness', id: 'dsh-img-1' })
  assert.equal(dshHist.items.length, 1)
  assert.equal(dshHist.items[0].kind, 'user')
  assert.equal(dshHist.items[0].text, '')
  assert.equal(dshHist.items[0].at, dshAt)
  assert.deepEqual(dshHist.items[0].images, [
    { name: 'paste.png', nativeId: 'att-42', index: 0, part: 0 },
    { name: '图片', index: 0, part: 1 }
  ])
  assert.deepEqual(run({ op: 'image', agent: 'DeepSeek Harness', id: 'dsh-img-1', index: 0, part: 1 }), {
    data: jpgB,
    mediaType: 'image/jpeg'
  })
})

test('daemon hot-reloads DSH prices across 3 priority tiers, invalidates checkpoints & revisions, and strictly sanitizes priceExport', async t => {
  const { spawn } = await import('node:child_process')
  const home = mkdtempSync(join(tmpdir(), 'harnessdesk-price-hot-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))

  const sessDir = join(home, 'sessions', 'repo', 'opus-session')
  mkdirSync(sessDir, { recursive: true })
  const sessionFile = join(sessDir, 'session.v4.jsonl')
  const rows = [
    { type: 'session', id: 'opus-session', cwd: '/repo' },
    { type: 'request/header', data: { header: { config: { provider: 'anthropic-56', model: 'claude-opus-5-6' } } } },
    { type: 'user/message', time: 1798440000000, data: { content: 'calculate cost' } },
    {
      type: 'assistant/message',
      time: 1798440005000,
      data: {
        turn: 1,
        step: 1,
        message: { content: [{ type: 'text', text: 'done' }] },
        usage: { inputTokens: 100000, outputTokens: 10000, cacheReadTokens: 0, cacheWriteTokens: 0 }
      }
    }
  ]
  writeFileSync(sessionFile, rows.map(r => JSON.stringify(r)).join('\n') + '\n')

  // Enable history checkpoints (isolated under home via XDG_CACHE_HOME) to verify checkpoint invalidation on price change
  const proc = spawn(process.execPath, ['--no-warnings', worker, '--daemon'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      HOME: home,
      XDG_CACHE_HOME: join(home, 'cache'),
      DSH_HOME: home,
      HARNESSDESK_HOME: join(home, 'state'),
      CODEX_HOME: home,
      CLAUDE_CONFIG_DIR: home,
      ANTIGRAVITY_GEMINI_DIR: home
    }
  })
  t.after(() => proc.kill())

  let buf = ''
  const pending = new Map()
  let readyResolve
  const readyP = new Promise(r => { readyResolve = r })
  proc.stdout.on('data', chunk => {
    buf += chunk.toString('utf8')
    let nl = buf.indexOf('\n')
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (line) {
        const msg = JSON.parse(line)
        if (msg.ready) readyResolve()
        else if (pending.has(msg.id)) {
          const { resolve, reject } = pending.get(msg.id)
          pending.delete(msg.id)
          if (msg.ok) resolve(msg.value)
          else reject(new Error(msg.error))
        }
      }
      nl = buf.indexOf('\n')
    }
  })
  await readyP

  let nextId = 1
  const call = req => new Promise((resolve, reject) => {
    const id = nextId++
    pending.set(id, { resolve, reject })
    proc.stdin.write(JSON.stringify({ id, req }) + '\n')
  })

  // 1) Baseline: no prices anywhere -> unpriced, writes checkpoint with initial revision
  const h0 = await call({ op: 'history', agent: 'DeepSeek Harness', id: 'opus-session' })
  assert.equal(h0.metrics.tokens.unpriced, 1)
  assert.equal(h0.metrics.tokens.cost, undefined)
  assert.ok(h0.revision)

  // 2) Tier 3 fallback sync (with extra non-rate secret keys that must be stripped)
  const sync1 = await call({
    op: 'priceSyncFallback',
    rates: {
      'anthropic-56': {
        'claude-opus-5-6': {
          currency: 'CNY',
          input: 20,
          output: 100,
          cacheRead: 1,
          cacheWrite: 0,
          cacheWrite5m: 25,
          cacheWrite1h: 40,
          apiKey: 'sk-should-be-stripped',
          secret: 'nope'
        }
      }
    }
  })
  assert.equal(sync1.ok, true)
  assert.equal(sync1.changed, true)
  assert.equal(sync1.count, 1)

  // Idempotent second sync reports changed: false
  const sync2 = await call({
    op: 'priceSyncFallback',
    rates: {
      'anthropic-56': {
        'claude-opus-5-6': {
          currency: 'CNY',
          input: 20,
          output: 100,
          cacheRead: 1,
          cacheWrite: 0,
          cacheWrite5m: 25,
          cacheWrite1h: 40
        }
      }
    }
  })
  assert.equal(sync2.changed, false)

  // Same daemon immediately invalidates checkpoint & sourceRevision and computes Tier 3 cost: (100k*20 + 10k*100)/1e6 = 3.0 CNY
  const h1 = await call({ op: 'history', agent: 'DeepSeek Harness', id: 'opus-session' })
  assert.notEqual(h1.revision, h0.revision)
  assert.equal(h1.metrics.tokens.unpriced, undefined)
  assert.equal(h1.metrics.tokens.currency, 'CNY')
  assert.ok(Math.abs(h1.metrics.tokens.cost - 3.0) < 1e-12)
  assert.ok(Math.abs(h1.metrics.tokens.fees.input - 2.0) < 1e-12)
  assert.ok(Math.abs(h1.metrics.tokens.fees.output - 1.0) < 1e-12)

  // 3) Tier 2 native cordis.patch.yml overrides Tier 3 fallback on the SAME daemon via mtime hot-reload
  const profileDir = join(home, 'profiles', process.platform === 'darwin' ? 'desktop' : 'web')
  mkdirSync(profileDir, { recursive: true })
  const cordisYaml = [
    '- id: provider-secret',
    '  config:',
    '    apiKey: sk-top-secret-provider-key',
    '    token: ghp_do_not_export',
    '- id: ui-chat',
    '  config:',
    '    apiKey: sk-should-never-leak',
    '    modelPricing:',
    '      currency: CNY',
    '      secret: should-not-export',
    '      rates:',
    '        anthropic-56:',
    '          claude-opus-5-6:',
    '            input: 30',
    '            output: 150',
    '            cacheRead: 1.5',
    '            cacheWrite: 0',
    '            cacheWrite5m: 35',
    '            cacheWrite1h: 55',
    '            apiKey: sk-nested-secret',
    '            secretToken: leaked-if-not-stripped'
  ].join('\n') + '\n'
  writeFileSync(join(profileDir, 'cordis.patch.yml'), cordisYaml)

  // Same daemon detects cordis.patch.yml mtime -> cost becomes (100k*30 + 10k*150)/1e6 = 4.5 CNY
  const h2 = await call({ op: 'history', agent: 'DeepSeek Harness', id: 'opus-session' })
  assert.notEqual(h2.revision, h1.revision)
  assert.equal(h2.metrics.tokens.unpriced, undefined)
  assert.ok(Math.abs(h2.metrics.tokens.cost - 4.5) < 1e-12)

  // priceExport strictly strips apiKey / token / secret / secretToken from cordis.patch.yml
  const exported = await call({ op: 'priceExport' })
  assert.ok(exported.version)
  const exportedStr = JSON.stringify(exported)
  assert.equal(exportedStr.includes('sk-top-secret'), false)
  assert.equal(exportedStr.includes('sk-should-never-leak'), false)
  assert.equal(exportedStr.includes('sk-nested-secret'), false)
  assert.equal(exportedStr.includes('ghp_do_not_export'), false)
  assert.equal(exportedStr.includes('secretToken'), false)
  assert.equal(exportedStr.includes('apiKey'), false)
  assert.deepEqual(exported.rates['anthropic-56']['claude-opus-5-6'], {
    currency: 'CNY',
    input: 30,
    output: 150,
    cacheRead: 1.5,
    cacheWrite: 0,
    cacheWrite5m: 35,
    cacheWrite1h: 55
  })

  // 4) Tier 1 manual priceSave immediately overrides Tier 2 & Tier 3 on the SAME daemon
  await call({
    op: 'priceSave',
    provider: 'anthropic-56',
    model: 'claude-opus-5-6',
    price: { currency: 'CNY', input: 50, output: 200, cacheRead: 2, cacheWrite: 0 }
  })
  // Cost becomes (100k*50 + 10k*200)/1e6 = 7.0 CNY
  const h3 = await call({ op: 'history', agent: 'DeepSeek Harness', id: 'opus-session' })
  assert.notEqual(h3.revision, h2.revision)
  assert.ok(Math.abs(h3.metrics.tokens.cost - 7.0) < 1e-12)

  // Re-syncing Tier 3 fallback MUST NOT override Tier 1 manual price or Tier 2 native price
  await call({
    op: 'priceSyncFallback',
    rates: {
      'anthropic-56': {
        'claude-opus-5-6': { currency: 'CNY', input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }
      }
    }
  })
  const h4 = await call({ op: 'history', agent: 'DeepSeek Harness', id: 'opus-session' })
  assert.ok(Math.abs(h4.metrics.tokens.cost - 7.0) < 1e-12)

  // priceExport includes Tier 1 override cleanly without leaking internal provider/model keys
  const exportedAfterSave = await call({ op: 'priceExport' })
  assert.notEqual(exportedAfterSave.version, exported.version)
  assert.equal(exportedAfterSave.rates['anthropic-56']['claude-opus-5-6'].input, 50)
  assert.equal(exportedAfterSave.rates['anthropic-56']['claude-opus-5-6'].provider, undefined)
  assert.equal(exportedAfterSave.rates['anthropic-56']['claude-opus-5-6'].model, undefined)

  // Prototype-chain keys (`toString`, `valueOf`, `constructor`) must never resolve as prices or pollute exports
  const protoRead1 = await call({ op: 'priceRead', provider: 'toString', model: 'valueOf' })
  assert.equal(protoRead1.price, null)
  const protoRead2 = await call({ op: 'priceRead', provider: 'anthropic-56', model: 'toString' })
  assert.equal(protoRead2.price, null)
  assert.equal(Object.hasOwn(exportedAfterSave.rates, 'toString'), false)
  assert.equal(Object.hasOwn(exportedAfterSave.rates['anthropic-56'], 'valueOf'), false)
})
