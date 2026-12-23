#!/usr/bin/env node
/**
 * Run the full KDP publish wizard from a JSON spec file.
 *
 *   npm run publish:book -- spec.json          dry run: nothing is saved
 *   npm run publish:book -- spec.json --live   save the draft
 *
 * With "publish": true in the spec, the dry run ends with a request code and
 * --live publishes only after "npm run approve -- CODE". See SECURITY-HARDENING.md.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { api, PUBLISH_TIMEOUT_MS } from './lib/apiClient.mjs'

const USAGE = 'Usage: npm run publish:book -- spec.json [--live]'

async function main() {
  const args = process.argv.slice(2)
  const unknown = args.find((a) => a.startsWith('--') && a !== '--live')
  const files = args.filter((a) => !a.startsWith('--'))
  if (unknown || files.length !== 1) {
    if (unknown) console.error(`Unknown option ${unknown}.`)
    console.error(USAGE)
    process.exit(2)
  }
  const spec = JSON.parse(await fs.readFile(path.resolve(files[0]), 'utf8'))
  const data = await api('/api/kdp/publish', {
    method: 'POST',
    body: { ...spec, dryRun: !args.includes('--live') },
    timeoutMs: PUBLISH_TIMEOUT_MS,
  })
  console.log(JSON.stringify(data, null, 2))
  if (data.errors?.length) process.exitCode = 1
  for (const approval of data.approvals ?? []) {
    console.error(approval.approved
      ? `\nAlready approved (${approval.code}):\n${approval.summary}`
      : `\nTo allow exactly this, once: npm run approve -- ${approval.code}\n${approval.summary}`)
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e)
  process.exit(1)
})
