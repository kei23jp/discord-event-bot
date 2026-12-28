import { Api, operate, sweep, Notice, immediate, reply } from './bot.mjs'

const hex = (s,n) => typeof s === 'string' && s.length === n*2 && /^[0-9a-f]+$/i.test(s)
  ? Uint8Array.from(s.match(/../g), x => parseInt(x,16)) : null
const guilds = env => [...new Set((env.GUILDS || '').split(',').map(s => s.trim()).filter(s=>/^\d{17,20}$/.test(s)))]
const target = (env,id) => env.GUILD.get(env.GUILD.idFromName(id))

// The callback can only be accepted once by Discord. Never start a mutation
// on a duplicate, rejected or uncertain acknowledgement. No local replay cache.
async function acknowledge(i) {
  if(!/^\d{17,20}$/.test(i.id) || !i.token) return false
  try {
    const res=await fetch('https://discord.com/api/v10/interactions/'+i.id+'/'+encodeURIComponent(i.token)+'/callback',{
      method:'POST',redirect:'manual',cache:'no-store',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({type:5,data:{flags:64}}),signal:AbortSignal.timeout(2300)
    })
    return res.status===204
  } catch {return false}
}
async function receive(req,env,ctx) {
  const url = new URL(req.url)
  if (url.pathname !== '/interactions' || req.method !== 'POST') return new Response('Not found',{status:404})
  const ts = req.headers.get('X-Signature-Timestamp')
  const sig = hex(req.headers.get('X-Signature-Ed25519'),64)
  const pk = hex(env.DISCORD_PUBLIC_KEY,32)
  const denied = () => new Response('Invalid signature',{status:401})
  if (!pk || !sig || !/^\d{10}$/.test(ts) || Math.abs(Date.now()/1000-Number(ts))>180) return denied()
  const raw = await req.text()
  if (raw.length > 128000) return denied()
  try {
    const key = await crypto.subtle.importKey('raw',pk,'Ed25519',false,['verify'])
    if (!await crypto.subtle.verify('Ed25519',key,sig,new TextEncoder().encode(ts+raw))) return denied()
  } catch { return denied() }
  let i
  try { i = JSON.parse(raw) } catch { return denied() }
  if (i.type === 1) return Response.json({type:1})
  if (i.application_id !== env.APP_ID || !guilds(env).includes(i.guild_id) || !i.member?.user?.id || !env.DISCORD_TOKEN)
    return Response.json({type:4,data:reply('このサーバーでは現在受付を利用できません。')})
  try {
    const result = immediate(i)
    if (result) return Response.json(result)
    if (i.type===2) return Response.json({type:4,data:await operate(null,{action:'setup',admin:true})})
  } catch (e) {
    return Response.json({type:4,data:reply(e instanceof Notice ? e.message : '操作を確認できませんでした。')})
  }
  if(!await acknowledge(i)) return Response.json({type:4,data:reply('操作を受け付けられませんでした。最新の画面で状態をご確認ください。')})
  // Do not forward unrelated profile data, messages or resolved users to the coordinator.
  const job = {token:i.token,guild_id:i.guild_id,channel_id:i.channel_id,
    uid:i.member.user.id,roles:BigInt(i.member.permissions)&8n?undefined:i.member.roles,admin:(BigInt(i.member.permissions)&8n)!==0n,
    source:i.message?.id, embeds:['create','trial'].includes(i.data.custom_id)?i.message?.embeds:undefined, action:i.data.custom_id || i.data.name,fields:i.data.components}
  ctx.waitUntil(dispatch(env,job))
  return new Response(null,{status:202})
}
async function dispatch(env,job) {
  try {
    const result=await target(env,job.guild_id).fetch('https://internal/job',{method:'POST',body:JSON.stringify(job)})
    if(result.ok) return
  } catch {}
  const api=new Api(env,job.guild_id)
  await api.finish(job.token,reply('処理結果を確認できません。再操作の前に最新の状態をご確認ください。')).catch(()=>{})
}
export default {
  async fetch(req,env,ctx) {
    const response=await receive(req,env,ctx)
    response.headers.set('Cache-Control','private, no-store')
    return response
  },
  async scheduled(_event,env) {
    if (!env.DISCORD_TOKEN) return
    for (const id of guilds(env)) await target(env,id).fetch('https://internal/tick',{method:'POST',body:JSON.stringify({guild_id:id})})
  }
}

// One serialized lane per server. Never use Durable Object storage for event or user data.
export class Guild {
  constructor(_state,env) {
    this.env=env
    this.tail=null
    this.active=new Set()
  }
  async fetch(req) {
    const job=await req.json()
    if(!guilds(this.env).includes(job.guild_id)) return new Response(null,{status:403})
    const op=job.action?.split(':')[0]
    const key=['send','submit','status','cancel','issue'].includes(op)?job.uid+'|'+op:null
    if(key && this.active.has(key)) {
      await new Api(this.env,job.guild_id).finish(job.token,reply('同じ操作を処理中です。完了までお待ちください。')).catch(()=>{})
      return new Response(null,{status:204})
    }
    // The lane holds only an unresolved gate and in-flight operation keys.
    // Never chain a completed request, error or result onto the next job.
    if(key) this.active.add(key)
    const previous=this.tail
    let release
    const gate=new Promise(resolve=>{release=resolve})
    this.tail=gate
    try {
      if(previous) await previous
      await this.run(job)
      return new Response(null,{status:204})
    } finally {
      if(key) this.active.delete(key)
      if(this.tail===gate) this.tail=null
      release()
    }
  }
  async run(job) {
    const api=new Api(this.env,job.guild_id)
    if(!job.action) {
      try {await sweep(api)} catch {}
      return
    }
    let result
    try {result=await operate(api,job)}
    catch(e) {result=reply(e instanceof Notice ? e.message : '処理が中断されました。状況を再確認し、管理者は /setup から再試行してください。')}
    await api.finish(job.token,result)
  }
}
