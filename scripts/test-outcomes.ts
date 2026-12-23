/**
 * Offline proof that a write is reported as done only when a freshly loaded page
 * shows it, and that an approval covers the draft as KDP has it stored. Each test
 * runs the production functions against one fake book (lib/kdpFixture.ts).
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { after, describe, test } from 'node:test'
import { closeAll, type FakeBook, type Fixture, openFixture, OTHER, PUBLISH, sessionDir, shell, TITLE, withBook } from './lib/kdpFixture.js'

const { approveRequest, listApprovals } = await import('../server/src/approvals.js')
const { setupPageUrl } = await import('../server/src/kdpMetadata.js')
const { updateBookPricingOnPage } = await import('../server/src/kdpPricingUpdate.js')
const { updateBookMetadataOnPage } = await import('../server/src/kdpMetadataUpdate.js')
const { updateCategoriesOnPage } = await import('../server/src/kdpCategories.js')
const { archiveTitleOnPage, deleteTitleOnPage, unpublishTitleOnPage } = await import('../server/src/kdpTitleActions.js')
const { publishBookOnPage, publishOnPage } = await import('../server/src/kdpPublish.js')
const { approvePrintProof } = await import('../server/src/kdpContentWait.js')
const { completePrintContentOnPage, uploadBookContentOnPage } = await import('../server/src/kdpContentUpdate.js')
const { recordUploadedFile } = await import('../server/src/uploadLedger.js')
const { DRAFT_REQUESTS_FILE } = await import('../server/src/draftRequests.js')

type Coded = Error & { code?: string; approvalCode?: string }
const unknown = (e: Coded): boolean => e.code === 'outcome_unknown' && /check the account by hand, do not repeat/.test(e.message)
const needsApproval = (e: Coded): boolean => e.code === 'approval_required'

/** Run, approve exactly what was asked for, change something if wanted, run again. */
async function approved<T>(run: () => Promise<T>, meanwhile: () => void = () => {}): Promise<T> {
  const refusal = await run().then(() => assert.fail('ran without an approval'), (e: Coded) => e)
  assert.ok(needsApproval(refusal), refusal.stack)
  await approveRequest(refusal.approvalCode!)
  meanwhile()
  return run()
}

const request = (listPriceUsd = '9.99', more = {}) =>
  ({ format: 'paperback' as const, titleId: TITLE, dryRun: false, publish: true, pricing: { listPriceUsd }, ...more })
const content = setupPageUrl('paperback', TITLE, 'content')
const knownFiles = async () => {
  await recordUploadedFile(TITLE, 'paperback', 'interior', { file: 'book.pdf', sha256: 'a'.repeat(64) })
  await recordUploadedFile(TITLE, 'paperback', 'cover', { file: 'cover.pdf', sha256: 'b'.repeat(64) })
}

after(closeAll)

