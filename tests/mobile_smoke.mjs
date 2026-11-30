// Opt-in real-harness acceptance. Only run against dedicated validation conversations.
import {readFile} from 'node:fs/promises'
import {exchange, importKey} from '../mobile/web/transport.mjs'
const [configPath,codexId,dshId] = process.argv.slice(2)
const {origin,token,secret} = JSON.parse(await readFile(configPath,'utf8'))
const key = await importKey(secret)
const rpc = data => exchange(origin,token,key,data)
const wait = ms => new Promise(resolve => setTimeout(resolve,ms))
const catalog = await rpc({op:'list'})
console.log(catalog.host,catalog.sessions.length,'indexed')
async function verify(agent,id) {
  const req = (op,extra={})=>rpc({op,agent,id,...extra})
  if (!catalog.sessions.some(s=>s.id===id && s.agent===agent)) throw Error(agent+' absent')
  const owner=await req('status')
  if (!owner.connected || owner.running) throw Error(agent+' validation chat unavailable or busy')
  const suffix=crypto.randomUUID().slice(0,8), marker='MOBILE-'+suffix, steer='GUIDE-'+suffix
  const sent=await req('send',{text:'先单独输出 '+marker+'，随后写出 50 个有编号的中文短句，每行一句。不要调用工具。'})
  if(!sent.accepted) throw Error('send rejected')
  let receipt
  for(let i=0;i<15;i++) {
    const status=await req('status')
    if(status.running && (agent!=='Codex' || status.turn)) {
      receipt=await req('steer',{expectedTurnId:status.turn,text:'立即结束列表，在回复最后单独输出 '+steer+'。不要调用工具。'})
      break
    }
    await wait(300)
  }
  if(!receipt?.accepted) throw Error(agent+' steer not acknowledged')
  console.log(agent,'send + active steer accepted')
  for(let i=0;i<70;i++) {
    const h=await req('history')
    const visible=(kind,tag)=>h.items.some(x=>x.kind===kind && x.text.includes(tag))
    if(visible('user',marker)&&visible('assistant',steer)){
      console.log(agent,'history verified',marker,steer);return
    }
    await wait(1200)
  }
  throw Error(agent+' missing reply to steering')
}
const outcomes=await Promise.allSettled([verify('Codex',codexId),verify('DeepSeek Harness',dshId)])
for(const outcome of outcomes) if(outcome.status==='rejected'){console.error(outcome.reason.message);process.exitCode=1}
