const bytes = value => Uint8Array.from(atob(value.replace(/-/g,'+').replace(/_/g,'/')), c => c.charCodeAt(0))
const encode = value => {
  const chunks=[]
  for(let i=0;i<value.length;i+=32768) chunks.push(String.fromCharCode(...value.subarray(i,i+32768)))
  return btoa(chunks.join('')).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'')
}
const utf8 = new TextEncoder()
export class PairingError extends Error {}
const canInflate = typeof DecompressionStream === 'function' && (() => { try { new DecompressionStream('deflate-raw'); return true } catch { return false } })()
async function inflate(data) {
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}
export const importKey = value => crypto.subtle.importKey('raw',bytes(value),'AES-GCM',false,['encrypt','decrypt'])
export async function exchange(origin, token, key, command) {
  const id = crypto.randomUUID().replaceAll('-','')
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const cipher = new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:utf8.encode('request.'+id)},key,
    utf8.encode(JSON.stringify({...command,ts:Math.floor(Date.now()/1000),...(canInflate?{zip:1}:{})}))))
  const box = new Uint8Array(iv.length + cipher.length)
  box.set(iv); box.set(cipher,iv.length)
  const endpoint=new URL('/rpc',origin)
  if (command.target) endpoint.searchParams.set('target',command.target)
  const response = await fetch(endpoint,{method:'POST',redirect:'error',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({id,box:encode(box)})})
  if (!response.ok) {
    if (response.status === 401) { throw new PairingError('配对凭据已失效') }
    if (response.status === 503) throw Error('开发机离线')
    throw Error('请求未确认。请检查会话后再决定是否重发')
  }
  const packet = await response.json()
  if (packet.id !== id) throw Error('响应编号不匹配')
  const data = bytes(packet.box)
  let plain = new Uint8Array(await crypto.subtle.decrypt({name:'AES-GCM',iv:data.slice(0,12),additionalData:utf8.encode('response.'+id)},key,data.slice(12)))
  if (plain[0] === 0) plain = await inflate(plain.subarray(1))
  const result = JSON.parse(new TextDecoder().decode(plain))
  if (!result.ok) throw Error(result.error)
  return result.value
}
