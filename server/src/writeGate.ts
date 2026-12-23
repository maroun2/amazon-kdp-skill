import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BrowserContext, ElementHandle, Locator, Page, Request, Route } from 'playwright'
import { type ApprovalIntent, consumeApproval, peekApproval } from './approvals.js'
import { type Binding, bindingOf, type DialogText, dialogConflict, judge } from './dispatchGuard.js'
import { watchDraftRequests } from './draftRequests.js'

/**
 * The write gate: the one place that decides whether this process may change a
 * KDP or Ads account.
 *
 * Every browser context that carries the saved Amazon session is created by
 * withSavedBrowser(), which installs this gate before any page opens. Access is
 * 'read' unless the caller asks for more, so forgetting to ask fails closed.
 *
 *   read   (dry runs, status, sync) No non-GET request leaves the browser or the
 *          Playwright request API, and save buttons cannot be clicked.
 *   draft  Draft saves and uploads work. Controls that change a live book are
 *          swallowed inside the page, whoever clicks them: this code, a script,
 *          a recovery step or page.evaluate(el.click()).
 *
 * Neither mode can press an irreversible control. That takes pressIrreversible(),
 * which spends an approval for exactly this action, book, format and values
 * immediately before the click, and then lets one click through on one control.
 * From then on every request of that page is compared with the approval before it
 * leaves the browser (dispatchGuard.ts), until this tool starts its next write.
 *
 * After any click that Amazon may have acted on, only a value read back from a
 * freshly loaded page counts as success: see proveOutcome().
 *
 * What it does not stop: code in draft mode that builds the raw HTTP request
 * itself from inside a page (fetch, form.submit()). Nothing in this repo does.
 * draftRequests.ts records such requests and can restrict them to a known list.
 */

export type WriteAccess = 'read' | 'draft'

export class WriteBlockedError extends Error {
  readonly code = 'write_blocked'
  /** `final`: this is the whole story, even when it comes up while a write is being proven. */
  constructor(message: string, readonly final = false) { super(message); this.name = 'WriteBlockedError' }
}

/** The page offers only a control that would change the live book. */
export class DraftSaveUnavailableError extends Error {
  readonly code = 'draft_save_unavailable'
  constructor(readonly offered: string[]) {
    super(
      `No draft save button on this page. It only offers: ${offered.map((l) => `"${l}"`).join(', ')}, ` +
        'which would change the live book. Nothing was clicked and nothing was saved.',
    )
    this.name = 'DraftSaveUnavailableError'
  }
}

/** Something was sent to Amazon and there is no proof of what it did. */
export class OutcomeUnknownError extends Error {
  readonly code = 'outcome_unknown'
  constructor(readonly what: string, why: string) {
    super(`${what}: the outcome is unknown (${why}). It may have gone through: check the account by hand, do not repeat.`)
    this.name = 'OutcomeUnknownError'
  }
}

/**
 * Run the read-back that follows a write. Whatever goes wrong in it, a timeout, a
 * sign-in page or a value that differs, the write itself was already sent. With the
 * `page` of an approved click, a request that was stopped is part of the answer.
 */
export async function proveOutcome<T>(what: string, read: () => Promise<T>, page?: Page): Promise<T> {
  try {
    const result = await read()
    if (page) requireNothingRefused(page)
    return result
  } catch (e) {
    if (e instanceof OutcomeUnknownError || (e instanceof WriteBlockedError && e.final)) throw e
    if (page) requireNothingRefused(page)
    const silent = page ? gates.get(page.context())?.dispatch?.silent ?? [] : []
    const stopped = silent.length > 0 ? `; stopped on the way: ${[...new Set(silent)].join('; ')}` : ''
    throw new OutcomeUnknownError(what, (e instanceof Error ? e.message : String(e)) + stopped)
  }
}

/** Throw when a read-back differs. For use inside proveOutcome(). */
export function expectSame(differences: string[]): void {
  if (differences.length > 0) throw new Error(differences.join('; '))
}

