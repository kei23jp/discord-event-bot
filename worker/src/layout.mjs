import {check} from './api.mjs'
import {checkText} from './text.mjs'

export const modes={
  chat:'テキスト・参加者も投稿可', info:'テキスト・参加者は閲覧のみ',
  staff:'テキスト・運営限定', voice:'ボイス・参加者と運営', staffVoice:'ボイス・運営限定'
}
export const voice=mode=>mode==='voice'||mode==='staffVoice'
export const staffOnly=mode=>mode==='staff'||mode==='staffVoice'
export const isCategory=k=>k==='category'||k==='staffCategory'
export const parentFor=(e,mode)=>e.split && staffOnly(mode)?e.staffCategory:e.category
export const inside=(e,c)=>c.parent_id===e.category || !!(e.split && e.staffCategory && c.parent_id===e.staffCategory)
export const eventRef=e=>e.layout && e.id?'m'+e.id:e.key
export const operatorName='【Bot管理】全体運営'
export const roleName=(e,team=false)=>e.operator
  ?'【Bot管理】'+(team?'運営':'参加')+'・'+e.name+'・'+e.key
  :e.layout
  ?'【Bot管理】'+(team?'運営':'参加')+'・'+e.key:'参加・'+e.key

const base=[
  ['info','お知らせ','info'],['chat','交流','chat'],['questions','質問','chat'],
  ['office','運営','staff'],['generalVoice','一般','voice'],['opsVoice','運営用','staffVoice']
]
export function plan(e) {
  const extras=(e.extras||[]).map(([name,mode],i)=>['x'+i,name,mode])
  if(e.split) return [
    ['category','【一般】'+e.name+'・'+e.key,'chat'],
    ['staffCategory','【運営】'+e.name+'・'+e.key,'staff'],
    ...base,['review','申請管理','staff'],['audit','操作履歴','staff'],...extras
  ]
  return [['category',e.name+'・'+e.key,'category'],...(e.layout?[...base,...extras]:base.slice(0,2))]
}
const reserved=new Set([...base.map(x=>x[1]),'ようこそ','イベント管理','申請管理','操作履歴','イベント運営・受付bot'])
export function extrasFor(input) {
  check(Array.isArray(input)&&input.length<=8,'追加チャンネルは8件までです。')
  const used=new Set(reserved)
  return input.map(([raw,mode])=>{
    check(Object.hasOwn(modes,mode),'チャンネルの権限を選択してください。')
    checkText(raw,'チャンネル名')
    const name=raw.normalize('NFKC').trim().replace(/^#/,'').toLowerCase().replace(/\s+/gu,'-')
    check(/[\p{L}\p{N}]/u.test(name),'チャンネル名には文字または数字を1つ以上含めてください。')
    check(/^[\p{L}\p{M}\p{N}ー_-]{1,24}$/u.test(name)&&name.length<=24 && !used.has(name),
      'チャンネル名は24文字以内の文字・数字・ハイフン・下線で、既存名と重複しないようにしてください。')
    used.add(name)
    return [name,mode]
  })
}
export function teamFor(ids) {
  check(Array.isArray(ids)&&ids.length<=5 && ids.every(id=>/^\d{17,20}$/.test(id)),'運営メンバーは一度に5人まで選べます。')
  return [...new Set(ids)]
}
const select=(options)=>({type:3,custom_id:'mode',options:Object.entries(options).map(([value,label])=>({label,value})),min_values:1,max_values:1,required:true})
const label=(label,description,component)=>({type:18,label,description,component})
export function channelForm() {
  return {type:9,data:{title:'追加チャンネルの設定',custom_id:'addRooms',components:[
    label('チャンネル名','同じ権限で複数作る場合は1行に1件。合計8件まで。',{type:4,custom_id:'names',style:2,required:true,max_length:240,placeholder:'持ち物\n会場案内'}),
    label('種類と初期権限','種類や権限が異なる場合は、追加後にもう一度この画面を開きます。',select(modes))
  ]}}
}
export function canInviteStaff(e) {
  return e.layout===2 && e.staffRole && !e.pendingTeam && ['open','closed'].includes(e.phase)
}
export function staffInviteForm(e) {
  check(canInviteStaff(e),'このイベントでは運営の招待を利用できません。')
  const slots=5-(e.team?.length||0)
  check(slots>0,'追加運営は合計5人までです。「運営メンバー」で担当者を変更できます。')
  return {type:9,data:{title:'このイベントの運営に招待',custom_id:'addStaff:'+eventRef(e)+':'+e.rev,components:[
    label('招待するメンバー（あと'+slots+'人）','「'+e.name+'」の運営ロールを送信時に付与します。'+(e.split?'この回の申請・履歴を閲覧し、審査できます。':''),{
      type:5,custom_id:'team',min_values:1,max_values:slots,required:true,placeholder:'サーバー内のメンバーを選択'
    })
  ]}}
}
export function teamForm(e,draft) {
  const users=e.pendingTeam??e.team
  return {type:9,data:{title:'このイベントの運営メンバー',custom_id:draft?'setTeam':'changeTeam:'+eventRef(e)+':'+e.rev,components:[
    label('追加運営メンバー',e.split?'この回の申請内容・操作履歴を閲覧でき、承認・保留・却下・承認取消ができます。':'この回だけの運営です。全体の申請管理権限は付きません。空欄で選択を解除します。',{
      type:5,custom_id:'team',min_values:0,max_values:5,required:false,
      ...(users?.length?{default_values:users.map(id=>({id,type:'user'}))}:{})
    })
  ]}}
}
export function layoutText(e) {
  return [e.split?'一般（承認後）　お知らせ・交流・質問・一般VC\n運営限定　運営・申請管理・操作履歴・運営用VC':'お知らせ・交流・質問・運営専用・一般VC・運営用VC',
    ...(e.extras||[]).map(([name,mode])=>name+'　'+modes[mode]),
    '追加運営　'+(e.team?.map(id=>'<@'+id+'>').join(' ')||'未選択（後から設定可）')].join('\n')
}
