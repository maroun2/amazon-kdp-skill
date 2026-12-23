/**
 * Offline proof that an approved click sends only what was approved, to the title that
 * was approved, and that a save is sent once. Each test runs the production functions
 * against one fake book (lib/kdpFixture.ts) that does something else.
 */
import assert from 'node:assert/strict'
import { after, describe, test } from 'node:test'
import { button, closeAll, type FakeBook, type Fixture, OTHER, PUBLISH, shell, TITLE, withBook } from './lib/kdpFixture.js'
import { approved, type Coded, knownFiles, needsApproval, request, unknown } from './lib/outcomes.js'

const { approveRequest, listApprovals } = await import('../server/src/approvals.js')
const { archiveTitleOnPage, deleteTitleOnPage, unpublishTitleOnPage } = await import('../server/src/kdpTitleActions.js')
const { publishBookOnPage, publishOnPage } = await import('../server/src/kdpPublish.js')
const { completePrintContentOnPage } = await import('../server/src/kdpContentUpdate.js')

after(closeAll)

// One after the other: they share the approvals of one book.
describe('the click sends what was approved', () => {
  const usedAt = async (code?: string) => (await listApprovals()).find((r) => r.code === code)?.usedAt
  /** Gets the approval on a well-behaved page, then runs on the changed one. */
  const publishAfter = async (f: Fixture & { book: FakeBook }, price: string, change: Partial<FakeBook>) => {
    const refusal = await publishOnPage(f.page, request(price)).then(() => assert.fail(), (e: Coded) => e)
    assert.ok(needsApproval(refusal), refusal.stack)
    await approveRequest(refusal.approvalCode!)
    Object.assign(f.book, change)
    return { code: refusal.approvalCode, error: await publishOnPage(f.page, request(price)).then(() => undefined, (e: Coded) => e) }
  }
  const onPrice = (event: string, more = '') => `${PUBLISH}<script>addEventListener('load', () => {
    const price = document.getElementById('price-input-usd')
    price.focus()
    ${event}
  })${more}</script>`

  test('publish: a price that changes when its field loses the focus is seen before the approval is spent', async () => {
    await withBook({ price: '5.11' }, async (f) => {
      const { code, error } = await publishAfter(f, '5.11', { buttons: onPrice("price.addEventListener('blur', () => { price.value = '19.99' })") })
      assert.match(String(error?.message), /Not published: .*19\.99/)
      assert.deepEqual(f.writes(), [])
      assert.equal(await usedAt(code), null)
      assert.equal(f.book.status, 'Draft')
    })
  })

  test('publish: a price that changes during the click never leaves the browser', async () => {
    for (const [i, event] of ['mousedown', 'click'].entries()) {
      const price = `5.2${i}`
      await withBook({ price }, async (f) => {
        const { error } = await publishAfter(f, price, { buttons: onPrice(`addEventListener('${event}', () => { price.value = '19.99' }, true)`) })
        assert.equal(error?.code, 'write_blocked', error?.stack)
        assert.match(error!.message, /price.*19\.99.*approved/)
        assert.deepEqual(f.writes(), [])
        assert.equal(f.book.status, 'Draft')
      })
    }
  })

  test('publish: after a refused autosave the publish request is refused too', async () => {
    await withBook({ price: '5.31' }, async (f) => {
      const buttons = button('go', 'Save and Publish').replace('event.preventDefault();',
        "event.preventDefault();document.getElementById('price-input-usd').value='19.99';send('save-pricing').catch(()=>{}).then(()=>fetch('/fixture/publish',{method:'POST',body:'{}'}));")
      const { error } = await publishAfter(f, '5.31', { buttons })
      assert.equal(error?.code, 'write_blocked', error?.stack)
      assert.deepEqual(f.writes(), [])
    })
  })

  test('publish: a request without the price passes only when the saved draft has it', async () => {
    const silent = button('go', 'Save and Publish').replace('event.preventDefault();', "event.preventDefault();fetch('/fixture/publish',{method:'POST',body:'{}'});")
    await withBook({ price: '5.41' }, async (f) => {
      const { error } = await publishAfter(f, '5.41', { buttons: silent })
      assert.equal(error, undefined, error?.stack)
      assert.deepEqual(f.writes(), ['publish'])
    })
    // A live book: the price is only typed into the page.
    await withBook({ price: '5.43', buttons: silent, status: 'LIVE' }, async (f) => {
      const run = () => publishBookOnPage(f.page, request('5.42'))
      await assert.rejects(approved(run), (e: Coded) => unknown(e) && /does not carry.*prices\.USD/.test(e.message))
      assert.deepEqual(f.writes(), [])
    })
  })

  test('publish: a redirect that would send the request again somewhere else is not followed', async () => {
    const http = await import('node:http')
    const hits: string[] = []
    const server = http.createServer((q, r) => { hits.push(`${q.method} ${q.url}`); r.end('x') })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as { port: number }
    try {
      await withBook({ price: '5.51' }, async (f) => {
        await f.context.route('**/fixture/moved', (route) => route.fulfill({ status: 307, headers: { location: `http://127.0.0.1:${port}/hop` } }))
        const buttons = '<button type="button" onclick="const f=document.createElement(\'form\');f.method=\'post\';f.action=\'/fixture/moved\';document.body.append(f);f.submit()">Save and Publish</button>'
        const { error } = await publishAfter(f, '5.51', { buttons })
        assert.ok(unknown(error!), error?.stack)
        assert.deepEqual(hits, [])
      })
    } finally { server.close() }
  })

  for (const [action, run] of [['unpublish', unpublishTitleOnPage], ['delete', deleteTitleOnPage], ['archive', archiveTitleOnPage]] as const) {
    test(`${action}: a confirmation that acts on another title is never carried out`, async () => {
      for (const dialog of ['openDialog', 'openPlainDialog'] as const) {
        await withBook({ status: 'LIVE' }, async (f) => {
          const error = await approved(() => run(f.page, TITLE, 'paperback'), () => { f.book.wiring = { dialog, target: OTHER } })
            .then(() => undefined, (e: Coded) => e)
          assert.equal(error?.code, 'write_blocked', `${dialog}: ${error?.stack}`)
          assert.match(error!.message, new RegExp(OTHER))
          assert.deepEqual(f.writes(), [], dialog)
          assert.deepEqual(f.book.shelf, [OTHER, TITLE])
        })
      }
    })
  }

  test('confirmation: another action, another format or a request without a title does not leave the browser', async () => {
    const cases: Array<[string, RegExp]> = [[`delete-${TITLE}`, /delete/], [`archive-${TITLE}/hardcover`, /hardcover/], ['proceed', /does not name/]]
    for (const [target, why] of cases) {
      const run = (f: Fixture) => () => unpublishTitleOnPage(f.page, TITLE, 'paperback')
      await withBook({ status: 'LIVE' }, async (f) => {
        await assert.rejects(approved(run(f), () => {
          const shelf = f.book.pages['/bookshelf']
          f.book.pages['/bookshelf'] = () => shelf().replaceAll(`openDialog('unpublish-${TITLE}'`, `openPlainDialog('${target}'`)
        }), why)
        assert.deepEqual(f.writes(), [], target)
      })
    }
  })

  test('free ISBN: a confirmation that acts on another title is never carried out', async () => {
    await knownFiles()
    for (const dialog of ['openDialog', 'openPlainDialog'] as const) {
      await withBook({}, async (f) => {
        const go = () => completePrintContentOnPage(f.page, TITLE, 'paperback', { interiorPath: '', coverPath: '', printSettings: { assignFreeIsbn: true } })
        const error = await approved(go, () => { f.book.wiring = { dialog, target: OTHER } }).then(() => undefined, (e: Coded) => e)
        assert.equal(error?.code, 'write_blocked', `${dialog}: ${error?.stack}`)
        assert.deepEqual(f.writes(), [], dialog)
      })
    }
  })
})

