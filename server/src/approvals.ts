import crypto from 'node:crypto'
import { APPROVALS_FILE } from './config.js'
import { atomicPrivateJson, OperationBusyError, readPrivateFile, withPrivateLock } from './privateState.js'

/**
 * Approvals for actions that change a live book.
 *
 * An approval names one action on one title and format with one exact set of
 * values. It works once and expires. The code that performs the action looks it
 * up by those facts immediately before the click (see writeGate.ts), so there is
 * no token to pass around: nothing secret appears in a request body, on a command
 * line or in a log.
 *
 * Asking for an unapproved action records it as a request with a short code and a
 * summary. `npm run approve -- CODE` turns that request into an approval. The
 * code identifies the request; knowing it grants nothing without that command.
 *
 * What this proves: a second, separate step approved exactly these values. It
 * does not prove a human took that step, because anything able to run this code
 * can also run the approve command.
 */

export type ApprovalAction = 'publish' | 'unpublish' | 'delete' | 'archive' | 'approve-proof'

export const APPROVAL_ACTIONS: readonly ApprovalAction[] = [
  'publish',
  'unpublish',
  'delete',
  'archive',
  'approve-proof',
]

export type ApprovalIntent = {
  action: ApprovalAction
  titleId: string
  format: string
  /** Everything the action would make live. {} when the action has no values. */
  values: Record<string, unknown>
}

export const DEFAULT_TTL_MS = 30 * 60 * 1000
export const MAX_TTL_MS = 2 * 60 * 60 * 1000
const REQUEST_TTL_MS = 24 * 60 * 60 * 1000

export type ApprovalRecord = {
  code: string
  action: ApprovalAction
  titleId: string
  format: string
  fingerprint: string
  values: Record<string, unknown>
  requestedAt: string
  approvedAt: string | null
  expiresAt: string
  usedAt: string | null
}

type ApprovalsFile = { version: 2; records: ApprovalRecord[] }

export function isApprovalAction(value: unknown): value is ApprovalAction {
  return typeof value === 'string' && APPROVAL_ACTIONS.includes(value as ApprovalAction)
}

/** JSON with sorted keys and without undefined, so equal values give equal text. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v ?? null)).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1))
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`
  }
  return JSON.stringify(value ?? null)
}

export function fingerprint(intent: ApprovalIntent): string {
  const { action, titleId, format, values } = intent
  return crypto.createHash('sha256').update(canonicalJson({ action, titleId, format, values })).digest('hex')
}

/**
 * The approvals file is not what this tool writes. Treating it as empty would hide
 * that someone changed it, so nothing is approved, spent or written until a person looked.
 */
export class ApprovalsInvalidError extends Error {
  readonly code = 'approvals_invalid'
  constructor(why: string) {
    super(`${why} No approval was read or used. Look at ${APPROVALS_FILE}, then remove it and ask for the approvals again.`)
    this.name = 'ApprovalsInvalidError'
  }
}

const isTime = (value: unknown): value is string => typeof value === 'string' && !Number.isNaN(Date.parse(value))
const isText = (value: unknown): value is string => typeof value === 'string' && value !== ''

function checkRecord(value: unknown): ApprovalRecord {
  const r = value as ApprovalRecord
  const shape = r && typeof r === 'object' && CODE.test(String(r.code)) && isApprovalAction(r.action) &&
    isText(r.titleId) && isText(r.format) && r.values && typeof r.values === 'object' && !Array.isArray(r.values) &&
    isTime(r.requestedAt) && isTime(r.expiresAt) && [r.approvedAt, r.usedAt].every((t) => t === null || isTime(t)) &&
    !(r.usedAt && !r.approvedAt)
  // No approval can last longer than approveRequest() allows.
  const limit = shape ? Date.parse(r.approvedAt ?? r.requestedAt) + (r.approvedAt ? MAX_TTL_MS : REQUEST_TTL_MS) : 0
  if (!shape || Date.parse(r.expiresAt) > limit) throw new ApprovalsInvalidError('This is not a valid approvals file.')
  // The values are what the person read; make sure they are what will be matched.
  if (fingerprint(r) !== r.fingerprint) throw new ApprovalsInvalidError(`Request ${r.code} was altered.`)
  return r
}

