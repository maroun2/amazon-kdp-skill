/**
 * Offline proof that a print proof is approved only for files that this run sent to
 * KDP, and reported only when pricing opens because of it.
 */
import assert from 'node:assert/strict'
import { after, describe, test } from 'node:test'
import { closeAll, type Fixture, OTHER, TITLE, withBook } from './lib/kdpFixture.js'
import { approved, type Coded, content, needsApproval, printFiles, unknown, uploadBoth, UPLOADS } from './lib/outcomes.js'

const { approveRequest } = await import('../server/src/approvals.js')
const { approvePrintProof } = await import('../server/src/kdpContentWait.js')
const { completePrintContentOnPage } = await import('../server/src/kdpContentUpdate.js')

after(closeAll)

// One after the other: they share the approvals of one book.
let stored = { interior: '', cover: '' }

describe('print proof', () => {
  test('done only when pricing opens because of it', async () => {
    const go = (f: Fixture) => async () => { await f.page.goto(content); await approvePrintProof(f.page) }
    await withBook({ pricingOpen: false }, async (f) => {
      await uploadBoth(f)
      await approved(go(f))
      assert.deepEqual(f.writes().slice(UPLOADS.length), ['approve-proof'])
    })
    for (const state of [{ pricingOpen: false, ignores: ['approve-proof'] }, { pricingOpen: true }]) {
      await withBook(state, async (f) => {
        await uploadBoth(f)
        await assert.rejects(approved(go(f)), unknown)
        assert.deepEqual(f.writes().slice(UPLOADS.length), ['approve-proof'])
      })
    }
  })

  test('a known name on KDP does not prove the content, so the files are sent again first', async () => {
    const files = await printFiles()
    await withBook({ pricingOpen: false }, async (f) => { await uploadBoth(f); stored = { interior: f.book.interior, cover: f.book.cover } })
    // Another run. Someone may have replaced a file under the same name meanwhile.
    await withBook({ pricingOpen: false, takes: 24, ...stored }, async (f) => {
      const alone = async () => { await f.page.goto(content); await approvePrintProof(f.page) }
      const refusal = await alone().then(() => assert.fail(), (e: Coded & { summary: string }) => e)
      assert.ok(needsApproval(refusal), refusal.stack)
      assert.match(refusal.summary, /not verified/)
      await approveRequest(refusal.approvalCode!)
      await assert.rejects(alone(), /not uploaded in this run/)
      assert.deepEqual(f.writes(), [])

      // KDP needs a while for the new files. The next run would have to send them once more, so this one waits.
      const result = await completePrintContentOnPage(f.page, TITLE, 'paperback', files)
      assert.equal(result.proof.state, 'approved')
      assert.deepEqual(f.writes().filter((w) => w !== 'save-content').sort(), ['approve-proof', 'upload-cover', 'upload-interior'])
      assert.equal(f.writes().at(-1), 'approve-proof')
      assert.notEqual(f.book.interior, stored.interior, 'its own name shows that KDP has the new upload')
    })
  })

  test('unknown file content, another file or another book in the previewer stops it', async () => {
    const go = (f: Fixture) => async () => { await f.page.goto(content); await approvePrintProof(f.page) }
    await withBook({ pricingOpen: false, interior: 'by-hand.pdf' }, async (f) => {
      await assert.rejects(go(f)(), /not known what is in interior/)
    })
    await withBook({ pricingOpen: false }, async (f) => {
      await uploadBoth(f)
      await assert.rejects(approved(go(f)), /does not say that it shows/)
      assert.deepEqual(f.writes(), UPLOADS)
    }, { previewerShows: OTHER })
  })
})
