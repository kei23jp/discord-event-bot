import {check} from './api.mjs'
import {decode,management,entry,welcome,panel,fmt,applicant} from './ui.mjs'
import {plan,voice,staffOnly,roleName,operatorName,isCategory,parentFor,inside} from './layout.mjs'
const VOICE=(1n<<20n)|(1n<<21n)
const READ=1024n|65536n, SEND=2048n, REACT=64n, EMBED=16384n
const MEDIA=EMBED|32768n|(1n<<35n)|(1n<<38n)
const LOCK=SEND|REACT|(1n<<35n)|(1n<<36n)|(1n<<38n)
const rule=(id,type,allow,deny=0n)=>({id,type,allow:String(allow),deny:String(deny)})
export function acl(api,mode,role,staff,operator) {
  const publicView=mode==='lobby'
  const talk=SEND|REACT|(operator && ['chat','staff','info'].includes(mode)?MEDIA:0n)
  const join=voice(mode)?VOICE:0n
  const botAccess=READ|SEND|EMBED|(voice(mode)?1n<<20n:0n)
  return [rule(api.gid,0,publicView?READ:0n,LOCK|join|(publicView?0n:1024n)),rule(api.bot,1,botAccess),
    ...(role&&!staffOnly(mode)?[rule(role,0,READ|join|(mode==='chat'?talk:0n))]:[]),
    ...(staff?[rule(staff,0,READ|talk|join)]:[]),
    ...(operator&&!publicView?[rule(operator,0,READ|talk|join)]:[])]
}
function matches(c,list,moderated=false) {
  return c?.permission_overwrites?.length===list.length && list.every(x=>c.permission_overwrites.some(y=>
    y.id===x.id && y.type===x.type && (moderated && y.type===0 && (BigInt(x.allow)&SEND)
      ? (BigInt(y.allow)&~BigInt(x.allow))===0n && (BigInt(y.allow)&READ)===READ &&
        (BigInt(y.allow)&~(MEDIA|SEND|REACT))===(BigInt(x.allow)&~(MEDIA|SEND|REACT)) &&
        (BigInt(y.deny)&~(MEDIA|SEND|REACT))===0n
      : BigInt(y.allow)===BigInt(x.allow) && BigInt(y.deny)===BigInt(x.deny))))
}
const names={manage:'イベント管理',review:'申請管理',audit:'操作履歴',lobby:'ようこそ'}
const unique=(xs)=>{check(xs.length<=1,'同名または同じ記録を持つチャンネルが複数あります。');return xs[0]}
export class Space {
  constructor(api) {
    this.api=api
    this.marker='EV1:'+api.bot+':'
  }
  async load(create=false,diagnose=false) {
    const a=this.api
    this.channels=await a.guild('channels')
    const rootName='イベント運営・受付Bot'
    let root=unique(this.channels.filter(c=>c.type===4 && c.name===rootName))
    const located={}
    for(const [k,name] of Object.entries(names)) {
      // Event review and audit rooms have the same display names as the shared rooms.
      const scoped=k==='review'||k==='audit'
      const c=unique(this.channels.filter(x=>x.topic?.startsWith(this.marker+k+';') ||
        (x.name===name && (!scoped || !root || x.parent_id===root.id))))
      if(!c) continue
      check(c.type===0 && c.topic?.startsWith(this.marker+k+';') && root && (c.parent_id===root.id || (k==='lobby' && !c.parent_id)),
        '「'+name+'」が既にあるか、配置が変更されています。既存チャンネルは変更しません。')
      located[k]=c
    }
    if(!root && !create) return false
    // Only the original Bot's panel can designate a trusted operator role.
    // A similarly named role or a hand-edited topic is not sufficient.
    const panelId=located.manage?.topic.split(';')[1]
    let current
    if(panelId) {
      check(/^\d+$/.test(panelId))
      try {
        current=await a.request('/channels/'+located.manage.id+'/messages/'+panelId)
        const key=current.components?.[0]?.components?.[0]?.custom_id
        check(current.author.id===a.bot && !current.webhook_id && /^new(:\d+)?$/.test(key))
        this.operator=key.split(':')[1]
      } catch(error) {if(!create || error.code!==10008) throw error}
    }
    const shared=k=>acl(a,k,null,null,this.operator)
    // Only private management channels carry confidential data. The lobby
    // contains public cards, so its Discord overwrites are defaults, not
    // an authorization boundary. Its identity and location still matter.
    const base=c=>({permission_overwrites:c.permission_overwrites?.filter(o=>o.type!==1 || o.id===a.bot)})
    const valid=(c,k)=>matches(base(c),shared(k)) || (create && matches(base(c),acl(a,k)))
    const conflicts=[[undefined,root],...Object.entries(located)].filter(([k,c])=>c && k!=='lobby' && !valid(c,k))
    this.customLobby=!!located.lobby && !matches(base(located.lobby),shared('lobby'))
    if(conflicts.length) {
      // Only administrators should learn about private channels and permission differences.
      const message='共通チャンネルの公開範囲が変更されています。'
      check(diagnose,message+'管理者が設定をご確認ください。')
      const details=conflicts.map(([k,c])=>{
        const expected=shared(k)
        const rules=base(c).permission_overwrites||[]
        const extra=rules.filter(y=>!expected.some(x=>x.id===y.id&&x.type===y.type))
        const reasons=[]
        if(extra.length) reasons.push('標準外のロール・権限')
        if(!matches({permission_overwrites:rules.filter(y=>!extra.includes(y))},expected))
          reasons.push('標準権限の変更・不足')
        return (k?'#'+names[k]:rootName+'（カテゴリー）')+' … '+reasons.join('、')
      })
      check(false,[message,...details,'Discordの「権限」で @everyone、Bot、全体運営ロールの設定を確認してください。個別に追加したメンバーはそのままで構いません。'].join('\n'))
    }
    // Legacy setup only lacks the operator role. Update that one entry so
    // even concurrent Discord-side member edits cannot be overwritten.
    const upgradeShared=async(c,k)=>{
      if(matches(base(c),shared(k))) return
      const op=shared(k).find(o=>o.id===this.operator && o.type===0)
      check(op && matches(base(c),acl(a,k)))
      const {id,...permission}=op
      await a.request('/channels/'+c.id+'/permissions/'+id,'PUT',permission)
      c.permission_overwrites.push(op)
    }
    if(create) {
      if(root && !this.operator) check(!this.channels.some(c=>c.parent_id===root.id && !Object.values(located).includes(c)),
        '管理カテゴリーに管理外のチャンネルがあります。先に移動してください。')
      const roles=await a.guild('roles')
      if(this.operator) {
        const r=roles.find(x=>x.id===this.operator)
        check(r && !r.managed && r.permissions==='0' && r.name===operatorName,'全体運営ロールが削除されたか、名前・権限が変更されています。')
      } else {
        check(!roles.some(r=>r.name===operatorName),'同名の全体運営ロールが既にあります。既存ロールを別名に変更してから再実行してください。')
        const r=await a.guild('roles','POST',{name:operatorName,permissions:'0',mentionable:false})
        this.operator=r.id
      }
    }
    if(!root) root=await a.guild('channels','POST',{type:4,name:rootName,permission_overwrites:shared()})
    for(const [k,name] of Object.entries(names)) {
      let c=located[k]
      const prefix=this.marker+k+';'
      if(!c && create) c=await a.guild('channels','POST',{name,type:0,topic:prefix,...(k==='lobby'?{}:{parent_id:root.id}),permission_overwrites:shared(k)})
      check(c,'初期設定が未完了です。管理者が /setup を再実行してください。')
      this[k]=c.id
      if(k==='lobby') a.lobbyId=c.id
      if(['manage','lobby'].includes(k)) {
        let id=c.topic.slice(prefix.length)
        if(create) {
          const body=k==='manage'?panel(this.operator):welcome(a.privacy)
          let exists=k==='manage' && !!current
          if(k==='lobby' && id) {
            check(/^\d+$/.test(id))
            try {
              const old=await a.request('/channels/'+c.id+'/messages/'+id)
              check(old.author.id===a.bot && !old.webhook_id && old.components?.[0]?.type===10)
              exists=true
            } catch(err){if(err.code!==10008) throw err}
          }
          const msg=await a.post(c.id,body,exists?id:undefined)
          id=msg.id
          if(!exists) await a.request('/channels/'+c.id,'PATCH',{topic:prefix+id})
        }
        check(/^\d+$/.test(id),'初期設定を完了してください。')
        this[k+'Post']=id
      }
      if(create && k!=='lobby') await upgradeShared(c,k)
    }
    if(create) await upgradeShared(root)
    return true
  }
  async replaceRules(c,rules) {
    const result=await this.api.request('/channels/'+c.id,'PATCH',{permission_overwrites:rules})
    check(matches(result,rules),'Discordのチャンネル権限を反映できませんでした。')
    c.permission_overwrites=rules
  }
  async events(options) {
    const rows=await this.api.cards(this.manage,'event',options)
    check(new Set(rows.map(x=>x.key)).size===rows.length)
    return rows.map(x=>({...decode(x.embed),id:x.id}))
  }
  async event(ref) {
    if(!/^m\d+$/.test(ref)) return (await this.events({match:x=>x.key===ref,first:true}))[0]
    const row=await this.api.one(this.manage,ref.slice(1),'event')
    return {...decode(row.embed),id:row.id}
  }
  async requests(e) {
    const rows=await this.api.cards(e.split?e.review:this.review,'request',{after:e.id,match:x=>x.key===e.key})
    check(new Set(rows.map(x=>x.uid)).size===rows.length && rows.length>=(e.count||0),'申請の記録に欠落または重複があります。管理者にご確認ください。')
    return rows.map(applicant)
  }
  async save(e) {
    e.ui=2
    const m=await this.api.post(this.manage,management(e),e.id)
    if(!e.id && e.layout) {
      e.id=m.id
      await this.api.post(this.manage,management(e),e.id)
    }
    e.id=m.id
  }
  privateRoom(e,k) {
    if(!e.split) return this[k]
    const c=this.channels.find(x=>x.id===e[k])
    const locked=e.phase==='archived'||e.phase==='archiving'
    check(e.staffRole && e.staffCategory && e.staffCategory!==e.category &&
      c?.type===0 && c.parent_id===e.staffCategory && c.topic===this.marker+e.key+':'+k &&
      (matches(c,this.rules(e,'staff',locked),true) ||
       (e.phase==='archiving' && matches(c,this.rules(e,'staff'),true))),
      'イベント運営チャンネルの権限・配置・トピックを確認してください。')
    return c.id
  }
  async log(actor,action,e,uid) {
    const body={content:(actor?'<@'+actor+'>':'自動処理')+' ・ '+action+(e?' ・ '+e.name+' ('+e.key+')':'')+(uid?' ・ <@'+uid+'>':'')}
    await this.api.post(this.audit,body)
    if(e?.split && e.phase!=='deleting') await this.api.post(this.privateRoom(e,'audit'),body)
  }
  async role(e,team=false,roles=null) {
    const id=team?e.staffRole:e.role
    const r=(roles||await this.api.guild('roles')).find(x=>x.id===id)
    check(r && r.name===roleName(e,team) && !r.managed && r.permissions==='0' && id!==this.api.gid && (!e.layout || e.role!==e.staffRole),
      '専用ロールの名前または権限が変更されています。')
    return r
  }
  rules(e,mode,locked=false) {
    return acl(this.api,mode,locked?null:e.role,locked?null:e.staffRole,e.operator)
  }
  verify(e,locked=false) {
    for(const [k,,mode] of plan(e)) {
      const c=this.channels.find(x=>x.id===e[k])
      check(c && (isCategory(k)?c.type===4:c.parent_id===parentFor(e,mode) && c.type===(voice(mode)?2:0)) && matches(c,this.rules(e,mode,locked),!!e.operator),
        '専用チャンネルの権限または配置が変更されています。')
    }
  }
  async renameRoles(e,previous,roles) {
    for(const team of [false,true]) {
      const id=team?e.staffRole:e.role
      if(!id) continue
      const r=roles.find(x=>x.id===id)
      if(!r && e.phase==='archived') continue
      if(r?.name!==roleName(e,team)) {
        await this.role(previous,team,roles)
        const name=roleName(e,team)
        const updated=await this.api.guild('roles/'+id,'PATCH',{name})
        check(updated.id===id && updated.name===name)
        r.name=name
      }
      await this.role(e,team,roles)
    }
  }
  async upgrade() {
    const pending=(await this.events()).filter(e=>e.operator!==this.operator)
    if(!pending.length) return true
    const roles=await this.api.guild('roles')
    for(const e of pending) {
      if(this.api.remaining<plan(e).length+5) return false
      const next={...e,operator:this.operator}
      check(!this.channels.some(c=>c.parent_id && inside(e,c) && !plan(e).some(([k])=>e[k]===c.id)),
        e.name+' のカテゴリーに管理外のチャンネルがあります。先に移動してください。')
      const changes=[]
      for(const [k,,mode] of plan(e).reverse()) {
        const c=this.channels.find(x=>x.id===e[k])
        if(!c && (e.phase==='archived'||!e[k])) continue
        check(c && (isCategory(k)?c.type===4:c.parent_id===parentFor(e,mode) && c.type===(voice(mode)?2:0)),
          e.name+' の専用チャンネルが移動または削除されています。')
        const locked=e.phase==='archived'||(e.phase==='archiving' && (matches(c,this.rules(e,mode,true))||matches(c,this.rules(next,mode,true))))
        const rules=this.rules(next,mode,locked)
        if(matches(c,rules)) continue
        check(matches(c,this.rules(e,mode,locked)),e.name+' の公開範囲が変更されています。')
        changes.push([c,rules])
      }
      await this.renameRoles(next,e,roles)
      for(const [c,rules] of changes) await this.replaceRules(c,rules)
      await this.save(next)
    }
    return true
  }
  async syncTeam(e,ids,{append=false}={}) {
    check(e.layout===2 && !ids.includes(this.api.bot))
    check(!append || (!e.pendingTeam && ids.length>0),'招待するメンバーを選択してください。')
    this.verify(e)
    await this.role(e,true)
    const owned=new Set(plan(e).map(([k])=>e[k]))
    check(!this.channels.some(c=>!owned.has(c.id) &&
      c.permission_overwrites?.some(o=>o.id===e.staffRole)),'運営ロールが別のチャンネルでも使われています。')
    const selected=[]
    for(const id of ids) {
      const member=await this.api.guild('members/'+id)
      check(member.user?.id===id && !member.user.bot,'運営にはサーバー内のユーザーを選択してください。')
      if(!member.roles.includes(e.staffRole)) selected.push(id)
    }
    const previous=[...new Set([...(e.team||[]),...(e.pendingTeam||[])])]
    // An invitation only affects the selected members. Do not re-grant a
    // previously removed role or take over a manually assigned staff member.
    if(append && !selected.length) return []
    const team=append?[...new Set([...previous,...selected])]:ids
    check(team.length<=5,'追加運営は合計5人までです。「運営メンバー」で担当者を変更できます。')
    if(!append) for(const id of previous) if(!team.includes(id)) await this.api.guild('members/'+id+'/roles/'+e.staffRole,'DELETE')
    // Keep the intended set on the admin card before the first grant, so a
    // partial Discord failure can be reconciled without storing it on Workers.
    e.pendingTeam=team
    await this.save(e)
    for(const id of selected) await this.api.guild('members/'+id+'/roles/'+e.staffRole,'PUT')
    e.team=team
    delete e.pendingTeam
    await this.save(e)
    return selected
  }
  async build(e) {
    const a=this.api
    const roles=await a.guild('roles')
    for(const key of (e.layout?['role','staffRole']:['role'])) {
      const name=roleName(e,key==='staffRole')
      if(!e[key]) {
        let r=unique(roles.filter(x=>x.name===name))
        if(!r) {
          r=await a.guild('roles','POST',{name,permissions:'0',mentionable:false})
          roles.push(r)
        }
        e[key]=r.id
        await this.save(e)
      }
      await this.role(e,key==='staffRole',roles)
    }
    for(const [k,name,mode] of plan(e)) {
      if(a.remaining<9) {await this.save(e); return false}
      const cat=isCategory(k),vc=voice(mode),topic=this.marker+e.key+':'+k
      const parent=parentFor(e,mode)
      const rules=this.rules(e,mode)
      let ch=unique(this.channels.filter(c=>e[k]?c.id===e[k]:cat?c.name===name:
        vc?c.type===2 && c.name===name && matches(c,rules):c.topic===topic))
      if(!ch) {
        check(!e[k])
        ch=await a.guild('channels','POST',{name,type:cat?4:vc?2:0,permission_overwrites:rules,...(cat||vc?{}:{topic}),
          ...(e.split&&!cat?{parent_id:parent}:{})})
        this.channels.push(ch)
      }
      check(matches(ch,rules))
      if(!cat && !ch.parent_id && !e[k]) {
        const moved=await a.request('/channels/'+ch.id,'PATCH',{parent_id:parent})
        check(moved.parent_id===parent && matches(moved,rules))
        Object.assign(ch,moved)
      }
      if(!e[k]) {
        e[k]=ch.id
        // Child channels can also be found by topic or unique staff role.
        if(cat || vc) await this.save(e)
      }
    }
    this.verify(e)
    if(a.remaining<10+2*(e.team||[]).length) {await this.save(e); return false}
    if(e.team?.length) await this.syncTeam(e,e.team)
    e.phase='open'
    await this.publish(e)
    return true
  }
  async publish(e) {
    const a=this.api
    this.verify(e)
    e.dirty=true
    await this.save(e)
    if(e.previousName) {
      await this.renameRoles(e,{...e,name:e.previousName},await a.guild('roles'))
      delete e.previousName
    }
    const info={embeds:[{title:e.name,description:'開催（日本時間） '+fmt(e.date)+'\n\n'+(e.privateInfo||'当日の連絡はこのチャンネルで行います。')}]}
    if(!e.notice) Object.assign(info,{nonce:'n'+e.key,enforce_nonce:true})
    e.notice=(await a.post(e.info,info,e.notice)).id
    const body=entry(e)
    if(!e.entry) Object.assign(body,{nonce:'e'+e.key,enforce_nonce:true})
    e.entry=(await a.post(e.trial?this.manage:this.lobby,body,e.entry)).id
    e.dirty=false
    await this.save(e)
  }
  async lock(e) {
    for(const [k,,mode] of plan(e).reverse()) {
      const c=this.channels.find(x=>x.id===e[k])
      const rules=this.rules(e,mode,true)
      if(matches(c,rules)) continue
      check(matches(c,this.rules(e,mode),!!e.operator) && (isCategory(k)?c.type===4:c.parent_id===parentFor(e,mode)))
      await this.api.request('/channels/'+c.id,'PATCH',{permission_overwrites:rules})
      c.permission_overwrites=rules
    }
    this.verify(e,true)
    await this.api.post(e.trial?this.manage:this.lobby,entry(e),e.entry)
  }
}