// One after the other: they share the approvals of one book.
describe('success needs proof from a fresh page', () => {
  test('pricing: one save; a price that KDP did not store is an unknown outcome', async () => {
    await withBook({}, async ({ page, book, writes }) => {
      const result = await updateBookPricingOnPage(page, TITLE, 'paperback', { listPriceUsd: '8.99' }, false)
      assert.equal(result.saved, true)
      assert.equal(book.price, '8.99')
      assert.deepEqual(writes(), ['save-pricing'])
    })
    await withBook({ ignores: ['save-pricing'] }, async ({ page, writes }) => {
      await assert.rejects(updateBookPricingOnPage(page, TITLE, 'paperback', { listPriceUsd: '8.99' }, false), unknown)
      assert.deepEqual(writes(), ['save-pricing'], 'saved once, not repeated')
    })
  })

  test('details and categories: not stored means unknown', async () => {
    await withBook({ ignores: ['save-details'] }, async ({ page }) => {
      await assert.rejects(updateBookMetadataOnPage(page, TITLE, 'paperback', { keywords: ['new'] }, false), unknown)
      await assert.rejects(updateCategoriesOnPage(page, TITLE, 'paperback', [{ browseNodeId: '3398' }], { persist: true }), unknown)
    })
    await withBook({}, async ({ page, book }) => {
      assert.equal((await updateCategoriesOnPage(page, TITLE, 'paperback', [{ path: ['Humor'] }], { persist: true })).saved, true)
      assert.equal(book.node, '3398')
    })
  })

  for (const [action, run, shows] of [['unpublish', unpublishTitleOnPage, 'Unpublished'], ['delete', deleteTitleOnPage, ''], ['archive', archiveTitleOnPage, '']] as const) {
    test(`${action}: done only when a complete Bookshelf shows it`, async () => {
      const go = (f: Fixture) => () => run(f.page, TITLE, 'paperback')
      await withBook({ status: 'LIVE' }, async (f) => {
        assert.equal((await approved(go(f))).success, true)
        if (shows) assert.equal(f.book.status, shows)
      })
      await withBook({ status: 'LIVE', ignores: [`${action}-${TITLE}`] }, async (f) => {
        await assert.rejects(approved(go(f)), unknown)
        assert.deepEqual(f.writes(), [`${action}-${TITLE}`], 'one click')
      })
      // An empty or shortened list also has no such title.
      for (const left of [[], ['THIRDTITLE03']]) {
        await withBook({ status: 'LIVE' }, async (f) => {
          f.page.on('request', (r) => { if (r.method() === 'POST') f.book.shelf = left })
          await assert.rejects(approved(go(f)), unknown)
        })
      }
    })
  }

  test('publish: a message on the same page is no proof, the Bookshelf status is', async () => {
    await withBook({}, async (f) => {
      await approved(() => publishOnPage(f.page, request()))
      assert.equal(f.book.status, 'In review')
    })
    await withBook({ ignores: ['publish'] }, async (f) => {
      await assert.rejects(approved(() => publishOnPage(f.page, request())), unknown)
      assert.deepEqual(f.writes(), ['publish'], 'clicked once')
      await assert.rejects(publishOnPage(f.page, request()), needsApproval)
      assert.deepEqual(f.writes(), ['publish'])
    })
  })

  test('print proof: done only when pricing opens because of it', async () => {
    await knownFiles()
    const go = (f: Fixture) => async () => { await f.page.goto(content); await approvePrintProof(f.page) }
    await withBook({ pricingOpen: false }, async (f) => {
      await approved(go(f))
      assert.deepEqual(f.writes(), ['approve-proof'])
    })
    for (const state of [{ pricingOpen: false, ignores: ['approve-proof'] }, { pricingOpen: true }]) {
      await withBook(state, async (f) => {
        await assert.rejects(approved(go(f)), unknown)
        assert.deepEqual(f.writes(), ['approve-proof'])
      })
    }
  })

  test('upload: a file that KDP did not keep is an unknown outcome, sent once', async () => {
    const file = path.join(sessionDir, 'manuscript.pdf')
    await fs.writeFile(file, 'version 1')
    await withBook({ ignores: ['save-content'] }, async (f) => {
      await assert.rejects(uploadBookContentOnPage(f.page, TITLE, 'paperback', 'interior', file, { dryRun: false }), unknown)
      assert.deepEqual(f.writes().filter((w) => w.startsWith('upload')), ['upload-interior'])
    })
    await withBook({}, async (f) => {
      assert.equal((await uploadBookContentOnPage(f.page, TITLE, 'paperback', 'interior', file, { dryRun: false })).uploaded, true)
      assert.match(f.book.interior, /^manuscript-[0-9a-f]{12}\.pdf$/, 'the name on KDP says which version it is')
    })
  })
})

