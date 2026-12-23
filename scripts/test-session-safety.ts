import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import type { BrowserContext, Locator } from 'playwright'

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kdp-safety-'))
process.env.KDP_REQUEST_DELAY_MS = '0' // Local fixtures only; no Amazon traffic.
process.env.KDP_SESSION_DIR = dir
process.env.KDP_EGRESS_CONFIG = path.join(dir, 'egress.json')
const { atomicPrivateJson, withPrivateLock, OperationBusyError } = await import('../server/src/privateState.js')
const { reserveInWindow, reserveUpload, uploadFile, UploadLimitError, UPLOAD_WINDOW_MS } = await import('../server/src/uploadQuota.js')
const { validateEgressConfig, sshTunnelArgs, ensureEgress, EgressError, verifyEgressIp } = await import('../server/src/egress.js')
const { saveSession, sessionFilePath, withSessionOperation } = await import('../server/src/session.js')
const config = { sshHost: 'owned.example', sshUser: 'owner', sshPort: 22, socksPort: 11081 }

test.after(async () => { await fs.rm(dir, { recursive: true, force: true }) })

test('missing and invalid route stop before SSH or Amazon traffic', async () => {
  await assert.rejects(ensureEgress(), EgressError)
  for (const bad of [{}, {...config, sshHost:'-oProxyCommand=bad'}, {...config, socksPort: 0}, {...config, expectedIp:'not-ip'}]) {
    assert.throws(() => validateEgressConfig(bad), EgressError)
  }
  const args = sshTunnelArgs(config)
  assert.ok(args.includes('127.0.0.1:11081'))
  for (const guard of ['BatchMode=yes', 'StrictHostKeyChecking=yes', 'ExitOnForwardFailure=yes', 'ServerAliveCountMax=3']) assert.ok(args.includes(guard))
})

test('IP mismatch or changed exit stops and preserves pin', async () => {
  await assert.rejects(verifyEgressIp(config, '193.0.0.1', '193.0.0.2'), EgressError)
  await verifyEgressIp(config, '193.0.0.1', '193.0.0.1')
  await assert.rejects(verifyEgressIp(config, '193.0.0.2', '193.0.0.2'), EgressError)
  await assert.rejects(verifyEgressIp({...config, sshHost:'other.example'}, '193.0.0.1', '193.0.0.1'), EgressError)
  assert.equal(JSON.parse(await fs.readFile(path.join(dir,'egress-ip.json'),'utf8')).ip,'193.0.0.1')
})

test('atomic save keeps cookies, localStorage and IndexedDB private', async () => {
  await atomicPrivateJson(sessionFilePath(), { original:true })
  const state = { cookies:[{name:'refreshed',value:'synthetic'}], origins:[{origin:'https://fixture.example',localStorage:[{name:'test',value:'value'}],indexedDB:[]}] }
  const context = { storageState: async (options: unknown) => { assert.deepEqual(options, {indexedDB:true}); return state } } as unknown as BrowserContext
  await withSessionOperation(() => saveSession(context))
  assert.deepEqual(JSON.parse(await fs.readFile(sessionFilePath(),'utf8')),state)
  assert.equal((await fs.stat(sessionFilePath())).mode & 0o777, 0o600)
  const before = await fs.readFile(sessionFilePath(),'utf8')
  await assert.rejects(withSessionOperation(async () => { throw new Error('auth redirect') }))
  assert.equal(await fs.readFile(sessionFilePath(),'utf8'), before)
  assert.deepEqual((await fs.readdir(dir)).filter(n=>n.endsWith('.tmp')),[])
})

test('kernel lock excludes concurrent operations and releases on failure', async () => {
  await withSessionOperation(async () => {
    await assert.rejects(withSessionOperation(async () => {}), OperationBusyError)
  })
  await assert.rejects(withSessionOperation(async () => { throw new Error('fixture') }))
  await withSessionOperation(async () => {})
})

test('lock excludes separate process and releases after child crash', async () => {
  const lock = path.join(dir,'cross-process.lock')
  const holder = spawn('flock',['-F','-n',lock,process.execPath,'-e','process.stdout.write("ready");setInterval(()=>{},1000)'],{stdio:['ignore','pipe','ignore']})
  await new Promise<void>((resolve,reject)=>{ holder.stdout.once('data',()=>resolve()); holder.once('error',reject) })
  try { await assert.rejects(withPrivateLock(lock,async()=>{}),OperationBusyError) }
  finally {
    const exited = new Promise<void>(resolve => holder.once('exit',()=>resolve()))
    holder.kill('SIGKILL')
    await exited
  }
  await withPrivateLock(lock,async()=>{})
})

