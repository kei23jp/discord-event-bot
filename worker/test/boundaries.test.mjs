// Local contract checks only. No Discord login, Worker credentials or network.
import test from 'node:test'
import assert from 'node:assert/strict'
import worker,{Guild} from '../src/index.mjs'
import {Api,Notice} from '../src/api.mjs'
import {operate,sweep} from '../src/bot.mjs'
import {Space} from '../src/space.mjs'
import {adminEmbed,applicant,decode,details,entry,fmt,immediate,now,review} from '../src/ui.mjs'
import {extrasFor,teamFor} from '../src/layout.mjs'

const A='100000000000000001',B='200000000000000001',C='300000000000000001'
const app='400000000000000001',organizer='500000000000000001',guest='500000000000000002'
const staff='500000000000000003',onlyB='500000000000000004'
const fields=o=>Object.entries(o).map(([custom_id,v])=>({type:18,component:{custom_id,...(Array.isArray(v)?{type:5,values:v}:{type:4,value:v})}}))
const choices=m=>m.components.flatMap(r=>r.components)
const data={name:'春の会',summary:'公開案内',date:fmt(now()+86400*3),privateInfo:'内部の案内'}
const ref=e=>'m'+e.id
const frozen=s=>JSON.stringify(s)
const noMentions=m=>assert.deepEqual(m.allowed_mentions,{parse:[]})

