/**
 * Offline proof that a write of a spec-driven command (Ads, Kindle, A+) needs an approval.
 * The real command runs on local pages that imitate Amazon's. For each: a dry run sends nothing
 * and prints a code, --confirm without the approval sends nothing, and with it the write goes
 * through once.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { type Fixture, openFixture, sessionDir } from './kdpFixture.js'

const { approveRequest, listApprovals } = await import('../../server/src/approvals.js')
const { COMMAND_GATE, runInContext } = await import('./command.js')

type Def = Parameters<typeof runInContext<any>>[0]
type Pages = Parameters<typeof openFixture>[1]
export type Setup = { pages: Pages; posts?: Record<string, string>; onSend?: (name: string, body: Record<string, string>) => void }
type Outcome = { result?: any; error?: any; writes: string[]; all: string[]; report: { approval?: { code: string; approved: boolean; summary: string }; blockedRequests?: string[] }; committed: string[] }

/** What runCommand() does around a command, minus the real browser session. */
export async function run(def: Def, raw: unknown, confirm: boolean, setup: Setup): Promise<Outcome> {
  const flags = { confirm, dryRun: !confirm, values: {} }
  const f: Fixture = await openFixture(confirm ? 'draft' : 'read', setup.pages, { posts: setup.posts, gate: COMMAND_GATE })
  f.context.on('request', (r) => {
    const name = new URL(r.url()).pathname.replace('/fixture/', '')
    if (r.method() !== 'GET') setup.onSend?.(name, JSON.parse(r.postData() || '{}'))
  })
  const outcome: Outcome = { writes: [], all: [], report: {}, committed: [] }
  try {
    outcome.result = await runInContext(def, def.validate(raw, flags), f.context, {
      flags, dryRun: !confirm, out: await fs.mkdtemp(path.join(sessionDir, 'out-')), log: () => {},
      committed: outcome.committed, requests: [], report: outcome.report,
    })
  } catch (e) { outcome.error = e } finally {
    outcome.all = f.writes()
    outcome.writes = outcome.all.filter((w) => !w.startsWith('/cb/create/'))
    await f.close()
  }
  return outcome
}

/** Approve what a dry run shows, then run live once. `meanwhile` gives the live run another account state. */
export async function approvedRun(def: Def, raw: Record<string, any>, setup: Setup, meanwhile = setup): Promise<Outcome> {
  const dry = await run(def, raw, false, setup)
  assert.equal(dry.error, undefined, String(dry.error?.stack))
  await approveRequest(dry.report.approval!.code)
  return run(def, raw, true, meanwhile)
}

/** The write was sent once and nothing proves what it did. */
export function assertUnknown(outcome: Outcome, writes: string[]): void {
  assert.equal(outcome.error?.code, 'outcome_unknown', String(outcome.error?.stack ?? JSON.stringify(outcome.result)))
  assert.match(outcome.error.message, /check the account by hand, do not repeat/)
  assert.deepEqual(outcome.writes, writes)
}

/** Dry run, unapproved run, approval for another value, approved run, second approved-less run. */
export async function proves(def: Def, raw: Record<string, any>, setup: () => Setup, sends: string[], options: { other?: Record<string, any>; shows?: RegExp } = {}) {
  const dry = await run(def, raw, false, setup())
  assert.equal(dry.error, undefined, String(dry.error?.stack))
  assert.deepEqual(dry.writes, [], 'a dry run sends nothing')
  assert.equal(dry.report.approval?.approved, false)
  if (options.shows) assert.match(dry.report.approval!.summary, options.shows)

  if (options.other) {
    const other = await run(def, options.other, false, setup())
    await approveRequest(other.report.approval!.code)
  }
  const refused = await run(def, raw, true, setup())
  assert.equal(refused.error?.code, 'approval_required', String(refused.error?.stack))
  assert.equal(refused.error.approvalCode, dry.report.approval!.code, 'the live run asks for what the dry run showed')
  assert.deepEqual(refused.writes, [], 'without the approval nothing is sent')
  assert.deepEqual(refused.committed, [])

  await approveRequest(dry.report.approval!.code)
  const live = await run(def, raw, true, setup())
  assert.equal(live.error, undefined, String(live.error?.stack))
  assert.deepEqual(live.writes, sends)
  const used = (await listApprovals()).find((r) => r.code === dry.report.approval!.code)
  assert.ok(used?.usedAt, 'spent')
  return live
}