test('lock holds the file that was checked, not whatever its name leads to later', async () => {
  const lock = path.join(dir, 'swapped.lock')
  const target = path.join(dir, 'other-file')
  const bin = path.join(dir, 'bin')
  await fs.writeFile(target, '')
  await fs.mkdir(bin)
  const real = (await import('../server/src/privateState.js')).resolveSystemCommand
  // The name is replaced by a link between the check of the file and the lock.
  await fs.writeFile(path.join(bin, 'flock'), `#!/bin/sh\nrm -f '${lock}'\nln -s '${target}' '${lock}'\nexec '${await real('flock')}' "$@"\n`, { mode: 0o755 })
  const before = process.env.PATH
  process.env.PATH = `${bin}${path.delimiter}${before}`
  let ran = false
  try { await assert.rejects(withPrivateLock(lock, async () => { ran = true }), /was replaced/) } finally { process.env.PATH = before }
  assert.equal(ran, false)
})

test('a state directory that others can write to is refused, and not repaired silently', async () => {
  const open = path.join(dir, 'open')
  await fs.mkdir(open)
  for (const mode of [0o777, 0o770, 0o722]) {
    await fs.chmod(open, mode)
    let ran = false
    await assert.rejects(withPrivateLock(path.join(open, 'a.lock'), async () => { ran = true }), /Other users can write/)
    await assert.rejects(atomicPrivateJson(path.join(open, 'a.json'), {}), /Other users can write/)
    assert.equal(ran, false)
    await fs.chmod(dir, mode)
    try { await assert.rejects(withSessionOperation(async () => { ran = true }), /Other users can write/) } finally { await fs.chmod(dir, 0o700) }
    assert.equal(ran, false)
  }
  assert.deepEqual(await fs.readdir(open), [])
})

test('rolling hour blocks 21st upload, frees exact boundary, rejects clock rollback', () => {
  const now = 2*UPLOAD_WINDOW_MS
  const full = Array.from({length:20},(_,i)=>now-1000+i)
  assert.throws(()=>reserveInWindow(full,now),UploadLimitError)
  assert.equal(reserveInWindow([now-UPLOAD_WINDOW_MS,...full.slice(1)],now).length,20)
  assert.throws(()=>reserveInWindow([now+1],now),/backwards/)
  assert.throws(()=>reserveInWindow([NaN],now),/invalid/)
})

test('failed transfer counts, ledger survives restarts, corrupt ledger blocks', async () => {
  const {installWriteGate} = await import('../server/src/writeGate.js')
  const context = {pages:()=>[],exposeBinding:async()=>{},on:()=>{},once:()=>{},addInitScript:async()=>{},request:{fetch:async()=>{}}} as unknown as BrowserContext
  const input = {page:()=>({context:()=>context,url:()=>'https://kdp.amazon.com/en_US/title-setup/paperback/TESTTITLE001/content'}),setInputFiles: async () => { throw new Error('uncertain transfer') }} as unknown as Locator
  const file = path.join(dir,'fixture.pdf')
  await fs.writeFile(file,'fixture')
  await assert.rejects(uploadFile(input,file,'interior','TESTTITLE001','paperback',''),{code:'write_blocked'})
  await assert.rejects(fs.access(path.join(dir,'uploads.json')),{code:'ENOENT'},'a refused upload reserves nothing')
  await installWriteGate(context,'draft')
  await assert.rejects(uploadFile(input,file,'interior','TESTTITLE001','paperback',''),/uncertain transfer/)
  assert.equal(JSON.parse(await fs.readFile(path.join(dir,'uploads.json'),'utf8')).length,1)
  for (let i=1;i<20;i++) await reserveUpload()
  await assert.rejects(reserveUpload(),UploadLimitError)
  await fs.writeFile(path.join(dir,'uploads.json'),'broken')
  await assert.rejects(reserveUpload(),SyntaxError)
})

test('real browser refreshes request cookies; auth redirect, parser failure and challenge preserve last state', async () => {
  const http = await import('node:http')
  const {chromium} = await import('playwright')
  const {resolveChromiumExecutablePath} = await import('../server/src/browserLaunch.js')
  const {withRefreshedState} = await import('../server/src/savedBrowser.js')
  const fixture = http.createServer((req,res)=> {
    if (req.url === '/refresh') res.setHeader('Set-Cookie','fixture=fresh; Path=/; HttpOnly')
    res.end('fixture')
  })
  await new Promise<void>(resolve=>fixture.listen(0,'127.0.0.1',resolve))
  const address = fixture.address() as {port:number}
  const origin = `http://127.0.0.1:${address.port}`
  const browser = await chromium.launch({headless:true,executablePath:resolveChromiumExecutablePath()!,args:['--no-sandbox']})
  try {
    const context = await browser.newContext()
    await withRefreshedState(context, async c => { await c.request.get(`${origin}/refresh`); const p=await c.newPage(); await p.goto(origin); await p.evaluate(()=>localStorage.setItem('test','fresh')) })
    const saved = await fs.readFile(sessionFilePath(),'utf8')
    const state = JSON.parse(saved)
    assert.equal(state.cookies.find((c:{name:string})=>c.name==='fixture').value,'fresh')
    assert.equal(state.origins[0].localStorage[0].value,'fresh')
    for (const url of ['/ap/signin','/captcha']) {
      const failed = await browser.newContext()
      await assert.rejects(withRefreshedState(failed,async c=>{ await (await c.newPage()).goto(origin+url) }))
      assert.equal(await fs.readFile(sessionFilePath(),'utf8'),saved)
      await failed.close()
    }
    await assert.rejects(withRefreshedState(context,async()=>{throw new Error('schema changed')}))
    assert.equal(await fs.readFile(sessionFilePath(),'utf8'),saved)
  } finally { await browser.close(); await new Promise<void>(resolve=>fixture.close(()=>resolve())) }
})