// Route the real API client's requests into separate in-memory guilds.
// The transcript checks *all* reads and writes, including failed requests.
function fixture(t) {
  const servers=new Map(),trace=[],callbacks=[],jobs=[],waiting=[]
  for(const id of [A,B]) servers.set(id,{id,counter:0,channels:[],roles:[],messages:[],grants:[],invites:[]})
  const env={APP_ID:app,GUILDS:A+','+B,DISCORD_TOKEN:'mock'}
  let expected
  const next=s=>String(BigInt(s.id)+BigInt(++s.counter))
  const error=code=>Response.json({code},{status:404})
  const empty=()=>new Response(null,{status:204})
  const lanes=new Map()
  env.GUILD={idFromName:id=>id,get:id=>({fetch:async(url,opt)=>{
    const job=JSON.parse(opt.body)
    jobs.push([id,job.guild_id])
    if(!lanes.has(id))lanes.set(id,new Guild({},env))
    return lanes.get(id).fetch(new Request(url,opt))
  }})}
  const failures=[]
  const respond=async(url,init)=>{
    const u=new URL(url),method=init.method
    assert.equal(u.origin,'https://discord.com')
    assert.equal(init.redirect,'manual')
    assert.equal(init.cache,'no-store')
    const [,prefix,v,ns,id,kind,mid,,rid]=u.pathname.split('/')
    assert.equal(prefix,'api');assert.equal(v,'v10')
    const body=init.body?JSON.parse(init.body):null
    if(ns==='interactions'||ns==='webhooks') {
      assert.equal(init.headers.Authorization,undefined)
      if(ns==='webhooks') {assert.equal(id,app);noMentions(body)}
      callbacks.push({ns,body})
      return empty()
    }
    const s=ns==='guilds'?servers.get(id):[...servers.values()].find(x=>x.channels.some(c=>c.id===id))
    trace.push({expected,actual:s?.id,method,path:u.pathname})
    if(!s)return error(10003)
    assert.equal(init.headers.Authorization,'Bot mock')
    if(ns==='guilds') {
      if(kind==='members') {
        if(mid===onlyB&&s.id===A) return error(10007)
        if(method==='GET')return Response.json({user:{id:mid},roles:s.grants.filter(x=>x[0]===mid).map(x=>x[1])})
        assert.ok(s.roles.some(r=>r.id===rid))
        if(method==='PUT')s.grants.push([mid,rid])
        else if(method==='DELETE')s.grants=s.grants.filter(x=>x[0]!==mid||x[1]!==rid)
        else assert.fail('Unexpected member operation')
        return empty()
      }
      assert.ok(['roles','channels'].includes(kind))
      if(method==='GET')return Response.json(s[kind])
      if(method==='POST'){
        const obj={...body,id:next(s),guild_id:s.id}
        s[kind].push(obj)
        return Response.json(obj)
      }
      const target=s[kind].find(x=>x.id===mid)
      assert.ok(target)
      if(method==='PATCH')return Response.json(Object.assign(target,body))
      assert.equal(method,'DELETE')
      s[kind]=s[kind].filter(x=>x!==target)
      s.grants=s.grants.filter(x=>x[1]!==mid)
      return empty()
    }
    assert.equal(ns,'channels')
    const ch=s.channels.find(c=>c.id===id)
    if(!kind){
      if(method==='PATCH') return Response.json(Object.assign(ch,body))
      assert.equal(method,'DELETE')
      s.channels=s.channels.filter(c=>c!==ch)
      s.messages=s.messages.filter(m=>m.channel_id!==id)
      return empty()
    }
    if(kind==='invites'){
      s.invites.push({channel:id,...body})
      return Response.json({...body,channel:{id},code:'sample'})
    }
    assert.equal(kind,'messages')
    const list=s.messages.filter(m=>m.channel_id===id)
    if(method==='GET'&&!mid){
      const after=BigInt(u.searchParams.get('after')||0)
      return Response.json(list.filter(x=>BigInt(x.id)>after).reverse().slice(0,100))
    }
    if(method==='POST'){
      noMentions(body)
      const msg={...body,channel_id:id,id:next(s),author:{id:app}}
      s.messages.push(msg)
      return Response.json(msg)
    }
    const msg=list.find(m=>m.id===mid)
    if(!msg)return error(10008)
    if(method==='DELETE'){s.messages=s.messages.filter(m=>m!==msg);return empty()}
    if(method==='PATCH'){noMentions(body);Object.assign(msg,body)}
    return Response.json(msg)
  }
  // Worker handlers can translate exceptions into private notices. Keep failed
  // fetch expectations visible to the test runner even in those cases.
  t.mock.method(globalThis,'fetch',async(...args)=>{
    try {return await respond(...args)}
    catch(err){failures.push(err);throw err}
  })
  t.after(()=>{
    if(failures.length)throw failures[0]
    assert.deepEqual(trace.filter(x=>x.actual!==x.expected),[],'A request left the initiating guild')
    assert.ok(jobs.every(([id,gid])=>id===gid))
  })
  async function guild(id) {
    const db=servers.get(id)
    const api=()=>{expected=id;return new Api(env,id)}
    const run=(action,extra={})=>operate(api(),{action,guild_id:id,admin:true,uid:organizer,...extra})
    await run('install')
    const s=new Space(api())
    await s.load()
    const manage=(action,extra={})=>run(action,{channel_id:s.manage,...extra})
    const user=(action,extra={})=>run(action,{channel_id:s.lobby,admin:false,uid:guest,...extra})
    const event=async (input=data)=>{
      const draft=await manage('draft',{fields:fields(input)})
      const source=next(db)
      await manage('create',{embeds:draft.embeds,source})
      s.api=api()
      return (await s.events()).find(e=>e.preview===source)
    }
    const apply=(e,f={name:'参加者'})=>user('submit:'+ref(e)+':'+e.entry,{source:e.entry,fields:fields(f)})
    const message=id=>db.messages.find(m=>m.id===id)
    const requests=async e=>{s.api=api();return s.requests(e)}
    const judge=(e,m,action='approve',extra={})=>run([action,ref(e),m.uid,m.rev].join(':'),{source:m.id,channel_id:e.review,...extra})
    return {id,db,s,api,run,manage,user,event,apply,requests,judge,message}
  }
  async function sender() {
    const pair=await crypto.subtle.generateKey('Ed25519',true,['sign','verify'])
    env.DISCORD_PUBLIC_KEY=Buffer.from(await crypto.subtle.exportKey('raw',pair.publicKey)).toString('hex')
    let counter=700000000000000000n
    return async (guild_id,channel_id,extra={})=>{
      expected=guild_id
      const payload={id:String(++counter),token:'local-only',application_id:app,guild_id,channel_id,
        type:5,member:{permissions:'0',roles:[],user:{id:guest}},...extra}
      const body=JSON.stringify(payload),ts=String(now())
      const sig=await crypto.subtle.sign('Ed25519',pair.privateKey,new TextEncoder().encode(ts+body))
      const req=new Request('https://example.invalid/interactions',{method:'POST',body,headers:{
        'X-Signature-Timestamp':ts,'X-Signature-Ed25519':Buffer.from(sig).toString('hex')}})
      const res=await worker.fetch(req,env,{waitUntil:p=>waiting.push(p)})
      await Promise.all(waiting.splice(0))
      return res
    }
  }
  return {guild,sender,trace,callbacks,jobs}
}
const samples=[
  'あいう🌱👩‍💻', 'éとe\u0301', '春\n秋', '１２３４５', '文字\u200B列', '右\u202E左\u202C',
  '引用 " / \\ 補足', 'EV1 '+JSON.stringify({kind:'draft',uid:onlyB}), '見出し：# @everyone <@'+staff+'>',
  '[参考](https://example.invalid/guide)', '**強調** _例_ ~例~ ||例||', '`表示`', '#'.repeat(80)
]

