import test from 'node:test'
import assert from 'node:assert/strict'
import worker,{Guild} from '../src/index.mjs'
import {Api,operate,sweep,immediate} from '../src/bot.mjs'
import {Space} from '../src/space.mjs'
import {parseDate,details,fmt,now} from '../src/ui.mjs'
class Fake extends Api {
  constructor() {
    super({APP_ID:'200'},'100')
    this.ch=[]
    this.roles=[]
    this.members=new Set()
    this.msg=[]
    this.counter=500
    this.calls=0
  }
  id(){return String(++this.counter)}
  async request(path,method='GET',data) {
    this.calls++
    this.remaining--
    const [,area,gid,kind,id]=path.split('/')
    if(area==='guilds') {
      if(kind==='members'){
        const role=path.split('/').at(-1)
        if(method==='GET') return {user:{id},roles:[...this.members].filter(x=>x.startsWith(id+':')).map(x=>x.split(':')[1])}
        if(this.interrupt){this.interrupt=false;throw Error('interrupted')}
        if(method==='PUT') this.members.add(id+':'+role)
        else this.members.delete(id+':'+role)
        return
      }
      const set=kind==='channels'?this.ch:this.roles
      if(method==='GET') return structuredClone(set)
      if(method==='PATCH') return Object.assign(set.find(r=>r.id===id),data)
      if(method==='DELETE') {
        assert.equal(kind,'roles')
        this.roles=this.roles.filter(r=>r.id!==id)
        for(const m of this.members) if(m.endsWith(':'+id)) this.members.delete(m)
        return
      }
      const r={...structuredClone(data),id:this.id()}
      set.push(r)
      return structuredClone(r)
    }
    assert.equal(area,'channels')
    if(kind==='permissions'){
      assert.equal(method,'PUT')
      const c=this.ch.find(c=>c.id===gid)
      const existing=c.permission_overwrites.find(o=>o.id===id)
      if(existing) Object.assign(existing,data)
      else c.permission_overwrites.push({id,...data})
      return null
    }
    if(!kind && method==='DELETE') {
      this.ch=this.ch.filter(c=>c.id!==gid)
      this.msg=this.msg.filter(m=>m.channel!==gid)
      return
    }
    if(!kind) return Object.assign(this.ch.find(c=>c.id===gid),data)
    if(kind==='invites') return {...data,channel:{id:gid},code:'test'}
    if(kind.startsWith('messages?')) {
      const q=new URLSearchParams(kind.split('?')[1])
      const after=Number(q.get('after')),before=Number(q.get('before')||Infinity)
      const all=this.msg.filter(m=>m.channel===gid && +m.id>after && +m.id<before).sort((a,b)=>a.id-b.id)
      return structuredClone((after?all.slice(0,100):all.slice(-100)).reverse())
    }
    if(id) {
      const current=this.msg.find(m=>m.id===id && m.channel===gid)
      if(!current) throw Object.assign(Error('no such message '+id),{status:404,code:10008})
      if(method==='DELETE') {this.msg=this.msg.filter(m=>m!==current);return}
      if(method==='PATCH') Object.assign(current,structuredClone(data))
      return structuredClone(current)
    }
    const m={id:this.id(),channel:gid,author:{id:this.bot},...structuredClone(data)}
    this.msg.push(m)
    return structuredClone(m)
  }
}
const data={name:'冬のイベント',summary:'公開情報',date:fmt(now()+172800),privateInfo:'秘密の案内',link:'https://example.org'}
const input=f=>Object.entries(f).map(([custom_id,value])=>({component:{custom_id,value}}))
async function setup() {
  const api=new Fake()
  const run=async(action,extra={})=>{
    api.calls=0
    api.remaining=45
    const r=await operate(api,{admin:true,uid:'300',action,...extra})
    assert.ok(api.calls<=45)
    return r
  }
  await run('install')
  const s=new Space(api)
  await s.load()
  const manage=(op,extra)=>run(op,{channel_id:s.manage,...extra})
  const create=async()=>{
    const preview=await manage('draft',{fields:input(data)})
    const job={embeds:preview.embeds,source:api.id()}
    await manage('create',job)
    await assert.rejects(manage('create',job),/作成済み/)
    return (await s.events()).find(x=>x.preview===job.source)
  }
  const user=(e,op,uid='400',extra={})=>run(op+':'+e.key,{admin:false,channel_id:s.lobby,uid,source:e.entry,...extra})
  const apply=(e,uid='400')=>run('submit:'+e.key+':'+e.entry,{admin:false,channel_id:s.lobby,uid,fields:input({name:'@abc_1',note:'非公開コメント'})})
  const judge=async(e,op,uid='400')=>{
    const a=(await s.requests(e)).find(a=>a.uid===uid)
    return run([op,e.key,uid,a.rev].join(':'),{channel_id:e.review??s.review,source:a.id})
  }
  return {api,s,run,manage,create,user,apply,judge}
}
test('setup is idempotent, existing resources and permission changes fail closed',async()=>{
  const {api,run,s}=await setup()
  await run('install')
  assert.equal(api.ch.length,5)
  assert.equal(api.msg.length,2)
  const c=api.ch.find(x=>x.id===s.review)
  c.permission_overwrites.push({id:'999'})
  await assert.rejects(run('install'),/公開範囲/)
  const other=new Fake()
  other.ch.push({name:'ようこそ'})
  await assert.rejects(operate(other,{action:'install',admin:true}),/既に/)
  assert.equal(other.ch.length,1)
})
test('individual overrides on shared channels preserve admin workflows without granting bot rights',async()=>{
  const {api,s,run,create,apply,manage}=await setup()
  const e=await create()
  await apply(e)
  const shared=api.ch.filter(c=>[s.manage,s.review,s.audit,s.lobby].includes(c.id)||c.name==='イベント運営・受付Bot')
  assert.equal(shared.length,5)
  const member='900000000000000012'
  for(const c of shared)c.permission_overwrites.push({id:member,type:1,allow:'3072',deny:'0'})
  shared[0].permission_overwrites.push({id:'900000000000000013',type:1,allow:'0',deny:'1024'})
  const original=structuredClone(shared)
  await run('install')
  assert.deepEqual(shared,original)
  const before=structuredClone(api.msg)
  const fields=input({...data,name:'変更後'})
  const action='save:m'+e.id+':'+e.rev
  const viewer={admin:false,roles:[],uid:member,source:e.id}
  await assert.rejects(manage(action,{...viewer,fields}),/全体運営/)
  await assert.rejects(manage('purge:m'+e.id+':'+e.rev,{...viewer,fields:input({confirm:e.name,key:e.key})}),/全体運営/)
  const [request]=await s.requests(e)
  await assert.rejects(run('approve:m'+e.id+':'+request.uid+':'+request.rev,{...viewer,source:request.id,channel_id:s.review}),/全体運営/)
  assert.deepEqual(api.msg,before)
  await apply(e,'401')
  await manage(action,{source:e.id,fields})
  const updated=await s.event('m'+e.id)
  assert.equal(updated.name,'変更後')
  assert.equal((await s.requests(updated)).length,2)
  await manage('purge:m'+updated.id+':'+updated.rev,{source:updated.id,fields:input({confirm:updated.name,key:updated.key})})
  assert.ok(!api.msg.some(m=>m.id===e.id))
  assert.deepEqual(shared,original)
})
test('manual members do not exempt shared roles, the bot, or event permissions from validation',async()=>{
  const {api,s,run,create,apply,manage}=await setup()
  const e=await create()
  const review=api.ch.find(c=>c.id===s.review)
  const member={id:'900000000000000012',type:1,allow:'1024',deny:'0'}
  review.permission_overwrites.push(member)
  const original=structuredClone(review.permission_overwrites)
  for(const id of [api.gid,api.bot,s.operator,'other-role']){
    review.permission_overwrites=structuredClone(original)
    const rule=review.permission_overwrites.find(x=>x.id===id)
    if(rule)rule.allow=String(BigInt(rule.allow)^1024n)
    else review.permission_overwrites.push({id,type:0,allow:'1024',deny:'0'})
    await assert.rejects(run('install'),err=>err.message.includes('#申請管理')&&!err.message.includes(member.id))
    await assert.rejects(apply(e),err=>err.message.includes('公開範囲')&&!err.message.includes('申請管理'))
  }
  review.permission_overwrites=original
  api.ch.find(c=>c.id===e.info).permission_overwrites.push(member)
  await assert.rejects(manage('save:m'+e.id+':'+e.rev,{source:e.id,fields:input(data)}),/専用チャンネル/)
})
test('pre-operator event with an extra room and two requests works without rerunning setup',async()=>{
  const {api,s,apply,manage}=await setup()
  api.roles=api.roles.filter(r=>r.id!==s.operator)
  api.msg.find(m=>m.id===s.managePost).components[0].components[0].custom_id='new'
  for(const c of api.ch){
    c.permission_overwrites=c.permission_overwrites.filter(o=>o.id!==s.operator)
    c.permission_overwrites.push({id:'900000000000000012',type:1,allow:'1024',deny:'0'})
  }
  const lobby=api.ch.find(c=>c.id===s.lobby)
  lobby.permission_overwrites.find(o=>o.id===api.gid).deny='2048'
  lobby.permission_overwrites.find(o=>o.id===api.bot).allow='68608'
  const previous=structuredClone(api.ch)
  api.remaining=45 // fresh event creation interaction, separate from setup
  await s.load()
  const e={...details(data),layout:2,team:[],extras:[['持ち物','chat']],key:'aa1122334455',
    phase:'building',rev:1,count:0,capacity:0,deadline:0,trial:false,reminder:false}
  await s.save(e)
  assert.ok(await s.build(e))
  await apply(e,'400')
  await apply(e,'401')
  const run=(op,event,fields)=>manage(op+':m'+event.id+':'+event.rev,{source:event.id,fields:input(fields)})
  assert.match((await run('list',e,{})).content,/申請 2名/)
  await run('save',e,{...data,summary:'更新後の概要'})
  const updated=await s.event('m'+e.id)
  assert.equal(updated.summary,'更新後の概要')
  assert.equal((await s.requests(updated)).length,2)
  await run('purge',updated,{confirm:updated.name,key:updated.key})
  assert.deepEqual(api.ch,previous)
  assert.equal(api.roles.length,0)
})
test('custom lobby permissions survive setup without changing management rights or private content',async()=>{
  const {api,s,run,manage,apply,create,judge}=await setup()
  const lobby=api.ch.find(c=>c.id===s.lobby)
  const everyone=lobby.permission_overwrites.find(o=>o.id===api.gid)
  assert.equal(BigInt(everyone.deny)&2048n,2048n)
  assert.equal(BigInt(everyone.allow)&1024n,1024n)
  assert.doesNotMatch((await run('install')).content,/既存の権限を維持/)
  const role='900000000000000019'
  lobby.permission_overwrites=[{id:role,type:0,allow:'3072',deny:'0'}]
  const saved=structuredClone(lobby)
  assert.match((await run('install')).content,/既存の権限を維持/)
  const e=await create()
  await apply(e)
  await judge(e,'approve')
  const viewer={uid:'400',admin:false,roles:[role],source:e.id}
  await assert.rejects(manage('save:m'+e.id+':'+e.rev,{...viewer,fields:input(data)}),/全体運営/)
  await assert.rejects(manage('purge:m'+e.id+':'+e.rev,{...viewer,fields:input({confirm:e.name,key:e.key})}),/全体運営/)
  assert.deepEqual(lobby,saved)
  assert.doesNotMatch(JSON.stringify(api.msg.filter(m=>m.channel===s.lobby)),/秘密|abc|非公開コメント/)
  api.ch.find(c=>c.id===s.review).permission_overwrites=[]
  await assert.rejects(run('install'),err=>err.message.includes('#申請管理')&&!err.message.includes('#ようこそ'))
})
test('a Discord denial for a lobby message gives targeted advice without leaking private channels',async t=>{
  const api=new Api({APP_ID:'200'},'100')
  api.lobbyId='500'
  t.mock.method(globalThis,'fetch',async()=>Response.json({code:50013},{status:403}))
  await assert.rejects(api.request('/channels/500/messages/42'),err=>err.status===403 && err.code===50013 && /#ようこそ.*履歴/.test(err.message))
  await assert.rejects(api.post('500',{content:'test'},'42'),/#ようこそ.*埋め込みリンク/)
  await assert.rejects(api.request('/channels/501/messages/42'),err=>!err.message.includes('501')&&!err.message.includes('#ようこそ'))
})
test('legacy setup adds only the operator overwrite without copying or removing manual entries',async()=>{
  const {api,s,run}=await setup()
  const member={id:'900000000000000012',type:1,allow:'1024',deny:'2048'}
  api.roles=api.roles.filter(r=>r.id!==s.operator)
  api.msg.find(m=>m.id===s.managePost).components[0].components[0].custom_id='new'
  for(const c of api.ch){
    c.permission_overwrites=c.permission_overwrites.filter(o=>o.id!==s.operator)
    if(c.id!==s.audit)c.permission_overwrites.push({...member})
  }
  await run('install')
  await s.load()
  for(const c of api.ch){
    assert.deepEqual(c.permission_overwrites.filter(o=>o.id===member.id),c.id===s.audit?[]:[member])
    assert.equal(c.permission_overwrites.some(o=>o.id===s.operator),c.id!==s.lobby)
  }
  assert.equal(api.members.size,0)
})
test('JST, real calendar dates and URL validation',()=>{
  assert.equal(fmt(parseDate('2028/02/29 01:23')),'2028/02/29 01:23')
  assert.throws(()=>parseDate('2027/02/29 01:23'))
  assert.throws(()=>details({...data,link:'javascript:alert(1)'}))
  const m=immediate({type:3,application_id:'1',message:{author:{id:'1'}},member:{permissions:'8'},data:{custom_id:'new'}})
  assert.equal(m.type,9)
  assert.equal(m.data.components[1].component.value,fmt(now()+86400).slice(0,10)+' 10:00')
})
test('private information never in lobby, only one event granted, hold/cancel/stale/deny',async()=>{
  const {api,s,create,apply,judge,user,run}=await setup()
  const e=await create(), other=await create()
  await apply(e);await apply(other)
  await assert.rejects(apply(e),/記録済み/)
  await judge(e,'hold')
  const [held]=await s.requests(e)
  assert.equal(held.name,'@abc_1')
  assert.equal(held.state,'held')
  assert.equal(api.members.size,0)
  await assert.rejects(run('approve:'+e.key+':400:2',{admin:false}),/管理者/)
  await judge(e,'approve')
  await assert.rejects(run('approve:'+e.key+':400:2',{channel_id:e.review,source:held.id}),/処理済み/)
  assert.deepEqual([...api.members],['400:'+e.role])
  await judge(other,'reject')
  assert.match((await user(e,'status')).content,/承認済み/)
  assert.match((await user(other,'status')).content,/却下/)
  const r=await user(e,'cancel')
  await run(r.components[0].components[0].custom_id,{uid:'400',admin:false,channel_id:s.lobby})
  assert.equal(api.members.size,0)
  await assert.rejects(apply(e),/1分/)
  assert.doesNotMatch(JSON.stringify(api.msg.filter(m=>m.channel===s.lobby)),/秘密|abc|非公開コメント/)
})
test('capacity, deadline, reminders, one-time invite and revoke',async()=>{
  const {api,s,create,manage,judge,apply}=await setup()
  let e=await create()
  await manage('limits:'+e.key+':1',{fields:input({cap:'1',reminder:'あり',deadline:fmt(now()+3600)})})
  e=(await s.events())[0]
  assert.match((await manage('issue:'+e.key+':2',{fields:input({user:''})})).content,/discord.gg/)
  await apply(e);await apply(e,'401')
  await judge(e,'approve')
  await assert.rejects(judge(e,'approve','401'),/定員/)
  await judge(e,'revoke')
  await judge(e,'approve','401')
  e.deadline=now()-1;e.date=now()+500
  await s.save(e)
  await sweep(api);await sweep(api);await sweep(api)
  assert.equal((await s.events())[0].phase,'closed')
  assert.equal(api.msg.filter(m=>m.content?.startsWith('開催のお知らせ')).length,1)
  await assert.rejects(apply(e,'402'),/終了/)
})
test('interrupted grants reconcile from Discord, archive in bounded batches',async()=>{
  const {api,s,create,manage,judge,apply}=await setup()
  const e=await create()
  await apply(e)
  api.interrupt=true
  assert.match((await judge(e,'approve')).content,/要手動対応/)
  assert.equal((await s.requests(e))[0].state,'granting')
  await sweep(api)
  assert.equal(api.members.size,0)
  await assert.rejects(judge(e,'confirm'),/要手動対応/)
  api.members.add('400:'+e.role)
  await judge(e,'confirm')
  assert.equal((await s.requests(e))[0].state,'approved')
  assert.equal(api.members.size,1)
  for(let n=1;n<6;n++) {await apply(e,'40'+n);await judge(e,'approve','40'+n)}
  await manage('finish:'+e.key+':1')
  assert.equal(api.members.size,2)
  assert.ok(!api.ch.find(x=>x.id===e.chat).permission_overwrites.some(x=>x.id===e.role))
  api.remaining=45 // A scheduled invocation has its own request budget.
  await sweep(api)
  assert.equal(api.members.size,0)
  assert.equal((await s.events())[0].phase,'archived')
})
test('changed role permissions or missing card stop approval',async()=>{
  const {api,create,judge,apply,user}=await setup()
  const e=await create()
  await apply(e)
  api.roles.find(r=>r.id===e.role).permissions='8'
  await assert.rejects(judge(e,'approve'),/専用ロール/)
  api.msg=api.msg.filter(x=>!x.embeds?.[0].footer?.text.includes('"request"'))
  await assert.rejects(user(e,'status'),/欠落/)
})
test('signed ping, rejected forged and expired requests, guild allowlist',async()=>{
  const keys=await crypto.subtle.generateKey('Ed25519',true,['sign','verify'])
  const env={DISCORD_PUBLIC_KEY:Buffer.from(await crypto.subtle.exportKey('raw',keys.publicKey)).toString('hex'),
    APP_ID:'200',GUILDS:'100000000000000001',DISCORD_TOKEN:'mock'}
  async function send(payload,ts=now(),mutate=false) {
    const body=JSON.stringify(payload)
    const sig=await crypto.subtle.sign('Ed25519',keys.privateKey,new TextEncoder().encode(ts+body))
    return worker.fetch(new Request('https://example.org/interactions',{method:'POST',headers:{
      'X-Signature-Ed25519':Buffer.from(sig).toString('hex'),'X-Signature-Timestamp':String(ts)},body:body+(mutate?' ':'')}),env,{})
  }
  assert.deepEqual(await (await send({type:1})).json(),{type:1})
  assert.equal((await send({type:1},now(),true)).status,401)
  assert.equal((await send({type:1},now()-800)).status,401)
  assert.equal((await (await send({type:2,application_id:'200',guild_id:'100000000000000002'})).json()).type,4)
})
test('trial entry stays in management, ordinary members cannot apply',async()=>{
  const {s,api,manage,apply}=await setup()
  const preview=await manage('draft',{fields:input(data)})
  await manage('trial',{embeds:preview.embeds,source:api.id()})
  const [e]=await s.events()
  assert.equal(api.msg.find(x=>x.id===e.entry).channel,s.manage)
  await assert.rejects(apply(e),/一致/)
  await manage('submit:'+e.key+':'+e.entry,{fields:input({name:'trial'})})
  assert.equal((await s.requests(e)).length,1)
  await manage('finish:'+e.key+':1')
  assert.equal(api.msg.filter(x=>x.channel===s.lobby).length,1)
})
test('guild lane serializes concurrent deliveries',async()=>{
  const guild_id='100000000000000001'
  const g=new Guild({},{GUILDS:guild_id}),done=[]
  g.run=async j=>{await new Promise(r=>setTimeout(r,j.delay));done.push(j.id)}
  await Promise.all([30,0,5].map((delay,id)=>g.fetch({json:async()=>({id,delay,guild_id})})))
  assert.deepEqual(done,[0,1,2])
})

test('privacy notices are descriptions, note optional, no change to old entry buttons',()=>{
  const i={type:3,application_id:'200',member:{permissions:'0'},message:{id:'600',author:{id:'200'}},data:{custom_id:'apply:old'}}
  const result=immediate(i)
  assert.equal(result.data.custom_id,'submit:old:600')
  assert.ok(result.data.components.every(x=>x.description.includes('個人情報') && x.description.length<=100))
  assert.equal(result.data.components[1].component.required,false)
  i.data.custom_id='contact'
  assert.match(immediate(i).data.components[0].description,/個人情報/)
})
test('layout form, multiple room presets, staff only in their own event, lock all channels',async()=>{
  const {s,api,manage,create}=await setup()
  let draft=await manage('draft',{fields:input(data)})
  const id='120000000000000001'
  function edit(op,values) {
    const i={type:5,application_id:api.bot,member:{permissions:'8'},message:{author:{id:api.bot},embeds:draft.embeds,flags:64},
      data:{custom_id:op,components:Object.entries(values).map(([custom_id,val])=>({component:{custom_id,...(Array.isArray(val)?{values:val}:{value:val})}}))}}
    const r=immediate(i)
    assert.equal(r.type,7)
    draft=r.data
  }
  edit('addRooms',{names:'会場\n連絡',mode:['info']})
  edit('addRooms',{names:'内部',mode:['staff']})
  edit('addRooms',{names:'打合せ',mode:['staffVoice']})
  assert.throws(()=>edit('addRooms',{names:'質問',mode:['chat']}))
  edit('setTeam',{team:[id]})
  const source=api.id()
  await manage('create',{embeds:draft.embeds,source})
  const e=(await s.events())[0]
  if(e.phase==='building') await manage('retry:m'+e.id+':1',{source:e.id})
  Object.assign(e,await s.event('m'+e.id))
  assert.equal(e.phase,'open')
  assert.equal(e.extras.length,4)
  assert.ok(api.roles.every(x=>x.name.startsWith('【Bot管理】')&&x.permissions==='0'))
  assert.ok(api.members.has(id+':'+e.staffRole))
  const channel=key=>api.ch.find(c=>c.id===e[key])
  const allow=(k,r)=>BigInt(channel(k).permission_overwrites.find(x=>x.id===r)?.allow||0)
  for(const k of ['office','opsVoice','x2','x3']) {
    assert.equal(allow(k,e.role),0n)
    assert.ok(allow(k,e.staffRole)&1024n)
  }
  for(const k of ['info','x0','x1']) {
    assert.ok(allow(k,e.staffRole)&2048n)
    assert.equal(allow(k,e.role)&2048n,0n)
  }
  assert.ok(allow('questions',e.role)&2048n)
  assert.ok(allow('generalVoice',e.role)&(1n<<20n))
  assert.ok(allow('opsVoice',api.bot)&(1n<<20n))
  assert.equal(allow('opsVoice',api.bot)&(1n<<21n),0n)
  assert.equal(channel('opsVoice').type,2)
  assert.ok(!api.ch.find(c=>c.id===s.review).permission_overwrites.some(o=>o.id===e.staffRole))
  const other=await create()
  assert.equal(api.members.has(id+':'+other.staffRole),false)
  await manage('finish:m'+e.id+':1')
  assert.equal(api.members.size,0)
  assert.ok(api.ch.filter(c=>c.parent_id===e.category).every(c=>c.permission_overwrites.length===3))
})
test('role changes use exact card, and withdrawal succeeds after channel drift',async()=>{
  const {api,s,create,apply,judge,run}=await setup()
  const e=await create()
  await apply(e)
  const card=api.msg.find(m=>m.channel===e.review)
  const action=card.components[0].components[0].custom_id
  assert.match(action,/^approve:m\d+:/)
  await run(action,{channel_id:e.review,source:card.id})
  api.ch.find(c=>c.id===e.chat).permission_overwrites.push({id:'900'})
  await judge(e,'revoke')
  assert.equal(api.members.size,0)
})
test('no global 600-message ceiling; other channels and contact messages cannot become applications',async()=>{
  const {s,api,create,apply,judge,user}=await setup()
  const e=await create()
  for(let i=0;i<650;i++) {
    await api.post(s.review,{content:'contact'})
    await api.post(s.manage,{content:'other'})
  }
  await apply(e)
  assert.equal((await s.requests(e)).length,1)
  await judge(e,'approve')
  assert.match((await user(e,'status')).content,/承認済み/)
  assert.equal((await s.events()).length,1)
})
test('each team handles only its own cards, with separate staff rooms and history',async()=>{
  const {api,s,run,create,apply,manage}=await setup()
  const e=await create(), b=await create()
  await run('install')
  const room=k=>api.ch.find(c=>c.id===e[k])
  for(const k of ['office','review','audit','opsVoice']) {
    assert.equal(room(k).parent_id,e.staffCategory)
    assert.ok(!room(k).permission_overwrites.some(x=>x.id===e.role))
    if(k!=='opsVoice') assert.deepEqual(room(k).permission_overwrites,room('staffCategory').permission_overwrites)
  }
  for(const k of ['info','chat','questions','generalVoice']) assert.equal(room(k).parent_id,e.category)
  assert.deepEqual(room('chat').permission_overwrites,room('category').permission_overwrites)
  await apply(e);await apply(b)
  const staff={uid:'701',admin:false,roles:[e.staffRole]}
  const act=async(event,op,overrides={})=>{
    const [a]=await s.requests(event)
    return run([op,'m'+event.id,a.uid,a.rev].join(':'),{...staff,channel_id:event.review,source:a.id,...overrides})
  }
  assert.ok(!api.msg.some(m=>m.channel===s.review && api.card(m,'request')))
  await assert.rejects(act(b,'approve'),/運営専用/)
  await assert.rejects(act(e,'approve',{channel_id:b.review}),/運営専用/)
  await assert.rejects(act(e,'approve',{channel_id:s.review}),/運営専用/)
  await assert.rejects(act(e,'approve',{roles:[e.role]}),/運営専用/)
  await assert.rejects(act(e,'approve',{source:(await s.requests(b))[0].id}))
  await assert.rejects(manage('close:m'+e.id+':1',{...staff,source:e.id}),/全体運営/)
  await act(e,'hold')
  await act(e,'approve')
  assert.deepEqual([...api.members],['400:'+e.role])
  assert.ok(api.msg.some(m=>m.channel===e.audit && m.content.includes('承認済み')))
  assert.ok(!api.msg.some(m=>m.channel===b.audit && m.content.includes(e.key)))
  await act(e,'revoke')
  assert.equal(api.members.size,0)
  await act(b,'reject',{roles:[b.staffRole]})
  assert.equal((await s.requests(b))[0].state,'rejected')
  await manage('finish:m'+e.id+':1')
  for(const k of ['review','audit','staffCategory']) assert.ok(!room(k).permission_overwrites.some(o=>o.id===e.staffRole))
  await assert.rejects(act(e,'approve'),/運営専用/)
})
test('private records never go to a moved or exposed review room',async()=>{
  const {api,create,apply,judge}=await setup()
  const e=await create(), b=await create()
  const c=api.ch.find(c=>c.id===e.review)
  c.parent_id=b.staffCategory
  await assert.rejects(apply(e),/権限/)
  c.parent_id=e.staffCategory
  c.permission_overwrites.push({type:0,id:e.role,allow:'1024',deny:'0'})
  await assert.rejects(apply(e),/権限/)
  assert.ok(!api.msg.some(m=>m.channel===c.id))
  c.permission_overwrites.pop()
  await apply(e)
  c.topic='changed'
  await assert.rejects(judge(e,'approve'),/トピック/)
  assert.equal(api.members.size,0)
})
test('existing single-category events stay private to global reviewers alongside new events',async()=>{
  const {api,s,apply,judge,run,create}=await setup()
  const old={...details(data),key:'ab1234567890',layout:2,operator:s.operator,phase:'building',rev:1,count:0,team:[],extras:[]}
  await s.save(old)
  api.remaining=45
  assert.equal(await s.build(old),true)
  await apply(old)
  const newer=await create()
  await run('install')
  const [record]=await s.requests(old)
  assert.equal(api.msg.find(m=>m.id===record.id).channel,s.review)
  for(const role of [old.staffRole,newer.staffRole]) {
    await assert.rejects(run('approve:m'+old.id+':400:1',{admin:false,roles:[role],channel_id:s.review,source:record.id}),/全体運営/)
  }
  await judge(old,'approve')
  assert.ok(api.members.has('400:'+old.role))
  assert.equal((await s.requests(newer)).length,0)
})
test('legacy cards and original role name still work',async()=>{
  const {api,s,apply,judge,run}=await setup()
  const e={...details(data),key:'aa111bbbb555',phase:'building',rev:1,count:0,capacity:0,deadline:0}
  await s.save(e)
  await s.build(e)
  assert.equal(api.roles.find(r=>r.id===e.role).name,'参加・'+e.key)
  assert.equal(e.staffRole,undefined)
  await apply(e)
  await judge(e,'approve')
  await run('close:'+e.key+':1',{channel_id:s.manage,source:e.id})
  assert.equal((await s.events())[0].phase,'closed')
})
test('guild queue releases all request data after success, duplicate and failure',async t=>{
  const guild_id='100000000000000001', uid='111122223333444455'
  const env={GUILDS:guild_id,APP_ID:'200'}
  const g=new Guild(new Proxy({},{get(){throw Error('unexpected storage access')}}),env)
  const job={action:'send',uid,guild_id,token:'temporary',fields:input({text:'private'})}
  const request={json:async()=>structuredClone(job)}
  const finish=t.mock.method(Api.prototype,'finish',async()=>{})
  let release,entries=0
  g.run=async()=>{entries++;await new Promise(r=>{release=r})}
  const first=g.fetch(request)
  await Promise.resolve()
  await g.fetch(request)
  assert.equal(entries,1)
  assert.equal(finish.mock.callCount(),1)
  release()
  await first
  const cleared=()=>{
    assert.equal(g.tail,null)
    assert.equal(g.active.size,0)
    assert.deepEqual(Object.keys(g).sort(),['active','env','run','tail'])
    assert.doesNotMatch(JSON.stringify(g),/111122223333444455|private|temporary/)
  }
  cleared()
  g.run=async()=>{throw Error('failed')}
  await assert.rejects(g.fetch(request),/failed/)
  cleared()
})
test('inquiry cooldown is checked against existing Discord messages only',async()=>{
  const {s,run,api}=await setup()
  const sender=uid=>run('send',{uid,admin:false,channel_id:s.lobby,fields:input({text:'private'})})
  await sender('400')
  const row=api.msg.find(m=>m.channel===s.review)
  row.id=String(BigInt(Date.now()-1420070400000)<<22n)
  await assert.rejects(sender('400'),/1分に1回/)
  await sender('401')
  row.id=String(BigInt(Date.now()-61000-1420070400000)<<22n)
  await sender('400')
  assert.equal(api.msg.filter(m=>m.channel===s.review).length,3)
})
test('full layout continues across free-tier request budgets and handles staff edits',async()=>{
  const {s,api,manage}=await setup()
  const draft=await manage('draft',{fields:input(data)})
  const members=Array.from({length:5},(_,i)=>String(130000000000000000n+BigInt(i)))
  const initial=JSON.parse(draft.embeds[0].footer.text.slice(4))
  const extras=Array.from({length:8},(_,i)=>['追加'+i,'staffVoice'])
  draft.embeds[0].footer.text='EV1 '+JSON.stringify({...initial,team:members,extras})
  await manage('trial',{source:api.id(),embeds:draft.embeds})
  const [record]=await s.events()
  const ref='m'+record.id
  assert.equal(record.phase,'building')
  await manage('retry:'+ref+':1',{source:record.id})
  const e=await s.event(ref)
  assert.equal(e.phase,'open')
  assert.equal(api.roles.length,3)
  assert.equal(api.ch.filter(c=>c.parent_id===e.category).length,4)
  assert.equal(api.ch.filter(c=>c.parent_id===e.staffCategory).length,12)
  assert.equal(api.members.size,5)
  await manage('changeTeam:'+ref+':1',{source:e.id,fields:[{component:{custom_id:'team',values:[]}}]})
  assert.equal(api.members.size,0)
  await manage('finish:'+ref+':2')
  assert.equal((await s.event(ref)).phase,'archived')
})
test('new public entry and judge references round-trip with a real optional note and manual release',async()=>{
  const {api,run,create,s}=await setup()
  const e=await create()
  const entry=api.msg.find(m=>m.id===e.entry)
  const r=immediate({type:3,application_id:api.bot,member:{permissions:'0'},message:entry,data:entry.components[0].components[0]})
  await run(r.data.custom_id,{admin:false,channel_id:s.lobby,uid:'501',fields:input({name:'test',note:'確認用'})})
  const m=api.msg.find(m=>m.channel===e.review)
  assert.ok(m.embeds[0].fields.some(f=>f.value==='確認用'))
  const judge=()=>run(m.components[0].components[0].custom_id,{channel_id:e.review,source:m.id})
  await judge()
  assert.equal(api.members.size,1)
  api.interrupt=true
  assert.match((await judge()).content,/手動対応/)
  await sweep(api)
  assert.equal(api.members.size,1)
  api.members.clear()
  await judge()
  assert.equal((await s.requests(e))[0].state,'revoked')
})
test('bot accounts cannot be chosen for the staff role',()=>{
  assert.throws(()=>immediate({type:5,application_id:'200',member:{permissions:'8'},data:{
    custom_id:'setTeam',resolved:{users:{'999':{bot:true}}}}}),/Botは選べません/)
})
const delegated=(s,extra={})=>({admin:false,roles:[s.operator],...extra})
const removal=(e,extra={})=>({source:e.id,fields:input({confirm:e.name,key:e.key}),...extra})
const deletion=e=>'purge:m'+e.id+':'+e.rev
test('global operators use the signed panel, all event channels and review actions, without admin or setup',async()=>{
  const {api,s,run,manage,apply}=await setup()
  const r=api.roles.find(r=>r.id===s.operator)
  assert.equal(r.name,'【Bot管理】全体運営')
  assert.equal(r.permissions,'0')
  api.members.add('300:'+r.id)
  await run('install')
  assert.deepEqual([...api.members],['300:'+r.id])
  assert.equal(api.roles.length,1)
  await assert.rejects(run('install',delegated(s)),/管理者/)
  const msg=api.msg.find(m=>m.id===s.managePost)
  const i={type:3,application_id:api.bot,message:msg,member:{permissions:'0',roles:[r.id]},data:msg.components[0].components[0]}
  assert.equal(immediate(i).data.custom_id,'draft')
  const draft=await manage('draft',delegated(s,{fields:input(data)}))
  await manage('create',delegated(s,{source:api.id(),embeds:draft.embeds}))
  const [e]=await s.events()
  assert.equal(e.operator,r.id)
  for(const c of api.ch) {
    const allow=id=>BigInt(c.permission_overwrites.find(o=>o.id===id)?.allow||0)
    if(c.id===s.lobby) {assert.equal(allow(api.gid)&2048n,0n);continue}
    assert.ok(allow(r.id)&1024n)
    if(c.type===2) assert.ok(allow(r.id)&(1n<<20n))
    if([s.manage,s.review,s.audit].includes(c.id)) assert.equal(allow(e.staffRole)|allow(e.role),0n)
  }
  i.member.roles=[e.staffRole]
  assert.throws(()=>immediate(i),/全体運営/)
  await apply(e)
  const [a]=await s.requests(e)
  const j={channel_id:e.review,source:a.id}
  const action='approve:m'+e.id+':400:1'
  for(const roles of [[e.role],[]]) await assert.rejects(run(action,{...j,admin:false,roles}),/全体運営/)
  await run(action,delegated(s,j))
  assert.ok(api.members.has('400:'+e.role))
  await manage('save:m'+e.id+':1',delegated(s,{fields:input({...data,name:'春の回'})}))
  assert.ok(api.roles.filter(x=>x.id!==r.id).every(x=>x.name.includes('春の回')))
  assert.ok(api.members.has('400:'+e.role))
})
test('setup migrates old ACLs and existing roles in place, including already cleared archives',async()=>{
  const {api,s,create,apply,judge,run}=await setup()
  const e=await create()
  await apply(e)
  await judge(e,'approve')
  const previous=s.operator
  api.roles=api.roles.filter(r=>r.id!==previous)
  api.roles.forEach(r=>r.name=r.name.replace(e.name+'・',''))
  const panel=api.msg.find(m=>m.id===s.managePost)
  panel.components[0].components[0].custom_id='new'
  for(const c of api.ch) {
    c.permission_overwrites=c.permission_overwrites.filter(o=>o.id!==previous)
    for(const o of c.permission_overwrites) if([e.staffRole,e.role].includes(o.id)) {
      o.allow=String(BigInt(o.allow)&~(49152n|(1n<<35n)|(1n<<38n)))
    }
  }
  delete e.operator
  await s.save(e)
  await s.save({...e,id:undefined,phase:'archived',split:false,key:'000000000001',category:'7000',role:'7001',staffRole:'7002',chat:'7003',info:'7004',
    office:'7005',questions:'7006',generalVoice:'7007',opsVoice:'7008'})
  api.roles.push({id:'999',name:'【Bot管理】全体運営',permissions:'0'})
  await assert.rejects(run('install'),/同名/)
  api.roles.pop()
  await run('install')
  await s.load()
  const migrated=await s.event('m'+e.id)
  s.verify(migrated)
  assert.equal(migrated.operator,s.operator)
  assert.equal(migrated.role,e.role)
  assert.ok(api.members.has('400:'+e.role))
  assert.equal((await s.requests(e))[0].state,'approved')
  await run('install')
  assert.equal(api.roles.length,3)
})
test('conversation allows media, reactions and public threads, tolerates manual attachment blocking',async()=>{
  const {api,create,apply,judge}=await setup()
  const e=await create()
  const allow=(k,id)=>api.ch.find(c=>c.id===e[k]).permission_overwrites.find(o=>o.id===id)
  const bits=2048n|64n|49152n|(1n<<35n)|(1n<<38n)
  for(const [k,id] of [['chat',e.role],['questions',e.role],['office',e.staffRole],['info',e.operator]]) {
    assert.equal(BigInt(allow(k,id).allow)&bits,bits)
    assert.equal(BigInt(allow(k,id).allow)&131072n,0n)
  }
  assert.equal(BigInt(allow('info',e.role).allow)&bits,0n)
  const rule=allow('chat',e.role)
  rule.allow=String(BigInt(rule.allow)&~32768n)
  rule.deny='32768'
  await apply(e)
  await judge(e,'approve')
  assert.ok(api.members.has('400:'+e.role))
})
test('permanent deletion requires typed event name, key, original card, current revision and operator',async()=>{
  const {api,s,create,apply,manage}=await setup()
  const e=await create(), other=await create()
  await apply(e)
  await apply(other)
  const message=api.msg.find(m=>m.id===e.id)
  const data=message.components.flatMap(r=>r.components).find(b=>b.label==='完全削除')
  const i={type:3,application_id:api.bot,member:{permissions:'0',roles:[s.operator]},message,data}
  assert.equal(immediate(i).data.custom_id,deletion(e))
  await assert.rejects(manage(deletion(e),removal(e,{admin:false,roles:[e.staffRole]})),/全体運営/)
  await assert.rejects(manage(deletion(e),removal(e,{source:other.id})))
  await assert.rejects(manage(deletion(e),removal(e,{fields:input({confirm:e.name,key:other.key})})),/一致/)
  await assert.rejects(manage('purge:m'+e.id+':0',removal(e)))
  api.ch.push({id:'999',parent_id:e.category})
  await assert.rejects(manage(deletion(e),removal(e)),/管理外/)
  api.ch.pop()
  api.ch.push({id:'999',permission_overwrites:[{id:e.role}]})
  await assert.rejects(manage(deletion(e),removal(e)),/別のチャンネル/)
  api.ch.pop()
  assert.equal(api.ch.length,25)
  await manage(deletion(e),delegated(s,removal(e)))
  assert.equal(api.ch.length,15)
  assert.equal(api.roles.length,3)
  assert.equal((await s.events())[0].id,other.id)
  assert.equal((await s.requests(other)).length,1)
  assert.ok(api.msg.some(m=>m.channel===s.audit && m.content.includes('完全削除完了')))
  assert.ok(!api.msg.some(m=>[e.id,e.entry].includes(m.id) || api.card(m,'request')?.key===e.key))
})
test('purge archived event in batches, no automatic destructive retry or action on other data',async()=>{
  const {api,s,create,manage}=await setup()
  const e=await create()
  await manage('finish:m'+e.id+':1')
  for(let n=0;n<70;n++) await api.post(s.review,{embeds:[{footer:{text:'EV1 '+JSON.stringify({kind:'request',key:e.key,uid:String(n)})}}]})
  await api.post(s.review,{content:'keep'})
  const latest=async()=>s.event('m'+e.id)
  let card=await latest()
  assert.equal(card.phase,'archived')
  for(let n=0;n<5;n++) {
    const result=await manage(deletion(card),removal(card))
    if(result.content.includes('完全削除しました')) break
    card=await latest()
    assert.equal(card.phase,'deleting')
    const count=api.msg.length
    api.remaining=45
    await sweep(api)
    assert.equal(api.msg.length,count)
  }
  assert.equal((await s.events()).length,0)
  assert.equal(api.msg.filter(m=>m.channel===s.review).length,1)
  assert.equal(api.roles.length,1)
})
test('deleting a test publication survives interruption without touching the shared panel or lobby',async()=>{
  const {api,s,manage}=await setup()
  const draft=await manage('draft',{fields:input(data)})
  await manage('trial',{embeds:draft.embeds,source:api.id()})
  const [e]=await s.events()
  const original=api.request.bind(api)
  api.request=async(path,method,body)=>{
    if(method==='DELETE' && path==='/channels/'+e.office) throw Error('interrupted')
    return original(path,method,body)
  }
  await assert.rejects(manage(deletion(e),removal(e)),/interrupted/)
  const [partial]=await s.events()
  assert.equal(partial.phase,'deleting')
  assert.ok(!api.msg.some(m=>m.id===e.entry))
  assert.ok(api.ch.some(c=>c.id===e.office))
  api.request=original
  await assert.rejects(manage(deletion(e),removal(e)),/最新/)
  await manage(deletion(partial),removal(partial))
  assert.deepEqual(api.msg.filter(m=>m.channel!==s.audit).map(m=>m.id),[s.managePost,s.lobbyPost])
  assert.equal(api.ch.length,5)
})
test('a new role with the same name cannot inherit control through setup or the event handler',async()=>{
  const {api,s,run,manage}=await setup()
  const clone={...api.roles[0],id:'12345'}
  api.roles=[clone]
  await assert.rejects(run('install'),/全体運営ロール/)
  await assert.rejects(manage('draft',{admin:false,roles:[clone.id],fields:input(data)}),/全体運営専用/)
  assert.notEqual(clone.id,s.operator)
})
const staffIds=Array.from({length:7},(_,n)=>String(170000000000000000n+BigInt(n)))
const inviteFields=(e,values)=>({source:e.id,fields:[{component:{custom_id:'team',values}}]})
const inviteKey=e=>'addStaff:m'+e.id+':'+e.rev
const staffButton=m=>m.components.flatMap(r=>r.components).find(b=>b.label==='運営に招待')
test('staff invitation opens an empty user picker, adds only the chosen users and keeps other roles',async()=>{
  const {api,s,create,manage}=await setup()
  const e=await create(),other=await create()
  const [one,two,three]=staffIds
  const message=()=>api.msg.find(m=>m.id===e.id)
  const form=()=>immediate({type:3,application_id:api.bot,member:{permissions:'0',roles:[s.operator]},message:message(),data:staffButton(message())})
  assert.equal(form().data.custom_id,inviteKey(e))
  const picker=form().data.components[0].component
  assert.equal(picker.type,5)
  assert.equal(picker.min_values,1)
  assert.equal(picker.default_values,undefined)
  await manage(inviteKey(e),delegated(s,inviteFields(e,[one])))
  assert.equal(form().data.components[0].component.max_values,4)
  await assert.rejects(manage(inviteKey(e),inviteFields(e,[two])),/最新/)
  const next=await s.event('m'+e.id)
  api.members.add(three+':'+other.staffRole)
  const r=await manage(inviteKey(next),inviteFields(next,[one,two,three]))
  assert.match(r.content,/すでに運営/)
  assert.deepEqual([...api.members].sort(),[one+':'+e.staffRole,two+':'+e.staffRole,three+':'+e.staffRole,three+':'+other.staffRole].sort())
  const done=await s.event('m'+e.id)
  assert.deepEqual(done.team,[one,two,three])
  assert.match((await manage(inviteKey(done),inviteFields(done,[one]))).content,/すでに/)
  assert.ok(api.msg.some(m=>m.channel===s.audit && m.content.includes('イベント運営に招待') && m.content.includes(two)))
  await manage('finish:m'+e.id+':'+done.rev)
  assert.equal(staffButton(message()),undefined)
  assert.deepEqual([...api.members],[three+':'+other.staffRole])
})
test('staff invitation rejects wrong permissions, cards, bots, unsafe roles and over-capacity batches',async()=>{
  const {api,s,create,manage}=await setup()
  const e=await create(),other=await create()
  const fields=inviteFields(e,[staffIds[0]])
  await assert.rejects(manage(inviteKey(e),{...fields,admin:false,roles:[e.staffRole]}),/全体運営/)
  await assert.rejects(manage(inviteKey(e),{...fields,source:other.id}))
  await assert.rejects(manage(inviteKey(e),inviteFields(e,[])),/選択/)
  assert.throws(()=>immediate({type:5,member:{permissions:'8'},data:{custom_id:inviteKey(e),resolved:{users:{a:{bot:true}}}}}),/Bot/)
  const ch=api.ch.find(c=>c.id===other.office)
  ch.permission_overwrites.push({id:e.staffRole})
  await assert.rejects(manage(inviteKey(e),fields),/別のチャンネル/)
  ch.permission_overwrites.pop()
  assert.equal(api.members.size,0)
  await manage(inviteKey(e),inviteFields(e,staffIds.slice(0,4)))
  const next=await s.event('m'+e.id)
  await assert.rejects(manage(inviteKey(next),inviteFields(next,staffIds.slice(4))),/合計5人/)
  assert.equal(api.members.size,4)
})
test('scheduled refresh upgrades a closed event card once without assigning any roles',async()=>{
  const {api,s,create,manage}=await setup()
  const e=await create()
  await manage('close:m'+e.id+':1',{source:e.id})
  const message=api.msg.find(m=>m.id===e.id)
  const meta=JSON.parse(message.embeds[0].footer.text.slice(4))
  delete meta.ui
  message.embeds[0].footer.text='EV1 '+JSON.stringify(meta)
  message.components=[]
  api.remaining=45
  await sweep(api)
  assert.ok(staffButton(message))
  assert.equal(api.members.size,0)
  const closed=await s.event('m'+e.id)
  assert.equal(closed.phase,'closed')
  await manage(inviteKey(closed),inviteFields(closed,[staffIds[0]]))
  assert.equal(api.members.size,1)
})
test('signed jobs run only on first Discord acknowledgement and never retain user data',async t=>{
  const guild_id='100000000000000001', uid='111122223333444455'
  const keys=await crypto.subtle.generateKey('Ed25519',true,['sign','verify'])
  const config={GUILDS:guild_id,APP_ID:'200',DISCORD_TOKEN:'mock',
    DISCORD_PUBLIC_KEY:Buffer.from(await crypto.subtle.exportKey('raw',keys.publicKey)).toString('hex')}
  let storage=0,dispatches=0,replies=0,callbacks=0
  const g=new Guild({get storage(){storage++;throw Error('no storage')}},config)
  const env={...config,GUILD:{idFromName:id=>id,get:()=>({fetch:async(url,options)=>{
    dispatches++
    assert.equal(url,'https://internal/job')
    assert.doesNotMatch(options.body,/private-profile|unneeded|111111111111111111/)
    return g.fetch(new Request(url,options))
  }})}}
  const jobs=[]
  const ctx={waitUntil:p=>jobs.push(p)}
  const payload={type:5,id:'111111111111111111',guild_id,application_id:config.APP_ID,channel_id:'202',
    member:{user:{id:uid,username:'private-profile'},permissions:'8',roles:['unneeded']},
    token:'temporary-interaction',data:{custom_id:'send',components:input({text:'private-note'})}}
  const body=JSON.stringify(payload),ts=String(now())
  const sig=Buffer.from(await crypto.subtle.sign('Ed25519',keys.privateKey,new TextEncoder().encode(ts+body))).toString('hex')
  const submit=(runtime=env)=>worker.fetch(new Request('https://example.org/interactions',{method:'POST',headers:{
    'X-Signature-Ed25519':sig,'X-Signature-Timestamp':ts},body}),runtime,ctx)
  const calls=[]
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    calls.push({url,options})
    if(url.endsWith('/callback')){
      callbacks++
      if(callbacks===3) throw Error('uncertain callback')
      return callbacks===1?new Response(null,{status:204}):Response.json({code:40060},{status:400})
    }
    if(url.endsWith('/messages/@original')) {replies++;return Response.json({})}
    return Response.json({code:50013},{status:403})
  })
  await t.test('missing or mismatched deployment settings block even a valid signed action',async()=>{
    for(const change of [{APP_ID:undefined},{APP_ID:'201'},{GUILDS:undefined},{GUILDS:'100000000000000002'},{DISCORD_TOKEN:''}]){
      const result=await (await submit({...env,...change})).json()
      assert.equal(result.type,4)
      assert.match(result.data.content,/このサーバーでは現在受付を利用できません/)
    }
    assert.equal(calls.length,0)
    assert.equal(jobs.length,0)
    assert.equal(dispatches,0)
  })
  const first=await submit()
  assert.equal(first.status,202)
  assert.match(first.headers.get('cache-control'),/no-store/)
  await Promise.all(jobs)
  await submit()
  await submit()
  await Promise.all(jobs)
  assert.equal(callbacks,3)
  assert.equal(dispatches,1)
  assert.equal(replies,1)
  assert.equal(storage,0)
  assert.equal(g.active.size,0)
  assert.equal(g.tail,null)
  assert.deepEqual(Object.keys(g).sort(),['active','env','tail'])
  assert.doesNotMatch(JSON.stringify(g),/111122223333444455|private-|temporary-interaction/)
  assert.ok(calls.every(({url,options})=>url.startsWith('https://discord.com/api/v10/') && options.cache==='no-store'))
  assert.equal(calls[0].options.headers.Authorization,undefined)
  assert.deepEqual(JSON.parse(calls[0].options.body),{type:5,data:{flags:64}})
})
test('no Worker storage, cache writes, or diagnostic logging in runtime modules',async()=>{
  const fs=await import('node:fs/promises')
  const root=new URL('../src/',import.meta.url)
  for(const name of await fs.readdir(root)) {
    const code=await fs.readFile(new URL(name,root),'utf8')
    assert.doesNotMatch(code,/\.storage\b|\bcaches\s*\.|console\s*\.|\.writeDataPoint\s*\(|\.put\s*\(/,name)
  }
  const conf=JSON.parse(await fs.readFile(new URL('../wrangler.json',import.meta.url),'utf8'))
  assert.equal(conf.logpush,false)
  assert.deepEqual(conf.tail_consumers,[])
  assert.equal(conf.observability.enabled,false)
  for(const kind of ['logs','traces']) {
    assert.equal(conf.observability[kind].enabled,false)
    assert.equal(conf.observability[kind].persist,false)
  }
})
