#!/usr/bin/env node
/**
 * Approve one action that changes a live KDP book.
 *
 *   npm run approve -- CODE [CODE ...] [--ttl MINUTES]   approve what was requested
 *   npm run approve -- list                              open requests and approvals
 *   npm run approve -- show CODE                         the exact values of one request
 *   npm run approve -- revoke CODE                       withdraw a request or approval
 *
 * A code comes from the refused command or from a dry run. It names the request
 * and is not a secret. The approval covers exactly the values shown, works once
 * and expires after 30 minutes unless --ttl says otherwise (120 at most).
 */
import {
  type ApprovalRecord,
  approveRequest,
  DEFAULT_TTL_MS,
  listApprovals,
  MAX_TTL_MS,
  revokeRequest,
  summarize,
} from '../server/src/approvals.js'

function usage(message: string): never {
  console.error(message)
  console.error('')
  console.error('usage: npm run approve -- CODE [CODE ...] [--ttl MINUTES]')
  console.error('       npm run approve -- list | show CODE | revoke CODE')
  process.exit(2)
}

function stateOf(r: ApprovalRecord): string {
  if (r.usedAt) return `used ${r.usedAt}`
  if (new Date(r.expiresAt).getTime() <= Date.now()) return 'expired'
  return r.approvedAt ? `APPROVED until ${r.expiresAt}` : 'waiting for approval'
}

const args = process.argv.slice(2)
const ttlIndex = args.indexOf('--ttl')
const ttlMs = ttlIndex >= 0 ? Number(args.splice(ttlIndex, 2)[1]) * 60_000 : DEFAULT_TTL_MS
if (!(ttlMs > 0) || ttlMs > MAX_TTL_MS) usage(`--ttl expects 1 to ${MAX_TTL_MS / 60_000} minutes.`)
const unknown = args.find((a) => a.startsWith('--'))
if (unknown) usage(`Unknown option ${unknown}.`)
if (args.length === 0) usage('Missing code.')

try {
  if (args[0] === 'list') {
    const records = await listApprovals()
    if (records.length === 0) console.log('No requests.')
    for (const r of records) console.log(`${r.code}  ${r.action} ${r.titleId} (${r.format})  ${stateOf(r)}`)
  } else if (args[0] === 'show') {
    const record = (await listApprovals()).find((r) => r.code === (args[1] ?? '').toUpperCase())
    if (!record) usage(`No request with code ${args[1] ?? ''}.`)
    console.log(`${record.code}: ${stateOf(record)}\n${summarize(record)}`)
  } else if (args[0] === 'revoke') {
    if (!args[1]) usage('Missing code.')
    const record = await revokeRequest(args[1])
    console.log(`Revoked ${record.code}: ${record.action} ${record.titleId} (${record.format})`)
  } else {
    if (args.some((a) => !/^[A-Z0-9]{6}$/i.test(a))) {
      usage('A code has 6 letters and digits. Run the command you want approved first; it prints the code.')
    }
    for (const code of args) {
      const record = await approveRequest(code, ttlMs)
      console.log(`Approved ${record.code} once, until ${record.expiresAt}:`)
      console.log(summarize(record))
    }
  }
} catch (e) {
  console.error(e instanceof Error ? e.message : e)
  process.exit(1)
}
