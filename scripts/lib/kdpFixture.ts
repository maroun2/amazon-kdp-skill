/**
 * Local stand-in for the KDP pages used by the write-gate tests. Every request is
 * answered here and recorded; nothing reaches the network. Pages run on the real
 * kdp.amazon.com URLs so that URL checks behave as in production.
 */
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { type Browser, type BrowserContext, chromium, type Page } from 'playwright'

/** Import this module before anything from server/src: it sets the environment. */
export const sessionDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kdp-gate-'))
process.env.KDP_SESSION_DIR = sessionDir
process.env.KDP_REQUEST_DELAY_MS = '0'
process.env.KDP_AUTH_SETTLE_MS = '0'
for (const name of ['KDP_API_TOKEN', 'KDP_APPROVALS_FILE', 'KDP_BIND_HOST', 'KDP_RECOVERY_LEARNINGS_FILE']) delete process.env[name]

const { resolveChromiumExecutablePath } = await import('../../server/src/browserLaunch.js')
const { installWriteGate } = await import('../../server/src/writeGate.js')

export const TITLE = 'TESTTITLE001'
export const OTHER = 'OTHERTITLE02'
export const KDP = 'https://kdp.amazon.com'

/** Amazon's button markup: a real input inside spans, labelled by a separate element. */
export const button = (id: string, label: string, post = ''): string =>
  `<span class="a-button" id="${id}"><span class="a-button-inner">
    <input type="submit" class="a-button-input" aria-labelledby="${id}-announce"
      onclick="event.preventDefault();${post ? `send('${post}')` : ''}">
    <span class="a-button-text" id="${id}-announce">${label}</span></span></span>`

export const shell = (body: string): string => `<!doctype html><title>KDP fixture</title>
<style>.a-button{display:inline-block;position:relative;padding:6px}.a-button-input{position:absolute;inset:0;opacity:.01;width:100%;height:100%}</style>
<script>
  async function send(action) {
    const values = Object.fromEntries([...document.querySelectorAll('input[name]')].filter((e) => !['radio', 'checkbox'].includes(e.type) || e.checked).map((e) => [e.name, e.value]))
    await fetch('/fixture/' + action, { method: 'POST', body: JSON.stringify(values) })
    if (action === 'publish') document.body.insertAdjacentHTML('beforeend', '<p>Your book has been submitted.</p>')
  }
  function uploaded(input, kind) {
    // The open page shows by itself when a file is processed.
    document.querySelector('[name$="[publisher_interior][status]"]').value = 'SUCCESS'
    document.querySelector('[name="data[print_book][publisher_' + kind + '][source_file_name]"]').value = input.files[0].name
    send('upload-' + kind)
  }
  /** Like openDialog, but nothing in the dialog says which title its button acts on. */
  function openPlainDialog(action, id, label) {
    openDialog('', id, label)
    document.getElementById(id).onclick = () => send(action)
  }
  function openDialog(action, id, label) {
    document.body.insertAdjacentHTML('beforeend',
      '<div role="dialog"><p>Are you sure?</p><button id="' + id + '" onclick="send(\\'' + action + '\\')">' + label + '</button></div>')
  }
</script>${body}`

export const pricingPage = (buttons: string, price = '9.99'): string => shell(`
  <input id="price-input-usd" name="price-input-usd" value="${price}">
  <label><input type="radio" id="worldwide-rights" name="territory-selection-type" value="worldwide" checked>All</label>
  <form onsubmit="event.preventDefault();send('publish')">${buttons}</form>`)

export const DRAFT = button('save', 'Save as Draft', 'save-pricing')
export const PUBLISH = button('save-and-publish', 'Save and Publish', 'publish')

export const detailsPage = (titleId = TITLE, { keyword = 'old keyword', node = '', extra = '' } = {}): string => shell(`
  <input id="data-print-book-keywords-0" name="data[print_book][keywords][0]" value="${keyword}">
  <input name="data[print_book][title_id]" value="${titleId}">
  <input id="data-print-book-title" name="data[print_book][title]" value="Fixture Book">
  <input type="hidden" name="data[print_book][selected_browse_nodes][0][id]" value="${node}">${extra}
  <button id="categories-modal-button" onclick="document.getElementById('picker').hidden=false">Choose categories</button>
  <div role="dialog" id="picker" hidden><select><option value="">-</option><option value='{"nodeId":"3398"}'>Humor</option></select>
    <button onclick="document.querySelector('[name*=browse_nodes]').value='3398';document.getElementById('picker').hidden=true;send('save-categories')">Save categories</button></div>
  ${button('save', 'Save as Draft', 'save-details')}${button('save-and-continue', 'Save and Continue', 'save-details')}`)