async function read(): Promise<ApprovalsFile> {
  const found = await readPrivateFile(APPROVALS_FILE).catch((e: Error) => { throw new ApprovalsInvalidError(e.message) })
  if (!found) return { version: 2, records: [] }
  if (found.exposed) throw new ApprovalsInvalidError('The approvals file could be read or changed by other users.')
  let parsed: ApprovalsFile
  try { parsed = JSON.parse(found.text) } catch { throw new ApprovalsInvalidError('This is not a valid approvals file.') }
  if (parsed?.version !== 2 || !Array.isArray(parsed.records)) throw new ApprovalsInvalidError('This is not a valid approvals file.')
  const records = parsed.records.map(checkRecord)
  if (new Set(records.map((r) => r.code)).size !== records.length) throw new ApprovalsInvalidError('This is not a valid approvals file.')
  return { version: 2, records }
}

const live = (r: ApprovalRecord, now = Date.now()): boolean => new Date(r.expiresAt).getTime() > now

async function write(data: ApprovalsFile): Promise<void> {
  // Spent and expired records stay a day as an audit trail, then go.
  const cutoff = Date.now() - 24 * 60 * 60 * 1000
  await atomicPrivateJson(APPROVALS_FILE, { version: 2, records: data.records.filter((r) => live(r, cutoff)) })
}

/**
 * Two processes must not both read "unused" and both spend one approval. A queue
 * orders callers in this process, a kernel file lock orders processes.
 * withPrivateLock fails fast when busy, so retry briefly.
 */
let queue: Promise<unknown> = Promise.resolve()

async function exclusive<T>(fn: (data: ApprovalsFile) => Promise<T>): Promise<T> {
  const run = queue.then(async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await withPrivateLock(`${APPROVALS_FILE}.lock`, async () => fn(await read()))
      } catch (e) {
        if (!(e instanceof OperationBusyError) || attempt >= 100) throw e
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
    }
  })
  queue = run.catch(() => {})
  return run
}

/** Short, unambiguous to read aloud, and not a secret. */
const CODE = /^[A-Z2-9]{6}$/
function newCode(taken: Set<string>): string {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
  for (;;) {
    const code = Array.from(crypto.randomBytes(6), (b) => alphabet[b % alphabet.length]).join('')
    if (!taken.has(code)) return code
  }
}

const clip = (text: string, max = 300): string => (text.length > max ? `${text.slice(0, max)}… (${text.length} characters)` : text)

/** What the person is asked to approve, one value per line. */
export function summarize(intent: ApprovalIntent): string {
  const lines = [`${intent.action} ${intent.titleId} (${intent.format})`]
  const walk = (value: unknown, name: string): void => {
    if (value === undefined) return
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const [k, v] of Object.entries(value)) walk(v, name ? `${name}.${k}` : k)
    } else {
      lines.push(`  ${name}: ${clip(typeof value === 'string' ? value : JSON.stringify(value))}`)
    }
  }
  walk(intent.values, '')
  if (intent.action === 'publish') lines.push('  Anything not listed goes live as it is saved in the draft now.')
  if (lines.length === 1) lines.push('  (no values: the action applies to the book as it is)')
  return lines.join('\n')
}

export class ApprovalRequiredError extends Error {
  readonly code = 'approval_required'
  readonly remedy: string
  constructor(readonly intent: ApprovalIntent, readonly approvalCode: string, readonly summary: string, detail: string) {
    super(
      [
        detail,
        '',
        summary,
        '',
        `This changes a live Amazon listing. To allow exactly this, once:`,
        `  npm run approve -- ${approvalCode}`,
        'then run the same command again. See docs/SECURITY-HARDENING.md',
      ].join('\n'),
    )
    this.name = 'ApprovalRequiredError'
    this.remedy = `npm run approve -- ${approvalCode}`
  }
}

const usable = (r: ApprovalRecord, print: string): boolean =>
  r.fingerprint === print && r.approvedAt !== null && r.usedAt === null && live(r)

