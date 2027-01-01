import {check,silent} from './api.mjs'
import {checkText,plain} from './text.mjs'
import {layoutText,channelForm,teamForm,extrasFor,teamFor,eventRef,canInviteStaff,staffInviteForm} from './layout.mjs'
export const now=()=>Math.floor(Date.now()/1000)
export const statuses={pending:'承認待ち',held:'保留',approved:'承認済み',rejected:'却下',cancelled:'辞退',revoked:'承認取消',granting:'付与確認待ち',removing:'解除確認待ち'}
const phases={deleting:'完全削除中',open:'受付中',closed:'受付終了',archiving:'終了処理中',archived:'終了',building:'準備中'}
export const accepting=e=>e.phase==='open' && (!e.deadline || e.deadline>now())
export const fmt=t=>new Date((t+32400)*1000).toISOString().slice(0,16).replaceAll('-','/').replace('T',' ')
const tomorrow=()=>fmt(now()+86400).slice(0,10)+' 10:00'
export function parseDate(v) {
  const s=v.trim().replaceAll('-','/')
  const t=Date.parse(s.replaceAll('/','-').replace(' ','T')+':00+09:00')/1000
  check(Number.isFinite(t) && fmt(t)===s,'日本時間で実在する日時を入力してください。例 '+tomorrow())
  return t
}
export function details(f) {
  const {name,date,summary,link='',privateInfo=''}=f
  check(name && name.length<=70 && summary && summary.length<=1200 && privateInfo.length<=1200,'イベント名と概要を入力してください。')
  checkText(name,'イベント名')
  checkText(summary,'概要',{multiline:true})
  if(privateInfo) checkText(privateInfo,'限定案内',{multiline:true})
  if(link) {
    checkText(link,'募集ページのURL')
    check(/^https:\/\/[^\\<>\s]+$/.test(link) && link.length<=400 && URL.canParse(link) && !new URL(link).username && !new URL(link).password,'募集ページには有効な HTTPS URL を入力してください。')
  }
  return {name,date:parseDate(date),summary,link,privateInfo}
}
export const btn=(label,key,style=2,disabled=false)=>({type:2,label,style,custom_id:key,disabled})
export function rows(...buttons) {
  const result=[]
  while(buttons.length) result.push({type:1,components:buttons.splice(0,5)})
  return result
}
export const reply=(content,components=[],embeds=[])=>({content,components,embeds,flags:64,allowed_mentions:silent})
export const fields=job=>Object.fromEntries(job.fields.map(row=>{
  const c=row.component || row.components[0]
  if(c.values!=null) return [c.custom_id,c.values]
  const text=(c.value||'').replace(/\r\n?/g,'\n')
  // The deletion confirmation must match even a legacy event name.
  if(c.custom_id!=='confirm' && (text.trim() || text.includes('\uFEFF')))
    checkText(text,({name:'名前',text:'お問い合わせ',note:'備考',summary:'概要',privateInfo:'限定案内',names:'チャンネル名'})[c.custom_id]||'入力欄',
      {multiline:['note','text','summary','privateInfo','names'].includes(c.custom_id)})
  return [c.custom_id,text.trim()]
}))
const modal=(title,custom_id,inputs)=>({type:9,data:{title,custom_id,components:inputs.map(
  ([id,label,max,value='',required=true,long=false,description])=>({type:18,label,description,component:{type:4,custom_id:id,
    style:long?2:1,max_length:max,required,...(value?{value}:{})}}))}})