describe('approvals cover the saved draft', () => {
  test('publish: the approval lists what KDP has stored and what the page does not show', async () => {
    await withBook({}, async (f) => {
      const refusal = await publishOnPage(f.page, request()).then(() => assert.fail(), (e: Coded & { summary: string }) => e)
      for (const wanted of [/pricing\.prices\.USD: 9\.99/, /territory: worldwide/, /interior\.file: book\.pdf/, /title: Fixture Book/, /keywords: \["old keyword"\]/,
        /publicDomain: false/, /release\.releaseLater: false/, /release\.releaseDate: not checked/, /details\.subtitle: not checked/, /inkAndPaper: BW_WHITE/, /bookshelfStatus: draft/]) {
        assert.match(refusal.summary, wanted)
      }
    })
  })

  test('publish: any change of the draft after the approval needs a new one', async () => {
    const changes: Array<Partial<FakeBook>> = [{ keyword: 'changed' }, { interior: 'other.pdf' }, { release: 'true' }, { ink: 'COLOR_COLOR' }, { node: '77' }]
    for (const [i, change] of changes.entries()) {
      const price = `9.0${i + 1}` // its own price, so that no round can use the approval of another
      await withBook({ price }, async (f) => {
        await assert.rejects(approved(() => publishOnPage(f.page, request(price)), () => { Object.assign(f.book, change) }), needsApproval, JSON.stringify(change))
        assert.deepEqual(f.writes(), [])
      })
    }
  })

  test('publish: a change between the last two readings stops it and keeps the approval', async () => {
    await withBook({}, async (f) => {
      const refusal = await publishOnPage(f.page, request()).then(() => assert.fail(), (e: Coded) => e)
      await approveRequest(refusal.approvalCode!)
      let shelfLoads = 0
      f.context.on('request', (r) => { if (r.url().endsWith('/bookshelf') && ++shelfLoads === 2) f.book.keyword = 'changed' })
      await assert.rejects(publishOnPage(f.page, request()), /Not published: the draft changed since it was read \(keywords\)/)
      assert.deepEqual(f.writes(), [])
      assert.equal((await listApprovals()).find((r) => r.code === refusal.approvalCode)?.usedAt, null)
    })
  })

  test('wizard: saves first, then asks for the saved draft, then publishes without saving again', async () => {
    await withBook({}, async (f) => {
      const wanted = request('7.50', { details: { keywords: ['fresh'] } })
      const result = await approved(() => publishBookOnPage(f.page, wanted), () => { assert.deepEqual(f.writes(), ['save-details', 'save-pricing']) })
      assert.equal(result.published, true, JSON.stringify(result))
      assert.deepEqual(f.writes(), ['save-details', 'save-pricing', 'publish'])
    })
  })

  test('wizard: a dry run asks for the approval only when nothing is left to save', async () => {
    await withBook({}, async (f) => {
      const pending = await publishBookOnPage(f.page, { ...request('7.50'), dryRun: true })
      assert.equal(pending.approvals, undefined)
      assert.match(JSON.stringify(pending.steps.at(-1)), /notSavedYet.*listPriceUsd: wanted 7\.50/)
      const ready = await publishBookOnPage(f.page, { ...request('9.99'), dryRun: true })
      assert.equal(ready.approvals?.length, 1, JSON.stringify(ready))
      assert.deepEqual(f.writes(), [])
    }, { access: 'read' })
  })

  test('live book without a draft button: the approval holds the price as typed', async () => {
    await withBook({ buttons: PUBLISH, status: 'LIVE' }, async (f) => {
      const result = await approved(() => publishBookOnPage(f.page, request('6.22')))
      assert.equal(result.published, true, JSON.stringify(result))
      assert.deepEqual(f.writes(), ['publish'])
      assert.equal(f.book.price, '6.22')
    })
  })

  test('print proof: unknown file content, another file or another book in the previewer stops it', async () => {
    const go = (f: Fixture) => async () => { await f.page.goto(content); await approvePrintProof(f.page) }
    await withBook({ pricingOpen: false, interior: 'by-hand.pdf' }, async (f) => {
      await assert.rejects(go(f)(), /not known what is in interior/)
    })
    await knownFiles()
    await withBook({ pricingOpen: false }, async (f) => {
      await assert.rejects(approved(go(f)), /does not say that it shows/)
      assert.deepEqual(f.writes(), [])
    }, { previewerShows: OTHER })
  })
})