export const contentPage = (interior = 'book.pdf', cover = 'cover.pdf', extra = '', status = 'SUCCESS'): string => shell(`${extra}
  <input name="data[print_book][publisher_interior][status]" value="${status}">
  <input name="data[print_book][publisher_interior][source_file_name]" value="${interior}">
  <input name="data[print_book][publisher_cover][status]" value="SUCCESS">
  <input name="data[print_book][publisher_cover][source_file_name]" value="${cover}">
  <input type="file" id="data-print-book-publisher-interior-file-upload-AjaxInput" accept=".pdf" onchange="uploaded(this,'interior')">
  <input type="file" id="data-print-book-publisher-cover-file-upload-AjaxInput" accept=".pdf" onchange="uploaded(this,'cover')">
  <button id="print-preview-announce" onclick="location.href='/fixture/print-previewer'">Launch Previewer</button>
  ${button('save', 'Save as Draft', 'save-content')}`)

/** `dialog` opens the "Are you sure?" question; `target` is the title its button acts on. */
type Wiring = { dialog: 'openDialog' | 'openPlainDialog'; target: string }
const row = (titleId: string, status: string, { dialog, target }: Wiring): string => `<tr id="${titleId}"><td><div><span>Paperback</span> <b>${status}</b></div></td><td id="${titleId}-actions">
  <span id="x-${titleId}-other-actions"><a class="a-popover-trigger" href="#" onclick="document.getElementById('menu-${titleId}').hidden=false;return false">...</a></span>
  <a href="#" onclick="${dialog}('unpublish-${target}','ok-u','Unpublish');return false">Unpublish paperback</a>
  <a href="#" onclick="${dialog}('archive-${target}','ok-a','Archive');return false">Archive title</a></td></tr>`
const menu = (titleId: string, open = false, { dialog, target }: Wiring = { dialog: 'openDialog', target: titleId }): string => `<div class="a-popover" id="menu-${titleId}" ${open ? '' : 'hidden'}>
  <a href="#" id="print_delete-${titleId}" onclick="${dialog}('delete-${target}','delete-title-ok-announce','OK');return false">Delete paperback</a></div>`

/** The other title's menu is already open, as a trap for page-wide lookups. */
export const bookshelfPage = (titles: string[], menus = true, status: Record<string, string> = {}, wiring: Partial<Wiring> = {}): string => {
  const wired = (t: string): Wiring => ({ dialog: 'openDialog', target: t, ...(t === TITLE ? wiring : {}) })
  return shell(`<table>${titles.map((t) => row(t, status[t] ?? 'LIVE', wired(t))).join('')}</table>${menus ? titles.map((t) => menu(t, t === OTHER, wired(t))).join('') : menu(OTHER, true)}`)
}

/**
 * One paperback as KDP stores it. Pages show what is stored, writes change it.
 * `ignores` lists writes that KDP answers normally but does not carry out.
 */
export class FakeBook {
  price = '9.99'
  keyword = 'old keyword'
  node = ''
  interior = 'book.pdf'
  cover = 'cover.pdf'
  isbn = ''
  ink = 'BW_WHITE'
  release = 'false'
  status = 'Draft'
  pricingOpen = true
  shelf = [OTHER, TITLE]
  buttons = DRAFT + PUBLISH
  ignores: string[] = []
  /** How often the content page still shows a saved file as being processed. */
  takes = 0
  private left = 0
  /** What the confirmation dialogs of this title do. */
  wiring: Partial<Wiring> = {}

  readonly pages = {
    '/details': () => detailsPage(TITLE, { keyword: this.keyword, node: this.node, extra: `
      <input type="hidden" name="data[print_book][future_release][enabled]" value="${this.release}">
      <input type="hidden" name="data[print_book][is_public_domain]" value="false">` }),
    '/content': () => contentPage(this.interior, this.cover, `
      <input type="radio" name="data[print_book][ink_and_paper]" value="BW_WHITE" ${this.ink === 'BW_WHITE' ? 'checked' : ''}>
      <input type="radio" name="data[print_book][ink_and_paper]" value="COLOR_COLOR" ${this.ink === 'COLOR_COLOR' ? 'checked' : ''}>
      <input id="print-isbn-free-isbn" name="data[view][free_isbn]" value="${this.isbn}">
      <button id="free-print-isbn-btn-announce" onclick="${this.wiring.dialog ?? 'openDialog'}('assign-isbn${this.wiring.target ? `-${this.wiring.target}` : ''}','print-isbn-confirm-button-announce','Assign ISBN')">Get a free KDP ISBN</button>`, this.left-- > 0 ? 'IN_PROGRESS' : 'SUCCESS'),
    '/pricing': () => (this.pricingOpen ? pricingPage(this.buttons, this.price) : shell('<p>Finish the previous step.</p>')),
    '/bookshelf': () => bookshelfPage(this.shelf, true, { [TITLE]: this.status }, this.wiring),
    '/create': () => shell(`<button onclick="send('create').then(()=>{location.href='/en_US/title-setup/paperback/${TITLE}/details'})">Create paperback</button>`),
  }

