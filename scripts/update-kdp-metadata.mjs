#!/usr/bin/env node
/**
 * Batch-update KDP book metadata via the local server. Dry run unless --live.
 *
 *   npm run update:metadata -- updates.json          fill the forms, save nothing
 *   npm run update:metadata -- updates.json --live   save the drafts
 *
 * updates.json: { "updates": [ { "titleId": "...", "format": "paperback", "changes": { ... } } ] }
 * "dryRun": true in the file keeps it a dry run, also with --live.
 */
import fs from 'node:fs/promises'
import { api, PUBLISH_TIMEOUT_MS } from './lib/apiClient.mjs'

async function main() {
  const args = process.argv.slice(2)
  const unknown = args.find((a) => a.startsWith('--') && a !== '--live' && a !== '--dry-run')
  const files = args.filter((a) => !a.startsWith('--'))
  if (unknown || files.length !== 1 || (args.includes('--live') && args.includes('--dry-run'))) {
    console.error('Usage: npm run update:metadata -- updates.json [--live]')
    process.exit(2)
  }
  const raw = JSON.parse(await fs.readFile(files[0], 'utf8'))
  const updates = raw.updates ?? raw
  if (!Array.isArray(updates) || updates.length === 0) {
    throw new Error('JSON must contain an "updates" array with at least one entry.')
  }
  const dryRun = !args.includes('--live') || raw.dryRun === true
  const single = updates.length === 1 && !raw.forceBatch
  const data = await api(single ? '/api/kdp/metadata/update' : '/api/kdp/metadata/update/batch', {
    method: 'POST',
    body: single
      ? { titleId: updates[0].titleId, format: updates[0].format, changes: updates[0].changes, dryRun }
      : { updates, dryRun },
    timeoutMs: PUBLISH_TIMEOUT_MS,
  })
  console.log(JSON.stringify(data, null, 2))
  if (dryRun) console.error(`Dry run: nothing was saved. ${args.includes('--live') ? 'Remove "dryRun": true from the file' : 'Add --live'} to save.`)
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e)
  process.exit(1)
})