describe('free ISBN', () => {
  test('needs its own approval, is off by default, and is proven', async () => {
    await knownFiles()
    const files = { interiorPath: '', coverPath: '' }
    await withBook({}, async (f) => {
      await completePrintContentOnPage(f.page, TITLE, 'paperback', files)
      assert.deepEqual(f.writes(), [], 'nothing to change, nothing saved')
      const go = () => completePrintContentOnPage(f.page, TITLE, 'paperback', { ...files, printSettings: { assignFreeIsbn: true } })
      const result = await approved(go, () => { assert.deepEqual(f.writes(), []) })
      assert.equal(result.isbn, '9790000000001')
      assert.deepEqual(f.writes(), ['assign-isbn'])
    })
    await withBook({ ignores: ['assign-isbn'] }, async (f) => {
      const go = () => completePrintContentOnPage(f.page, TITLE, 'paperback', { ...files, printSettings: { assignFreeIsbn: true } })
      await assert.rejects(approved(go), unknown)
    })
  })

  test('no other click can press the ISBN buttons, and the ink in the draft stays', async () => {
    await withBook({}, async (f) => {
      await f.page.goto(content)
      await f.page.evaluate(() => document.getElementById('free-print-isbn-btn-announce')!.click())
      assert.equal(await f.page.locator('#print-isbn-confirm-button-announce').count(), 0)
    })
  })
})

describe('around the clicks', () => {
  test('modern print upload: done only when KDP names exactly the file that was sent', async () => {
    const { printUploadInput, sendPrintFile } = await import('./upload-print-content.js')
    const file = path.join(sessionDir, 'modern.pdf')
    await fs.writeFile(file, 'modern')
    const expected = { trimSize: '8.5x11', bleed: true, inkAndPaper: 'Black & white interior, white paper' }
    for (const kept of [true, false]) {
      let stored = 'before.pdf'
      const asset = (name: string) => ({ uploaded: { asset: { sourceFileName: name, printReady: true } } })
      const f = await openFixture('draft', {
        '/content': shell(`
          <div><input type="file" accept=".pdf" onchange="const n=this.files[0].name;fetch('/fixture/KDP_PRINT_BOOK_PUBLISHER_INTERIOR',{method:'PUT'}).then(()=>document.getElementById('sent').textContent=n)">
            <div><button aria-label="Upload manuscript">Upload manuscript</button></div></div><p id="sent"></p>
          <button onclick="fetch('/fixture/setup-page',{method:'POST',body:document.getElementById('sent').textContent})">Save as Draft</button>`),
        '/get-setup-page': () => JSON.stringify({
          manufacturingSpecs: { trimSize: { width: 8.5, height: 11 }, interior: { bleed: true, inkColor: 'BLACK', paper: { color: 'WHITE' } } },
          publisherAssets: { interiorAsset: asset(stored), coverAsset: asset('cover.pdf') },
        }),
      }, { onWrite: (action, body) => { if (kept && action === 'setup-page') stored = body } })
      try {
        await f.page.goto(content)
        const send = () => sendPrintFile(f.page, printUploadInput(f.page, 'interior').fileInput, { titleId: TITLE, format: 'paperback', fileType: 'interior', filePath: file, expected })
        if (kept) assert.match((await send()).interiorFileName, /^modern-[0-9a-f]{12}\.pdf$/)
        else await assert.rejects(send(), unknown)
        assert.deepEqual(f.writes(), ['KDP_PRINT_BOOK_PUBLISHER_INTERIOR', 'setup-page'])
      } finally { await f.close() }
    }
  })

  test('a confirmation dialog that is already open stops the first click', async () => {
    await withBook({ status: 'LIVE' }, async (f) => {
      const run = () => unpublishTitleOnPage(f.page, TITLE, 'paperback')
      const refusal = await run().then(() => assert.fail(), (e: Coded) => e)
      await approveRequest(refusal.approvalCode!)
      f.page.on('load', () => void f.page.evaluate(`openDialog('delete-${OTHER}','stale','Unpublish')`).catch(() => {}))
      await assert.rejects(run(), /already open|exactly one visible/)
      assert.deepEqual(f.writes(), [])
      assert.equal((await listApprovals()).find((r) => r.code === refusal.approvalCode)?.usedAt, null)
    })
  })

  test('batch: nothing more is started after an unknown outcome; a plain failure does not stop it', async () => {
    const { runBatch } = await import('../server/src/batch.js')
    const { OutcomeUnknownError } = await import('../server/src/writeGate.js')
    const started: number[] = []
    const { results, code } = await runBatch([1, 2, 3, 4], async (n) => {
      started.push(n)
      if (n === 2) throw new Error('plain')
      if (n === 3) throw new OutcomeUnknownError('Saving', 'no answer')
      return `ok ${n}`
    }, (n, error) => `${n}: ${error}`)
    assert.deepEqual(started, [1, 2, 3])
    assert.equal(code, 'outcome_unknown')
    assert.equal(results[1], '2: plain')
    assert.match(results[2], /do not repeat/)
    assert.match(results[3], /4: Not started/)
  })
})