test('parser, tunnel and challenge errors cannot request another login', async () => {
  const {sessionStatusForFailure,KdpAuthError,KdpClientError,KdpChallengeError} = await import('../server/src/kdpClient.js')
  assert.deepEqual(sessionStatusForFailure(new KdpAuthError()),{connected:false,code:'auth_required'})
  for (const error of [new KdpClientError('schema changed'),new EgressError('tunnel down'),new KdpChallengeError(),new Error('service failure')]) {
    assert.throws(()=>sessionStatusForFailure(error),e=>e===error)
  }
})


test('CLI preserves tunnel and parser failure codes without reporting disconnected', async () => {
  const http = await import('node:http')
  const {createHmac} = await import('node:crypto')
  let code = 'egress_down'
  const token = 'fixture-token-0123456789-0123456789'
  const fixture = http.createServer((req,res)=>{
    const nonce = new URL(req.url!,'http://x').searchParams.get('nonce')
    if (nonce) return void res.end(JSON.stringify({proof:createHmac('sha256',token).update(`kdp-server:${nonce}`).digest('hex')}))
    res.writeHead(code === 'egress_down' ? 503 : 502,{'Content-Type':'application/json'}); res.end(JSON.stringify({code,error:'fixture failure'}))
  })
  await new Promise<void>(resolve=>fixture.listen(0,'127.0.0.1',resolve))
  const address = fixture.address() as {port:number}
  try {
    for (code of ['egress_down','kdp']) {
      const cli = spawn(process.execPath,['scripts/kdp-cli.mjs','status'],{cwd:process.cwd(),env:{...process.env,KDP_API_TOKEN:token,KDP_API_URL:`http://127.0.0.1:${address.port}`},stdio:['ignore','pipe','pipe']})
      let stderr = ''; let stdout = ''
      cli.stderr.on('data',chunk=>{stderr+=chunk})
      cli.stdout.on('data',chunk=>{stdout+=chunk})
      const exit = await new Promise(resolve=>cli.once('exit',resolve))
      assert.equal(exit,1)
      assert.equal(JSON.parse(stderr).code,code)
      assert.equal(stdout,'')
    }
  } finally { await new Promise<void>(resolve=>fixture.close(()=>resolve())) }
})


test('systemd environment without PATH still resolves flock and SSH', async () => {
  const {resolveSystemCommand} = await import('../server/src/privateState.js')
  const original = process.env.PATH
  try {
    process.env.PATH = '/nonexistent'
    assert.ok(path.isAbsolute(await resolveSystemCommand('flock')))
    assert.ok(path.isAbsolute(await resolveSystemCommand('ssh')))
    await withSessionOperation(async()=>{})
  } finally { if (original === undefined) delete process.env.PATH; else process.env.PATH = original }
})


test('optional reports discovery falls back on 400 without hiding auth or service errors', async () => {
  const {kdpFetchJson} = await import('../server/src/kdpHttp.js')
  const {KdpAuthError,KdpClientError} = await import('../server/src/kdpClient.js')
  const {fetchReportsBooksMetadata} = await import('../server/src/kdpReportsApi.js')
  const pageFor = (status:number) => ({request:{get:async()=>({status:()=>status,ok:()=>status===200,url:()=> 'https://fixture.example/api',json:async()=>({})})}}) as unknown as import('playwright').Page
  assert.deepEqual(await fetchReportsBooksMetadata(pageFor(400)),[])
  await assert.rejects(kdpFetchJson(pageFor(400),'https://fixture.example/mandatory'),KdpClientError)
  for (const status of [404,405]) assert.equal(await kdpFetchJson(pageFor(status),'https://fixture.example/optional',[400,404,405]),null)
  await assert.rejects(fetchReportsBooksMetadata(pageFor(401)),KdpAuthError)
  await assert.rejects(fetchReportsBooksMetadata(pageFor(500)),KdpClientError)
})
