/**
 * Offline proof that every action on a live book needs an approval for exactly
 * that action, title, format and values. One test per write path, on fixtures.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { after, describe, test } from 'node:test'
import { bookshelfPage, button, closeAll, contentPage, detailsPage, DRAFT, type Fixture, openFixture, OTHER, pricingPage, PUBLISH, sessionDir, TITLE } from './lib/kdpFixture.js'

const { approveRequest, ApprovalRequiredError, peekApproval, requestApproval } = await import('../server/src/approvals.js')
type Intent = Parameters<typeof peekApproval>[0]
const { setupPageUrl } = await import('../server/src/kdpMetadata.js')

const { archiveTitleOnPage, deleteTitleOnPage, unpublishTitleOnPage } = await import('../server/src/kdpTitleActions.js')
const { publishBookOnPage, publishIntent, publishOnPage } = await import('../server/src/kdpPublish.js')
const { approvePrintProof, proofIntent } = await import('../server/src/kdpContentWait.js')
const { completePrintContentOnPage } = await import('../server/src/kdpContentUpdate.js')
const { pressIrreversible } = await import('../server/src/writeGate.js')
const { recordUploadedFile } = await import('../server/src/uploadLedger.js')

const approve = async (intent: Intent, ttlMs?: number) => approveRequest((await requestApproval(intent)).code, ttlMs)
const needsApproval = (e: unknown) => e instanceof ApprovalRequiredError
const simple = (action: Intent['action'], titleId = TITLE): Intent => ({ action, titleId, format: 'paperback', values: {} })

async function on(access: 'read' | 'draft' | null, pages: Parameters<typeof openFixture>[1], fn: (f: Fixture) => Promise<void>) {
  const f = await openFixture(access, pages)
  try { await fn(f) } finally { await f.close() }
}

after(closeAll)

describe('approvals at the click', { concurrency: 4 }, () => {
  const request = (listPriceUsd: string, titleId = TITLE) => ({ format: 'paperback' as const, titleId, dryRun: false, publish: true, pricing: { listPriceUsd } })

  test('publish: refused without approval, or with one for other values, title or format', async () => {
    await approve(await publishIntent(request('9.98')))
    await approve(await publishIntent(request('9.97', OTHER)))
    await approve({ ...(await publishIntent(request('9.97'))), format: 'hardcover' })
    await approve({ ...(await publishIntent(request('9.97'))), action: 'archive' })
    await on('draft', { '/pricing': pricingPage(PUBLISH, '9.97') }, async ({ page, writes }) => {
      await assert.rejects(publishOnPage(page, request('9.97')), (e: Error) => needsApproval(e) && /different values/.test(e.message))
      await assert.rejects(publishBookOnPage(page, request('9.97')), needsApproval)
      assert.deepEqual(writes(), [])
    })
  })

  test('publish: exact approval works once; the second run is refused', async () => {
    const wanted = request('7.11')
    await approve(await publishIntent(wanted))
    await on('draft', { '/pricing': pricingPage(DRAFT + PUBLISH, '7.11') }, async ({ page, writes }) => {
      assert.deepEqual(await publishOnPage(page, wanted), { confirmed: true, errors: [] })
      assert.deepEqual(writes(), ['publish'])
      await assert.rejects(publishOnPage(page, wanted), (e: Error) => needsApproval(e) && /already used/.test(e.message))
      assert.deepEqual(writes(), ['publish'])
    })
  })

  test('publish: page showing another price or an error stops it and keeps the approval', async () => {
    const wanted = request('7.22')
    await approve(await publishIntent(wanted))
    for (const html of [pricingPage(PUBLISH, '7.99'), pricingPage(`<div class="a-alert-error">Price too low</div>${PUBLISH}`, '7.22'),
      pricingPage(PUBLISH + button('second', 'Publish', 'publish'), '7.22')]) {
      await on('draft', { '/pricing': html }, async ({ page, writes }) => {
        await assert.rejects(publishOnPage(page, wanted), /Not published|exactly one visible button/)
        assert.deepEqual(writes(), [])
      })
    }
    await peekApproval(await publishIntent(wanted))
  })

  test('publish: an expired approval is refused', async () => {
    const wanted = request('7.33')
    await approve(await publishIntent(wanted), 1)
    await new Promise((r) => setTimeout(r, 20))
    await on('draft', { '/pricing': pricingPage(PUBLISH, '7.33') }, async ({ page, writes }) => {
      await assert.rejects(publishOnPage(page, wanted), (e: Error) => needsApproval(e) && /expired/.test(e.message))
      assert.deepEqual(writes(), [])
    })
  })

  test('publish: a file swapped after approval no longer matches', async () => {
    const file = path.join(sessionDir, 'swap.pdf')
    await fs.writeFile(file, 'version 1')
    const wanted = { ...request('7.44'), content: { interiorPath: file } }
    await approve(await publishIntent(wanted))
    await fs.writeFile(file, 'version 2')
    await assert.rejects(peekApproval(await publishIntent(wanted)), needsApproval)
  })

  test('wizard: saves the price as a draft, then publishes; publish carries the price when no draft exists', async () => {
    let price = '5.00'
    const live = { '/details': detailsPage(), '/pricing': () => pricingPage(DRAFT + PUBLISH, price) }
    await approve(await publishIntent(request('6.11')))
    await on('draft', live, async (f) => {
      f.page.on('request', (r) => { if (r.url().endsWith('/save-pricing')) price = '6.11' })
      const result = await publishBookOnPage(f.page, request('6.11'))
      assert.equal(result.published, true, JSON.stringify(result))
      assert.deepEqual(f.writes(), ['save-pricing', 'publish'])
    })
    await approve(await publishIntent(request('6.22')))
    await on('draft', { '/details': detailsPage(), '/pricing': pricingPage(PUBLISH, '5.00') }, async (f) => {
      const result = await publishBookOnPage(f.page, request('6.22'))
      assert.equal(result.published, true, JSON.stringify(result))
      assert.deepEqual(f.writes(), ['publish'])
      assert.equal(JSON.parse(f.sent.at(-1)!.body)['price-input-usd'], '6.22')
    })
  })

  test('wizard: a failed step or another title stops it before the approval is spent', async () => {
    const wanted = { ...request('6.33'), categories: [{ path: ['No Such Category'] }] }
    await approve(await publishIntent(wanted))
    await on('draft', { '/details': detailsPage(), '/pricing': pricingPage(DRAFT + PUBLISH, '6.33') }, async (f) => {
      const result = await publishBookOnPage(f.page, wanted)
      assert.equal(result.published, false)
      assert.match(result.errors.join(), /Not published, and no approval was spent/)
      assert.equal(f.writes().includes('publish'), false)
    })
    const moved = { ...wanted, categories: [{ browseNodeId: '3398' }] }
    await approve(await publishIntent(moved))
    await on('draft', { '/details': detailsPage(OTHER), '/pricing': pricingPage(DRAFT + PUBLISH, '6.33') }, async (f) => {
      await f.page.goto(setupPageUrl('paperback', TITLE, 'details'))
      await f.page.route('**/fixture/save-details', (route) => route.fulfill({ body: '{}' }))
      f.page.on('request', (r) => { if (r.url().endsWith('/save-details')) void f.page.goto(setupPageUrl('paperback', OTHER, 'details')).catch(() => {}) })
      await assert.rejects(publishBookOnPage(f.page, moved).then((r) => {
        assert.equal(r.published, false)
        throw new Error(r.errors.join())
      }), /instead of|Not published|KDP opened/)
      assert.equal(f.writes().includes('publish'), false)
    })
    await peekApproval(await publishIntent(wanted))
    await peekApproval(await publishIntent(moved))
  })

  for (const [action, run] of [['unpublish', unpublishTitleOnPage], ['delete', deleteTitleOnPage], ['archive', archiveTitleOnPage]] as const) {
    test(`${action}: refused without approval, or with one for another title; once with it`, async () => {
      let titles = [OTHER, TITLE]
      const pages = { '/bookshelf': () => bookshelfPage(titles) }
      await approve(simple(action, OTHER))
      await on('draft', pages, async ({ page, writes }) => {
        await assert.rejects(run(page, TITLE, 'paperback'), needsApproval)
        assert.deepEqual(writes(), [])
      })
      await approve(simple(action))
      await on('draft', pages, async (f) => {
        f.page.on('request', (r) => { if (r.method() === 'POST') titles = [OTHER] })
        const result = await run(f.page, TITLE, 'paperback').catch((e: Error) => ({ success: false, errors: [e.message] }))
        assert.deepEqual(f.writes(), [`${action}-${TITLE}`], 'exactly this title, once')
        // The fixture drops the row; for unpublish that ends in "row not found" instead of success.
        if (action !== 'unpublish') assert.equal(result.success, true, result.errors.join())
        await assert.rejects(run(f.page, TITLE, 'paperback'), needsApproval)
        assert.equal(f.writes().length, 1)
      })
    })
  }

  test('delete: the open menu of another title is never used', async () => {
    const intent = simple('delete', 'THIRDTITLE03')
    await approve(intent)
    await on('draft', { '/bookshelf': bookshelfPage(['THIRDTITLE03'], false) }, async ({ page, writes }) => {
      const result = await deleteTitleOnPage(page, 'THIRDTITLE03', 'paperback')
      assert.equal(result.success, false)
      assert.deepEqual(writes(), [])
    })
    await peekApproval(intent)
  })

  test('print proof: refused without approval, or for another version of the file; once with it', async () => {
    const file = (sha256: string) => ({ file: 'book.pdf', sha256 })
    const cover = { file: 'cover.pdf', sha256: 'unknown' }
    await recordUploadedFile(TITLE, 'paperback', 'interior', file('new'))
    await approve(proofIntent(TITLE, 'paperback', { interior: file('old'), cover }))
    await on('draft', { '/content': contentPage() }, async ({ page, writes }) => {
      await page.goto(setupPageUrl('paperback', TITLE, 'content'))
      await assert.rejects(approvePrintProof(page), needsApproval)
      assert.deepEqual(writes(), [])
      await approve(proofIntent(TITLE, 'paperback', { interior: file('new'), cover }))
      await approvePrintProof(page)
      assert.deepEqual(writes(), ['approve-proof'])
    })
  })

  test('content upload without a proof approval saves the draft and says what is missing', async () => {
    const id = 'PROOFTITLE04'
    const files = { interiorPath: path.join(sessionDir, 'book.pdf'), coverPath: path.join(sessionDir, 'cover.pdf') }
    const { identifyFile } = await import('../server/src/uploadLedger.js')
    for (const [kind, file] of [['interior', files.interiorPath], ['cover', files.coverPath]] as const) {
      await fs.writeFile(file, kind)
      await recordUploadedFile(id, 'paperback', kind, await identifyFile(file))
    }
    await on('draft', { '/content': contentPage(), '/details': detailsPage(id), '/pricing': pricingPage(DRAFT) }, async ({ page, writes }) => {
      const result = await completePrintContentOnPage(page, id, 'paperback', { ...files, printSettings: { assignFreeIsbn: false } })
      assert.equal(result.proof.state, 'approval-required')
      assert.equal(writes().includes('approve-proof'), false)
      assert.ok(writes().every((w) => w === 'save-pricing'), writes().join())
    })
  })

  test('the click itself checks the approval, whatever its caller did, and spends it once', async () => {
    const cases = [
      { intent: { ...simple('publish'), values: { price: '1.23' } }, control: PUBLISH, label: /^save and publish$/i, sends: 'publish' },
      { intent: { ...simple('approve-proof'), values: { interior: 'a' } }, control: button('approve-it', 'Approve', 'approve-proof'), label: /^approve$/i, sends: 'approve-proof' },
    ]
    for (const { intent, control, label, sends } of cases) {
      await on('draft', { '/pricing': pricingPage(control) }, async ({ page, writes }) => {
        await page.goto(setupPageUrl('paperback', TITLE, 'pricing'))
        const press = () => pressIrreversible(page, intent, { control: page.getByRole('button', { name: label }), label })
        await assert.rejects(press(), needsApproval)
        assert.deepEqual(writes(), [], 'nothing sent without an approval')
        await approve(intent)
        await press()
        await page.waitForTimeout(50)
        assert.deepEqual(writes(), [sends])
        await assert.rejects(press(), needsApproval)
        assert.deepEqual(writes(), [sends], 'nothing sent the second time')
      })
    }
  })

  test('two processes racing for one approval: one wins', async () => {
    const intent = simple('archive', 'RACETITLE005')
    await approve(intent)
    const { consumeApproval } = await import('../server/src/approvals.js')
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => consumeApproval(intent)))
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
  })
})