describe('what a publish request says about prices', () => {
  const says = async (prices: Record<string, string>, body: unknown) => {
    const { bindingOf, judge } = await import('../server/src/dispatchGuard.js')
    const binding = bindingOf({ action: 'publish', titleId: TITLE, format: 'paperback', values: { pricing: { prices } } })
    const request = { method: () => 'POST', url: () => 'https://kdp.amazon.com/x', headers: () => ({ 'content-type': 'application/json' }), postData: () => JSON.stringify(body) }
    return judge(binding, request, { pageUrl: 'https://kdp.amazon.com/x', targetSeen: true, mustCarry: [] }).is
  }
  test('by market, by currency, and when the approval has a gap', async () => {
    const prices = { US: '9.99', DE: '8.49', FR: '8.99', UK: 'not checked' }
    assert.equal(await says(prices, { price: { US: 9.99, DE: '8,49', FR: 8.99, UK: 7.5 } }), 'approved')
    assert.equal(await says(prices, { prices: [{ currency: 'EUR', price: 8.49 }, { currency: 'EUR', price: 8.99 }] }), 'approved')
    assert.equal(await says(prices, { price: { DE: 8.99 } }), 'other', 'the price of another market')
    assert.equal(await says(prices, { prices: [{ currency: 'EUR', price: 7.99 }] }), 'other')
    assert.equal(await says(prices, { listPrice: 19.99 }), 'other')
    assert.equal(await says(prices, { price: { JP: 900 } }), 'other', 'a market that the approval does not list')
    assert.equal(await says(prices, { list_price: { US: { minimum: 2.15 } } }), 'approved', 'a limit is not a price')
  })
})

describe('one save, then only reads', () => {
  test('wizard: details that KDP does not show are saved once and end as unknown', async () => {
    await withBook({ ignores: ['save-details'] }, async (f) => {
      const wanted = { format: 'paperback' as const, titleId: TITLE, dryRun: false, details: { keywords: ['fresh'] } }
      await assert.rejects(publishBookOnPage(f.page, wanted), unknown)
      assert.deepEqual(f.writes(), ['save-details'])
    })
  })

  test('details: a save that KDP shows a little later is found by reading again', async () => {
    await withBook({ ignores: ['save-details'] }, async (f) => {
      let loads = 0
      f.context.on('request', (r) => { if (f.writes().includes('save-details') && r.url().endsWith('/details') && ++loads === 2) f.book.keyword = 'fresh' })
      const wanted = { format: 'paperback' as const, titleId: TITLE, dryRun: false, details: { keywords: ['fresh'] } }
      const result = await publishBookOnPage(f.page, wanted)
      assert.deepEqual(result.errors, [])
      assert.deepEqual(f.writes(), ['save-details'])
    })
  })

  test('wizard: a new title counts only when a fresh page opens it', async () => {
    const wanted = { format: 'paperback' as const, create: true, dryRun: false }
    await withBook({}, async (f) => {
      const result = await publishBookOnPage(f.page, wanted)
      assert.equal(result.titleId, TITLE)
      assert.deepEqual(f.writes(), ['create'])
    })
    await withBook({}, async (f) => {
      const details = f.book.pages['/details']
      let loads = 0
      f.book.pages['/details'] = () => (++loads === 1 ? details() : shell('<p>No such title.</p><script>location.replace("/en_US/bookshelf")</script>'))
      await assert.rejects(publishBookOnPage(f.page, wanted), unknown)
      assert.deepEqual(f.writes(), ['create'])
    })
  })
})