const field=(name,value)=>({name,value:String(value)})
const read=(embed,key)=>embed.fields?.find(f=>f.name===key)?.value || ''
const footer=meta=>({text:'EV1 '+JSON.stringify(meta)})
export function decode(embed) {
  check(embed?.footer?.text?.startsWith('EV1 '))
  const m=JSON.parse(embed.footer.text.slice(4))
  return {...m,name:embed.title,summary:embed.description,link:read(embed,'募集ページ'),
    privateInfo:read(embed,'限定案内')+read(embed,'限定案内（続き）')}
}
export function adminEmbed(e,kind='event') {
  const {name,summary,link,privateInfo,embed,id,...meta}=e
  const fs=[field('開催（日本時間）',fmt(e.date))]
  if(link) fs.push(field('募集ページ',link))
  if(privateInfo) {
    let cut=1000
    // Keep both fields valid UTF-16 and avoid Discord trimming a boundary newline.
    if(privateInfo.length>cut) {
      const safe=i=>!/\s/u.test(privateInfo[i-1]+privateInfo[i]) && !/[\uDC00-\uDFFF]/.test(privateInfo[i])
      while(cut>Math.max(1,privateInfo.length-1024) && !safe(cut)) cut--
      if(!safe(cut)) cut=/[\uDC00-\uDFFF]/.test(privateInfo[1000])?999:1000
    }
    fs.push(field('限定案内',privateInfo.slice(0,cut)))
    if(privateInfo.length>cut) fs.push(field('限定案内（続き）',privateInfo.slice(cut)))
  }
  if(e.layout) fs.push(field('チャンネル構成',layoutText(e)))
  if(kind==='event') fs.push(field('受付設定',phases[e.phase]+'　定員 '+(e.capacity||'なし')+'　締切 '+(e.deadline?fmt(e.deadline):'なし')+'　前日通知 '+(e.reminder?'あり':'なし')))
  return {title:name,description:summary,color:0x4958ce,fields:fs,footer:footer({...meta,kind})}
}
export function preview(d) {
  return reply('「チャンネルを追加」は権限別に繰り返し設定できます。公開先は #ようこそ、運営限定テストの申請先は #イベント管理 です。',[
    ...rows(btn('チャンネルを追加','rooms',1,d.extras.length>=8),btn('追加分をリセット','clearRooms',2,!d.extras.length),btn('追加運営を選ぶ','team'),btn('内容を修正','fix')),
    ...rows(btn('この内容で公開','create',3),btn('運営限定でテスト','trial'))
  ],[adminEmbed(d,'draft')])
}
const privacyWarning='本名・住所・電話番号・メールアドレスなどの個人情報は入力しないでください。'
export function immediate(i) {
  if(i.type===2) {check(i.data.name==='setup');check(BigInt(i.member.permissions)&8n,'管理者専用です。');return}
  check([3,5].includes(i.type))
  const [op,k,v]=i.data.custom_id.split(':')
  const publicAction=['apply','submit','status','cancel','withdraw','contact','send'].includes(op)
  // Only local forms need a synchronous answer. Mutations always re-check
  // the current setup panel and the signed member roles in the guild lane.
  if(!publicAction && !(BigInt(i.member.permissions)&8n)) {
    check(op!=='install','初期設定はサーバー管理者専用です。')
    if(['new','edit','copy','fix','rooms','clearRooms','team','addRooms','setTeam','reviseDraft','staff','inviteStaff','options','invite','erase'].includes(op)) {
      check(i.message?.author?.id===i.application_id)
      const id=op==='new'?k:decode(i.message.embeds[0]).operator
      check(id && i.member.roles?.includes(id),'サーバー管理者または全体運営専用です。')
    }
  }
  if(i.type===5 && ['setTeam','changeTeam','addStaff'].includes(op)) {
    check(!Object.values(i.data.resolved?.users||{}).some(u=>u.bot),'追加運営にBotは選べません。メンバーを選び直してください。')
  }
  if(['rooms','clearRooms','team','addRooms','setTeam','reviseDraft'].includes(op)) {
    check(i.message?.author?.id===i.application_id && (i.message.flags&64))
    const d=decode(i.message.embeds[0])
    check(d.kind==='draft' && d.layout===2)
    if(op==='rooms') return channelForm()
    if(op==='team') return teamForm(d,true)
    if(op==='clearRooms') d.extras=[]
    else {
      check(i.type===5)
      const f=fields({fields:i.data.components})
      if(op==='addRooms') {
        const names=f.names.split(/[\n,、]+/).map(s=>s.trim()).filter(Boolean)
        check(names.length>0,'チャンネル名を入力してください。')
        d.extras=extrasFor([...d.extras,...names.map(n=>[n,f.mode[0]])])
      } else if(op==='setTeam') d.team=teamFor(f.team||[])
      else { Object.assign(d,details(f));check(d.date>now(),'未来の開催日時を入力してください。') }
    }
    const {flags,...patch}=preview(d)
    return {type:7,data:patch}
  }
  if(i.type===5) {check(['draft','submit','save','limits','send','issue','purge','changeTeam','addStaff'].includes(op));return}
  check(i.message?.author?.id===i.application_id && !['draft','submit','save','limits','send','issue','purge','addStaff'].includes(op))
  if(op==='inviteStaff') {
    const e={...decode(i.message.embeds[0]),id:i.message.id}
    check(e.kind==='event' && eventRef(e)===k && String(e.rev)===v)
    return staffInviteForm(e)
  }
  if(op==='erase') {
    const e=decode(i.message.embeds[0])
    check(e.kind==='event' && eventRef({...e,id:i.message.id})===k && String(e.rev)===v)
    return modal('完全削除の確認 ・ '+e.key,'purge:'+k+':'+v,[
      ['confirm','対象イベント名を入力（取り消し不可）',70,'',true,false,
        '専用カテゴリーと全投稿・専用ロール・募集・申請・管理カードを削除します。共通の操作履歴は残ります。'],
      ['key','確認のため「'+e.key+'」を入力',12,'',true,false,'対象　'+e.name]])
  }
  if(op==='staff') return teamForm({...decode(i.message.embeds[0]),id:i.message.id},false)
  if(op==='apply') return modal('イベント参加申請','submit:'+k+':'+i.message.id,[
    ['name','ツイプラ登録名またはXのID',80,'',true,false,'ハンドルネームまたはIDを入力してください。'+privacyWarning],['note','備考（任意）',500,'',false,true,'登録名と備考はDiscordに残り、審査を担当する運営が確認します。'+privacyWarning]])
  if(op==='contact') return modal('運営へのお問い合わせ','send', [['text','訂正・削除の依頼やお問い合わせ',800,'',true,true,privacyWarning]])
  if(['new','edit','copy','fix'].includes(op)) {
    const e=op==='new'?{}:decode(i.message.embeds[0])
    const edit=op==='edit'
    return modal(edit?'イベントの編集':'イベントの追加',edit?'save:'+k+':'+v:op==='fix'&&e.layout?'reviseDraft':'draft',[
      ['name','イベント名',70,e.name],['date','開催日時（日本時間）',16,edit||op==='fix'?fmt(e.date):tomorrow()],
      ['summary','公開する概要',1200,e.summary,true,true],['link','募集ページのURL（任意）',400,e.link,false],
      ['privateInfo','承認後に伝える限定案内（任意）',1200,e.privateInfo,false,true]])
  }
  if(op==='options') {
    const e=decode(i.message.embeds[0])
    return modal('定員・締切・通知','limits:'+k+':'+v,[
      ['cap','定員（0で無制限）',5,String(e.capacity)],['deadline','締切（日本時間、空欄で無期限）',16,e.deadline?fmt(e.deadline):'',false],
      ['reminder','開催24時間前の案内（あり／なし）',2,e.reminder?'あり':'なし']])
  }
  if(op==='invite') return modal('1回限りの招待','issue:'+k+':'+v,[['user','招待対象のDiscordユーザーID（任意）',20,'',false]])
}
export function management(e) {
  const b=(label,key,style=2)=>btn(label,key+':'+eventRef(e)+':'+e.rev,style)
  const controls=[b('複製','copy'),b('申請一覧','list')]
  if(['open','closed'].includes(e.phase)) {
    controls.push(b('編集','edit',1),b('定員・締切・通知','options'),e.phase==='open'?b('受付終了','close'):b('受付再開','open'))
    if(!e.trial) controls.push(b('個別招待（1回）','invite'),b('ツイプラ掲載手順','guide',1))
    controls.push(b('アーカイブ','archive',4))
  }
  if(canInviteStaff(e)) controls.push(b('運営に招待','inviteStaff',1))
  if(e.layout && ['building','open','closed'].includes(e.phase)) controls.push(b('運営メンバー','staff'))
  if(e.phase==='building'||e.phase==='archiving'||e.dirty) controls.push(b('再試行','retry'))
  if(e.phase==='deleting') controls.length=0
  if(['open','closed','archived','deleting'].includes(e.phase)) controls.push(b(e.phase==='deleting'?'完全削除を続ける':'完全削除','erase',4))
  const notes=[]
  if(e.split && e.review && e.audit && e.phase!=='deleting') notes.push('この回の申請　<#'+e.review+'>　操作履歴　<#'+e.audit+'>')
  if(e.phase==='deleting') notes.push('**完全削除中**　中断した場合は「完全削除を続ける」で残りを削除してください。')
  if(e.trial) notes.push('**運営限定テスト** ・ 公開受付には掲載されません。')
  if(e.pendingTeam) notes.push('**運営ロールの変更が未完了です。**「運営メンバー」で対象を再確認してください。')
  return {content:notes.join('\n'),embeds:[adminEmbed(e)],components:rows(...controls)}
}
export function entry(e) {
  const ref=eventRef(e)
  const fs=[field('開催（日本時間）',fmt(e.date)),field('受付',accepting(e)?'受付中':'受付終了')]
  if(e.capacity) fs.push(field('定員',e.capacity+'名'))
  if(e.deadline) fs.push(field('締切（日本時間）',fmt(e.deadline)))
  if(e.link) fs.push(field('募集ページ',e.link))
  return {embeds:[{title:e.name,description:e.summary,fields:fs,color:0x008879,
    footer:{text:'運営が承認すると専用チャンネルが開きます。'}}],
    components:rows(btn('参加申請','apply:'+ref,1,!accepting(e)),btn('状況確認','status:'+ref),
      btn('キャンセル','cancel:'+ref,4,['archiving','archived'].includes(e.phase)))}
}
export function review(e,a) {
  const {id,embed,name,note,...meta}=a
  const fs=[field('ツイプラ登録名・X ID',plain(name)),field('状態',statuses[a.state])]
  if(note) fs.push(field('備考',plain(note)))
  if(a.actor) fs.push(field('最終操作','<@'+a.actor+'> ・ <t:'+a.updated+':f>'))
  const key=':'+eventRef(e)+':'+a.uid+':'+a.rev
  const bs=['pending','held'].includes(a.state)?[btn('承認','approve'+key,3),btn('保留','hold'+key,2,a.state==='held'),btn('却下','reject'+key,4)]
    : a.state==='approved'?[btn('承認取消','revoke'+key,4)]:[]
  if(['granting','removing'].includes(a.state)) {
    fs.push(field('手動対応','対象者のロール <@&'+e.role+'> を'+(a.state==='granting'?'付与':'解除')+'してから「反映を確認」を押してください。'))
    bs.push(btn('反映を確認','confirm'+key,1))
    if(a.state==='granting') bs.push(btn('承認取消','revoke'+key,4))
  }
  return {embeds:[{title:e.name,description:'<@'+a.uid+'> ・ '+a.uid+' ・ <t:'+a.created+':f>',fields:fs,
    color:0x4966c7,footer:footer({...meta,kind:'request'})}],components:rows(...bs)}
}
export function applicant(row) {
  const unescape=s=>s.replace(/\\(.)/g,'$1')
  return {...row,name:unescape(read(row.embed,'ツイプラ登録名・X ID')),note:unescape(read(row.embed,'備考'))}
}
export function welcome(policy) {
  return {flags:32768,components:[{type:10,content:'## イベント受付へようこそ\n参加したい回の「参加申請」にハンドルネームまたはXのIDを入力してください。本名・住所・連絡先などの個人情報は書かないでください。承認後に専用チャンネルが開きます。結果は「状況確認」で確認できます。'},
    {type:24,items:[{label:'申請情報の取り扱いについて',expanded:false,components:[
      {type:10,content:'照合と権限管理のため、Discord ID、申告名・備考、日時、審査結果を運営限定の投稿に記録します。専用の申請管理がある回はその回の運営も閲覧できます。処理はCloudflare Workersを経由し、外部データベースには保存しません。辞退・終了だけでは消えません。訂正や削除は運営まで。'+(policy?'\n[プライバシーポリシー]('+policy+')':'')},
      ...rows(btn('お問い合わせ','contact'))]}]}]}
}
export const panel=id=>({content:'## イベント管理\n開催日時と概要を入力してプレビューを確認してください。新しいイベントの申請は各回の【運営】カテゴリー内の #申請管理 に届きます。\n<@&'+id+'> のメンバーは全イベントを管理できます。',components:rows(btn('イベントを追加','new:'+id,1),btn('未完了の処理を再試行','repair'))})
