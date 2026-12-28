import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {deployArgs,deployEnv} from '../scripts/deploy.mjs'

const cfg=JSON.parse(readFileSync(new URL('../wrangler.json',import.meta.url),'utf8'))
const ci={WORKERS_CI:'1',WORKERS_CI_BRANCH:'main',WORKERS_CI_COMMIT_SHA:'a'.repeat(40),
  DEPLOY_WORKER_NAME:'sample-bot',WRANGLER_CI_OVERRIDE_NAME:'sample-bot'}

test('production requires a matching target and a main commit on Workers Builds',()=>{
  for(const diff of [{WORKERS_CI:''},{WORKERS_CI_BRANCH:'feature'},{WORKERS_CI_BRANCH:''},
    {WORKERS_CI_COMMIT_SHA:''},{DEPLOY_WORKER_NAME:'other'},{DEPLOY_WORKER_NAME:'',WRANGLER_CI_OVERRIDE_NAME:''},
    {DEPLOY_WORKER_NAME:'--flag',WRANGLER_CI_OVERRIDE_NAME:''}])
    assert.throws(()=>deployArgs({...ci,...diff},cfg))
})
test('deployment keeps remote variables, never passes runtime credentials, and records the tested revision',()=>{
  const args=deployArgs({...ci,DISCORD_TOKEN:'forbidden',GUILDS:'forbidden'},cfg)
  assert.deepEqual(args,['deploy','--config','wrangler.json','--name','sample-bot','--keep-vars','--message','Git '+ci.WORKERS_CI_COMMIT_SHA])
  assert.deepEqual(deployArgs({...ci,DEPLOY_WORKER_NAME:undefined},cfg),args)
  assert.deepEqual(deployArgs({...ci,WRANGLER_CI_OVERRIDE_NAME:undefined},cfg),args)
  for(const diff of [{keep_vars:false},{vars:{}},{env:{}},{account_id:'test'},{name:'test'},{routes:[]}])
    assert.throws(()=>deployArgs(ci,{...cfg,...diff}))
})
test('Wrangler gets only the separate deploy credential and fails closed without it',()=>{
  const env={...ci,PATH:'/usr/bin',CLOUDFLARE_ACCOUNT_ID:'test-account',CLOUDFLARE_API_TOKEN:'runner',
    CLOUDFLARE_API_KEY:'global',CF_API_TOKEN:'legacy',CLOUDFLARE_EMAIL:'unused',DISCORD_TOKEN:'bot',
    DEPLOY_WORKER_TOKEN:'dedicated'}
  const child=deployEnv(env)
  assert.equal(child.CLOUDFLARE_API_TOKEN,'dedicated')
  assert.equal(child.CLOUDFLARE_ACCOUNT_ID,'test-account')
  for(const key of ['DEPLOY_WORKER_TOKEN','CLOUDFLARE_API_KEY','CF_API_TOKEN','CLOUDFLARE_EMAIL','DISCORD_TOKEN'])
    assert.ok(!(key in child))
  for(const value of [undefined,'  ','runner','bad value'])
    assert.throws(()=>deployEnv({...env,DEPLOY_WORKER_TOKEN:value}),/Worker-scoped/)
  assert.throws(()=>deployEnv({...env,CLOUDFLARE_ACCOUNT_ID:''}),/Worker-scoped/)
  assert.ok(!deployArgs(env,cfg).includes('dedicated'))
})
test('deployment is gated by the full local test suite',()=>{
  const pkg=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8'))
  assert.equal(pkg.scripts.deploy,'npm test && node scripts/deploy.mjs')
  for(const file of ['bot','boundaries','deploy'])assert.ok(pkg.scripts.test.includes('test/'+file+'.test.mjs'))
})