/** Errors that must stop a flow. Retrying or "recovering" from them is never right. */
export function isGateError(e: unknown): boolean {
  const code = e && typeof e === 'object' && 'code' in e ? String(e.code) : ''
  return ['approval_required', 'approvals_invalid', 'write_blocked', 'draft_save_unavailable', 'outcome_unknown'].includes(code)
}

type Blocked = { kind: 'click' | 'request'; what: string }
type Gate = {
  access: WriteAccess
  key: string
  blocked: Blocked[]
  /** Requests sent until then may belong to an approved click. */
  approvedUntil: number
  /** The approved click that is being carried out. */
  dispatch: Dispatch | null
  /** Tabs this code opened. Every other tab was opened by a page. */
  own: WeakSet<Page>
  /** Pages on which a redirect cannot carry a write to another address. */
  hopSafe: WeakSet<Page>
  /** Writes a page has sent and not had an answer to. */
  pending: WeakMap<Page, Set<Request>>
}

type Dispatch = {
  page: Page
  binding: Binding
  /** The page itself was checked to be of the approved title, for pages whose address does not say it. */
  targetSeen: boolean
  mustCarry: readonly string[]
  sent: number
  /** Why a request was refused because it was about something else. Ends the dispatch. */
  refused: string | null
  silent: string[]
  release: () => Promise<void>
}

const gates = new WeakMap<BrowserContext, Gate>()
const GUARD_FN = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '../browser/writeGuard.js'),
  'utf8',
)

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])
const isSafe = (method: string): boolean => SAFE_METHODS.has(method.toUpperCase())

/** Method, origin and path of each non-GET request that a read may still send: a sign-in that renews itself. */
const READ_WRITES = new Set(['POST https://www.amazon.com/ap/signin'])

function isReadOnlyRequest(method: string, rawUrl: string): boolean {
  if (isSafe(method)) return true
  try {
    const url = new URL(rawUrl)
    return READ_WRITES.has(`${method.toUpperCase()} ${url.origin}${url.pathname}`)
  } catch { return false }
}

/** Page statistics. They change nothing and may name any book on the page. */
const STATISTICS = new Set(['https://fls-na.amazon.com', 'https://unagi.amazon.com', 'https://unagi-na.amazon.com'])

const pageOf = (request: Request): Page | null => { try { return request.frame().page() } catch { return null } }
const originOf = (url: string): string => { try { return new URL(url).origin } catch { return 'null' } }
/** Another site's frame runs in a process of its own, which the redirect guard does not see. */
function isForeignFrame(request: Request): boolean {
  try {
    const frame = request.frame()
    return frame.parentFrame() !== null && originOf(frame.url()) !== originOf(frame.page().mainFrame().url())
  } catch { return true }
}

/**
 * Routes see a request once and not the addresses it is redirected to. So answers are
 * looked at before the browser acts on them, and a redirect that would send a write
 * again somewhere else (307, 308) ends there.
 */
async function guardRedirects(page: Page): Promise<void> {
  const gate = gateOf(page)
  if (gate.hopSafe.has(page)) return
  const session = await page.context().newCDPSession(page)
  session.on('Fetch.requestPaused', ({ requestId, request, responseStatusCode: status = 0 }) => {
    const repeats = !isSafe(request.method) && (status === 307 || status === 308 || (status >= 301 && status <= 302 && request.method !== 'POST'))
    if (repeats) {
      const what = `redirect of ${describeRequest(request.method, request.url)}`
      gate.blocked.push({ kind: 'request', what })
      if (gate.dispatch?.page === page) gate.dispatch.refused ??= `a ${what} to another address was not followed`
    }
    // The page can be gone by now, and its requests with it.
    session.send(repeats ? 'Fetch.failRequest' : 'Fetch.continueRequest', repeats ? { requestId, errorReason: 'BlockedByClient' } : { requestId } as never).catch(() => {})
  })
  await session.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Response' }] })
  gate.hopSafe.add(page)
}

