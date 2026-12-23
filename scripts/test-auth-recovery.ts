import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { chromium } from 'playwright'
import type { Browser, Page } from 'playwright'

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kdp-auth-'))
process.env.KDP_SESSION_DIR = dir
process.env.KDP_REQUEST_DELAY_MS = '0'
const { resolveChromiumExecutablePath } = await import('../server/src/browserLaunch.js')
const { withRefreshedState } = await import('../server/src/savedBrowser.js')
const { kdpGoto } = await import('../server/src/kdpHttp.js')
const { settleAuth, pageAuthState } = await import('../server/src/authState.js')
const { adsAccountEntities, authenticatedDashboard, verifyServicePage, parseService, serviceFromArgs, serviceUrl } = await import('../server/src/serviceSession.js')
const { decideRemoteResult, keepPublishedDesktop } = await import('../server/src/remoteHandoff.js')
const { KdpAuthError, KdpChallengeError, KdpClientError, KdpProbeError } = await import('../server/src/kdpClient.js')
const { sessionFilePath, withSessionOperation } = await import('../server/src/session.js')
let browser: Browser
let origin: string
let adsRedirect=''
const fixture = http.createServer((req,res) => {
  res.setHeader('Content-Type', 'text/html')
  if (req.url === '/ap/signin/transient') {
    res.setHeader('Set-Cookie','refreshed=yes; Path=/')
    res.end('<input id="ap_email"><script>setTimeout(()=>location.href="/dashboard",2200)</script>')
  } else if (req.url?.startsWith('/trim/')) { res.statusCode=302; res.setHeader('Location',adsRedirect); res.end() }
  else if (req.url === '/ap/signin') res.end('<input id="ap_password">')
  else if (req.url === '/ap/mfa') res.end('<input id="auth-mfa-otpcode">')
  else if (req.url === '/captcha') res.end('<input id="captchacharacters">')
  else if (req.url === '/blocked') { res.statusCode=503; res.end('<input id="captchacharacters">') }
  else if (req.url === '/failure') { res.statusCode=503; res.end('unavailable') }
  else res.end('<h1>Dashboard fixture</h1>')
})
test.before(async () => {
  await new Promise<void>(resolve=>fixture.listen(0,'127.0.0.1',resolve))
  origin = `http://127.0.0.1:${(fixture.address() as {port:number}).port}`
  browser = await chromium.launch({headless:true,executablePath:resolveChromiumExecutablePath()!,args:['--no-sandbox']})
})
test.after(async () => { await browser?.close(); await new Promise<void>(resolve=>fixture.close(()=>resolve())); await fs.rm(dir,{recursive:true,force:true}) })

test('kdpGoto waits for client SSO and saved browser ignores intermediate signin responses', async () => {
  const context = await browser.newContext()
  try {
    await withSessionOperation(()=>withRefreshedState(context,async c=> {
      const p = await c.newPage()
      await kdpGoto(p,origin+'/ap/signin/transient',{waitUntil:'domcontentloaded'})
      assert.equal(p.url(),origin+'/dashboard')
    }))
    const state=JSON.parse(await fs.readFile(sessionFilePath(),'utf8'))
    assert.equal(state.cookies.find((c:{name:string})=>c.name==='refreshed').value,'yes')
  } finally { await context.close() }
})

test('persistent signin, MFA, CAPTCHA and callback/parser/network failures preserve prior state', async () => {
  const before = await fs.readFile(sessionFilePath(),'utf8')
  for (const [route,expected] of [['/ap/signin',KdpAuthError],['/ap/mfa',KdpChallengeError],['/captcha',KdpChallengeError]] as const) {
    const c=await browser.newContext()
    try {
      await assert.rejects(withRefreshedState(c,async()=>{const p=await c.newPage();await p.goto(origin+route);await settleAuth(p,100)}),expected)
    } finally {await c.close()}
    assert.equal(await fs.readFile(sessionFilePath(),'utf8'),before)
  }
  for (const failure of ['schema changed','net::ERR_CONNECTION_RESET']) {
    const c=await browser.newContext()
    await assert.rejects(withRefreshedState(c,async()=>{throw new KdpClientError(failure)}),{message:failure})
    assert.equal(await fs.readFile(sessionFilePath(),'utf8'),before)
    await c.close()
  }
  const c=await browser.newContext()
  try { await assert.rejects(withRefreshedState(c,async()=>kdpGoto(await c.newPage(),origin+'/failure')),KdpClientError) }
  finally { await c.close() }
  assert.equal(await fs.readFile(sessionFilePath(),'utf8'),before)
})

