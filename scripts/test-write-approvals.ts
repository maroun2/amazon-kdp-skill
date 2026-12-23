/**
 * Offline proof that every action on a live book needs an approval for exactly
 * that action, title, format and values. One test per write path, on fixtures.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { after, describe, test } from 'node:test'
import { bookshelfPage, button, closeAll, contentPage, detailsPage, type Fixture, openFixture, OTHER, pricingPage, PUBLISH, sessionDir, TITLE, withBook } from './lib/kdpFixture.js'

const { approveRequest, ApprovalRequiredError, peekApproval, requestApproval } = await import('../server/src/approvals.js')
type Intent = Parameters<typeof peekApproval>[0]
const { setupPageUrl } = await import('../server/src/kdpMetadata.js')

const { archiveTitleOnPage, deleteTitleOnPage, unpublishTitleOnPage } = await import('../server/src/kdpTitleActions.js')
const { publishBookOnPage, publishOnPage, readPublishIntent } = await import('../server/src/kdpPublish.js')
const { approvePrintProof, proofIntent } = await import('../server/src/kdpContentWait.js')
const { completePrintContentOnPage, uploadBookContentOnPage } = await import('../server/src/kdpContentUpdate.js')
const { openPricingPageWithRetry } = await import('../server/src/kdpPricingUpdate.js')
const { pressIrreversible } = await import('../server/src/writeGate.js')
const { identifyFile, recordUploadedFile } = await import('../server/src/uploadLedger.js')

const approve = async (intent: Intent, ttlMs?: number) => approveRequest((await requestApproval(intent)).code, ttlMs)
const needsApproval = (e: unknown) => e instanceof ApprovalRequiredError
const simple = (action: Intent['action'], titleId = TITLE): Intent => ({ action, titleId, format: 'paperback', values: {} })

async function on(access: 'read' | 'draft' | null, pages: Parameters<typeof openFixture>[1], fn: (f: Fixture) => Promise<void>) {
  const f = await openFixture(access, pages)
  try { await fn(f) } finally { await f.close() }
}
/** The approval that this draft needs right now. */
async function publishIntentOf({ page }: Fixture): Promise<Intent> {
  await openPricingPageWithRetry(page, 'paperback', TITLE)
  return readPublishIntent(page, TITLE, 'paperback')
}

after(closeAll)

// What was uploaded for which book. Written first: the ledger takes one writer at a time.
const id = 'PROOFTITLE04'
const files = { interiorPath: path.join(sessionDir, 'book.pdf'), coverPath: path.join(sessionDir, 'cover.pdf') }
const names: string[] = []
for (const [kind, source] of [['interior', files.interiorPath], ['cover', files.coverPath]] as const) {
  await fs.writeFile(source, kind)
  const identity = await identifyFile(source)
  names.push(identity.file)
  await recordUploadedFile(id, 'paperback', kind, identity)
}