/** Host and path only: a query string can carry tokens. */
function describeRequest(method: string, rawUrl: string): string {
  try {
    const url = new URL(rawUrl)
    return `${method} ${url.host}${url.pathname}`
  } catch { return `${method} (unparsable URL)` }
}

export type GateOptions = {
  /** Further non-GET page requests that only read. Asked in read access only. */
  readsOnly?: (method: string, url: string) => boolean
}

/** Install once per context, before its first page opens. */
export async function installWriteGate(
  context: BrowserContext,
  access: WriteAccess = 'read',
  options: GateOptions = {},
): Promise<void> {
  if (gates.has(context)) throw new Error('Write gate is already installed on this browser context.')
  if (context.pages().length > 0) throw new Error('Write gate must be installed before a page opens.')
  const gate: Gate = { access, key: `__g${crypto.randomBytes(16).toString('hex')}`, blocked: [], approvedUntil: 0,
    dispatch: null, own: new WeakSet(), hopSafe: new WeakSet(), pending: new WeakMap() }
  const report = `__r${crypto.randomBytes(16).toString('hex')}`

  await context.exposeBinding(report, (_source, hit: { event: string; label: string; url: string }) => {
    gate.blocked.push({ kind: 'click', what: `"${hit.label}" on ${hit.url}` })
  })
  await context.addInitScript(`(${GUARD_FN})(${JSON.stringify({ key: gate.key, report, access })})`)

  // page.request and context.request are the same object; post()/put() call its fetch().
  // They carry the session cookies, are not covered by context.route(), and follow redirects
  // unseen. Nothing here needs a write through them, so there is no exception, not even sign-in.
  const request = context.request
  const originalFetch = request.fetch.bind(request)
  request.fetch = (async (target: string | Request, options: { method?: string } = {}) => {
    const url = typeof target === 'string' ? target : target.url()
    const method = options.method ?? (typeof target === 'string' ? 'GET' : target.method())
    if (!isSafe(method)) {
      const what = describeRequest(method, url)
      gate.blocked.push({ kind: 'request', what })
      throw new WriteBlockedError(`Refused ${what}: direct API writes bypass the page checks.`)
    }
    return originalFetch(target, options)
  }) as typeof request.fetch

  context.on('request', (r) => {
    const page = isSafe(r.method()) ? null : pageOf(r)
    if (page) gate.pending.set(page, (gate.pending.get(page) ?? new Set()).add(r))
  })
  const answered = (r: Request) => { const page = isSafe(r.method()) ? null : pageOf(r); if (page) gate.pending.get(page)?.delete(r) }
  context.on('requestfinished', answered)
  context.on('requestfailed', answered)
  const newPage = context.newPage?.bind(context)
  context.newPage = async () => {
    const page = await newPage()
    gate.own.add(page)
    if (access === 'read') await guardRedirects(page)
    return page
  }

  if (access === 'read') {
    await context.route('**/*', async (route) => {
      const { method, url } = { method: route.request().method(), url: route.request().url() }
      if (isSafe(method)) return route.fallback()
      const page = pageOf(route.request())
      if ((isReadOnlyRequest(method, url) || options.readsOnly?.(method, url)) && page && gate.hopSafe.has(page) && !isForeignFrame(route.request())) return route.fallback()
      gate.blocked.push({ kind: 'request', what: describeRequest(method, url) })
      return route.abort('blockedbyclient')
    })
    // Never connected to the server, so nothing can be sent over one.
    await context.routeWebSocket(/.*/, () => {})
  } else {
    await watchDraftRequests(context, {
      isRead: isReadOnlyRequest,
      isApproved: () => Date.now() < gate.approvedUntil,
      blocked: (what) => gate.blocked.push({ kind: 'request', what }),
    })
  }
  gates.set(context, gate)
}

