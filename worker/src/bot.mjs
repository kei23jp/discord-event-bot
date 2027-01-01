import {check} from './api.mjs'
import {plain} from './text.mjs'
import {purge} from './purge.mjs'
import {Space} from './space.mjs'
import {applicant,now,fmt,btn,rows,reply,fields,details,parseDate,preview,decode,review,statuses,accepting} from './ui.mjs'
import {extrasFor,teamFor,canInviteStaff} from './layout.mjs'
export {Api,Notice} from './api.mjs'
export {immediate,reply} from './ui.mjs'

const active=a=>['approved','granting','removing'].includes(a.state)
const occupied=list=>list.filter(active).length
const full=(e,list)=>e.capacity && occupied(list)>=e.capacity
const outdated='この操作は処理済みか、内容が変更されています。最新のカードから操作してください。'
async function saveRequest(s,e,a) {
  const r=await s.api.post(s.privateRoom(e,'review'),review(e,a),a.id)
  a.id=r.id
}
async function changeRole(s,e,a,manual=false) {
  const grant=a.state==='granting'
  check(grant || a.state==='removing',outdated)
  const target='members/'+a.uid
  const instruction='要手動対応 ・ <@'+a.uid+'> のロール <@&'+e.role+'> を'+(grant?'付与':'解除')+'して、申請カードの「反映を確認」を押してください。'
  if(manual) {
    let member
    try { member=await s.api.guild(target) }
    catch(err) {if(grant || err.code!==10007) throw err}
    check((member?.roles||[]).includes(e.role)===grant,instruction)
  } else {
    try {
      // Grants require intact ACLs. For removal the saved role ID, guild
      // and user are authoritative even if channel names or overwrites drift.
      check(e.role && e.role!==s.api.gid && e.role!==e.staffRole)
      await s.api.guild(target+'/roles/'+e.role,grant?'PUT':'DELETE')
    } catch {
      await s.log(a.actor,instruction,e).catch(()=>{})
      return reply(instruction)
    }
  }
  a.state=grant?'approved':a.next
  delete a.next
  a.updated=now()
  await saveRequest(s,e,a)
  await s.log(a.actor,(manual?'手動確認 ・ ':'')+statuses[a.state],e,a.uid)
  return reply('申請の状態を「'+statuses[a.state]+'」に変更しました。')
}
async function decide(s,e,a,op,actor,list) {
  if(op==='confirm') {
    a.actor=actor
    return changeRole(s,e,a,true)
  }
  const pending=['pending','held'].includes(a.state)
  const options={hold:'held',approve:'approved',reject:'rejected',withdraw:'cancelled',revoke:'revoked'}
  const to=options[op]
  check(to && (op==='withdraw'?pending||['approved','granting'].includes(a.state):op==='revoke'?['approved','granting'].includes(a.state):pending),outdated)
  if(op==='approve') {
    check(!full(e,list),'定員に達しています。')
    s.verify(e)
    await s.role(e)
  }
  const change=op==='approve'||active(a)
  a.actor=actor
  a.updated=now()
  a.rev++
  if(change) {
    a.state=op==='approve'?'granting':'removing'
    a.next=to
    await saveRequest(s,e,a)
    const result=await changeRole(s,e,a)
    return op==='withdraw' && a.state==='removing' ? reply('解除が未完了です。運営に手動での解除を依頼してください。'):result
  }
  a.state=to
  await saveRequest(s,e,a)
  await s.log(actor,statuses[to],e,a.uid)
  return reply('申請の状態を「'+statuses[to]+'」に変更しました。')
}
async function archive(s,e,list) {
  await s.lock(e)
  // Once locked, the old roles confer no access to any event channels.
  // Incomplete removals are verified by an administrator rather than retried.
  const blocked=list.some(a=>a.state==='removing' && a.archivePending)
  if(blocked) return reply('申請管理で未完了のロール解除を手動確認してください。')
  if(e.layout && !e.staffClosed) {
    for(const id of new Set([...(e.team||[]),...(e.pendingTeam||[])])) {
      await s.api.guild('members/'+id+'/roles/'+e.staffRole,'DELETE')
    }
    e.staffClosed=true
    await s.save(e)
  }
  for(const a of list.filter(active).slice(0,4)) {
    if(s.api.remaining<(e.split?8:6)) break
    a.actor=e.archiver
    a.rev++
    a.updated=now()
    a.state='removing'
    a.next='revoked'
    a.archivePending=true
    await saveRequest(s,e,a)
    const result=await changeRole(s,e,a)
    if(a.state==='removing') return result
  }
  if(list.some(active)) return reply('専用チャンネルを管理者・全体運営限定に戻しました。残りのロールを順次解除します。')
  e.phase='archived'
  await s.save(e)
  await s.log(e.archiver,'アーカイブ完了',e)
  return reply('アーカイブが完了しました。')
}
async function maintainOne(s,e) {
  // Refresh existing eligible management cards in place, without changing
  // channel permissions, role assignments, or public event announcements.
  if(canInviteStaff(e) && !e.ui) await s.save(e)
  if(e.phase==='archiving') return archive(s,e,await s.requests(e))
  if(e.phase==='building') {
    if(e.pendingTeam) return reply('「運営メンバー」でロールの変更を確認してください。')
    return reply(await s.build(e)?'作成を完了しました。':'準備を進めました。続きは「再試行」で進められます。')
  }
  if(['archived','deleting'].includes(e.phase)) return
  if(e.phase==='open' && !accepting(e)) {e.phase='closed';e.rev++;e.dirty=true}
  if(e.dirty) {await s.publish(e); return reply('表示を更新しました。')}
  if(e.reminder && !e.sent && e.date>now() && e.date<=now()+86400) {
    s.verify(e)
    await s.api.post(e.info,{content:'開催のお知らせ\n'+e.name+' ・ '+fmt(e.date)+'（日本時間）',nonce:'r'+e.key,enforce_nonce:true})
    e.sent=true
    await s.save(e)
    return reply('前日案内を投稿しました。')
  }
}
async function maintenance(s,events) {
  let result,failed=0
  for(const e of events) {
    if(s.api.remaining<10) break
    try {result=await maintainOne(s,e)||result}
    catch(error) {if(events.length===1) throw error;failed++}
  }
  if(failed) return reply(failed+'件の処理が未完了です。該当カードを確認してください。')
  return result||reply('イベントの未完了処理はありません。ロール変更は申請管理で手動確認してください。')
}
export async function sweep(api) {
  const s=new Space(api)
  if(await s.load()) return maintenance(s,await s.events())
}
async function issue(s,e,list,f) {
  check(accepting(e) && !full(e,list),'受付期間または定員を確認してください。')
  check(!f.user || /^\d{17,20}$/.test(f.user),'Discordの数値IDを入力してください。')
  const age=e.deadline?Math.min(3600,e.deadline-now()):3600
  check(age>=1)
  const body={max_age:age,max_uses:1,temporary:false,unique:true}
  if(f.user) body.target_user_ids=[f.user]
  const r=await s.api.request('/channels/'+s.lobby+'/invites','POST',body)
  if(r.channel?.id!==s.lobby || r.max_age!==age || r.max_uses!==1 || r.temporary || r.role_ids?.length ||
    (f.user && r.target_user_ids?.join(',')!==f.user)) {
    await s.api.request('/invites/'+encodeURIComponent(r.code),'DELETE')
    check(false,'招待条件を確認できないため招待を取り消しました。')
  }
  return reply('1回限り、最大'+age+'秒間有効です。参加には別途承認が必要です。\nhttps://discord.gg/'+r.code)
}

