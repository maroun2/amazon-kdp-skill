/** print:price: spec, Bookshelf row, page guards, and the form filler on a local sample page. Never opens Amazon. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { after, before, test } from 'node:test'
import { chromium, type Browser, type Page } from 'playwright'
import { resolveChromiumExecutablePath } from '../server/src/browserLaunch.js'
import { fillPrimaryPrice, filledProblems, onceKey, pageProblems, parseShelf, priceNumber, readPrintPricing, requireLive, validatePrintPrice, waitSubmitted, type PrintPricing } from './print/print-lib.js'

const sample = (name: string) => fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')
const raw = { titleId: 'EXAMPLE00001', title: 'Example Book', asin: 'B0EXAMPLE1', from: '10.99', to: '11.99' }
const quick = { typed: 20, recalculated: 20 }

test('spec: prices, ids and a real change are required; the example file is valid', () => {
  assert.deepEqual(validatePrintPrice(raw), raw)
  assert.deepEqual(validatePrintPrice(JSON.parse(fs.readFileSync(new URL('../examples/specs/print-price.example.json', import.meta.url), 'utf8'))), raw)
  assert.throws(() => validatePrintPrice({ ...raw, to: '11.9' }), /"to"/)
  assert.throws(() => validatePrintPrice({ ...raw, to: 11.99 }), /"to"/)
  assert.throws(() => validatePrintPrice({ ...raw, to: raw.from }), /same price/)
  assert.throws(() => validatePrintPrice({ ...raw, asin: 'nope' }), /"asin"/)
  assert.equal(onceKey(validatePrintPrice(raw)), 'print-price:EXAMPLE00001:10.99-11.99')
})

test('prices: both decimal marks and spaces; what cannot be read never matches', () => {
  assert.equal(priceNumber('9,30'), 9.3); assert.equal(priceNumber('2 500,00'), 2500); assert.equal(priceNumber('1500'), 1500)
  for (const bad of ['', '1,234.00', '1,234', 'x']) assert.ok(Number.isNaN(priceNumber(bad)), bad)
})

test('Bookshelf: the paperback row of the ASIN, and only plain Live passes', () => {
  const text = sample('print-bookshelf.txt')
  const row = parseShelf(text, 'B0EXAMPLE1')
  assert.deepEqual(row, { found: true, title: 'Example Book: An Example Subtitle', status: 'Live', price: '10.99' })
  requireLive(row, raw)
  assert.throws(() => requireLive(row, { ...raw, title: 'Example' }), /title is/)
  assert.throws(() => requireLive(row, { ...raw, from: '9.99' }), /price is/)
  assert.equal(parseShelf(text, 'B0EXAMPLE0').found, false, 'the Kindle ASIN is not a paperback')
  assert.equal(parseShelf(text, 'B0EXAMPLE9').found, false)
  for (const status of ['Live Updates publishing', 'Live With unpublished changes', 'In review', 'Draft']) {
    const other = parseShelf(text.replace('Paperback\nLive ', `Paperback\n${status} `), 'B0EXAMPLE1')
    assert.equal(other.status, status)
    assert.throws(() => requireLive(other, raw), (e: { code?: string }) => e.code === 'not_live')
  }
})

let browser: Browser
let page: Page
before(async () => { browser = await chromium.launch({ executablePath: resolveChromiumExecutablePath(false) ?? undefined, args: ['--no-sandbox'] }) })
after(async () => { await browser?.close() })
const load = async (html = sample('print-pricing.html')) => {
  await page?.close()
  page = await browser.newPage({ offline: true })
  await page.setContent(html)
  return readPrintPricing(page)
}
const prices = (p: PrintPricing) => Object.fromEntries(p.rows.map(r => [r.market, r.price]))
const clicks = () => page.evaluate('window.clicks') as Promise<string[]>

test('the sample recalculates by itself, so the next test proves something', async () => {
  await load()
  await page.locator('#price-input-usd').fill('11.99'); await page.keyboard.press('Tab')
  assert.equal(prices(await readPrintPricing(page))['Amazon.de'], '10,79')
})

test('only Amazon.com changes; every recalculated marketplace is typed back; nothing is pressed', async () => {
  const opened = await load()
  assert.deepEqual(pageProblems(opened, raw), [])
  const r = await fillPrimaryPrice(page, opened, raw.to, quick)
  assert.deepEqual(r.problems, [])
  assert.deepEqual(r.recalculated.map(x => x.market), ['Amazon.ca', 'Amazon.co.jp', 'Amazon.co.uk', 'Amazon.com.be', 'Amazon.de', 'Amazon.pl'])
  assert.deepEqual(prices(r.filled), { ...prices(opened), 'Amazon.com': '11.99' })
  assert.deepEqual(await clicks(), [])
})

test('a marketplace that does not keep its old price is a problem', async () => {
  const opened = await load()
  await page.evaluate(`document.querySelectorAll('input[id=price-input-eur]')[1].addEventListener('change', e => { e.target.value = '12,00' })`)
  const r = await fillPrimaryPrice(page, opened, raw.to, quick)
  assert.deepEqual(r.problems, ['Amazon.de shows 12,00, wanted 9,30'])
})

test('wrong book, wrong price, unnamed or doubled rows and alerts stop before typing', async () => {
  const p = await load()
  assert.match(pageProblems(p, { ...raw, title: 'Other' }).join(), /title is/)
  assert.match(pageProblems(p, { ...raw, from: '9.99' }).join(), /not 9\.99/)
  assert.match(pageProblems({ ...p, rows: [...p.rows, p.rows[1]] }, raw).join(), /listed twice/)
  assert.match(pageProblems({ ...p, rows: [...p.rows, { market: '', price: '1', link: null, row: '' }] }, raw).join(), /without a marketplace/)
  assert.match(pageProblems({ ...p, rows: p.rows.slice(1) }, raw).join(), /no Amazon\.com/)
  await page.evaluate(`document.getElementById('alert').style.display = 'block'`)
  assert.match(pageProblems(await readPrintPricing(page), raw).join(), /KDP alert: Example alert/)
})

test('a changed territory choice or a missing row is a problem', async () => {
  const opened = await load()
  const { filled: p, want } = await fillPrimaryPrice(page, opened, raw.to, quick)
  assert.deepEqual(filledProblems(p, p, want), [])
  assert.match(filledProblems(p, { ...p, rows: p.rows.slice(0, -1) }, want).join(), /list changed/)
  await page.locator('#individual-territories').check()
  assert.match(filledProblems(p, await readPrintPricing(page), want).join(), /territory choice changed/)
})

test('submitted only when KDP says so', async () => {
  await load()
  assert.equal(await waitSubmitted(page, 2, 10), false)
  await page.getByRole('button', { name: 'Publish Your Paperback Book', exact: true }).click()
  assert.equal(await waitSubmitted(page, 2, 10), true)
  assert.deepEqual(await clicks(), ['publish'])
})

test('a marketplace must say that its price is fixed, however long its row is', async () => {
  const long = sample('print-pricing.html').replace('<td class="link">', `<td>${'Long text. '.repeat(60)}</td><td class="link">`)
  const linked = await load(long.replace('linked[i] = false;', 'return;'))
  assert.equal(linked.rows[1].link, 'linked')
  assert.match((await fillPrimaryPrice(page, linked, raw.to, quick)).problems.join(), /Amazon\.ca still follows/)
  const fixed = await load(long)
  assert.deepEqual((await fillPrimaryPrice(page, fixed, raw.to, quick)).problems, [])
  const silent = await load(sample('print-pricing.html').replace("'Base this price on Amazon.com'", "''"))
  assert.match((await fillPrimaryPrice(page, silent, raw.to, quick)).problems.join(), /Amazon\.ca does not say/)
})
