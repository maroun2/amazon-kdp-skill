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

const shell = (body: string): string => `<!doctype html><title>KDP fixture</title>
<style>.a-button{display:inline-block;position:relative;padding:6px}.a-button-input{position:absolute;inset:0;opacity:.01;width:100%;height:100%}</style>
<script>
  async function send(action) {
    const values = Object.fromEntries([...document.querySelectorAll('input[name]')].map((e) => [e.name, e.value]))
    await fetch('/fixture/' + action, { method: 'POST', body: JSON.stringify(values) })
    if (action === 'publish') document.body.insertAdjacentHTML('beforeend', '<p>Your book has been submitted.</p>')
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

export const detailsPage = (titleId = TITLE): string => shell(`
  <input id="data-print-book-keywords-0" name="data[print_book][keywords][0]" value="old keyword">
  <input name="data[print_book][title_id]" value="${titleId}">
  <input id="data-print-book-title" name="data[print_book][title]" value="Fixture Book">
  <input type="hidden" name="data[print_book][selected_browse_nodes][0][id]" value="">
  <button id="categories-modal-button" onclick="document.getElementById('picker').hidden=false">Choose categories</button>
  <div role="dialog" id="picker" hidden><select><option value="">-</option><option value='{"nodeId":"3398"}'>Humor</option></select>
    <button onclick="send('save-categories')">Save categories</button></div>
  ${button('save', 'Save as Draft', 'save-details')}${button('save-and-continue', 'Save and Continue', 'save-details')}`)

export const contentPage = (interior = 'book.pdf', cover = 'cover.pdf'): string => shell(`
  <input name="data[print_book][publisher_interior][status]" value="SUCCESS">
  <input name="data[print_book][publisher_interior][source_file_name]" value="${interior}">
  <input name="data[print_book][publisher_cover][status]" value="SUCCESS">
  <input name="data[print_book][publisher_cover][source_file_name]" value="${cover}">
  <input type="file" id="data-print-book-publisher-interior-file-upload-AjaxInput" accept=".pdf" onchange="send('upload')">
  <button id="print-preview-announce" onclick="location.href='/fixture/print-previewer'">Launch Previewer</button>
  ${DRAFT}`)

const row = (titleId: string): string => `<tr id="${titleId}"><td id="${titleId}-actions">
  <span id="x-${titleId}-other-actions"><a class="a-popover-trigger" href="#" onclick="document.getElementById('menu-${titleId}').hidden=false;return false">...</a></span>
  <a href="#" onclick="openDialog('unpublish-${titleId}','ok-u','Unpublish');return false">Unpublish paperback</a>
  <a href="#" onclick="openDialog('archive-${titleId}','ok-a','Archive');return false">Archive title</a></td></tr>`
const menu = (titleId: string, open = false): string => `<div class="a-popover" id="menu-${titleId}" ${open ? '' : 'hidden'}>
  <a href="#" id="print_delete-${titleId}" onclick="openDialog('delete-${titleId}','delete-title-ok-announce','OK');return false">Delete paperback</a></div>`

/** The other title's menu is already open, as a trap for page-wide lookups. */
export const bookshelfPage = (titles: string[], menus = true): string =>
  shell(`<table>${titles.map(row).join('')}</table>${menus ? titles.map((t) => menu(t, t === OTHER)).join('') : menu(OTHER, true)}`)

export type Sent = { method: string; path: string; body: string }
export type Fixture = { context: BrowserContext; page: Page; sent: Sent[]; writes: () => string[]; close: () => Promise<void> }

let shared: Promise<Browser> | undefined
export const browser = (): Promise<Browser> => (shared ??= chromium.launch({
  headless: true, executablePath: resolveChromiumExecutablePath() ?? undefined, args: ['--no-sandbox'],
}))

export async function openFixture(
  access: 'read' | 'draft' | null,
  pages: Record<string, string | (() => string)>,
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
    if (request.method() !== 'GET') return route.fulfill({ body: '{}', contentType: 'application/json' })
    if (target.pathname === '/fixture/print-previewer') {
      return route.fulfill({
        contentType: 'text/html',
        body: shell(`<span id="printpreview_approve_button_enabled"><a href="#" onclick="send('approve-proof').then(()=>history.back());return false">Approve</a></span>`),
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
  if (access) await installWriteGate(context, access)
  // Production pauses give Amazon time to react; here they only cost time.
  context.on('page', (page) => {
    const wait = page.waitForTimeout.bind(page)
    page.waitForTimeout = (ms) => wait(Math.min(ms, 60))
  })
  const page = await context.newPage()
  return {
    context, page, sent,
    writes: () => sent.filter((r) => r.method !== 'GET').map((r) => r.path.replace('/fixture/', '')),
    close: () => context.close(),
  }
}

export async function closeAll(): Promise<void> {
  if (shared) await (await shared).close()
  await fs.rm(sessionDir, { recursive: true, force: true })
}
