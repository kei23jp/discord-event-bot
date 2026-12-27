export class Notice extends Error {}
export function check(ok,text='対象の記録または権限が一致しません。管理者にご確認ください。') {
  if (!ok) throw new Notice(text)
}
export const silent={parse:[]}
export class Api {
  constructor(env,gid) {
    this.bot=env.APP_ID
    this.gid=gid
    this.token=env.DISCORD_TOKEN
    this.privacy=env.PRIVACY_URL
    this.remaining=45
  }
  async request(path,method='GET',data,webhook=false) {
    for (let attempt=0;attempt<3;attempt++) {
      check(webhook || this.remaining-->0,'処理を分割しました。しばらくして再試行してください。')
      const headers={'Content-Type':'application/json'}
      if (!webhook) headers.Authorization='Bot '+this.token
      const response=await fetch('https://discord.com/api/v10'+path,{
        method,headers,body:JSON.stringify(data),redirect:'manual',cache:'no-store'
      })
      if (response.status===204) return null
      const body=await response.json().catch(()=>({}))
      if (response.ok) return body
      if(webhook && response.status===404 && attempt<2) {
        await new Promise(r=>setTimeout(r,350*(attempt+1)))
        continue
      }
      if (response.status===429 && body.retry_after<3 && attempt<2) {
        await new Promise(r=>setTimeout(r,Math.ceil(body.retry_after*1000)+100))
        continue
      }
      if (response.status===404 && method==='DELETE' && body.code===10007) return null
      const code=Number(body.code)||0
      if(response.status===403 && this.lobbyId && path.startsWith('/channels/'+this.lobbyId+'/messages')) {
        const needed=method==='GET'?'「チャンネルを見る」「メッセージ履歴を読む」':
          method==='DELETE'?'「チャンネルを見る」と削除対象の投稿':'「チャンネルを見る」「メッセージを送信」「埋め込みリンク」'
        throw Object.assign(new Notice('Discordが #ようこそ の操作を拒否しました。Botの'+needed+'を確認してください。（403 / '+code+'）'),{status:403,code})
      }
      throw Object.assign(new Notice('Discord API エラー '+response.status+' / '+code+'。権限とロールの順番をご確認ください。'),{status:response.status,code})
    }
  }
  finish(token,data) {
    const {flags,...patch}=data
    return this.request('/webhooks/'+this.bot+'/'+encodeURIComponent(token)+'/messages/@original','PATCH',patch,true)
  }
  guild(path,method,data) { return this.request('/guilds/'+this.gid+'/'+path,method,data) }
  post(channel,body,id) {
    return this.request('/channels/'+channel+'/messages'+(id?'/'+id:''),id?'PATCH':'POST',{...body,allowed_mentions:silent})
  }
  card(row,kind) {
    if(row.author.id!==this.bot || row.webhook_id) return
    const embed=row.embeds?.[0], footer=embed?.footer?.text
    if(!footer?.startsWith('EV1 ')) return
    const meta=JSON.parse(footer.slice(4))
    if(meta.kind===kind) return {...meta,id:row.id,embed}
  }
  async one(channel,id,kind) {
    check(/^\d+$/.test(id))
    const row=await this.request('/channels/'+channel+'/messages/'+id)
    const record=this.card(row,kind)
    check(record && record.id===id,'管理記録を確認できません。')
    return record
  }
  async cards(channel,kind,{after,match=()=>true,first=false}={}) {
    const result=[]
    let before=''
    for(;;) {
      const rows=await this.request('/channels/'+channel+'/messages?limit=100'+before+(after?'&after='+after:''))
      for (const row of rows) {
        const record=this.card(row,kind)
        if(record && match(record)) {
          result.push(record)
          if(first) return result
        }
      }
      if(rows.length<100) return result
      if(after) after=rows[0].id
      else before='&before='+rows.at(-1).id
    }
  }
}