  readonly onWrite = (action: string, body: string): void => {
    if (this.ignores.includes(action)) return
    const form = (() => { try { return JSON.parse(body) as Record<string, string> } catch { return {} } })()
    const named = (end: string): string => Object.entries(form).find(([k]) => k.endsWith(end))?.[1] ?? ''
    if (action === 'save-details') { this.keyword = named('[keywords][0]'); this.node = named('[selected_browse_nodes][0][id]') }
    if (action === 'save-content') { this.left = this.takes; this.interior = named('[publisher_interior][source_file_name]'); this.cover = named('[publisher_cover][source_file_name]') }
    if (action === 'save-pricing') this.price = named('price-input-usd')
    if (action === 'publish') { this.status = 'In review'; this.price = named('price-input-usd') || this.price }
    if (action === `unpublish-${TITLE}`) this.status = 'Unpublished'
    const gone = action.match(/^(?:delete|archive)-(\w+)$/)?.[1]
    if (gone) this.shelf = this.shelf.filter((id) => id !== gone)
    if (action === 'approve-proof' && this.left <= 0) this.pricingOpen = true
    if (action === 'assign-isbn') this.isbn = '9790000000001'
  }
}

export type Sent = { method: string; path: string; body: string }
export type Fixture = { context: BrowserContext; page: Page; sent: Sent[]; writes: () => string[]; close: () => Promise<void> }

let shared: Promise<Browser> | undefined
export const browser = (): Promise<Browser> => (shared ??= chromium.launch({
  headless: true, executablePath: resolveChromiumExecutablePath() ?? undefined, args: ['--no-sandbox'],
}))

export async function openFixture(
  access: 'read' | 'draft' | null,
  pages: Record<string, string | (() => string)>,
  options: {
    onWrite?: (action: string, body: string) => void
    previewerShows?: string
    /** Answers to non-GET requests by path; '{}' for the rest. */
    posts?: Record<string, string>
    redirectWrites?: { status: number; to: string }
    gate?: Parameters<typeof installWriteGate>[2]
  } = {},
): Promise<Fixture> {
  const context = await (await browser()).newContext()
  const sent: Sent[] = []
  const answer = (url: string): string | undefined => {
    const hit = Object.keys(pages).find((key) => new URL(url).pathname.endsWith(key))
    const found = hit === undefined ? undefined : pages[hit]
    return typeof found === 'function' ? found() : found
  }
  // Registered before the gate, so the gate sees each request first.
  await context.route('**/*', (route) => {
    const request = route.request()
    const target = new URL(request.url())
    sent.push({ method: request.method(), path: target.pathname, body: request.postData() ?? '' })
    if (request.method() !== 'GET') {
      options.onWrite?.(target.pathname.replace('/fixture/', ''), request.postData() ?? '')
      if (options.redirectWrites) return route.fulfill({ status: options.redirectWrites.status, headers: { location: options.redirectWrites.to } })
      return route.fulfill({ body: options.posts?.[target.pathname] ?? '{}', contentType: 'application/json' })
    }
    if (target.pathname === '/fixture/print-previewer') {
      return route.fulfill({
        contentType: 'text/html',
        body: shell(`<p>${options.previewerShows ?? TITLE}</p><span id="printpreview_approve_button_enabled"><a href="#" onclick="send('approve-proof').then(()=>history.back());return false">Approve</a></span>`),
      })
    }
    const body = answer(request.url())
    return route.fulfill(body === undefined ? { status: 404, body: 'none' } : { body, contentType: 'text/html' })
  })
  context.request.fetch = (async (target: string, options: { method?: string } = {}) => {
    const method = options.method ?? 'GET'
    sent.push({ method, path: new URL(target).pathname, body: '' })
    const body = answer(target)
    return {
      ok: () => body !== undefined, status: () => (body === undefined ? 404 : 200), url: () => target,
      text: async () => body ?? '', json: async () => JSON.parse(body ?? '{}'),
    }
  }) as unknown as typeof context.request.fetch
  if (access) await installWriteGate(context, access, options.gate)
  // Production pauses give Amazon time to react; here they only cost time.
  context.on('page', (page) => {
    const wait = page.waitForTimeout.bind(page)
    page.waitForTimeout = (ms) => wait(Math.min(ms, 60))
    // These pages have no late requests, and "networkidle" adds half a second to each load.
    const goto = page.goto.bind(page)
    page.goto = (url, options) => goto(url, { ...options, waitUntil: 'load' })
  })
  const page = await context.newPage()
  return {
    context, page, sent,
    writes: () => sent.filter((r) => r.method !== 'GET').map((r) => r.path.replace('/fixture/', '')),
    close: () => context.close(),
  }
}

/** Run something against one fake book, which starts with these values. */
export async function withBook(
  change: Partial<FakeBook>,
  fn: (f: Fixture & { book: FakeBook }) => Promise<void>,
  { access = 'draft', previewerShows }: { access?: 'read' | 'draft'; previewerShows?: string } = {},
): Promise<void> {
  const book = Object.assign(new FakeBook(), change)
  const f = await openFixture(access, book.pages, { onWrite: book.onWrite, previewerShows })
  try { await fn({ ...f, book }) } finally { await f.close() }
}

export async function closeAll(): Promise<void> {
  if (shared) await (await shared).close()
  await fs.rm(sessionDir, { recursive: true, force: true })
}
