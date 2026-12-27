import {readFileSync,existsSync,writeFileSync} from 'node:fs'
import {spawnSync} from 'node:child_process'
import {setTimeout as pause} from 'node:timers/promises'
const cfg=JSON.parse(readFileSync('wrangler.pilot.json','utf8'))
const {APP_ID:app,GUILDS:g}=cfg.vars
const file='connection.local.txt'
const status=s=>{writeFileSync(file,s);console.log(s)}
const token=readFileSync(0,'utf8').trim()
let step='verify'
async function call(path,method='GET',body) {
  const r=await fetch('https://discord.com/api/v10'+path,{method,
    headers:{Authorization:'Bot '+token,'Content-Type':'application/json'},body:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(12000)})
  if(!r.ok) throw new Error('HTTP '+r.status+' / '+Number((await r.json()).code))
  return r.json()
}
async function connect() {
  if(!/^\d{17,20}$/.test(g) || !/^\d{17,20}$/.test(app)) throw Error('config')
  const bot=await call('/oauth2/applications/@me')
  if(bot.id!==app || !/^[a-f0-9]{64}$/i.test(bot.verify_key)) throw Error('wrong app')
  step='guild'
  const guild=await call('/guilds/'+g)
  if(guild.id!==g || (cfg.vars.PILOT_NAME && guild.name!==cfg.vars.PILOT_NAME)) throw Error('wrong guild')
  const route='/applications/'+app+'/guilds/'+g+'/commands'
  const commands=await call(route)
  const description='イベント受付を初期設定、またはDiscordの記録から再読み込みします'
  const old=commands.find(c=>c.name==='setup' && c.type===1)
  if(old && old.description!==description) throw Error('command exists')
  const channels=await call('/guilds/'+g+'/channels')
  const conflicts=channels.filter(c=>['ようこそ','イベント管理','申請管理','操作履歴'].includes(c.name) && !c.topic?.startsWith('EV1:'+app+':'))
  status('verified guild, existing names='+conflicts.length+'; waiting for ready.local.txt')
  step='ready'
  for(let k=0;k<1800 && !existsSync('ready.local.txt');k++) await pause(2000)
  const endpoint=readFileSync('ready.local.txt','utf8').trim()
  const url=new URL(endpoint)
  if(url.origin+url.pathname!==endpoint || url.protocol!=='https:' || !url.hostname.startsWith(cfg.name+'.') ||
    !url.hostname.endsWith('.workers.dev') || url.pathname!=='/interactions') throw Error('bad endpoint')
  if(bot.interactions_endpoint_url && bot.interactions_endpoint_url!==endpoint) throw Error('endpoint already set')
  step='secrets'
  const proc=spawnSync(process.execPath,[process.argv[2]||'node_modules/wrangler/bin/wrangler.js','secret','bulk','--config','wrangler.pilot.json'],{
    windowsHide:true,timeout:90000,input:JSON.stringify({DISCORD_TOKEN:token,DISCORD_PUBLIC_KEY:bot.verify_key}),stdio:['pipe','pipe','pipe']})
  if(proc.status!==0) throw Error('Wrangler failed')
  status('secrets saved; checking Discord handshake')
  step='endpoint'
  if(!bot.interactions_endpoint_url) {
    await pause(6000)
    await call('/applications/@me','PATCH',{interactions_endpoint_url:endpoint})
  }
  if((await call('/oauth2/applications/@me')).interactions_endpoint_url!==endpoint) throw Error('endpoint mismatch')
  step='command'
  if(!old) await call(route,'POST',{name:'setup',type:1,description,default_member_permissions:'8'})
  const active=(await call(route)).find(c=>c.type===1 && c.name==='setup')
  if(!active || active.guild_id!==g || active.default_member_permissions!=='8') throw Error('command mismatch')
  status('verified endpoint and admin /setup for pilot guild; existing names='+conflicts.length)
}
connect().catch(e=>{
  const msg=/^(HTTP \d+ \/ \d+|wrong app|wrong guild|command exists|endpoint already set|Wrangler failed|endpoint mismatch|command mismatch)$/.test(e.message)?e.message:'check configuration or network'
  status('failed '+step+' '+msg)
  process.exitCode=1
})
