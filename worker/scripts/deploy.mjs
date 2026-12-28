import {spawnSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {fileURLToPath,pathToFileURL} from 'node:url'

// Run only inside Cloudflare Workers Builds. No GitHub credentials, runtime
// settings or Discord secrets are needed in this repository.
export function deployArgs(env,config) {
  if(env.WORKERS_CI!=='1'||env.WORKERS_CI_BRANCH!=='main'||!/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(env.WORKERS_CI_COMMIT_SHA||''))
    throw Error('Expected a main branch commit in Cloudflare Workers Builds.')
  const name=env.DEPLOY_WORKER_NAME || env.WRANGLER_CI_OVERRIDE_NAME
  if(!name||!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)||name==='your-event-worker'||
    (env.WRANGLER_CI_OVERRIDE_NAME && env.WRANGLER_CI_OVERRIDE_NAME!==name))
    throw Error('Missing or inconsistent Worker target. Check the Cloudflare build settings.')
  if(config.keep_vars!==true || ['name','account_id','vars','env','routes','route'].some(key=>key in config))
    throw Error('Keep deployment-specific settings out of wrangler.json.')
  return ['deploy','--config','wrangler.json','--name',name,'--keep-vars','--message','Git '+env.WORKERS_CI_COMMIT_SHA]
}

if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const root=fileURLToPath(new URL('../',import.meta.url))
  const config=JSON.parse(readFileSync(new URL('../wrangler.json',import.meta.url),'utf8'))
  const args=deployArgs(process.env,config)
  const cli=fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js',import.meta.url))
  const result=spawnSync(process.execPath,[cli,...args],{cwd:root,stdio:'inherit',env:{
    ...process.env,CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV:'false',WRANGLER_SEND_METRICS:'false'
  }})
  if(result.error) throw result.error
  process.exitCode=result.status??1
}