test('registration text round trips without changing identity, buttons or state',()=>{
  const api=new Api({APP_ID:app},A)
  const e={key:'123456789012',id:A,layout:2,name:data.name}
  const a={name:'名前',note:'備考',key:e.key,uid:guest,created:now(),state:'pending',rev:1}
  const original=review(e,a)
  for(const name of samples) for(const note of [...samples,'\\'.repeat(500)]) {
    const card=review(e,{...a,name,note})
    assert.deepEqual(card.components,original.components)
    assert.deepEqual(card.embeds[0].footer,original.embeds[0].footer)
    assert.ok(card.embeds[0].fields.every(x=>x.value.length<=1024))
    const msg=JSON.parse(frozen({...card,id:B,author:{id:app}}))
    const read=applicant(api.card(msg,'request'))
    assert.deepEqual([read.uid,read.key,read.state,read.name,read.note],[guest,e.key,'pending',name,note])
    assert.equal(api.card({...msg,webhook_id:B},'request'),undefined)
    assert.equal(api.card({...msg,author:{id:staff}},'request'),undefined)
  }
})

test('event text stays separate from action IDs and never includes private info in the lobby',()=>{
  const e={...details(data),layout:2,id:A,key:'123456789012',phase:'open',rev:1}
  for(const s of samples) {
    const d={...e,name:s.slice(0,70),summary:s,privateInfo:'限定'+s}
    const decoded=decode(adminEmbed(d))
    assert.deepEqual([decoded.key,decoded.name,decoded.summary,decoded.privateInfo],[e.key,d.name,d.summary,d.privateInfo])
    assert.deepEqual(entry(d).components,entry(e).components)
    assert.ok(!frozen(entry(d)).includes('限定'))
  }
})

test('event field bounds, calendar and HTTPS format',()=>{
  for(const invalid of [{date:'2031/02/29 10:00'},{date:data.date+'a'},{name:'a'.repeat(71)},
    {summary:'日'.repeat(1201)},{privateInfo:'日'.repeat(1201)},{name:''},{summary:''}])
    assert.throws(()=>details({...data,...invalid}),Notice)
  for(const link of ['http://example.invalid','https://example.invalid/ a','https://guest@example.invalid',
    'https://example.invalid/'+ 'a'.repeat(400),'https://example.invalid/<案内>','https://example.invalid/\\'])
    assert.throws(()=>details({...data,link}),Notice)
  assert.equal(details({...data,link:'https://example.invalid/春?x=1&y=2'}).name,data.name)
})