function gateOf(page: Page): Gate {
  const gate = gates.get(page.context())
  if (!gate) {
    throw new WriteBlockedError(
      'This browser context has no write gate, so nothing may be written through it. Open it with withSavedBrowser().',
    )
  }
  return gate
}

/** Call before any step that saves, uploads or creates. Ends the approved click before it. */
export function requireDraftAccess(page: Page, what: string): void {
  requireAccess(page, what)
  void gateOf(page).dispatch?.release()
}

function requireAccess(page: Page, what: string): void {
  if (gateOf(page).access === 'read') {
    throw new WriteBlockedError(`Refused to ${what}: this is a dry run or a read. Nothing was changed.`)
  }
}

/** From here on, what this page sends has to agree with the approval. */
async function startDispatch(page: Page, binding: Binding): Promise<Dispatch> {
  const gate = gateOf(page)
  const context = page.context()
  await gate.dispatch?.release()
  await guardRedirects(page)
  const check = async (route: Route): Promise<void> => {
    const request = route.request()
    const from = pageOf(request)
    // A tab of this code only reads. The clicked page and every window it opens are checked.
    if (isSafe(request.method()) || (from && from !== page && gate.own.has(from))) return route.fallback()
    const what = describeRequest(request.method(), request.url())
    if (STATISTICS.has(originOf(request.url()))) return route.abort('blockedbyclient')
    if (!dispatch.refused) {
      const verdict = from !== page || isForeignFrame(request)
        ? { is: 'silent' as const, why: 'it comes from another window or site' }
        : judge(binding, request, { pageUrl: request.frame().url(), targetSeen: dispatch.targetSeen, mustCarry: dispatch.sent > 0 ? [] : dispatch.mustCarry })
      if (verdict.is === 'approved') { dispatch.sent++; return route.fallback() }
      if (verdict.is === 'other') dispatch.refused = `${what} was stopped: ${verdict.why}`
      else dispatch.silent.push(`${what}: ${verdict.why}`)
    }
    gate.blocked.push({ kind: 'request', what })
    return route.abort('blockedbyclient')
  }
  const dispatch: Dispatch = {
    page, binding, targetSeen: false, mustCarry: [], sent: 0, refused: null, silent: [],
    release: async () => {
      if (gate.dispatch === dispatch) gate.dispatch = null
      await context.unroute('**/*', check)
    },
  }
  gate.dispatch = dispatch
  await context.route('**/*', check)
  return dispatch
}

/** Open another address in the tab of an approved click. Until it has opened, what the old page sends is checked. */
export async function leavePage<T>(page: Page, go: () => Promise<T>): Promise<T> {
  const dispatch = gates.get(page.context())?.dispatch
  if (dispatch?.page !== page) return go()
  requireNothingRefused(page)
  try {
    const result = await go()
    requireNothingRefused(page)
    return result
  } finally { await dispatch.release() }
}

/** Throws when this page tried to send something other than what was approved. */
function requireNothingRefused(page: Page): void {
  const dispatch = gates.get(page.context())?.dispatch
  if (!dispatch?.refused || dispatch.page !== page) return
  if (dispatch.sent > 0) throw new OutcomeUnknownError(dispatch.binding.what, `${dispatch.refused}; another request had been sent before`)
  throw new WriteBlockedError(`Not done, ${dispatch.binding.what}: ${dispatch.refused}. It did not reach Amazon.`, true)
}

/**
 * Leave the active field and wait until the page has reacted: no write is under way and
 * its fields stay the same for a second. A value that KDP corrects or saves when its field
 * loses the focus is then what gets read, approved and compared.
 */
export async function settlePage(page: Page): Promise<void> {
  const gate = gateOf(page)
  await page.evaluate(() => {
    let active = document.activeElement
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement
    if (active instanceof HTMLElement && active !== document.body) active.blur()
  })
  let last = ''
  let same = 0
  for (let look = 0; look < 60; look++) {
    await page.waitForTimeout(500)
    const now = await page.evaluate(() => JSON.stringify([location.href, ...[...document.querySelectorAll('input, select, textarea')]
      .map((el) => [(el as HTMLInputElement).value, (el as HTMLInputElement).checked])]))
    same = now === last && !gate.pending.get(page)?.size ? same + 1 : 0
    last = now
    if (same === 2) return
  }
  throw new WriteBlockedError('The page keeps changing or saving, so its values cannot be relied on. Nothing was clicked.')
}

