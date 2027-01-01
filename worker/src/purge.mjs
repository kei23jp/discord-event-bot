import {check} from './api.mjs'
import {plan,voice,eventRef,isCategory,parentFor,inside} from './layout.mjs'

async function remove(api,path,missing) {
  try {await api.request(path,'DELETE')}
  catch(error) {if(error.status!==404 || error.code!==missing) throw error}
}

// Delete only recorded resources. Never discover deletion targets by name.
// The management card is the recovery record, and is always deleted last.
export async function purge(s,e,actor) {
  const a=s.api
  const children=[],ids=new Set()
  const roles=await a.guild('roles')
  const dedicated=[e.role,e.staffRole].filter(Boolean)
  check(e.category && e.role && (!e.layout || e.staffRole) && !dedicated.includes(s.operator))
  for(const team of [false,true]) {
    const id=team?e.staffRole:e.role
    if(id && roles.some(r=>r.id===id)) await s.role(e,team,roles)
  }
  for(const [k,,mode] of plan(e)) {
    const id=e[k]
    check(/^\d+$/.test(id) && !ids.has(id) && ![s.lobby,s.manage,s.audit,s.review].includes(id))
    ids.add(id)
    const c=s.channels.find(x=>x.id===id)
    if(!c) continue
    if(isCategory(k)) {
      check(c.type===4 && c.name.endsWith('・'+e.key),'専用カテゴリーの識別子を確認できません。')
    } else {
      check(c.parent_id===parentFor(e,mode) && c.type===(voice(mode)?2:0) &&
        (voice(mode)||c.topic===s.marker+e.key+':'+k),'対象チャンネルの配置またはトピックが変更されています。')
      children.push(id)
    }
  }
  for(const c of s.channels) if(!ids.has(c.id)) {
    check(!inside(e,c),'専用カテゴリーに管理外のチャンネルがあります。先に移動してください。')
    check(!c.permission_overwrites?.some(x=>dedicated.includes(x.id)),'専用ロールが別のチャンネルでも使われています。')
  }
  const channel=e.trial?s.manage:s.lobby
  const entry='/channels/'+channel+'/messages/'+e.entry
  let published
  if(e.entry) {
    try {published=await a.request(entry)}
    catch(err) {if(err.code!==10008) throw err}
    if(published) check(published.author.id===a.bot && !published.webhook_id &&
      published.components?.[0]?.components?.some(x=>x.custom_id==='apply:'+eventRef(e)),'募集カードを確認できません。')
  }
  if(e.phase!=='deleting') {
    e.phase='deleting'
    e.rev++
    await s.save(e)
    await s.log(actor,'完全削除を開始',e)
  }
  if(published) await remove(a,entry,10008)
  for(const id of children) await remove(a,'/channels/'+id,10003)
  for(const cat of [e.staffCategory,e.category]) {
    if(cat && ids.has(cat) && s.channels.some(c=>c.id===cat)) await remove(a,'/channels/'+cat,10003)
  }
  for(const id of dedicated) if(roles.some(r=>r.id===id)) await remove(a,'/guilds/'+a.gid+'/roles/'+id,10011)

  // Scan forwards from this event's creation. Save a cursor when the
  // per-invocation budget is low, even on pages with unrelated requests.
  let cursor=e.cursor||e.id
  while(a.remaining>4) {
    const rows=await a.request('/channels/'+s.review+'/messages?limit=100&after='+cursor)
    for(const row of rows.reverse()) {
      const record=a.card(row,'request')
      if(record?.key===e.key) await remove(a,'/channels/'+s.review+'/messages/'+row.id,10008)
      cursor=row.id
      if(a.remaining<=4) break
    }
    if(a.remaining<=4) break
    if(rows.length<100) {
      await s.log(actor,'完全削除完了',e)
      await remove(a,'/channels/'+s.manage+'/messages/'+e.id,10008)
      return true
    }
  }
  e.cursor=cursor
  await s.save(e)
  return false
}
