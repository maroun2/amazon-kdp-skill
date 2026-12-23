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
const { KdpAuthError, KdpChallengeError, KdpClientError, KdpProbeError, KdpUnverifiedError } = await import('../server/src/kdpClient.js')
const { sessionFilePath, withSessionOperation } = await import('../server/src/session.js')
let browser: Browser
let origin: string
const fixture = http.createServer((req,res) => {
  res.setHeader('Content-Type', 'text/html')
  if (req.url === '/ap/signin/transient') {
    res.setHeader('Set-Cookie','refreshed=yes; Path=/')
    res.end('<input id="ap_email"><script>setTimeout(()=>location.href="/dashboard",2200)</script>')
  } else if (req.url === '/ap/signin') res.end('<input id="ap_password">')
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
    await p.goto(serviceUrl('ads'))
    assert.equal(await authenticatedDashboard(p,'ads'),false)
    await p.setContent('<button data-testid="account-switcher">Select account</button>')
    assert.equal(await authenticatedDashboard(p,'ads'),false)
    await p.goto('https://advertising.amazon.com/')
    await p.setContent('<a href="/signout">Sign out</a>')
    assert.equal(await authenticatedDashboard(p,'ads'),false)
    await p.goto(serviceUrl('ads')+'?entityId=ENTITYFIXTURE123')
    await p.setContent('<button data-testid="account-switcher">Fixture account</button>')
    assert.equal(await authenticatedDashboard(p,'ads'),true)
    assert.equal(await authenticatedDashboard(p,'reports'),false)
    await p.goto('https://advertising.amazon.com/campaign-manager/all-campaigns')
    await p.setContent('<button>Sponsored ads - Author</button><a href="/signout">Sign out</a>')
    assert.equal(await authenticatedDashboard(p,'ads'),false)
    await p.setContent('<button>Sponsored ads - Author</button><div>Impressions</div><div>24,307</div><div>Clicks</div><div>168</div>')
    assert.equal(await authenticatedDashboard(p,'ads'),true)
    await p.setContent('<button>Sponsored ads - Author</button><div>Impressions</div><div>Loading</div><div>Clicks</div><div>Loading</div>')
    assert.equal(await authenticatedDashboard(p,'ads'),false)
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

test('Ads account switcher API proves sign-in; empty or non-JSON answers do not', async () => {
  const c=await browser.newContext()
  const p=await c.newPage()
  let answer: {type:string, body:string} = {type:'application/json', body:JSON.stringify({accounts:[{accounts:[{entityId:'amzn1.ads-account.g.x',nestedAccounts:[{entityId:'ENTITYFIXTURE123'}]}]}]})}
  await p.route('**/*',route=>{
    if (route.request().url().includes('/trim/accountswitcher-init')) return route.fulfill({body:answer.body,contentType:answer.type})
    return route.fulfill({body:'<h1>Campaigns</h1>',contentType:'text/html'})
  })
  try {
    await p.goto('https://advertising.amazon.com/campaign-manager/all-campaigns')
    assert.equal(await authenticatedDashboard(p,'ads'),true)
    answer={type:'application/json', body:JSON.stringify({accounts:[]})}
    assert.equal(await authenticatedDashboard(p,'ads'),false)
    answer={type:'text/html', body:'<html>sign in</html>'}
    assert.equal(await authenticatedDashboard(p,'ads'),false)
    await p.goto('https://advertising.amazon.com/')
    answer={type:'application/json', body:JSON.stringify({accounts:[{entityId:'ENTITYFIXTURE123'}]})}
    assert.equal(await authenticatedDashboard(p,'ads'),false, 'public landing path never counts')
  } finally { await c.close() }
})

test('Ads probe without an answer is limited in time and is never a request to sign in', async () => {
  const c=await browser.newContext()
  const p=await c.newPage()
  let mode='stall'
  await p.route('**/*',route=>{
    if (!route.request().url().includes('/trim/accountswitcher-init')) return route.fulfill({body:'<h1>Campaigns</h1>',contentType:'text/html'})
    if (mode==='stall') return // never answered
    if (mode==='abort') return route.abort('connectionreset')
    if (mode==='503') return route.fulfill({status:503,body:'busy',contentType:'text/html'})
    if (mode==='broken') return route.fulfill({body:'{"accounts":[',contentType:'application/json'})
    return route.fulfill({status:403,body:'{}',contentType:'application/json'})
  })
  try {
    await p.goto('https://advertising.amazon.com/campaign-manager/all-campaigns')
    const started=Date.now()
    await assert.rejects(adsAccountEntities(p,300),KdpProbeError)
    assert.ok(Date.now()-started<2000,'the probe has a time limit')
    for (mode of ['abort','503','broken']) {
      await assert.rejects(authenticatedDashboard(p,'ads',300),(e:unknown)=>e instanceof KdpProbeError && !(e instanceof KdpUnverifiedError) && e.code==='probe_failed',mode)
    }
    // Whole verification: a probe that keeps failing ends as probe_failed, a real "no" as input_needed.
    mode='stall'
    await assert.rejects(verifyServicePage(p,'ads',1500),KdpProbeError)
    mode='denied'
    assert.deepEqual(await adsAccountEntities(p,300),[])
    await assert.rejects(verifyServicePage(p,'ads',1500),KdpUnverifiedError)
    // The page itself may still prove the account while the API is down.
    mode='503'
    await p.goto('https://advertising.amazon.com/campaign-manager/all-campaigns?entityId=ENTITYFIXTURE123')
    await p.setContent('<button data-testid="account-switcher">Fixture account</button>')
    assert.equal(await authenticatedDashboard(p,'ads',300),true)
  } finally { await c.close() }
})

test('a page too stuck to run the probe still ends in time', async () => {
  const stuck={url:()=>'https://advertising.amazon.com/cm/campaigns',evaluate:()=>new Promise(()=>{})} as unknown as Page
  const started=Date.now()
  await assert.rejects(adsAccountEntities(stuck,100),KdpProbeError)
  assert.ok(Date.now()-started<2500)
})

test('unverified service page is a handoff case, not a hard error', () => {
  const e = new KdpUnverifiedError('ads')
  assert.ok(e instanceof KdpClientError)
  assert.equal(e.code,'input_needed')
  assert.match(e.message,/lacks authenticated account evidence/)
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