export async function operate(api,j) {
  const [op,k,v,version]=j.action.split(':')
  const user=['submit','status','cancel','withdraw','send'].includes(op)
  if(op==='setup'||op==='install') check(j.admin,'初期設定はサーバー管理者専用です。')
  if(op==='setup') return reply('公開受付の #ようこそ と、運営用の #イベント管理・#申請管理・#操作履歴 を設定します。#ようこそ は新規作成時のみ一般向けに読み取り専用とし、既存の設定は維持します。イベント管理はサーバー管理者と【Bot管理】全体運営が行います。新しい回の申請は担当運営も審査できます。全体運営ロールを作成または再利用し、既存イベントの権限と管理カードも更新します。',rows(btn('公開受付を作成・再確認','install',1)))
  const s=new Space(api)
  if(op==='install') {
    await s.load(true,true)
    const done=await s.upgrade()
    const note=s.customLobby?'\n#ようこそ は既存の権限を維持しました。一般メンバーの閲覧・投稿範囲はDiscordの設定に従います。':''
    return reply('全体運営は <@&'+s.operator+'> です。担当者にDiscordで付与してください。'+(done?'':'既存イベントの移行が途中です。再度 /setup を実行してください。')+'設定を確認しました。<#'+s.manage+'> でイベントを追加できます。公開受付は <#'+s.lobby+'> です。'+note)
  }
  check(await s.load(false,!!j.admin),'管理者が /setup を実行してください。')
  const manager=j.admin || (s.operator && j.roles?.includes(s.operator))
  const judge=['approve','hold','reject','revoke','confirm'].includes(op)
  check(user||manager||judge,'サーバー管理者または全体運営専用です。')
  if(!judge && (!user || op==='send')) check(j.channel_id===(user?s.lobby:s.manage))
  const f=j.fields?fields(j):{}
  if(op==='send') {
    check(f.text && f.text.length<=800)
    // Use the existing private Discord posts, without keeping sender history
    // in the Worker. The snowflake lower bound includes the last minute.
    let after=String(BigInt(Date.now()-60000-1420070400000)<<22n)
    for(;;) {
      const recent=await api.request('/channels/'+s.review+'/messages?limit=100&after='+after)
      const duplicate=recent.some(m=>m.author?.id===api.bot && !m.webhook_id &&
        m.embeds?.[0]?.title==='お問い合わせ' && m.embeds[0].description?.startsWith('<@'+j.uid+'>\n'))
      check(!duplicate,'お問い合わせは1分に1回です。少し待ってからお試しください。')
      if(recent.length<100) break
      after=recent[0].id
    }
    await api.post(s.review,{embeds:[{title:'お問い合わせ',description:'<@'+j.uid+'>\n'+plain(f.text),
      footer:{text:'送信者が入力した内容です。リンク先は運営が確認したものではありません。'}}]})
    return reply('運営に送信しました。')
  }
  if(op==='draft') {
    const d=details(f)
    check(d.date>now(),'未来の開催日時を入力してください。')
    return preview({...d,layout:2,split:true,operator:s.operator,team:[],extras:[]})
  }
  if(op==='repair') return maintenance(s,await s.events())
  if(op==='create'||op==='trial') {
    const draft=decode(j.embeds[0])
    check(draft.kind==='draft' && j.source)
    check(draft.split,'運営の申請権限が変更されました。「イベントを追加」からプレビューを作り直してください。')
    const d=details({...draft,date:fmt(draft.date)})
    check(d.date>now(),'未来の開催日時を入力してください。')
    const found=await s.events({after:j.source,match:x=>x.preview===j.source,first:true})
    check(!found.length,'このプレビューは作成済みです。')
    const e={...d,key:crypto.randomUUID().replaceAll('-','').slice(0,12),owner:j.uid,preview:j.source,
      layout:2,split:true,operator:s.operator,extras:extrasFor(draft.extras||[]),team:teamFor(draft.team||[]),
      trial:op==='trial',phase:'building',rev:1,count:0,capacity:0,deadline:0,reminder:false}
    await s.save(e)
    if(!await s.build(e)) return reply('準備中です。作成済みの項目は保持しています。管理カードの「再試行」で続けられます。')
    await s.log(j.uid,'イベント作成',e)
    return reply(e.trial?'運営限定テストを作成しました。このチャンネルで申請できます。':'公開しました。<#'+s.lobby+'> から申請できます。')
  }
  const e=await s.event(k)
  check(e,'イベントの管理記録が見つかりません。')
  if(e.split && (judge || op==='submit')) s.privateRoom(e,'audit')
  if(judge) {
    const assigned=e.split && ['open','closed'].includes(e.phase) && e.staffRole &&
      j.roles?.includes(e.staffRole) && j.channel_id===e.review
    check(manager||assigned,'サーバー管理者・全体運営・この回の運営専用です。')
    check(j.channel_id===s.privateRoom(e,'review'),'このイベントの申請管理から操作してください。')
    if(!manager) await s.role(e,true)
  }
  if(user) check(e.trial ? manager && j.channel_id===s.manage : j.channel_id===s.lobby)
  if(e.trial) check(!['issue','guide'].includes(op),'運営限定テストでは招待を発行できません。')
  if(op==='purge') {
    check(j.source===e.id && String(e.rev)===v && ['open','closed','archived','deleting'].includes(e.phase),outdated)
    check(f.confirm===e.name && f.key===e.key,'イベント名または確認用の識別子が一致しません。削除は実行していません。')
    const done=await purge(s,e,j.uid)
    return reply(done?'イベントを完全削除しました。共通の操作履歴は残ります。':'削除を分割しています。管理カードの「完全削除を続ける」を押してください。')
  }
  check(e.phase!=='deleting','完全削除の処理中です。')
  if(op==='retry') {check(j.source===e.id);return maintenance(s,[e])}
  check(e.phase!=='building'||op==='changeTeam','イベントは準備中です。')
  if(user && op!=='withdraw') check((op==='submit'?v:j.source)===e.entry)
  if(!user && !judge) {
    check(String(e.rev)===v,outdated)
    if(!['save','limits','issue','finish','page'].includes(op)) check(j.source===e.id)
  }
  if(op==='addStaff') {
    check(canInviteStaff(e) && k==='m'+e.id,'このイベントでは運営の招待を利用できません。')
    const ids=teamFor(f.team||[])
    e.rev++
    const granted=await s.syncTeam(e,ids,{append:true})
    if(!granted.length) return reply('選択したメンバーはすでにこのイベントの運営です。')
    const mentions=granted.map(id=>'<@'+id+'>').join(' ')
    await s.log(j.uid,'イベント運営に招待 ・ '+mentions,e)
    return reply(mentions+' に「'+e.name+'」の運営ロールを付与しました。'+
      (ids.length>granted.length?'すでに運営のメンバーは変更していません。':''))
  }
  if(op==='changeTeam') {
    check(e.layout===2 && ['building','open','closed'].includes(e.phase))
    e.rev++
    const team=teamFor(f.team||[])
    if(e.phase==='building' && !e.pendingTeam) {
      e.team=team
      await s.save(e)
      return reply('追加運営の選択を変更しました。「再試行」で作成を続けられます。')
    }
    await s.syncTeam(e,team)
    await s.log(j.uid,'追加運営を更新',e)
    return reply('このイベントの運営ロールを更新しました。')
  }
  let list=[],a
  if(judge) {
    const r=await api.one(j.channel_id,j.source,'request')
    check(r.key===e.key && r.uid===v && String(r.rev)===version,outdated)
    a=applicant(r)
    if(op==='approve' && e.capacity) list=await s.requests(e)
  } else if(user || ['list','page','issue','limits','finish'].includes(op)) {
    list=await s.requests(e)
    a=list.find(x=>x.uid===j.uid)
  }
  if(op==='status') return reply((['archived','archiving'].includes(e.phase)?'このイベントは終了しました。\n':'')+
    (a?'申請状況　'+statuses[a.state]+(a.state==='approved' && !e.phase.startsWith('archiv')?'\n<#'+e.info+'>　<#'+e.chat+'>':''):'まだ申請していません。'))
  if(op==='list'||op==='page') {
    const page=Number(version||0)
    const items=list.slice(page*12,page*12+12).map(x=>'<@'+x.uid+'>　'+statuses[x.state])
    const b=p=>btn(p<page?'前へ':'次へ','page:'+k+':'+e.rev+':'+p)
    return reply('申請 '+list.length+'名 ・ 承認／処理中 '+occupied(list)+'名\n'+items.join('\n'),
      rows(...(page?[b(page-1)]:[]),...(list.length>12*(page+1)?[b(page+1)]:[])))
  }
  check(['open','closed'].includes(e.phase)||(op==='confirm' && e.phase==='archiving' && a?.state==='removing'),'終了済みのイベントです。')
  if(op==='submit') {
    check(accepting(e),'受付は終了しました。')
    check(!a || a.state==='cancelled','申請は記録済みです。「状況確認」をご利用ください。')
    check(!a || now()-a.updated>=60,'再申請は辞退から1分後にできます。')
    check(f.name && f.name.length<=80 && (f.note||'').length<=500,'登録名またはXのIDを入力してください。')
    const data={key:e.key,id:a?.id,uid:j.uid,name:f.name,note:f.note||'',created:now(),updated:now(),state:'pending',rev:(a?.rev||0)+1}
    await saveRequest(s,e,data)
    e.count=list.length+(a?0:1)
    await s.save(e)
    await s.log(j.uid,'参加申請',e)
    return reply('申請を受け付けました。「状況確認」で結果を確認できます。')
  }
  if(op==='cancel') {
    check(a && ['pending','approved','held','granting'].includes(a.state),'辞退できる申請がありません。')
    return reply(e.name+' の参加を辞退しますか？',rows(btn('辞退を確定','withdraw:'+k+':'+a.rev,4)))
  }
  if(judge || op==='withdraw') {
    check(a && String(a.rev)===(judge?version:v) && (!judge||j.source===a.id),outdated)
    return decide(s,e,a,op,j.uid,list)
  }
  if(op==='guide') return reply('<#'+s.lobby+'> の「招待を作成」から、有効期限30日・使用回数無制限を選び、ツイプラに掲載してください。締切は「定員・締切・通知」で設定します。招待自体は別途失効させてください。')
  if(op==='issue') return issue(s,e,list,f)
  if(op==='archive') return reply('専用チャンネルを管理者・全体運営限定に戻し、対象回の参加者とBotで追加した運営のロールを解除します。記録は残ります。',rows(btn('アーカイブを確定','finish:'+k+':'+e.rev,4)))
  if(op==='finish') {
    e.phase='archiving'
    e.archiver=j.uid
    e.rev++
    await s.save(e)
    return archive(s,e,list)
  }
  if(op==='save') {
    const d=details(f)
    check(d.date>now() && e.deadline<=d.date,'開催日時と締切を確認してください。')
    if(e.date!==d.date) e.sent=false
    if(e.operator && e.name!==d.name) e.previousName??=e.name
    Object.assign(e,d)
  } else if(op==='limits') {
    check(/^\d{1,5}$/.test(f.cap) && ['あり','なし'].includes(f.reminder),'定員と通知の形式を確認してください。')
    const cap=Number(f.cap), deadline=f.deadline?parseDate(f.deadline):0
    check(!cap || cap>=occupied(list),'承認済み人数を下回っています。')
    check(!deadline || deadline<=e.date,'締切は開催日時以前にしてください。')
    Object.assign(e,{capacity:cap,deadline,reminder:f.reminder==='あり'})
    if(!accepting(e)) e.phase='closed'
  } else if(op==='open'||op==='close') {
    if(op==='open') check(!e.deadline || e.deadline>now(),'締切を更新してから再開してください。')
    e.phase=op==='open'?'open':'closed'
  } else check(false)
  e.rev++
  await s.publish(e)
  await s.log(j.uid,'イベント更新',e)
  return reply('更新しました。')
}