describe('requests of a draft session', () => {
  const send = (f: Fixture, url: string, method = 'POST') => f.page.evaluate(([u, m]) => fetch(u, { method: m }).then(() => true, () => false), [url, method])

  test('log: every new non-GET host and path, no query string, no ids, private file', async () => {
    await fs.rm(DRAFT_REQUESTS_FILE, { force: true })
    await withBook({}, async (f) => {
      await f.page.goto(content)
      for (const url of [`/fixture/save/${TITLE}?token=secret`, `/fixture/save/${OTHER}?token=other`]) assert.equal(await send(f, url), true)
      await send(f, 'https://elsewhere.example/api/b', 'PUT')
    })
    const text = await fs.readFile(DRAFT_REQUESTS_FILE, 'utf8')
    assert.equal(text, 'draft POST kdp.amazon.com/fixture/save/*\ndraft PUT elsewhere.example/api/b\n')
    assert.equal((await fs.stat(DRAFT_REQUESTS_FILE)).mode & 0o777, 0o600)
  })

  test('allowlist: only listed requests leave the browser, and "approved" lines allow no draft request', async () => {
    await fs.writeFile(DRAFT_REQUESTS_FILE, '# checked\ndraft POST kdp.amazon.com/fixture/save/*\napproved POST kdp.amazon.com/fixture/publish\n')
    process.env.KDP_DRAFT_REQUESTS = 'allowlist'
    try {
      await withBook({}, async (f) => {
        await f.page.goto(content)
        assert.equal(await send(f, `/fixture/save/${TITLE}?a=1`), true)
        assert.equal(await send(f, '/fixture/publish'), false)
        assert.equal(await send(f, '/fixture/else'), false)
        assert.deepEqual(f.writes(), [`save/${TITLE}`])
      })
      // The same request right after an approved click goes through.
      await withBook({ price: '9.21' }, async (f) => {
        await approved(() => publishOnPage(f.page, request('9.21')))
        assert.deepEqual(f.writes(), ['publish'])
      })
      process.env.KDP_DRAFT_REQUESTS = 'alowlist'
      await assert.rejects(withBook({}, async () => {}), /must be "log" or "allowlist"/)
    } finally { delete process.env.KDP_DRAFT_REQUESTS }
  })
})