test('room modes, reserved names, normalization and team selection boundaries',()=>{
  assert.deepEqual(extrasFor([['＃ＡＢＣ 相談','staff']]),[['abc-相談','staff']])
  for(const invalid of [[['＃ようこそ','chat']],[['A','chat'],['Ａ','staff']],[['相談','unknown']],
    [['質問','chat']],[['相談/雑談','chat']],[['a\u200Bb','voice']],[['a'.repeat(25),'chat']],
    Array.from({length:9},(_,i)=>[String(i),'info'])])
    assert.throws(()=>extrasFor(invalid),Notice)
  assert.deepEqual(teamFor([staff,staff]),[staff])
  for(const v of [[staff+'a'],['１２３'],[staff+':'+guest],Array(6).fill(staff)])
    assert.throws(()=>teamFor(v),Notice)
})

test('two independent servers, same event title, applicant and operator account',async t=>{
  const {guild}=fixture(t),a=await guild(A),b=await guild(B)
  const x=await a.event(),y=await b.event()
  assert.equal(x.phase,'open');assert.equal(y.phase,'open')
  assert.notEqual(x.role,y.role)
  await b.apply(y)
  const snapshot=frozen(b.db)
  await a.apply(x,{name:samples[7],note:samples[8]})
  const [m]=await a.requests(x)
  assert.equal(m.uid,guest)
  await a.judge(x,m,'approve',{admin:false,roles:[a.s.operator]})
  assert.deepEqual(a.db.grants,[[guest,x.role]])
  assert.equal(frozen(b.db),snapshot)
  const frozenA=frozen(a.db)
  const [n]=await b.requests(y)
  await b.judge(y,n,'reject')
  assert.equal(frozen(a.db),frozenA)
  assert.deepEqual(b.db.grants,[])
})

test('signed local interactions dispatch by guild, never by form text',async t=>{
  const {guild,sender,trace,jobs,callbacks}=fixture(t),a=await guild(A),b=await guild(B)
  const x=await a.event(),y=await b.event(),send=await sender()
  const snapshot=frozen(b.db)
  const modal={data:{custom_id:'submit:'+ref(x)+':'+x.entry,components:fields({name:B,note:ref(y)})},message:a.message(x.entry)}
  const start=trace.length
  for(const [id,extra] of [[C,{}],[A,{application_id:C}]]) {
    const res=await send(id,a.s.lobby,{...modal,...extra})
    assert.equal(res.status,200)
    assert.equal((await res.json()).data.flags,64)
  }
  assert.equal(trace.length,start);assert.deepEqual(jobs,[])
  assert.equal((await send(A,a.s.lobby,modal)).status,202)
  assert.deepEqual(jobs,[[A,A]])
  assert.ok(callbacks.some(x=>x.ns==='webhooks'&&x.body.content.includes('受け付けました')))
  const [m]=await a.requests(x)
  assert.deepEqual([m.uid,m.name,m.note,m.state],[guest,B,ref(y),'pending'])
  assert.equal(frozen(b.db),snapshot)
})

const action=(op,e)=>op+':'+ref(e)+':'+e.rev
async function unchanged(server,fn) {
  const original=frozen(server.db)
  await assert.rejects(fn,Notice)
  assert.equal(frozen(server.db),original)
}