export function blockedWrites(context: BrowserContext): readonly Blocked[] {
  return gates.get(context)?.blocked ?? []
}

/**
 * A swallowed click looks like success to the code that made it, so surface it.
 * Blocked background requests during a read are expected (page telemetry).
 */
export function assertNoBlockedClicks(context: BrowserContext): void {
  const clicks = blockedWrites(context).filter((b) => b.kind === 'click').map((b) => b.what)
  if (clicks.length > 0) {
    throw new WriteBlockedError(
      `Blocked a click that would change the book: ${[...new Set(clicks)].join('; ')}. It did not reach Amazon.`,
    )
  }
}

export type ControlInfo = {
  texts: string[]
  ids: string[]
  irreversible: boolean
  visible: boolean
  enabled: boolean
}

type InPageGuard = {
  dialogOf(el: Element): DialogText
  attach(): void
  describe(el: Element): ControlInfo
  target(el: Element): Element
  sameControl(a: Element, b: Element): boolean
  arm(el: Element): void
  disarm(): void
  click(el: Element): void
  irreversibleLabels(): string[]
}
type GuardedWindow = Record<string, InPageGuard>

const describe = (locator: Locator, key: string): Promise<ControlInfo> =>
  locator.evaluate((el, k) => (window as unknown as GuardedWindow)[k].describe(el), key)