// Each test has its own price, so that no approval of one fits another.
describe('approvals at the click', { concurrency: 4 }, () => {
  const request = (listPriceUsd: string) => ({ format: 'paperback' as const, titleId: TITLE, dryRun: false, publish: true, pricing: { listPriceUsd } })

  test('publish: refused without approval, or with one for other values, title, format or action', async () => {
    await withBook({ price: '9.97' }, async (f) => {
      const intent = await publishIntentOf(f)
      await approve({ ...intent, values: { ...intent.values, pricing: { listPriceUsd: '9.98' } } })
      await approve({ ...intent, titleId: OTHER })
      await approve({ ...intent, format: 'hardcover' })
      await approve({ ...intent, action: 'archive' })
      await assert.rejects(publishOnPage(f.page, request('9.97')), (e: Error) => needsApproval(e) && /different values/.test(e.message))
      await assert.rejects(publishBookOnPage(f.page, request('9.97')), needsApproval)
      assert.deepEqual(f.writes(), [])
    })
  })

  test('publish: exact approval works once; the second run is refused', async () => {
    await withBook({ price: '7.11' }, async (f) => {
      await approve(await publishIntentOf(f))
      assert.deepEqual(await publishOnPage(f.page, request('7.11')), { status: 'in review' })
      f.book.status = 'Draft' // the same draft again
      await assert.rejects(publishOnPage(f.page, request('7.11')), (e: Error) => needsApproval(e) && /already used/.test(e.message))
      assert.deepEqual(f.writes(), ['publish'])
    })
  })

  test('publish: page showing another price or an error stops it and keeps the approval', async () => {
    await withBook({ price: '7.22' }, async (f) => {
      const intent = await publishIntentOf(f)
      await approve(intent)
      for (const change of [{ price: '7.99' }, { price: '7.22', buttons: `<div class="a-alert-error">Price too low</div>${PUBLISH}` },
        { buttons: PUBLISH + button('second', 'Publish', 'publish') }]) {
        Object.assign(f.book, change)
        await assert.rejects(publishOnPage(f.page, request('7.22')), /Not published|exactly one visible button/)
      }
      assert.deepEqual(f.writes(), [])
      await peekApproval(intent)
    })
  })

  test('publish: an expired approval is refused', async () => {
    await withBook({ price: '7.33' }, async (f) => {
      await approve(await publishIntentOf(f), 1)
      await new Promise((r) => setTimeout(r, 20))
      await assert.rejects(publishOnPage(f.page, request('7.33')), (e: Error) => needsApproval(e) && /expired/.test(e.message))
      assert.deepEqual(f.writes(), [])
    })
  })

  test('files: two versions with one name get different names on KDP', async () => {
    const file = path.join(sessionDir, 'swap.pdf')
    await fs.writeFile(file, 'version 1')
    const first = await identifyFile(file)
    await fs.writeFile(file, 'version 2')
    assert.notEqual((await identifyFile(file)).file, first.file)
  })

  test('wizard: a failed step stops it before the approval is spent', async () => {
    await withBook({ price: '6.33' }, async (f) => {
      const intent = await publishIntentOf(f)
      await approve(intent)
      const wanted = { ...request('6.33'), categories: [{ path: ['No Such Category'] }] }
      const result = await publishBookOnPage(f.page, wanted)
      assert.equal(result.published, false)
      assert.match(result.errors.join(), /Not published, and no approval was spent/)
      assert.equal(f.writes().includes('publish'), false)
      await peekApproval(intent)
    })
  })

  test('details: when KDP leads to another book after a save, that one is never saved', async () => {
    await withBook({ ignores: ['save-details'] }, async (f) => {
      const saved: string[] = []
      f.page.on('request', (r) => { if (r.url().endsWith('/save-details')) saved.push(r.frame().url()) })
      f.page.on('requestfinished', (r) => { if (r.url().endsWith('/save-details')) void f.page.evaluate((u) => { location.href = u }, setupPageUrl('paperback', OTHER, 'details')).catch(() => {}) })
      const wanted = { format: 'paperback' as const, titleId: TITLE, dryRun: false, details: { keywords: ['fresh'] } }
      await assert.rejects(publishBookOnPage(f.page, wanted), /outcome is unknown/)
      assert.ok(saved.length > 0)
      assert.deepEqual(saved.filter((url) => !url.includes(`/${TITLE}/`)), [])
    })
  })

  for (const [action, run] of [['unpublish', unpublishTitleOnPage], ['delete', deleteTitleOnPage], ['archive', archiveTitleOnPage]] as const) {
    test(`${action}: refused without approval, or with one for another title; once with it`, async () => {
      await approve(simple(action, OTHER))
      await withBook({ status: 'LIVE' }, async (f) => {
        const go = () => run(f.page, TITLE, 'paperback')
        await assert.rejects(go(), needsApproval)
        assert.deepEqual(f.writes(), [])
        await approve(simple(action))
        assert.equal((await go()).success, true)
        assert.deepEqual(f.writes(), [`${action}-${TITLE}`], 'exactly this title, once')
        Object.assign(f.book, { status: 'LIVE', shelf: [OTHER, TITLE] })
        await assert.rejects(go(), needsApproval)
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
    await withBook({ pricingOpen: false }, async (f) => {
      const { page, writes } = f
      const sent = []
      for (const [kind, source] of [['interior', files.interiorPath], ['cover', files.coverPath]] as const) {
        await uploadBookContentOnPage(page, TITLE, 'paperback', kind, source, { dryRun: false })
        sent.push(await identifyFile(source))
      }
      const before = writes().length
      const [interior, cover] = sent
      await approve(proofIntent(TITLE, 'paperback', { interior: { ...interior, sha256: 'old' }, cover }))
      const go = async () => { await page.goto(setupPageUrl('paperback', TITLE, 'content')); await approvePrintProof(page) }
      await assert.rejects(go(), needsApproval)
      assert.equal(writes().length, before)
      await approve(proofIntent(TITLE, 'paperback', { interior, cover }))
      await go()
      assert.deepEqual(writes().slice(before), ['approve-proof'])
      await assert.rejects(go(), needsApproval)
    })
  })

  test('content upload without a proof approval leaves the draft and says what is missing', async () => {
    await on('draft', { '/content': contentPage(names[0], names[1]), '/details': detailsPage(id), '/pricing': '<p>Finish the previous step.</p>' }, async ({ page, writes }) => {
      const result = await completePrintContentOnPage(page, id, 'paperback', { ...files, printSettings: { assignFreeIsbn: false } })
      assert.equal(result.proof.state, 'approval-required')
      assert.deepEqual(writes(), [], 'KDP already had both files')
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