test('HTTP error CAPTCHA stays a challenge and preserves saved session', async () => {
  const before = await fs.readFile(sessionFilePath(), 'utf8')
  const c = await browser.newContext()
  try {
    await assert.rejects(withRefreshedState(c, async () => {
      await kdpGoto(await c.newPage(), origin + '/blocked', {waitUntil:'domcontentloaded'})
    }), KdpChallengeError)
    assert.equal(await fs.readFile(sessionFilePath(), 'utf8'), before)
  } finally { await c.close() }
})

test('hidden login and challenge controls do not request user input', async () => {
  const c = await browser.newContext()
  try {
    const p = await c.newPage()
    await p.goto(origin + '/dashboard')
    await p.setContent('<h1>Dashboard</h1><div hidden><input id="ap_email"><input id="ap_password"><input id="auth-mfa-otpcode"><input id="captchacharacters"></div>')
    assert.equal(await pageAuthState(p), 'clear')
    await p.setContent('<input id="ap_email" hidden><input id="ap_password">')
    assert.equal(await pageAuthState(p), 'signin')
  } finally { await c.close() }
})

test('Ads public shell is insufficient; authenticated controls and Reports verification stay isolated', async () => {
  const c=await browser.newContext()
  const p=await c.newPage()
  const requests:string[]=[]
  await p.route('**/*',route=>{ requests.push(route.request().url()); return route.fulfill({body:'<h1>Amazon Ads</h1>',contentType:'text/html'}) })
  try {
    // This fixture answers the account API with a web page, so only the page itself can prove anything.
    const unproven=()=>assert.rejects(authenticatedDashboard(p,'ads',300),KdpProbeError)
    await p.goto(serviceUrl('ads'))
    await unproven()
    await p.setContent('<button data-testid="account-switcher">Select account</button>')
    await unproven()
    await p.goto('https://advertising.amazon.com/')
    await p.setContent('<a href="/signout">Sign out</a>')
    assert.equal(await authenticatedDashboard(p,'ads'),false)
    await p.goto(serviceUrl('ads')+'?entityId=ENTITYFIXTURE123')
    await p.setContent('<button data-testid="account-switcher">Fixture account</button>')
    assert.equal(await authenticatedDashboard(p,'ads'),true)
    assert.equal(await authenticatedDashboard(p,'reports'),false)
    await p.goto('https://advertising.amazon.com/campaign-manager/all-campaigns')
    await p.setContent('<button>Sponsored ads - Author</button><a href="/signout">Sign out</a>')
    await unproven()
    await p.setContent('<button>Sponsored ads - Author</button><div>Impressions</div><div>24,307</div><div>Clicks</div><div>168</div>')
    assert.equal(await authenticatedDashboard(p,'ads'),true)
    await p.setContent('<button>Sponsored ads - Author</button><div>Impressions</div><div>Loading</div><div>Clicks</div><div>Loading</div>')
    await unproven()
    assert.ok(requests.every(url=>!url.includes('kdpreports')))
    await p.goto('https://kdpreports.amazon.com/reports/royalties')
    await p.setContent('<button data-testid="account-switcher">Wrong service</button>')
    assert.equal(await authenticatedDashboard(p,'ads'),false)
    assert.throws(()=>parseService('unknown'))
    assert.equal(serviceFromArgs(['--service','ads']),'ads')
    assert.equal(serviceFromArgs(['--service=ads']),'ads')
    assert.throws(()=>serviceFromArgs(['--service']))
    assert.throws(()=>serviceFromArgs(['--service=']))
  } finally {await c.close()}
})

test('automatic success before/after desktop creation strips all URL fields; unhealthy routes never emit URLs', () => {
  const desktop={url:'https://desktop.example/vnc#password=synthetic',expires_at:'later'}
  for (const healthy of [false,true]) assert.deepEqual(decideRemoteResult({status:'already_connected'},healthy,true,'ads',desktop),{status:'already_connected',service:'ads'})
  for (const [healthy,reachable] of [[false,true],[true,false]]) assert.throws(()=>decideRemoteResult({status:'input_needed'},healthy,reachable,'ads',desktop))
  assert.equal(decideRemoteResult({status:'input_needed'},true,true,'ads',desktop).url,desktop.url)
})

