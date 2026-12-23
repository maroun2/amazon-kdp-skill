#!/usr/bin/env tsx
/**
 * Approve the print proof of one title in KDP's previewer, then save the draft.
 * Needs an approval for exactly the files on the content page; without one it
 * prints the code to approve and changes nothing.
 *
 *   npm run approve-proof -- TITLE_ID paperback|hardcover
 */
import { withKdpPage } from '../server/src/kdpMetadata.js'
import { openContentPage } from '../server/src/kdpContentUpdate.js'
import { approvePrintProof, saveContentPage } from '../server/src/kdpContentWait.js'

const [titleId, format] = process.argv.slice(2)
if (!/^[A-Z0-9]{10,14}$/.test(titleId ?? '') || (format !== 'paperback' && format !== 'hardcover')) {
  console.error('usage: npm run approve-proof -- TITLE_ID paperback|hardcover')
  process.exit(2)
}

await withKdpPage(async (page) => {
  await openContentPage(page, format, titleId)
  await approvePrintProof(page)
  await openContentPage(page, format, titleId)
  await saveContentPage(page)
  console.log(JSON.stringify({ titleId, format, proof: 'approved' }))
}, { headless: false, access: 'draft' }).catch((e) => {
  console.error(e instanceof Error ? e.message : e)
  process.exitCode = 1
})