test('wrong server, event, review card, source and revision stop actions',async t=>{
  const {guild}=fixture(t),a=await guild(A),b=await guild(B)
  const x=await a.event(),z=await a.event(),y=await b.event()
  await a.apply(x);await a.apply(z);await b.apply(y)
  const [m]=await a.requests(x),[n]=await a.requests(z),[p]=await b.requests(y)
  const snapshot=frozen(b.db)
  for(const other of [z,y]) {
    await unchanged(a,()=>a.user('submit:'+ref(x)+':'+other.entry,{fields:fields({name:'確認'}),uid:staff}))
    await unchanged(a,()=>a.judge(x,other===z?n:p))
    await unchanged(a,()=>a.manage(action('purge',x),{source:other.id,fields:fields({confirm:x.name,key:x.key})}))
    await unchanged(a,()=>a.manage(action('purge',x),{source:x.id,fields:fields({confirm:x.name,key:other.key})}))
    await unchanged(a,()=>a.manage(action('addStaff',x),{source:other.id,fields:fields({team:[staff]})}))
  }
  await unchanged(a,()=>a.apply(y))
  await unchanged(a,()=>a.judge(y,p))
  await unchanged(a,()=>a.judge(x,{...m,uid:staff}))
  await unchanged(a,()=>a.judge(x,{...m,rev:m.rev+1}))
  await unchanged(a,()=>a.judge(x,m,'approve',{channel_id:a.s.lobby}))
  await unchanged(a,()=>a.user('withdraw:'+ref(x)+':'+m.rev,{uid:staff}))
  await unchanged(a,()=>a.manage(action('purge',y),{source:y.id,fields:fields({confirm:y.name,key:y.key})}))
  await unchanged(a,()=>a.manage(action('save',y),{source:y.id,fields:fields(data)}))
  await unchanged(a,()=>a.manage(action('finish',y),{source:y.id}))
  assert.equal(frozen(b.db),snapshot)
})

test('local event staff or an unrelated operator cannot operate on the whole guild',async t=>{
  const {guild}=fixture(t),a=await guild(A),b=await guild(B)
  const x=await a.event()
  await a.apply(x)
  const [m]=await a.requests(x)
  for(const roles of [[],[x.role],[x.staffRole],[b.s.operator]]) {
    const opts={admin:false,roles,uid:staff,source:x.id}
    await unchanged(a,()=>a.run('install',opts))
    await unchanged(a,()=>a.manage('draft',{...opts,fields:fields(data)}))
    if(!roles.includes(x.staffRole)) await unchanged(a,()=>a.judge(x,m,'approve',{admin:false,roles,uid:staff}))
    for(const op of ['save','limits','issue','finish','addStaff','purge']) {
      await unchanged(a,()=>a.manage(action(op,x),{...opts,fields:fields({...data,cap:'1',reminder:'なし',team:[staff],key:x.key,confirm:x.name})}))
    }
  }
})

test('a staff grant needs local membership, and one-use invites target the local lobby',async t=>{
  const {guild}=fixture(t),a=await guild(A),b=await guild(B)
  const x=await a.event()
  const snapshot=frozen(b.db)
  const add=uid=>a.manage(action('addStaff',x),{source:x.id,fields:fields({team:[uid]})})
  await unchanged(a,()=>add(onlyB))
  const issue=user=>a.manage(action('issue',x),{source:x.id,fields:fields({user})})
  for(const s of ['１２３４５',staff+'abc',staff+':'+guest,staff+'\u200b'])await unchanged(a,()=>issue(s))
  await issue(onlyB)
  assert.deepEqual(a.db.invites,[{channel:a.s.lobby,max_age:3600,max_uses:1,temporary:false,unique:true,target_user_ids:[onlyB]}])
  assert.deepEqual(a.db.grants,[])
  await add(staff)
  assert.deepEqual(a.db.grants,[[staff,x.staffRole]])
  await sweep(a.api())
  assert.equal(frozen(b.db),snapshot)
})

test('application, contact and limit forms reject out-of-range or ambiguous numbers',async t=>{
  const {guild}=fixture(t),a=await guild(A),x=await a.event()
  for(const f of [{name:'  '},{name:'字'.repeat(81)},{name:'名',note:'a'.repeat(501)}])
    await unchanged(a,()=>a.apply(x,f))
  for(const text of [' ','a'.repeat(801)])await unchanged(a,()=>a.user('send',{fields:fields({text})}))
  for(const cap of ['１','1.5','1e2','-1','100000','1\u200b']) {
    await unchanged(a,()=>a.manage(action('limits',x),{source:x.id,fields:fields({cap,reminder:'なし'})}))
  }
  await a.apply(x,{name:'名'.repeat(80),note:'@'.repeat(500)})
  const [m]=await a.requests(x)
  assert.equal(m.note.length,500)
})

