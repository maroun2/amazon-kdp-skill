/** print:price from start to finish against local sample pages: when it may press publish, and how often. Never opens Amazon. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { chromium, type Browser, type Page } from 'playwright'
import { resolveChromiumExecutablePath } from '../server/src/browserLaunch.js'
import { makeCommitter } from './lib/command.js'
import { changePrice } from './print/print-lib.js'

const sample = (name: string) => fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')
const raw = { titleId: 'EXAMPLE00001', title: 'Example Book', asin: 'B0EXAMPLE1', from: '10.99', to: '11.99' }
const quick = { typed: 20, recalculated: 20 }
let browser: Browser
let page: Page
before(async () => { browser = await chromium.launch({ executablePath: resolveChromiumExecutablePath(false) ?? undefined, args: ['--no-sandbox'] }) })
after(async () => { await browser?.close() })

/** The real flow against the local pages: Bookshelf text, then the pricing sample, then the Bookshelf again. */
async function flow(opts: { confirm?: boolean; shelf?: string; html?: string; onceDir?: string; dump?: (name: string) => Promise<unknown> } = {}) {
  process.env.KDP_ONCE_DIR = opts.onceDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'print-price-'))
  await page?.close()
  page = await browser.newPage({ offline: true })
  const committed: string[] = []
  let pressed: string[] = []
  const { commit } = makeCommitter('print:price', !opts.confirm, committed, () => {})
  const run = changePrice({ spec: raw, page, dryRun: !opts.confirm, commit, log: () => {}, dump: async name => { await opts.dump?.(name); return '' } }, {
    openShelf: async () => {
      pressed = ((await page.evaluate('window.clicks')) as string[] | undefined) ?? pressed
      await page.setContent(`<pre></pre>`)
      await page.evaluate(`document.querySelector('pre').textContent = ${JSON.stringify(opts.shelf ?? sample('print-bookshelf.txt'))}`)
    },
    openPricing: async () => { await page.setContent(opts.html ?? sample('print-pricing.html')) },
    wait: quick, submitted: { tries: 2, pause: 10 },
  })
  const settled = await run.then(result => ({ result, code: null }), (e: { code?: string }) => ({ result: null, code: e.code ?? 'error' }))
  return { ...settled, committed, pressed: ((await page.evaluate('window.clicks')) as string[] | undefined) ?? pressed }
}

test('flow: a dry run fills everything and presses nothing', async () => {
  const r = await flow()
  assert.equal(r.code, null); assert.equal(r.result?.wouldClick, 'Publish Your Paperback Book')
  assert.deepEqual([r.committed, r.pressed], [[], []])
})

test('flow: --confirm presses publish once; the same change is refused afterwards', async () => {
  const onceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'print-price-'))
  const r = await flow({ confirm: true, onceDir })
  assert.equal(r.code, null); assert.equal(r.result?.submitted, true); assert.deepEqual(r.pressed, ['publish'])
  const again = await flow({ confirm: true, onceDir })
  assert.equal(again.code, 'already_done'); assert.deepEqual([again.committed, again.pressed], [[], []])
})

test('flow: a title with unpublished changes never reaches the button', async () => {
  const r = await flow({ confirm: true, shelf: sample('print-bookshelf.txt').replace('Paperback\nLive ', 'Paperback\nLive With unpublished changes ') })
  assert.equal(r.code, 'not_live'); assert.deepEqual([r.committed, r.pressed], [[], []])
})

test('flow: marketplaces that stay linked to Amazon.com stop before the button', async () => {
  const r = await flow({ confirm: true, html: sample('print-pricing.html').replace("if (i > 0) { linked[i] = false;", 'if (i > 0) { return;') })
  assert.equal(r.code, 'form_mismatch'); assert.deepEqual([r.committed, r.pressed], [[], []])
})

test('flow: a recalculation later than the waits cannot slip through', async () => {
  const late = sample('print-pricing.html').replace('inputs.forEach((other, k) => {', 'setTimeout(() => inputs.forEach((other, k) => {').replace("'.')\n    })", "'.')\n    }), 600)")
  assert.match(late, /, 600\)/)
  const r = await flow({ confirm: true, html: late })
  // Depending on where the late change lands, the form is right in the end or the run stops; never a wrong price sent.
  if (r.code) { assert.equal(r.code, 'form_mismatch'); assert.deepEqual(r.pressed, []); return }
  assert.deepEqual((r.result?.filled as Array<{ market: string; price: string }>).map(x => x.price), ['11.99', '14.50', '1500', '8.20', '9,30', '9,30', '40,10'])
})

test('flow: a click without KDP confirmation is outcome_unknown', async () => {
  const r = await flow({ confirm: true, html: sample('print-pricing.html').replace('Your paperback has been submitted', 'Something else') })
  assert.equal(r.code, 'outcome_unknown'); assert.deepEqual([r.committed.length, r.pressed], [1, ['publish']])
})

test('flow: a price that moves between the check and the click stops the run', async () => {
  const r = await flow({ confirm: true, dump: async name => { if (name === '3-filled') await page.evaluate(`document.getElementById('price-input-gbp').value = '8.99'`) } })
  assert.equal(r.code, 'form_mismatch'); assert.deepEqual([r.committed, r.pressed], [[], []])
})
