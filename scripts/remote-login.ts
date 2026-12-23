import { spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { interactiveLogin } from '../server/src/login.js'
import { authenticatedDashboard, checkServiceSession, serviceFromArgs } from '../server/src/serviceSession.js'
import { pageAuthState } from '../server/src/authState.js'
import { KdpChallengeError, KdpProbeError, KdpUnverifiedError } from '../server/src/kdpClient.js'
import { decideRemoteResult, keepPublishedDesktop } from '../server/src/remoteHandoff.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const controller = process.env.REMOTE_GUI_CONTROLLER ??
  path.join(process.env.HOME ?? '', '.claude/skills/remote-gui/scripts/remote_gui.py')
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
const service = serviceFromArgs(process.argv.slice(2))
const controlDir = process.env.KDP_LOGIN_CONTROL_DIR
const statePath = controlDir && path.join(controlDir, 'state.json')
async function state(value: object) {
  if (!statePath) throw new Error('Missing private worker control directory.')
  await fs.writeFile(statePath + '.tmp', JSON.stringify(value), {mode:0o600})
  await fs.rename(statePath + '.tmp', statePath)
}
async function worker() {
  try {
    await interactiveLogin(service, {
      inputNeeded: async (page) => {
        await state({status:'input_needed'})
        // Monitor late SSO while launcher validates desktop and public route.
        const deadline = Date.now() + 60_000
        while (Date.now() < deadline) {
          if (await fs.access(path.join(controlDir!, 'published')).then(()=>true,()=>false)) { return }
          if (await pageAuthState(page) === 'clear') {
            await state({status:'verifying'})
            const proven = await authenticatedDashboard(page, service).catch(error => {
              if (error instanceof KdpProbeError) return null
              throw error
            })
            if (proven) return
            // No answer from Amazon is not a reason to call the person: stay in verifying.
            if (proven === null) { await pause(1000); continue }
            // Clear of sign-in forms but still unproven (account chooser, marketplace
            // picker, unusual prompt): the person must act, so keep the handoff open.
            await state({status:'input_needed'})
          } else await state({status:'input_needed'})
          await pause(100)
        }
        throw new Error('Desktop handoff was not published.')
      },
      connected: async () => {
        await state({status:'already_connected', service})
        // Published links remain usable through disconnect/expiry even if SSO succeeds later.
        await keepPublishedDesktop({
          isPublished: () => fs.access(path.join(controlDir!, 'published')).then(()=>true,()=>false),
          isCancelled: () => fs.access(path.join(controlDir!, 'no_handoff')).then(()=>true,()=>false),
          health: () => desktop('status'), wait: pause,
        })
      },
    })
  } catch (error) {
    await state({status:'error', error:error instanceof Error ? error.message : String(error)})
    throw error
  } finally { await fs.rm(controlDir!, {recursive:true, force:true}) }
}
function desktop(action: string, args: string[] = []) {
  const run = spawnSync('python3', [controller, action, '--json', ...args], {cwd:root, encoding:'utf8'})
  if (run.status !== 0) throw new Error(run.stderr || 'Remote desktop controller failed.')
  return JSON.parse(run.stdout)
}
async function launcher() {
  // Only established input requirements permit desktop creation; transport/parser errors propagate.
  const preflight = await checkServiceSession(service).catch(error => {
    if (error instanceof KdpChallengeError || error instanceof KdpUnverifiedError) return {connected:false}
    throw error
  })
  if (preflight.connected) { console.log(JSON.stringify({status:'already_connected', service})); return }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kdp-login-'))
  await fs.chmod(dir, 0o700)
  let started = false
  try {
    const run = spawnSync('python3', [controller, 'start', '--json', '--', path.join(root,'node_modules/.bin/tsx'),
      path.join(here,'remote-login.ts'), 'worker', `--service=${service}`], {
      cwd:root, encoding:'utf8', env:{...process.env,KDP_LOGIN_CONTROL_DIR:dir},
    })
    if (run.status !== 0) throw new Error(run.stderr || 'Remote desktop startup failed.')
    started = true
    const session = JSON.parse(run.stdout)
    const deadline = Date.now() + 150_000
    while (Date.now() < deadline) {
      const current = await fs.readFile(path.join(dir,'state.json'),'utf8').then(JSON.parse,()=>null)
      if (current?.status === 'error') throw new Error(current.error)
      if (current?.status === 'already_connected') {
        await fs.writeFile(path.join(dir,'no_handoff'), '', {mode:0o600})
        console.log(JSON.stringify(decideRemoteResult(current, false, false, service)))
        return
      }
      if (current?.status === 'input_needed') {
        const health = desktop('status')
        const url = new URL(session.url)
        url.hash = ''
        const reachable = await fetch(url, {signal:AbortSignal.timeout(10_000),redirect:'error'}).then(r=>r.status === 200,()=>false)
        const latest = JSON.parse(await fs.readFile(path.join(dir,'state.json'),'utf8'))
        if (latest.status === 'verifying') { await pause(200); continue }
        if (latest.status === 'error') throw new Error(latest.error)
        const result = decideRemoteResult(latest, health.healthy === true, reachable, service, session)
        if (latest.status === 'already_connected') {
          await fs.writeFile(path.join(dir,'no_handoff'), '', {mode:0o600})
          console.log(JSON.stringify(result)); return
        }
        console.log(JSON.stringify(result, null, 2))
        await fs.writeFile(path.join(dir,'published'), '', {mode:0o600})
        started = false // Worker and controller own lifetime after publication.
        return
      }
      await pause(200)
    }
    throw new Error('Desktop worker did not become ready. No handoff URL published.')
  } finally {
    if (started) desktop('stop')
    if (started || !await fs.access(path.join(dir,'published')).then(()=>true,()=>false)) await fs.rm(dir,{recursive:true,force:true})
  }
}
if (process.argv[2] === 'worker') worker().catch(error => { console.error(error.message); process.exitCode = 1 })
else launcher().catch(error => { console.error(error.message); process.exitCode = 1 })
