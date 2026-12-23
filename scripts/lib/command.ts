/**
 * Shared runner for spec-driven Amazon commands (ads:*, kindle:*, aplus:*, listing:check).
 *
 * Contract every command gets from here, so no command re-implements it:
 * - one positional argument: an absolute or relative path to a JSON spec; nothing book-specific is hardcoded
 * - read commands refuse --confirm; write commands are dry runs unless --confirm is given,
 *   and --dry-run together with --confirm is refused
 * - a write command names its exact change with ctx.authorize(). A dry run then prints an approval
 *   code; a --confirm run stops there unless that change was approved (server/src/writeGate.ts)
 * - every state-changing click goes through ctx.commit(), which spends the approval before the first
 *   one, refuses a write that is not in the approval, a missing, ambiguous or differently labelled
 *   control, and can claim a once-key before clicking (never twice)
 * - after the first approved write only `proof` from a freshly loaded page counts as success. Any
 *   error or missing proof is outcome_unknown, and the run is not repeated (mustProve)
 * - reads and dry runs cannot write: every non-GET request is aborted except READ_ONLY_POSTS. What
 *   was aborted is in the result as blockedRequests
 * - operation_busy (another thread holds the Amazon session lock) before any write: wait 60 s and retry
 * - auth_required before any commit: release the browser and lock, run `login:remote` once and keep
 *   only its status; already_connected retries the command, input_needed stops its desktop again
 * - final result: one JSON line on stdout, also written to <out>/result.json
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { BrowserContext, Locator, Page, Request } from 'playwright'
import { withSavedBrowser } from '../../server/src/savedBrowser.js'
import { type ApprovalIntent, ApprovalRequiredError, requestApproval } from '../../server/src/approvals.js'
import { type ApprovedRun, approveRun, blockedWrites, type Checked, type GateOptions, OutcomeUnknownError, runIntent } from '../../server/src/writeGate.js'
import { launchKdpBrowser } from '../../server/src/browserLaunch.js'
import type { AmazonService } from '../../server/src/serviceSession.js'
import { KdpAuthError } from '../../server/src/kdpClient.js'
import { pageAuthState } from '../../server/src/authState.js'
import { claimOnce } from './once.js'
import { withDisplay } from './display.js'

export class CmdError extends Error {
  constructor(readonly code: string, message: string, readonly detail?: unknown) { super(message); this.name = 'CmdError' }
}
export const specError = (message: string) => new CmdError('invalid_spec', message)

export type Flags = { confirm: boolean; dryRun: boolean; out?: string; values: Record<string, string | true> }

export function parseFlags(argv: string[]): { specPath?: string; flags: Flags } {
  const flags: Flags = { confirm: false, dryRun: false, values: {} }
  let specPath: string | undefined
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--') continue
    if (a === '--confirm') flags.confirm = true
    else if (a === '--dry-run') flags.dryRun = true
    else if (a === '--out') flags.out = argv[++i]
    else if (a.startsWith('--out=')) flags.out = a.slice(6)
    else if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      if (eq > 0) flags.values[a.slice(2, eq)] = a.slice(eq + 1)
      else flags.values[a.slice(2)] = true
    } else if (!specPath) specPath = a
    else throw specError(`Unexpected argument: ${a}`)
  }
  return { specPath, flags }
}

export type Kind = 'read' | 'write'
export function decideMode(kind: Kind, flags: Flags): { dryRun: boolean } {
  if (kind === 'read') {
    if (flags.confirm) throw specError('Read-only command: --confirm is not accepted.')
    return { dryRun: false }
  }
  if (flags.confirm && flags.dryRun) throw specError('--dry-run and --confirm together are contradictory.')
  return { dryRun: !flags.confirm }
}

/** Pathname fragments that mean a request changed Amazon state. */
export const WRITE_PATH = /(save|draft|submit|launch|publish|create|update|delete|remove|upload|apply|archive|atlas)/i
const AUDITED_HOST = /(^|\.)(kdp\.amazon\.com|advertising\.amazon\.com|kdpreports\.amazon\.com)$/
/** The only non-GET requests that a read or a dry run may send. They read or validate, seen live on
 * the Ads create form: campaign-name uniqueness check and the ad preview render. */