test('delayed automatic success after readiness/publication keeps desktop until disconnect without holding session lock', async () => {
  let now=0; let waits=0; let published=false
  // Mimic successful persistence: lock must be released before desktop lifetime wait.
  await withSessionOperation(async()=>{})
  await keepPublishedDesktop({
    now:()=>now,
    isPublished:async()=>published,
    health:()=>({active:true,healthy:true,phase:waits>=4?'handed_off':'waiting'}),
    wait:async ms=>{
      now+=ms; waits++
      if(waits===1) published=true // SSO success raced launcher publication.
      await withSessionOperation(async()=>{})
    },
  })
  assert.equal(waits,4)
  let delay=0
  await keepPublishedDesktop({isPublished:async()=>false,health:()=>({active:false}),wait:async()=>{delay++}})
  assert.equal(delay,0)
})

test('Ads account switcher API: only proof of sign-out asks for a sign-in, every other answer is a failed check', async () => {
  const c=await browser.newContext()
  const p=await c.newPage()
  type Answer = {status?:number; contentType?:string; body?:string; headers?:Record<string,string>}
  const accounts=(list:unknown)=>({body:JSON.stringify(list),contentType:'application/json'})
  const real=accounts({accounts:[{accounts:[{entityId:'amzn1.ads-account.g.x',nestedAccounts:[{entityId:'ENTITYFIXTURE123'}]}]}]})
  let answer:Answer|'stall'|'abort'=real
  await p.route('**/*',route=>{
    if (!route.request().url().includes('/trim/accountswitcher-init')) return route.fulfill({body:'<h1>Campaigns</h1>',contentType:'text/html'})
    if (answer==='stall') return // never answered
    return answer==='abort' ? route.abort('connectionreset') : route.fulfill(answer)
  })
  const probeFailed=(e:unknown)=>e instanceof KdpProbeError && e.code==='probe_failed'
  try {
    await p.goto('https://advertising.amazon.com/campaign-manager/all-campaigns')
    assert.equal(await authenticatedDashboard(p,'ads'),true)
    const unclear:Record<string,Answer|'stall'|'abort'>={
      stall:'stall', abort:'abort', busy:{status:503,body:'busy'}, limited:{status:429,body:''}, refused:{status:403,body:'{}',contentType:'application/json'},
      missing:{status:404,body:'{}',contentType:'application/json'}, broken:{body:'{"accounts":[',contentType:'application/json'},
      html:{body:'<html>sign in</html>',contentType:'text/html'}, empty:{body:'',contentType:'application/json'},
      otherSchema:accounts({message:'ok'}), list:accounts([]), noAccounts:accounts({accounts:[]}),
    }
    for (const [name,value] of Object.entries(unclear)) {
      answer=value
      await assert.rejects(authenticatedDashboard(p,'ads',300),probeFailed,name)
    }
    answer={status:401,body:'{}',contentType:'application/json'}
    await assert.rejects(authenticatedDashboard(p,'ads',300),KdpAuthError)
    // Whole verification: unclear stays a failed check, also when it repeats.
    answer=unclear.refused
    await assert.rejects(verifyServicePage(p,'ads',1500),probeFailed)
    answer={status:401,body:''}
    await assert.rejects(verifyServicePage(p,'ads',1500),KdpAuthError)
    // The page itself may still prove the account while the API is down.
    answer=unclear.busy
    await p.goto('https://advertising.amazon.com/campaign-manager/all-campaigns?entityId=ENTITYFIXTURE123')
    await p.setContent('<button data-testid="account-switcher">Fixture account</button>')
    assert.equal(await authenticatedDashboard(p,'ads',300),true)
    answer=real
    await p.goto('https://advertising.amazon.com/')
    assert.equal(await authenticatedDashboard(p,'ads'),false,'public landing path never counts')
  } finally { await c.close() }
})

