#!/usr/bin/env tsx
/**
 * Approve the print proof of one print book in KDP's previewer.
 * Needs an approval for exactly these two files; without one it prints the code to
 * approve. KDP does not show what is in a file, so with the approval both files are
 * uploaded again first. Prints "approved" only when pricing was locked before and a
 * fresh page shows it open after.
 *
 *   npm run approve-proof -- TITLE_ID paperback|hardcover INTERIOR.pdf COVER.pdf
 */
import { existsSync } from 'node:fs'
import { withKdpPage } from '../server/src/kdpMetadata.js'
import { approveProofOfFiles, openContentPage } from '../server/src/kdpContentUpdate.js'

const [titleId, format, interiorPath, coverPath] = process.argv.slice(2)
if (!/^[A-Z0-9]{10,14}$/.test(titleId ?? '') || (format !== 'paperback' && format !== 'hardcover') || ![interiorPath, coverPath].every((file) => file && existsSync(file))) {
  console.error('usage: npm run approve-proof -- TITLE_ID paperback|hardcover INTERIOR.pdf COVER.pdf')
  process.exit(2)
}

await withKdpPage(async (page) => {
  await openContentPage(page, format, titleId)
  await approveProofOfFiles(page, titleId, format, { interiorPath, coverPath })
  console.log(JSON.stringify({ titleId, format, proof: 'approved' }))
}, { headless: false, access: 'draft' }).catch((e) => {
  console.error(e instanceof Error ? e.message : e)
  process.exitCode = 1
})