/** Buttons a draft save may use on a page. "Save and Continue" leads on to publishing from pricing. */
function draftLabelsFor(page: Page, labels: readonly string[]): string[] {
  const onPricing = /\/pricing(?:[/?#]|$)/i.test(page.url())
  return labels.filter((l) => !(onPricing && /continue/i.test(l)))
}

/**
 * Click a control that is allowed to run without an approval. The control's real
 * label is read first: KDP reuses ids, so an id does not say what a button does.
 * Returns the label, or null when no wanted control is on the page.
 */
export async function clickDraftControl(
  page: Page,
  wanted: { ids: readonly string[]; labels: readonly string[]; isSave: boolean },
): Promise<string | null> {
  const gate = gateOf(page)
  requireDraftAccess(page, `click ${wanted.labels.map((l) => `"${l}"`).join(' / ')}`)
  const labels = draftLabelsFor(page, wanted.labels).map((l) => l.toLowerCase())
  await page.evaluate((k) => (window as unknown as GuardedWindow)[k].attach(), gate.key)

  // A save must carry one of the wanted labels. Other steps may be found by id
  // alone, since the irreversible check below reads the real label anyway.
  const candidates: Array<{ locator: Locator; byId: boolean }> = []
  for (const id of wanted.ids) candidates.push({ locator: page.locator(`[id="${id}"]`), byId: true })
  for (const label of draftLabelsFor(page, wanted.labels)) {
    const exact = new RegExp(`^\\s*${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i')
    candidates.push({ locator: page.getByRole('button', { name: exact }), byId: false })
    candidates.push({ locator: page.locator('a.a-button-text, span.a-button-text').filter({ hasText: exact }), byId: false })
  }

  for (const candidate of candidates) {
    for (const control of await candidate.locator.all()) {
      const info = await describe(control, gate.key).catch(() => null)
      if (!info || !info.visible || !info.enabled || info.irreversible) continue
      const label = info.texts.find((t) => labels.includes(t.toLowerCase())) ??
        (candidate.byId && !wanted.isSave ? info.texts[0] ?? info.ids[0] : undefined)
      if (!label) continue
      const before = gate.blocked.length
      // Once the click was handed to the page, an error no longer means it did not happen.
      await proveOutcome(`Click on "${label}"`, () =>
        control.evaluate((el, k) => (window as unknown as GuardedWindow)[k].click(el), gate.key))
      await flush(page)
      if (gate.blocked.slice(before).some((b) => b.kind === 'click')) assertNoBlockedClicks(page.context())
      return label
    }
  }

  if (wanted.isSave) {
    const offered = await page.evaluate((k) => (window as unknown as GuardedWindow)[k].irreversibleLabels(), gate.key)
    if (offered.length > 0) throw new DraftSaveUnavailableError(offered)
  }
  return null
}

/** One round trip, so reports of blocked clicks have arrived. Fails when the click navigated: fine. */
async function flush(page: Page): Promise<void> {
  await page.evaluate(() => 0).catch(() => {})
}

/** Proof that an approval was spent for this flow. Only this module can make a valid one. */
export type IrreversibleGrant = { readonly titleId: string; readonly action: string }
type GrantRecord = { page: Page; expires: number; confirm: Button; dispatch: Dispatch }
const grants = new WeakMap<IrreversibleGrant, GrantRecord>()

function makeGrant(page: Page, { titleId, action }: ApprovalIntent, confirm: Button | undefined, dispatch: Dispatch): IrreversibleGrant {
  const grant: IrreversibleGrant = Object.freeze({ titleId, action })
  if (confirm) grants.set(grant, { page, expires: Date.now() + 2 * 60 * 1000, confirm, dispatch })
  return grant
}

function spendGrant(grant: IrreversibleGrant, page: Page): GrantRecord {
  const record = grants.get(grant)
  if (!record || record.page !== page || Date.now() > record.expires) {
    throw new WriteBlockedError('The confirmation step has no valid approval behind it. Nothing was clicked.')
  }
  grants.delete(grant)
  return record
}

type Button = {
  /** Must resolve to exactly one visible control. */
  control: Locator
  /** The control's own label must match, whatever the locator found. */
  label: RegExp
}

export type IrreversibleClick = Button & {
  /** The "Are you sure?" button that this click opens. It must not be there before. */
  confirm?: Button
  /** Last look at the page. Throw to stop; the approval is not spent. */
  precheck?: () => Promise<Checked | void>
  /**
   * Click the middle of the control with the mouse instead of locator.click().
   * For Amazon's shadow-DOM widgets, which fail Playwright's hit test.
   */
  byMouse?: boolean
}

/** What the last look found out about the page, for the check of its requests. */
export type Checked = {
  /** The page is of the approved title, though its address does not say so. */
  targetSeen?: boolean
  /** Approved values that are not in the saved draft: the request has to carry them. */
  mustCarry?: string[]
}

/**
 * Press a control that changes a live book. The approval is spent here, directly
 * before the click, so no route, script or later caller can get past it. The one
 * element that was checked is the one that is clicked, on the page it was checked on.
 * The click is never retried: after it, the outcome has to be read, not repeated.
 */
export async function pressIrreversible(
  page: Page,
  intent: ApprovalIntent,
  click: IrreversibleClick,
): Promise<IrreversibleGrant> {
  const binding = bindingOf(intent)
  requireDraftAccess(page, binding.what)
  await peekApproval(intent)
  const control = await soleControl(page, click)
  const url = page.url()
  const dispatch = await checkedDispatch(page, binding, click.precheck, async () => {
    if (click.confirm && await visibleCount(click.confirm.control) > 0) {
      throw new WriteBlockedError('A confirmation dialog was already open. Nothing was clicked.')
    }
    await (await clickTarget(page, control)).click({ trial: true, timeout: 15_000 })
    await requireSameControl(page, control, click.label, url)
    requireNothingRefused(page)
    await consumeApproval(intent)
  })
  await armedClick(page, control, click.label, url, binding.what)
  return makeGrant(page, intent, click.confirm, dispatch)
}

/** Requests are checked from before the last look at the page. When that look stops the click, the check ends too. */
async function checkedDispatch(page: Page, binding: Binding, precheck: IrreversibleClick['precheck'], ready: () => Promise<void>): Promise<Dispatch> {
  const dispatch = await startDispatch(page, binding)
  try {
    Object.assign(dispatch, await precheck?.() ?? {})
    await ready()
    return dispatch
  } catch (e) { await dispatch.release(); throw e }
}

/** The "Are you sure?" button that pressIrreversible() was told to expect. One per approval. */
export async function confirmIrreversible(page: Page, grant: IrreversibleGrant): Promise<void> {
  requireAccess(page, 'confirm')
  const { confirm: click, dispatch } = spendGrant(grant, page)
  if (gateOf(page).dispatch !== dispatch) throw new WriteBlockedError('Another write was started before this confirmation. Nothing was clicked.')
  for (let waited = 0; await visibleCount(click.control) === 0 && waited < 15_000; waited += 250) await page.waitForTimeout(250)
  const control = await soleControl(page, click)
  const dialog = await control.evaluate((el, k) => (window as unknown as GuardedWindow)[k].dialogOf(el), gateOf(page).key)
  dispatch.refused ??= dialogConflict(dispatch.binding, dialog)
  requireNothingRefused(page)
  await armedClick(page, control, click.label, page.url(), `Confirming ${grant.action} ${grant.titleId}`)
}

export type ApprovedRun = {
  /** Press one approved control, once. */
  click(write: string, click: IrreversibleClick): Promise<void>
  /** Do one approved write that is not a click, such as an upload. */
  act(write: string, fn: () => Promise<void>): Promise<void>
}

/** Uploads inside one run can take half an hour. */
const RUN_LIMIT_MS = 60 * 60 * 1000

/**
 * One approval for a run that presses several buttons, for example four bids of
 * one ad group. The writes are part of the approved values. The approval is spent
 * before the first of them; after that each listed write works once, nothing else.
 * `claim` runs between spending and the first click, for a never-again ledger.
 */
export async function approveRun(
  page: Page,
  intent: ApprovalIntent,
  writes: readonly string[],
  claim: (write: string) => Promise<void> = async () => {},
): Promise<ApprovedRun> {
  requireDraftAccess(page, `${intent.action} ${intent.titleId}`)
  const approved = runIntent(intent, writes)
  await peekApproval(approved)
  const left = new Set(writes)
  let spentAt = 0
  const take = async (write: string): Promise<void> => {
    requireAccess(page, write)
    if (!left.has(write)) throw new WriteBlockedError(`"${write}" is not part of the approval, or was done already. Nothing was clicked.`)
    if (spentAt && Date.now() - spentAt > RUN_LIMIT_MS) throw new WriteBlockedError('The approved run took too long. Nothing more was clicked.')
    if (!spentAt) { await consumeApproval(approved); spentAt = Date.now() }
    left.delete(write)
    await claim(write)
  }
  return {
    click: async (write, click) => {
      const control = await soleControl(page, click)
      const url = page.url()
      await checkedDispatch(page, bindingOf(intent, write), click.precheck, async () => {
        if (!click.byMouse) await (await clickTarget(page, control)).click({ trial: true, timeout: 15_000 })
        await requireSameControl(page, control, click.label, url)
        requireNothingRefused(page)
        await take(write)
      })
      await armedClick(page, control, click.label, url, `${write} (${intent.titleId})`, click.byMouse)
    },
    act: async (write, fn) => { requireDraftAccess(page, write); await take(write); await proveOutcome(`${write} (${intent.titleId})`, fn) },
  }
}

/** What approveRun() looks up, so that a dry run can ask for the same approval. */
export const runIntent = (intent: ApprovalIntent, writes: readonly string[]): ApprovalIntent =>
  ({ ...intent, values: { ...intent.values, writes: [...writes] } })

async function visibleCount(control: Locator): Promise<number> {
  let count = 0
  for (const one of await control.all()) if (await one.isVisible().catch(() => false)) count++
  return count
}

async function soleControl(page: Page, click: Button): Promise<Control> {
  const { key } = gateOf(page)
  await page.evaluate((k) => (window as unknown as GuardedWindow)[k].attach(), key)
  const found: Array<{ locator: Locator; info: ControlInfo }> = []
  for (const locator of await click.control.all()) {
    const info = await describe(locator, key)
    if (!info.visible) continue
    let duplicate = false
    for (const seen of found) {
      const other = await seen.locator.elementHandle()
      duplicate ||= await locator.evaluate(
        (el, [b, k]) => (window as unknown as GuardedWindow)[k as string].sameControl(el, b as Element),
        [other, key] as const,
      )
    }
    if (!duplicate) found.push({ locator, info })
  }
  if (found.length !== 1) {
    throw new WriteBlockedError(
      `Expected exactly one visible button matching ${click.label}, found ${found.length}. Nothing was clicked.`,
    )
  }
  const { locator, info } = found[0]
  if (!info.texts.some((t) => click.label.test(t))) {
    throw new WriteBlockedError(`Button reads "${info.texts[0] ?? ''}", expected ${click.label}. Nothing was clicked.`)
  }
  if (!info.enabled) throw new WriteBlockedError(`Button "${info.texts[0]}" is disabled. Nothing was clicked.`)
  return await locator.elementHandle() as Control
}

/** One element, not a locator: a locator could find another button the next time. */
type Control = ElementHandle<Element>

/** A control may be a button's label, which cannot be clicked itself. */
async function clickTarget(page: Page, control: Control): Promise<Control> {
  const { key } = gateOf(page)
  return await control.evaluateHandle((el, k) => (window as unknown as GuardedWindow)[k].target(el), key) as Control
}

/** Fails when the page moved on or was redrawn since the control was checked. */
async function requireSameControl(page: Page, control: Control, label: RegExp, url: string): Promise<void> {
  const { key } = gateOf(page)
  const info = await control.evaluate((el, k) =>
    el.isConnected ? (window as unknown as GuardedWindow)[k].describe(el) : null, key).catch(() => null)
  if (page.url() !== url || !info || !info.visible || !info.enabled || !info.texts.some((t) => label.test(t))) {
    throw new WriteBlockedError(`The page or its button changed after it was checked (${label}). Nothing was clicked.`)
  }
}

async function armedClick(page: Page, control: Control, label: RegExp, url: string, what: string, byMouse = false): Promise<void> {
  const gate = gateOf(page)
  await requireSameControl(page, control, label, url)
  const target = await clickTarget(page, control)
  const before = gate.blocked.length
  const swallowed = () => gate.blocked.slice(before).some((b) => b.kind === 'click')
  await control.evaluate((el, k) => (window as unknown as GuardedWindow)[k].arm(el), gate.key)
  gate.approvedUntil = Date.now() + APPROVED_REQUESTS_MS
  try {
    if (byMouse) {
      await target.scrollIntoViewIfNeeded()
      const box = await target.boundingBox()
      if (!box) throw new Error('the button disappeared')
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
    } else {
      await target.click({ timeout: 15_000, noWaitAfter: true })
    }
  } catch (e) {
    if (!swallowed()) throw new OutcomeUnknownError(what, `the click failed: ${e instanceof Error ? e.message.split('\n')[0] : e}`)
  } finally {
    // The document is gone if the click navigated; a new one starts disarmed.
    await page.evaluate((k) => (window as unknown as GuardedWindow)[k]?.disarm(), gate.key).catch(() => {})
  }
  if (swallowed()) assertNoBlockedClicks(page.context())
  // Most pages send at once. A later refusal comes up in proveOutcome().
  for (let look = 0; look < 4; look++) {
    requireNothingRefused(page)
    await page.waitForTimeout(250).catch(() => {})
  }
  requireNothingRefused(page)
}

/** How long after an approved click its requests are told apart from draft saves. */
const APPROVED_REQUESTS_MS = 30_000