test('Ads account API redirect: to the sign-in page is proof of sign-out, to anywhere else is not', async () => {
  // Playwright cannot fake a redirect inside a page, so the Ads host name leads to the local server.
  const local=await chromium.launch({headless:true,executablePath:resolveChromiumExecutablePath()!,
    args:['--no-sandbox',`--host-resolver-rules=MAP * 127.0.0.1:${new URL(origin).port}`]})
  try {
    const p=await local.newPage()
    await p.goto('http://advertising.amazon.com/cm/campaigns')
    adsRedirect='http://www.amazon.com/ap/signin?openid=1'
    await assert.rejects(authenticatedDashboard(p,'ads',2000),KdpAuthError)
    adsRedirect='http://advertising.amazon.com/maintenance?next=/ap/signin'
    await assert.rejects(authenticatedDashboard(p,'ads',2000),KdpProbeError)
  } finally { await local.close() }
})

test('the whole check has a time limit, whatever part of it hangs', async () => {
  const c=await browser.newContext()
  const p=await c.newPage()
  try {
    await p.route('**/*',()=>{}) // the page itself never loads
    let started=Date.now()
    await assert.rejects(verifyServicePage(p,'ads',1000,1000),(e:unknown)=>e instanceof KdpProbeError)
    assert.ok(Date.now()-started<4000,`took ${Date.now()-started} ms`)
    await p.unrouteAll()
    // The API answers, then the page hangs while it is being read.
    const hang=()=>new Promise(()=>{})
    const stuck={url:()=>'https://advertising.amazon.com/cm/campaigns',on:()=>{},off:()=>{},evaluate:async()=>({status:503,body:''}),
      locator:()=>({count:hang}),getByText:hang} as unknown as Page
    started=Date.now()
    await assert.rejects(authenticatedDashboard(stuck,'ads',200),KdpProbeError)
    assert.ok(Date.now()-started<4000)
  } finally { await c.close() }
})

test('a page too stuck to run the probe still ends in time', async () => {
  const stuck={url:()=>'https://advertising.amazon.com/cm/campaigns',evaluate:()=>new Promise(()=>{}),on:()=>{},off:()=>{}} as unknown as Page
  const started=Date.now()
  await assert.rejects(adsAccountEntities(stuck,100),KdpProbeError)
  assert.ok(Date.now()-started<2500)
})

test('real launcher suppresses stale URL when worker recovers during public route health check', async () => {
  const {spawn} = await import('node:child_process')
  const controller = path.join(dir,'controller.py')
  const marker = path.join(dir,'worker-control-path')
  const stopped = path.join(dir,'stopped')
  const publicRoute = http.createServer(async (_req,res)=> {
    const control = await fs.readFile(marker,'utf8')
    await fs.writeFile(path.join(control,'state.json'),JSON.stringify({status:'already_connected'}))
    res.end('desktop fixture')
  })
  await new Promise<void>(resolve=>publicRoute.listen(0,'127.0.0.1',resolve))
  const url = `http://127.0.0.1:${(publicRoute.address() as {port:number}).port}/vnc.html#password=fixture`
  await fs.writeFile(controller, `import os,sys,json,pathlib
if sys.argv[1]=='start':
 d=os.environ['KDP_LOGIN_CONTROL_DIR']
 pathlib.Path(${JSON.stringify(marker)}).write_text(d)
 pathlib.Path(d,'state.json').write_text(json.dumps({'status':'input_needed'}))
 print(json.dumps({'url':${JSON.stringify(url)}}))
elif sys.argv[1]=='status': print(json.dumps({'active':True,'healthy':True,'phase':'waiting'}))
else:
 pathlib.Path(${JSON.stringify(stopped)}).write_text('stopped')
 print('{}')
`)
  try {
    const child=spawn(process.execPath,['node_modules/tsx/dist/cli.mjs','scripts/remote-login.ts','--service=ads'],{
      env:{...process.env,KDP_SESSION_DIR:path.join(dir,'missing-session'),REMOTE_GUI_CONTROLLER:controller},stdio:['ignore','pipe','pipe'],
    })
    let stdout='';let stderr=''
    child.stdout.on('data',chunk=>{stdout+=chunk})
    child.stderr.on('data',chunk=>{stderr+=chunk})
    const exit=await new Promise(resolve=>child.once('exit',resolve))
    assert.equal(exit,0,stderr)
    assert.deepEqual(JSON.parse(stdout),{status:'already_connected',service:'ads'})
    assert.equal(await fs.readFile(stopped,'utf8'),'stopped')
  } finally { await new Promise<void>(resolve=>publicRoute.close(()=>resolve())) }
})
