/** What the outcome tests share: run a write, approve what it asks for, run it again. */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { type Fixture, sessionDir, TITLE } from './kdpFixture.js'

const { approveRequest } = await import('../../server/src/approvals.js')
const { setupPageUrl } = await import('../../server/src/kdpMetadata.js')
const { uploadBookContentOnPage } = await import('../../server/src/kdpContentUpdate.js')
const { recordUploadedFile } = await import('../../server/src/uploadLedger.js')

export type Coded = Error & { code?: string; approvalCode?: string }
export const unknown = (e: Coded): boolean => e.code === 'outcome_unknown' && /check the account by hand, do not repeat/.test(e.message)
export const needsApproval = (e: Coded): boolean => e.code === 'approval_required'

/** Run, approve exactly what was asked for, change something if wanted, run again. */
export async function approved<T>(run: () => Promise<T>, meanwhile: () => void = () => {}): Promise<T> {
  const refusal = await run().then(() => assert.fail('ran without an approval'), (e: Coded) => e)
  assert.ok(needsApproval(refusal), refusal.stack)
  await approveRequest(refusal.approvalCode!)
  meanwhile()
  return run()
}

export const request = (listPriceUsd = '9.99', more = {}) =>
  ({ format: 'paperback' as const, titleId: TITLE, dryRun: false, publish: true, pricing: { listPriceUsd }, ...more })
export const content = setupPageUrl('paperback', TITLE, 'content')
export const knownFiles = async () => {
  await recordUploadedFile(TITLE, 'paperback', 'interior', { file: 'book.pdf', sha256: 'a'.repeat(64) })
  await recordUploadedFile(TITLE, 'paperback', 'cover', { file: 'cover.pdf', sha256: 'b'.repeat(64) })
}

/** Send both print files in this run, as a proof needs it. */
export const UPLOADS = ['upload-interior', 'save-content', 'upload-cover', 'save-content']
export const printFiles = async () => {
  const files = { interiorPath: path.join(sessionDir, 'proof-book.pdf'), coverPath: path.join(sessionDir, 'proof-cover.pdf') }
  for (const file of Object.values(files)) await fs.writeFile(file, path.basename(file))
  return files
}
export const uploadBoth = async (f: Fixture) => {
  const files = await printFiles()
  await uploadBookContentOnPage(f.page, TITLE, 'paperback', 'interior', files.interiorPath, { dryRun: false })
  await uploadBookContentOnPage(f.page, TITLE, 'paperback', 'cover', files.coverPath, { dryRun: false })
}