/** Record the wish and explain why it was refused. */
function refuse(data: ApprovalsFile, intent: ApprovalIntent): ApprovalRequiredError {
  const print = fingerprint(intent)
  const same = data.records.filter((r) => r.fingerprint === print)
  const others = data.records.filter((r) => r.approvedAt && !r.usedAt && live(r) &&
    r.action === intent.action && r.titleId === intent.titleId && r.format === intent.format)
  const last = same.filter((r) => r.approvedAt).at(-1)
  const detail = last?.usedAt ? `Approval ${last.code} was already used at ${last.usedAt}. Each approval works once.`
    : last && !live(last) ? `Approval ${last.code} expired at ${last.expiresAt}.`
      : others.length > 0 ? `Approval ${others[0].code} covers this book but different values.`
        : 'Not approved yet.'

  let request = same.find((r) => !r.approvedAt && live(r))
  if (!request) {
    const now = Date.now()
    request = {
      code: newCode(new Set(data.records.map((r) => r.code))),
      action: intent.action,
      titleId: intent.titleId,
      format: intent.format,
      fingerprint: print,
      values: intent.values,
      requestedAt: new Date(now).toISOString(),
      approvedAt: null,
      expiresAt: new Date(now + REQUEST_TTL_MS).toISOString(),
      usedAt: null,
    }
    data.records.push(request)
  }
  return new ApprovalRequiredError(intent, request.code, summarize(intent), detail)
}

/** Register a request without performing anything, e.g. at the end of a dry run. */
export async function requestApproval(intent: ApprovalIntent): Promise<{ code: string; summary: string; approved: boolean }> {
  return exclusive(async (data) => {
    const print = fingerprint(intent)
    const ready = data.records.find((r) => usable(r, print))
    if (ready) return { code: ready.code, summary: summarize(intent), approved: true }
    const refusal = refuse(data, intent)
    await write(data)
    return { code: refusal.approvalCode, summary: refusal.summary, approved: false }
  })
}

/** Throw unless an approval is waiting. Does not spend it: callers fail before opening a browser. */
export async function peekApproval(intent: ApprovalIntent): Promise<void> {
  await exclusive(async (data) => {
    if (data.records.some((r) => usable(r, fingerprint(intent)))) return
    const error = refuse(data, intent)
    await write(data)
    throw error
  })
}

/**
 * Check several approvals at once, so a flow that needs two asks for both up front
 * instead of stopping halfway for the second.
 */
export async function peekApprovals(intents: ApprovalIntent[]): Promise<void> {
  const requests = []
  for (const intent of intents) requests.push({ intent, ...(await requestApproval(intent)) })
  const missing = requests.filter((r) => !r.approved)
  if (missing.length === 1) await peekApproval(missing[0].intent)
  if (missing.length > 1) {
    throw new ApprovalRequiredError(
      missing[0].intent,
      missing.map((r) => r.code).join(' '),
      missing.map((r) => `[${r.code}] ${r.summary}`).join('\n\n'),
      `${missing.length} separate approvals are needed.`,
    )
  }
}

/** Spend the approval, or throw ApprovalRequiredError. Called from writeGate.ts only. */
export async function consumeApproval(intent: ApprovalIntent): Promise<void> {
  await exclusive(async (data) => {
    const record = data.records.find((r) => usable(r, fingerprint(intent)))
    if (!record) {
      const error = refuse(data, intent)
      await write(data)
      throw error
    }
    record.usedAt = new Date().toISOString()
    await write(data)
  })
}

/** Turn a recorded request into an approval. Only scripts/kdp-approve.ts calls this. */
export async function approveRequest(code: string, ttlMs = DEFAULT_TTL_MS): Promise<ApprovalRecord> {
  if (!(ttlMs > 0) || ttlMs > MAX_TTL_MS) {
    throw new Error(`An approval lasts at most ${MAX_TTL_MS / 60_000} minutes.`)
  }
  return exclusive(async (data) => {
    const record = data.records.find((r) => r.code === code.trim().toUpperCase())
    if (!record) throw new Error(`No request with code ${code}. Run the command again to get a new code.`)
    if (record.usedAt) throw new Error(`Request ${record.code} was already approved and used.`)
    if (record.approvedAt) throw new Error(`Request ${record.code} is already approved until ${record.expiresAt}.`)
    if (!live(record)) throw new Error(`Request ${record.code} expired. Run the command again to get a new code.`)
    const now = Date.now()
    record.approvedAt = new Date(now).toISOString()
    record.expiresAt = new Date(now + ttlMs).toISOString()
    await write(data)
    return record
  })
}

/** Remove a request or an unused approval. */
export async function revokeRequest(code: string): Promise<ApprovalRecord> {
  return exclusive(async (data) => {
    const index = data.records.findIndex((r) => r.code === code.trim().toUpperCase() && !r.usedAt)
    if (index < 0) throw new Error(`No open request or approval with code ${code}.`)
    const [record] = data.records.splice(index, 1)
    await write(data)
    return record
  })
}

export async function listApprovals(): Promise<ApprovalRecord[]> {
  return (await read()).records
}
