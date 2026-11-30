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
  assert.deepEqual(last.usage,{prompt:100,output:10,cached:90,fresh:4})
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
    {type:'user/message',data:{content:'start'}},
    {type:'assistant/message',data:{message:{content:[{type:'text',text:'looking'},{type:'tool-call',name:'read'}]}}},
    {type:'tool/call',data:{name:'read'}},
    {type:'tool/result',data:{message:{content:[{type:'text',text:'result'}]}}},
    {type:'assistant/message',data:{message:{content:[{type:'reasoning',text:'shown summary'},{type:'text',text:'finished'}]}}}
  ]
  writeFileSync(join(dir,'session.v4.jsonl'), rows.map(x=>JSON.stringify(x)).join('\n'))
  const req = {op:'history',agent:'DeepSeek Harness',id:'test'}
  const {items} = JSON.parse(execFileSync(process.execPath,['--no-warnings',worker,Buffer.from(JSON.stringify(req)).toString('base64')],{env:{...process.env,DSH_HOME:home}}))
  assert.deepEqual(items.map(e=>[e.kind,e.activityType||'',e.text]),[
    ['user','','start'],['assistant','commentary','looking'],['tool','','read'],['tool','result','result'],['summary','reasoning','shown summary'],['assistant','','finished']
  ])
})