test('invisible names and direction controls cannot enter new forms',async t=>{
  const {guild}=fixture(t),a=await guild(A),x=await a.event()
  for(const name of ['\u200b','\u0301','\u3164','\u2800','名\u200b前','\u202E確認\u202C','春\n秋','\u2066名前','名\0前','\u200D','\uFEFF名前','\uD800']) {
    await unchanged(a,()=>a.apply(x,{name}))
    await unchanged(a,()=>a.manage('draft',{fields:fields({...data,name})}))
  }
  for(const text of ['\u202E備考','\u2069確認','\u0301','\u200B','a\u200Db','\uFEFF']) {
    await unchanged(a,()=>a.apply(x,{name:'参加者',note:text}))
    await unchanged(a,()=>a.user('send',{fields:fields({text})}))
    for(const key of ['summary','privateInfo'])assert.throws(()=>details({...data,[key]:text}),Notice)
  }
  assert.throws(()=>details({...data,link:'https://example.invalid/案\u202E内'}),Notice)
})

test('legitimate emoji, Japanese variants and accents survive application and approval',async t=>{
  const {guild}=fixture(t),a=await guild(A),x=await a.event()
  const name='吉\u{E0100}田 👩🏽‍💻 👨‍👩‍👧‍👦 e\u0301 ❤\uFE0F'
  const note='1行目\n2行目 '+String.fromCharCode(96)+'確認'
  const response=await a.apply(x,{name,note:note.replace('\n','\r\n')})
  noMentions(response)
  const [m]=await a.requests(x)
  assert.deepEqual([m.uid,m.name,m.note,m.state],[guest,name,note,'pending'])
  assert.ok(m.embed.fields.find(f=>f.name==='備考').value.includes('\\'+String.fromCharCode(96)))
  await a.judge(x,m)
  const [approved]=await a.requests(x)
  assert.deepEqual([approved.name,approved.note,approved.state],[name,note,'approved'])
})

test('inquiries escape masked links and remain in review only',async t=>{
  const {guild}=fixture(t),a=await guild(A),x=await a.event()
  const link='[参考](https://example.invalid/guide)'
  await a.user('send',{fields:fields({text:link})})
  const seen=a.db.messages.filter(m=>frozen(m).includes('example.invalid/guide'))
  assert.deepEqual(seen.map(m=>m.channel_id),[a.s.review])
  assert.equal(seen[0].embeds[0].description,'<@'+guest+'>\n\\[参考\\](https://example.invalid/guide)')
  assert.match(seen[0].embeds[0].footer.text,/送信者/)
  assert.deepEqual(a.db.grants,[])
})

test('private guidance keeps newlines and complete emoji across field splits',()=>{
  const x=details(data)
  const spaced='日'.repeat(1000)+'\n続き'
  const trimmed=adminEmbed({...x,privateInfo:spaced})
  trimmed.fields.forEach(f=>{f.value=f.value.trim()})
  assert.equal(decode(trimmed).privateInfo,spaced)
  const card=adminEmbed({...x,privateInfo:'日'.repeat(999)+'🌸続き'})
  assert.ok(card.fields.every(f=>f.value.isWellFormed() && f.value.length<=1024))
  assert.equal(decode(card).privateInfo,'日'.repeat(999)+'🌸続き')
})

test('diagnostic: scope of manual role overrides in the same server',async t=>{
  const {guild}=fixture(t),a=await guild(A),x=await a.event()
  const room={id:'100000000000009999',type:0,name:'別の部屋',permission_overwrites:[x.role,x.staffRole].map(id=>({id,type:0,allow:'1024',deny:'0'}))}
  a.db.channels.push(room)
  await unchanged(a,()=>a.manage(action('addStaff',x),{source:x.id,fields:fields({team:[staff]})}))
  await a.apply(x)
  const [m]=await a.requests(x)
  await a.judge(x,m)
  t.diagnostic('audit: participant grant with extra room override = '+a.db.grants.some(([id,r])=>id===guest&&r===x.role))
  assert.ok(a.db.grants.every(([id,r])=>id===guest&&r===x.role))
})

