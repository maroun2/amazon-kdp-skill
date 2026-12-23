/**
 * Offline proof that no write path reaches a live book without an approval, and
 * that a dry run cannot send a write. Runs the production functions on fixtures.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { after, describe, test } from 'node:test'
import { bookshelfPage, button, closeAll, contentPage, detailsPage, DRAFT, type Fixture, KDP, openFixture, pricingPage, PUBLISH, sessionDir, TITLE, withBook } from './lib/kdpFixture.js'

const { approveRequest, listApprovals, peekApproval, requestApproval } = await import('../server/src/approvals.js')
type Intent = Parameters<typeof peekApproval>[0]
const gate = await import('../server/src/writeGate.js')
const { setupPageUrl } = await import('../server/src/kdpMetadata.js')
const { updateBookPricingOnPage } = await import('../server/src/kdpPricingUpdate.js')
const { updateBookMetadataOnPage } = await import('../server/src/kdpMetadataUpdate.js')
const { updateCategoriesOnPage } = await import('../server/src/kdpCategories.js')
const { createTitleOnPage } = await import('../server/src/kdpCreateTitle.js')
const { deleteTitleOnPage } = await import('../server/src/kdpTitleActions.js')
const { checkPublishRequest, createTitle, publishBook, publishBookOnPage } = await import('../server/src/kdpPublish.js')
const { approvePrintProof } = await import('../server/src/kdpContentWait.js')
const { completePrintContentOnPage, uploadBookContentOnPage } = await import('../server/src/kdpContentUpdate.js')

const { executeRecoveryAction } = await import('../server/src/kdpRecovery.js')
const { saveDraft } = await import('../server/src/kdpUiHelpers.js')

const approve = async (intent: Intent, ttlMs?: number) => approveRequest((await requestApproval(intent)).code, ttlMs)
const blocked = (e: unknown) => (e as { code?: string }).code === 'write_blocked'
const onlyPublish = (e: unknown) => e instanceof gate.DraftSaveUnavailableError
const pricingUrl = setupPageUrl('paperback', TITLE, 'pricing')
const simple = (action: Intent['action'], titleId = TITLE): Intent => ({ action, titleId, format: 'paperback', values: {} })

async function on(access: 'read' | 'draft' | null, pages: Parameters<typeof openFixture>[1], fn: (f: Fixture) => Promise<void>, options?: Parameters<typeof openFixture>[2]) {
  const f = await openFixture(access, pages, options)
  try { await fn(f) } finally { await f.close() }
}

after(closeAll)

describe('write gate', { concurrency: 4 }, () => {
  test('pricing save: a page with only "Save and Publish" stops with a clear error', async () => {
    const pages = [
      pricingPage(PUBLISH),
      // KDP reuses ids: the usual draft id may carry the publish label.
      pricingPage(button('save', 'Save and Publish', 'publish')),
      pricingPage(button('save-and-continue', 'Publish Your Paperback Book', 'publish')),
      pricingPage('<button type="submit" id="save-announce">Save and Publish</button>'),
      pricingPage(`<span style="display:none">${DRAFT}</span>${PUBLISH}`),
    ]
    for (const html of pages) {
      await on('draft', { '/pricing': html }, async ({ page, writes }) => {
        await assert.rejects(updateBookPricingOnPage(page, TITLE, 'paperback', { listPriceUsd: '8.99' }, false),
          (e: Error) => onlyPublish(e) && /Nothing was clicked/.test(e.message))
        assert.deepEqual(writes(), [])
      })
    }
  })

  test('pricing save: presses the draft button when both are there, and no "continue" on pricing', async () => {
    await withBook({ buttons: PUBLISH + DRAFT }, async ({ page, writes }) => {
      const result = await updateBookPricingOnPage(page, TITLE, 'paperback', { listPriceUsd: '8.99' }, false)
      assert.equal(result.saved, true)
      assert.deepEqual(writes(), ['save-pricing'])
    })
    await on('draft', { '/pricing': pricingPage(button('save-and-continue', 'Save and Continue', 'publish')) }, async ({ page, writes }) => {
      await page.goto(pricingUrl)
      await assert.rejects(saveDraft(page, TITLE, 'paperback'), /Could not click/)
      assert.deepEqual(writes(), [])
    })
  })

  test('recovery cannot save, press publish or approve a proof', async () => {
    await on('draft', { '/pricing': pricingPage(PUBLISH), '/content': contentPage() }, async ({ page, writes }) => {
      await page.goto(pricingUrl)
      await executeRecoveryAction(page, 'save_as_draft' as never, { step: 'pricing' })
      await page.goto(setupPageUrl('paperback', TITLE, 'content'))
      await executeRecoveryAction(page, 'approve_manuscript_preview' as never, { step: 'content' })
      assert.deepEqual(writes(), [])
    })
  })

  test('any other way to click publish is swallowed in the page and reported', async () => {
    const ways: Array<[string, (f: Fixture) => Promise<unknown>]> = [
      ['playwright click', ({ page }) => page.getByRole('button', { name: 'Save and Publish' }).click()],
      ['forced click', ({ page }) => page.locator('#save-and-publish-announce').click({ force: true })],
      ['injected el.click()', ({ page }) => page.evaluate(() => document.querySelector<HTMLElement>('#save-and-publish input')!.click())],
      ['dispatched event', ({ page }) => page.locator('#save-and-publish input').dispatchEvent('click')],
      ['Enter on the button', ({ page }) => page.locator('#save-and-publish input').press('Enter')],
      ['Enter in a field', async ({ page }) => page.locator('#extra').press('Enter')],
      ['requestSubmit', ({ page }) => page.evaluate(() => document.querySelector('form')!.requestSubmit(document.querySelector<HTMLInputElement>('#save-and-publish input')))],
      ['after setContent', async ({ page }) => {
        await page.setContent(pricingPage(PUBLISH))
        await assert.rejects(saveDraft(page, TITLE, 'paperback'), onlyPublish)
        await page.locator('#save-and-publish input').click()
      }],
    ]
    for (const [name, press] of ways) {
      await on('draft', { '/pricing': pricingPage(`<input id="extra">${PUBLISH}`) }, async (f) => {
        await f.page.goto(pricingUrl)
        await press(f)
        await f.page.evaluate(() => 0)
        assert.deepEqual(f.writes(), [], name)
        assert.throws(() => gate.assertNoBlockedClicks(f.context), blocked, name)
      })
    }
  })

  test('a context without the gate cannot be written through', async () => {
    await on(null, { '/pricing': pricingPage(DRAFT + PUBLISH) }, async ({ page, writes }) => {
      await page.goto(pricingUrl)
      await assert.rejects(saveDraft(page, TITLE, 'paperback'), blocked)
      await assert.rejects(gate.pressIrreversible(page, simple('publish'), { control: page.getByRole('button'), label: /publish/i }), blocked)
      assert.deepEqual(writes(), [])
    })
  })
})

describe('dry runs cannot write', { concurrency: 4 }, () => {
  test('every kind of request is stopped, on any host', async () => {
    await on('read', { '/pricing': pricingPage(DRAFT) }, async (f) => {
      const { page, context } = f
      await page.goto(pricingUrl)
      await page.evaluate(async () => {
        await fetch('/fixture/a', { method: 'POST', body: 'x' }).catch(() => {})
        await fetch('https://elsewhere.example/b', { method: 'PUT', body: 'x' }).catch(() => {})
        navigator.sendBeacon('/fixture/c', 'x')
        const xhr = new XMLHttpRequest()
        xhr.open('DELETE', '/fixture/d')
        xhr.send()
        const form = Object.assign(document.createElement('form'), { method: 'post', action: '/fixture/e' })
        document.body.append(form)
        form.submit()
      })
      for (const call of [() => page.request.post(`${KDP}/fixture/f`), () => context.request.delete(`${KDP}/fixture/g`), () => page.request.fetch(`${KDP}/fixture/h`, { method: 'PATCH' })]) {
        await assert.rejects(call(), blocked)
      }
      await page.waitForLoadState()
      const stopped = () => gate.blockedWrites(context).filter((b) => b.kind === 'request').length
      for (let look = 0; stopped() < 8 && look < 50; look++) await new Promise((r) => setTimeout(r, 200))
      assert.ok(stopped() >= 8, `${stopped()} requests were stopped`)
      await new Promise((r) => setTimeout(r, 300))
      assert.deepEqual(f.writes(), [])
    })
  })

  test('only the exact sign-in address may be posted to, not one that looks like it', async () => {
    await on('read', { '/pricing': pricingPage(DRAFT) }, async ({ page, sent }) => {
      await page.goto(pricingUrl)
      const post = (url: string, method = 'POST') => page.evaluate(([u, m]) => fetch(u, { method: m, mode: 'no-cors', body: 'x' }).then(() => {}, () => {}), [url, method])
      for (const url of ['https://www.amazon.evil/ap/signin', 'https://amazon.zip/ap/signin', 'https://kdp.amazon.com/ap/signin', 'https://www.amazon.com/ap/other',
        'https://www.amazon.com/ap/signin/more', 'https://www.amazon.com:8443/ap/signin', 'http://www.amazon.com/ap/signin', 'https://x.awswaf.com/a/verify']) await post(url)
      assert.deepEqual(sent.filter((r) => r.method !== 'GET'), [])
      await page.evaluate(() => { const f = Object.assign(document.createElement('form'), { method: 'post', action: 'https://www.amazon.com/ap/signin' }); document.body.append(f); f.submit() })
      await page.waitForURL(/amazon\.com\/ap\/signin/)
      assert.deepEqual(sent.filter((r) => r.method !== 'GET').map((r) => r.path), ['/ap/signin'])
    })
  })

  test('an allowed request is not sent on to another address, in any tab', async () => {
    const http = await import('node:http')
    const hits: string[] = []
    const server = http.createServer((q, r) => { hits.push(`${q.method} ${q.url}`); r.end('x') })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as { port: number }
    try {
      for (const status of [307, 308]) {
        await on('read', { '/pricing': pricingPage(DRAFT) }, async ({ page, context }) => {
          for (const tab of [page, await context.newPage()]) {
            await tab.goto(pricingUrl)
            await tab.evaluate(() => { const f = Object.assign(document.createElement('form'), { method: 'post', action: 'https://www.amazon.com/ap/signin' }); document.body.append(f); f.submit() })
            await new Promise((r) => setTimeout(r, 400))
          }
          // A window that the page opens itself.
          const last = await context.newPage()
          await last.goto(pricingUrl)
          await last.evaluate(() => { const f = Object.assign(document.createElement('form'), { method: 'post', action: 'https://www.amazon.com/ap/signin', target: '_blank' }); document.body.append(f); f.submit() })
          await new Promise((r) => setTimeout(r, 400))
          assert.deepEqual(hits, [], String(status))
          assert.equal(gate.blockedWrites(context).filter((b) => /redirect/.test(b.what)).length, 2)
          assert.equal(gate.blockedWrites(context).length, 3, 'the window that the page opened sends nothing')
        }, { redirectWrites: { status, to: `http://127.0.0.1:${port}/hop` } })
      }
    } finally { server.close() }
  })

  test('the request API sends no write, also not to the sign-in address', async () => {
    for (const access of ['read', 'draft'] as const) {
      await on(access, {}, async ({ page, writes }) => {
        await assert.rejects(page.request.post('https://www.amazon.com/ap/signin'), blocked)
        assert.deepEqual(writes(), [])
      })
    }
  })

  test('direct API writes are refused in draft mode too', async () => {
    await on('draft', {}, async ({ page, writes }) => {
      await assert.rejects(page.request.post(`${KDP}/fixture/x`), blocked)
      assert.deepEqual(writes(), [])
    })
  })

  test('the write functions themselves refuse a read context, approval or not', async () => {
    await approve(simple('delete', 'READTITLE006'))
    const pages = { '/pricing': pricingPage(DRAFT + PUBLISH), '/details': detailsPage(), '/content': contentPage(), '/bookshelf': bookshelfPage(['READTITLE006']), '/create': '<button>Create paperback</button>' }
    await on('read', pages, async ({ page, writes }) => {
      const pdf = path.join(sessionDir, 'read.pdf')
      await fs.writeFile(pdf, 'x')
      const calls: Array<() => Promise<unknown>> = [
        () => updateBookPricingOnPage(page, TITLE, 'paperback', { listPriceUsd: '8.99' }, false),
        () => updateBookMetadataOnPage(page, TITLE, 'paperback', { keywords: ['a'] }, false),
        () => updateCategoriesOnPage(page, TITLE, 'paperback', [{ browseNodeId: '1' }], { persist: true }),
        () => createTitleOnPage(page, 'paperback'),
        () => uploadBookContentOnPage(page, TITLE, 'paperback', 'interior', pdf, { dryRun: false }),
        () => completePrintContentOnPage(page, TITLE, 'paperback', { interiorPath: pdf, coverPath: '' }),
        () => approvePrintProof(page),
        () => saveDraft(page, TITLE, 'paperback'),
        () => deleteTitleOnPage(page, 'READTITLE006', 'paperback'),
        () => publishBookOnPage(page, { format: 'paperback', titleId: TITLE, dryRun: false }),
      ]
      for (const call of calls) await assert.rejects(call(), blocked, String(call))
      assert.deepEqual(writes(), [])
    })
    await peekApproval(simple('delete', 'READTITLE006'))
  })

  test('a full wizard dry run fills every step and sends nothing', async () => {
    await withBook({}, async (f) => {
      const result = await publishBookOnPage(f.page, {
        format: 'paperback', titleId: TITLE, publish: true,
        details: { keywords: ['new keyword'] }, categories: [{ path: ['Humor'] }], pricing: { listPriceUsd: '8.99' },
      })
      assert.equal(result.dryRun, true, 'dry run is the default')
      assert.deepEqual(result.errors, [])
      assert.deepEqual(result.steps.map((s) => [s.step, s.success]), [['details', true], ['categories', true], ['save-details', true], ['pricing', true], ['publish', true]])
      assert.equal(result.approvals, undefined, 'nothing to approve while the draft still has to be saved')
      assert.deepEqual(f.writes(), [])
      gate.assertNoBlockedClicks(f.context)
    }, { access: 'read' })
  })

  test('contradictory publish requests are refused; a create dry run opens no browser', async () => {
    const base = { format: 'paperback' as const, pricing: { listPriceUsd: '9.99' } }
    assert.throws(() => checkPublishRequest({ ...base, create: true, titleId: TITLE }), /not both/)
    assert.throws(() => checkPublishRequest({ ...base, create: true, publish: true }), /cannot be published in the run that creates it/)
    assert.throws(() => checkPublishRequest(base), /titleId is required/)
    assert.throws(() => checkPublishRequest({ format: 'paperback', titleId: TITLE, publish: true }), /listPriceUsd/)
    // There is no saved session here, so opening a browser would throw.
    assert.equal((await publishBook({ ...base, create: true })).titleId, null)
    assert.deepEqual(await createTitle('paperback'), { dryRun: true, titleId: null, url: null })
    await assert.rejects(createTitle('paperback', { dryRun: false }), { code: 'auth_required' })
  })

  test('requests are stored privately, with the values a person has to read', async () => {
    const { code, summary } = await requestApproval({ action: 'publish', titleId: 'SHOWTITLE007', format: 'kindle', values: { pricing: { listPriceUsd: '4.99' } } })
    assert.match(summary, /pricing\.listPriceUsd: 4\.99/)
    assert.equal((await listApprovals()).find((r) => r.code === code)?.approvedAt, null)
    assert.equal((await fs.stat(path.join(sessionDir, 'approvals.json'))).mode & 0o077, 0)
  })
})
