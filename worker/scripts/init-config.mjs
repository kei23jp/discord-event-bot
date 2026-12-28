import {readFileSync,writeFileSync} from 'node:fs'

// Only examples go in the local copy. Refuse to overwrite a configured bot.
const base=JSON.parse(readFileSync(new URL('../wrangler.json',import.meta.url),'utf8'))
const local={...base,name:'your-event-worker',vars:{
  APP_ID:'YOUR_APPLICATION_ID',GUILDS:'YOUR_GUILD_ID'
}}
try {
  writeFileSync(new URL('../wrangler.pilot.json',import.meta.url),JSON.stringify(local,null,2)+'\n',{flag:'wx',mode:0o600})
  console.log('Created wrangler.pilot.json. Set your Worker name, APP_ID and GUILDS locally.')
} catch(e) {
  if(e.code!=='EEXIST') throw e
  console.error('wrangler.pilot.json already exists. Kept the existing settings.')
  process.exitCode=1
}