const READ_ONLY_POSTS = [
  'https://advertising.amazon.com/cb/create/duplicate-name',
  'https://advertising.amazon.com/cb/create/sp/creative-preview',
]
export const isReadOnlyPost = (method: string, url: string): boolean =>
  method === 'POST' && READ_ONLY_POSTS.includes(url.split(/[?#]/)[0])
const TELEMETRY = /(unagi|metrics|csm|tricorder|\/log|uedata|clog|fls-|beacon|rum|telemetry|weblab|token-refresh|ajax\/counter)/i
export type SeenRequest = { method: string; host: string; path: string; suspicious: boolean }
export function classifyRequest(method: string, url: string): SeenRequest | null {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return null
  let u: URL
  try { u = new URL(url) } catch { return null }
  if (!AUDITED_HOST.test(u.hostname)) return null
  const telemetry = TELEMETRY.test(u.pathname) || isReadOnlyPost(method, url)
  return { method, host: u.hostname, path: u.pathname.slice(0, 160), suspicious: !telemetry && WRITE_PATH.test(u.pathname) }
}

export function availableMb(): number | null {
  try {
    const m = fs.readFileSync('/proc/meminfo', 'utf8').match(/MemAvailable:\s+(\d+) kB/)
    return m ? Math.round(Number(m[1]) / 1024) : null
  } catch { return null }
}

export type Ctx<S> = {
  command: string
  spec: S
  flags: Flags
  dryRun: boolean
  out: string
  page: Page
  context: BrowserContext
  log: (o: Record<string, unknown>) => void
  dump: (name: string, fullPage?: boolean) => Promise<string>
  /** Name the exact change and its writes. A dry run asks for the approval, a live run needs it. */
  authorize: (intent: ApprovalIntent, writes: string[]) => Promise<void>
  /** Press one approved control: exactly one visible, enabled control whose own label matches `button`. */
  commit: (write: string, target: Locator, button: RegExp, opts?: CommitOptions) => Promise<void>
  /** Approved write that is not a click on a known control (file upload). */
  commitAction: (write: string, act: () => Promise<void>, opts?: { once?: string }) => Promise<void>
  /** Requests aborted so far. When not empty, a page may show less than it has. */
  blocked: () => string[]
  committed: string[]
  requests: SeenRequest[]
}

export type CommitOptions = { once?: string; byMouse?: boolean
  /** Last look directly before the click. Throw to stop. */
  precheck?: () => Promise<Checked | void> }

export type CommandDef<S> = {
  name: string
  kind: Kind
  /** session: saved Amazon login under the shared lock; public: throwaway logged-out context. */
  browser: 'session' | 'public'
  service: AmazonService
  usage: string
  validate: (raw: unknown, flags: Flags) => S
  /** After an approved write the result needs `proof`: what a freshly loaded page showed. */
  run: (ctx: Ctx<S>) => Promise<Record<string, unknown>>
  headful?: boolean
  viewport?: { width: number; height: number }
  deviceScaleFactor?: (spec: S) => number | undefined
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

export async function uniqueVisible(target: Locator): Promise<Locator> {
  const n = await target.count()
  const visible: Locator[] = []
  for (let i = 0; i < n; i++) if (await target.nth(i).isVisible().catch(() => false)) visible.push(target.nth(i))
  if (visible.length !== 1) throw new CmdError('control_not_unique', `Expected exactly one visible control, found ${visible.length} (of ${n}).`)
  if (!(await visible[0].isEnabled().catch(() => false))) throw new CmdError('control_disabled', 'Control is disabled.')
  return visible[0]
}

export async function assertSignedIn(page: Page): Promise<void> {
  const state = await pageAuthState(page).catch(() => 'clear' as const)
  if (state === 'signin') throw new KdpAuthError()
  if (state === 'challenge') throw new CmdError('challenge_required', 'Amazon CAPTCHA or security challenge. Stop; a person must handle it.')
}

function defaultOut(name: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  return path.join(os.tmpdir(), 'amazon-kdp-runs', `${name.replace(/[^a-z0-9-]+/gi, '-')}-${stamp}`)
}

async function waitForMemory(log: Ctx<unknown>['log']): Promise<void> {
  const min = Number(process.env.KDP_MIN_AVAILABLE_MB ?? 400)
  for (let i = 0; i < 10; i++) {
    const mb = availableMb()
    if (mb === null || mb >= min) return
    log({ waiting: 'low_memory', availableMb: mb, minMb: min })
    await sleep(30_000)
  }
  throw new CmdError('low_memory', `Less than ${min} MB RAM available; not starting a browser.`)
}

/**
 * Run `login:remote` for the service and keep only its status. Its headful worker can finish SSO
 * where a headless check cannot. On input_needed the desktop it published is stopped again and
 * nothing of its output (handoff URL) leaves this function: the agent runs login:remote itself.
 */
export async function silentRecover(service: AmazonService): Promise<{ connected: boolean; code?: string }> {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
  const run = spawnSync(path.join(root, 'node_modules/.bin/tsx'), [path.join(root, 'scripts/remote-login.ts'), `--service=${service}`],
    { cwd: root, encoding: 'utf8', timeout: 300_000 })
  const status = recoveryStatus(run.stdout ?? '')
  if (status === 'already_connected') return { connected: true }
  if (!status && /operation_busy|Another KDP operation owns session lock/.test(run.stderr ?? '')) return { connected: false, code: 'operation_busy' }
  if (status === 'input_needed') {
    // remote-gui runs one desktop and refuses to start a second, so this stops the one just opened.
    const controller = process.env.REMOTE_GUI_CONTROLLER ?? path.join(os.homedir(), '.claude/skills/remote-gui/scripts/remote_gui.py')
    spawnSync('python3', [controller, 'stop', '--json'], { encoding: 'utf8', timeout: 60_000 })
    return { connected: false, code: 'input_needed' }
  }
  return { connected: false, code: status ?? `login_remote_exit_${run.status}` }
}

/**
 * Once the first approved write has started, a run ends with proof or as outcome_unknown. This is
 * the one place that decides it, so a command cannot forget to.
 */
export async function mustProve<T extends Record<string, unknown>>(committed: string[], run: () => Promise<T>): Promise<T> {
  try {
    const result = await run()
    if (committed.length && !result.proof) throw new CmdError('no_proof', 'nothing on a fresh page proves it', result)
    return result
  } catch (e) {
    if (!committed.length || e instanceof OutcomeUnknownError) throw e
    const { code, message, detail } = e as { code?: string; message?: string; detail?: unknown }
    throw Object.assign(new OutcomeUnknownError(committed.join(', '), message ?? String(e)), { detail: { reason: code, seen: detail } })
  }
}

/** Status word of a login:remote result; never the rest of it. */
export function recoveryStatus(stdout: string): string | null {
  const m = stdout.match(/"status"\s*:\s*"([a-z_]+)"/)
  return m ? m[1] : null
}

/** `session` is replaced in tests only. */
export async function runCommand<S>(def: CommandDef<S>, argv = process.argv.slice(2), session = withSavedBrowser): Promise<void> {
  let out = ''
  let dryRun = false
  let report: RunReport = {}
  const committed: string[] = []
  const logLine = (o: Record<string, unknown>) => {
    const line = JSON.stringify({ t: new Date().toISOString(), ...o })
    console.error(line)
    if (out) fs.appendFileSync(path.join(out, 'log.jsonl'), line + '\n')
  }
  const emit = (o: Record<string, unknown>) => {
    const value = { command: def.name, ...o }
    if (out) fs.writeFileSync(path.join(out, 'result.json'), JSON.stringify(value, null, 1))
    console.log(JSON.stringify(value))
  }
  try {
    const { specPath, flags } = parseFlags(argv)
    if (!specPath) throw specError(`Usage: ${def.usage}`)
    let raw: unknown
    try { raw = JSON.parse(fs.readFileSync(specPath, 'utf8')) } catch (e) { throw specError(`Spec unreadable: ${e instanceof Error ? e.message : e}`) }
    dryRun = decideMode(def.kind, flags).dryRun
    const spec = def.validate(raw, flags)
    out = path.resolve(flags.out ?? defaultOut(def.name))
    fs.mkdirSync(out, { recursive: true })
    logLine({ start: def.name, kind: def.kind, dryRun, spec: path.resolve(specPath) })
    await waitForMemory(logLine)

    let recovered = false
    let busyWaitedMs = 0
    const maxBusyMs = Number(process.env.KDP_BUSY_WAIT_MS ?? 30 * 60_000)
    let result: Record<string, unknown> | undefined
    let requests: SeenRequest[] = []
    while (!result) {
      requests = []
      report = {}
      try {
        result = await mustProve(committed, () => attempt(session, def, spec, flags, dryRun, out, logLine, committed, requests, report))
      } catch (e) {
        const code = (e as { code?: string }).code
        if (code === 'operation_busy' && busyWaitedMs < maxBusyMs) {
          logLine({ waiting: 'operation_busy', waitedMs: busyWaitedMs })
          await sleep(60_000); busyWaitedMs += 60_000; continue
        }
        if ((code === 'auth_required' || code === 'input_needed') && def.browser === 'session' && !recovered) {
          recovered = true
          logLine({ recovering: def.service })
          const r = await silentRecover(def.service).catch(err => ({ connected: false, code: (err as { code?: string }).code ?? 'error' }))
          logLine({ recovery: r.connected ? 'already_connected' : r.code })
          if (r.connected) continue
          if (r.code === 'operation_busy' && busyWaitedMs < maxBusyMs) {
            recovered = false
            logLine({ waiting: 'operation_busy (recovery)', waitedMs: busyWaitedMs })
            await sleep(60_000); busyWaitedMs += 60_000; continue
          }
          throw new CmdError(r.code === 'input_needed' ? 'input_needed' : 'auth_required', `Amazon ${def.service} session needs a person (login:remote reported ${r.code}). Run: npm run login:remote -- --service=${def.service} and follow its status; this command never prints a handoff URL.`)
        }
        throw e
      }
    }
    const suspicious = requests.filter(r => r.suspicious)
    if ((dryRun || def.kind === 'read') && suspicious.length)
      throw new CmdError('unexpected_write_request', 'The page tried to send a write-like request during a dry run or read. It was blocked; inspect before trusting this command.', { suspicious, result })
    emit({ ok: true, dryRun, outDir: out, committed, writeRequests: suspicious.length ? suspicious : undefined, ...report, ...result })
  } catch (e) {
    const err = e as { code?: string; message?: string; detail?: unknown }
    const code = err.code ?? (e instanceof Error && e.name === 'KdpClientError' ? 'kdp' : 'error')
    const approval = e instanceof ApprovalRequiredError ? { code: e.approvalCode, summary: e.summary, remedy: e.remedy } : undefined
    emit({ ok: false, dryRun, code, error: err.message ?? String(e), detail: err.detail, approval, committed, outDir: out || undefined, blockedRequests: report.blockedRequests })
    process.exitCode = code === 'invalid_spec' ? 2 : 1
  }
}

type RunReport = { approval?: { code: string; approved: boolean; summary: string }; blockedRequests?: string[] }

/** The only path to a state-changing click. The approval and the click itself live in writeGate.ts. */
export function makeCommitter(command: string, page: Page, dryRun: boolean, committed: string[],
  log: (o: Record<string, unknown>) => void, report: RunReport = {}) {
  let approved: ApprovedRun | undefined
  let once: string | undefined
  const authorize = async (intent: ApprovalIntent, writes: string[]) => {
    if (dryRun) { report.approval = await requestApproval(runIntent(intent, writes)); return }
    approved = await approveRun(page, intent, writes, async write => {
      if (once) await claimOnce(once, command)
      committed.push(write)
      log({ commit: write, once })
    })
  }
  const ready = (write: string, key?: string): ApprovedRun => {
    if (dryRun) throw new CmdError('internal', `BUG: commit "${write}" attempted in a dry run.`)
    if (!approved) throw new CmdError('internal', `BUG: commit "${write}" attempted without authorize().`)
    once = key
    return approved
  }
  const commitAction = async (write: string, act: () => Promise<void>, opts: { once?: string } = {}) =>
    ready(write, opts.once).act(write, act)
  const commit = async (write: string, target: Locator, button: RegExp, opts: CommitOptions = {}) => {
    const run = ready(write, opts.once)
    const control = await uniqueVisible(target).catch(e => { throw new CmdError(e.code ?? 'control_not_unique', `${write}: ${e.message}`) })
    await run.click(write, { control, label: button, byMouse: opts.byMouse, precheck: opts.precheck })
  }
  return { authorize, commit, commitAction }
}

export const COMMAND_GATE: GateOptions = { readsOnly: isReadOnlyPost }

type RunState = {
  flags: Flags; dryRun: boolean; out: string; log: Ctx<unknown>['log']
  committed: string[]; requests: SeenRequest[]; report: RunReport
}

/** Run a command in an open browser context. Exported so tests can run it on local pages. */
export async function runInContext<S>(def: CommandDef<S>, spec: S, context: BrowserContext, state: RunState): Promise<Record<string, unknown>> {
  const { flags, dryRun, out, log, committed, requests, report } = state
  context.on('request', (r: Request) => { const c = classifyRequest(r.method(), r.url()); if (c) requests.push(c) })
  await context.addInitScript('window.__name = (f) => f')
  const page = await context.newPage()
  page.on('dialog', d => { log({ dialog: d.message().slice(0, 300) }); d.dismiss().catch(() => {}) })
  const blocked = () => [...new Set(blockedWrites(context).filter(b => b.kind === 'request').map(b => b.what))]
  const ctx: Ctx<S> = {
    command: def.name, spec, flags, dryRun, out, page, context, log, committed, requests, blocked,
    dump: async (name, fullPage = true) => {
      const file = path.join(out, name)
      fs.writeFileSync(file + '.txt', page.url() + '\n\n' + (await page.evaluate('document.body.innerText').catch(() => '')))
      await page.screenshot({ path: file + '.png', fullPage }).catch(() => {})
      return file + '.png'
    },
    ...makeCommitter(def.name, page, dryRun, committed, log, report),
  }
  try { return await mustProve(committed, () => def.run(ctx)) }
  catch (e) { await ctx.dump('error-page').catch(() => {}); throw e }
  finally { if (blocked().length) report.blockedRequests = blocked() }
}

async function attempt<S>(session: typeof withSavedBrowser, def: CommandDef<S>, spec: S, flags: Flags, dryRun: boolean, out: string,
  log: Ctx<S>['log'], committed: string[], requests: SeenRequest[], report: RunReport): Promise<Record<string, unknown>> {
  const viewport = def.viewport ?? { width: 1600, height: 1100 }
  const scale = def.deviceScaleFactor?.(spec)
  const body = (context: BrowserContext) => runInContext(def, spec, context, { flags, dryRun, out, log, committed, requests, report })
  if (def.browser === 'public') {
    const browser = await launchKdpBrowser({ headless: true })
    try {
      const context = await browser.newContext({ viewport, locale: 'en-US', deviceScaleFactor: scale })
      try { return await body(context) } finally { await context.close() }
    } finally { await browser.close() }
  }
  const headless = !def.headful
  const run = () => session(body, { headless, args: headless ? [] : ['--start-maximized'] }, { viewport, deviceScaleFactor: scale },
    def.kind === 'read' || dryRun ? 'read' : 'draft', COMMAND_GATE)
  return def.headful ? withDisplay(run) : run()
}

// ---------- spec helpers ----------
export function obj(raw: unknown, what = 'spec'): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw specError(`${what} must be a JSON object.`)
  return raw as Record<string, unknown>
}
export function str(o: Record<string, unknown>, key: string, re?: RegExp, optional = false): string {
  const v = o[key]
  if (v === undefined && optional) return ''
  if (typeof v !== 'string' || !v.trim()) throw specError(`"${key}" must be a non-empty string.`)
  if (re && !re.test(v)) throw specError(`"${key}" has an invalid value: ${JSON.stringify(v)}`)
  return v
}
export const ASIN_RE = /^(B0[A-Z0-9]{8}|\d{9}[\dX])$/
export const MONEY_RE = /^\d{1,4}(\.\d{1,2})?$/
export function money(o: Record<string, unknown>, key: string, optional = false): string {
  const v = o[key]
  if (v === undefined && optional) return ''
  const s = typeof v === 'number' ? v.toFixed(2) : v
  if (typeof s !== 'string' || !MONEY_RE.test(s)) throw specError(`"${key}" must be a price like "1.50".`)
  return Number(s).toFixed(2)
}
export function absFile(o: Record<string, unknown>, key: string, exts: RegExp, optional = false): string {
  const v = o[key]
  if (v === undefined && optional) return ''
  if (typeof v !== 'string' || !path.isAbsolute(v)) throw specError(`"${key}" must be an absolute file path.`)
  if (!exts.test(v)) throw specError(`"${key}" has an unsupported file type: ${path.basename(v)}`)
  if (!fs.existsSync(v) || !fs.statSync(v).isFile()) throw specError(`"${key}" does not exist: ${v}`)
  return v
}

/** True when this file was started from the command line, not imported by a test. */
export const startedAs = (moduleUrl: string): boolean =>
  !!process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(moduleUrl)