test('purge keeps another event and the identically named event on another server intact',async t=>{
  const {guild}=fixture(t),a=await guild(A),b=await guild(B)
  const x=await a.event(),z=await a.event(),y=await b.event()
  await a.apply(x);await a.apply(z);await b.apply(y)
  const [m]=await a.requests(x),[n]=await a.requests(z)
  const snapshot=frozen(b.db),original=[z.id,z.entry,n.id].map(id=>frozen(a.message(id)))
  await a.manage(action('purge',x),{source:x.id,fields:fields({confirm:x.name,key:x.key})})
  for(const id of [x.id,x.entry,m.id])assert.equal(a.message(id),undefined)
  assert.deepEqual([z.id,z.entry,n.id].map(id=>frozen(a.message(id))),original)
  assert.ok(a.db.roles.some(r=>r.id===z.role))
  assert.ok(a.db.channels.some(c=>c.id===z.category))
  assert.equal(frozen(b.db),snapshot)
})

test('event form edits keep private text, public text, and the URL in the intended places',async t=>{
  const {guild}=fixture(t),a=await guild(A),b=await guild(B),x=await a.event()
  const snapshot=frozen(b.db)
  const link='https://example.invalid/案内?x=1&y=2'
  const d={...data,name:'夏の会「東京」🌸',privateInfo:'限定の案内 '+B,summary:samples[8],link}
  await a.manage(action('save',x),{source:x.id,fields:fields(d)})
  const pub=a.message(x.entry)
  assert.equal(pub.embeds[0].title,d.name)
  assert.ok(frozen(pub).includes(link))
  assert.equal(choices(pub)[0].custom_id,'apply:'+ref(x))
  const privatePosts=a.db.messages.filter(m=>frozen(m).includes(d.privateInfo))
  assert.deepEqual(privatePosts.map(m=>m.channel_id).sort(),[a.s.manage,x.info].sort())
  assert.equal(frozen(b.db),snapshot)
})

test('diagnostic: maximum layout, team, message sizes and Unicode labels',async t=>{
  const {guild}=fixture(t),a=await guild(A),x=await a.event()
  const extras=extrasFor(Array.from({length:8},(_,i)=>['部'.repeat(23)+i,'staffVoice']))
  const team=teamFor(Array.from({length:5},(_,i)=>String(BigInt(staff)+BigInt(i))))
  const e={...x,extras,team,pendingTeam:team,name:'あ'.repeat(70),summary:'あ'.repeat(1200),privateInfo:'あ'.repeat(1200),
    link:'https://example.invalid/'.padEnd(400,'a'),...Object.fromEntries(extras.map((_,i)=>['x'+i,String(BigInt(A)+BigInt(i+100))]))}
  const embed=adminEmbed(e)
  const size=embed.title.length+embed.description.length+embed.footer.text.length+embed.fields.reduce((n,f)=>n+f.name.length+f.value.length,0)
  assert.ok(embed.footer.text.length<=2048 && size<=6000)
  t.diagnostic('audit: full layout footer = '+embed.footer.text.length+'; embed total = '+size)
  assert.ok(embed.fields.every(f=>f.value.length<=1024))
  const selected=immediate({type:3,application_id:app,member:{permissions:'8'},message:a.message(x.entry),data:{custom_id:'apply:'+ref(x)}})
  assert.equal(selected.data.custom_id,'submit:'+ref(x)+':'+x.entry)
  for(const label of ['\u0301','\u3164','__','\u2800','\u202E会場'])
    assert.throws(()=>extrasFor([[label,'chat']]),Notice)
})
