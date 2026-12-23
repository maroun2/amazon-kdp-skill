/**
 * runCommand() itself, on local pages instead of the saved session: what a command
 * reports after its first approved click, and how the process ends.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { after, test } from 'node:test'
import { closeAll, openFixture, sessionDir, shell } from './lib/kdpFixture.js'

process.env.KDP_BUSY_WAIT_MS = '0'
const { approveRequest } = await import('../server/src/approvals.js')
const { CmdError, runCommand } = await import('./lib/command.js')

after(closeAll)

type Def = Parameters<typeof runCommand<{ price: string }>>[0]
type Session = NonNullable<Parameters<typeof runCommand>[2]>
type Ending = () => Promise<Record<string, unknown>>

/** A command that presses one button and then ends as told. Returns what the process would report. */
async function press(price: string, ending: Ending, args: string[] = ['--confirm']) {
  let clicks = 0
  let attempts = 0
  const def: Def = {
    name: 'test:press', kind: 'write', browser: 'session', service: 'reports', usage: '', validate: (raw) => raw as { price: string },
    run: async ({ page, spec, authorize, commit, dryRun }) => {
      attempts++
      await page.goto('https://kdp.amazon.com/fixture')
      await authorize({ action: 'ads-launch', titleId: 'B0EXAMPLE1', format: 'ads', values: { price: spec.price } }, ['Launch'])
      if (dryRun) return {}
      await commit('Launch', page.getByRole('button'), /^launch campaign$/i)
      return ending()
    },
  }
  const session: Session = async (fn, _launch, _options, access = 'read', gate) => {
    const f = await openFixture(access, { '/fixture': shell(`<button onclick="send('launch')">Launch campaign</button>`) }, { gate })
    try { return await fn(f.context) } finally { clicks += f.writes().length; await f.close() }
  }
  const out = await fs.mkdtemp(path.join(sessionDir, 'run-'))
  const spec = path.join(out, 'spec.json')
  await fs.writeFile(spec, JSON.stringify({ price }))
  const { log, error } = console
  let printed = ''
  console.log = (line: string) => { printed = line }
  console.error = () => {}
  try { await runCommand(def, [spec, '--out', out, ...args], session) } finally { Object.assign(console, { log, error }) }
  const exitCode = process.exitCode ?? 0
  process.exitCode = 0
  return { result: JSON.parse(printed), exitCode, clicks, attempts }
}

test('after an approved click only proof counts as success; the run ends nonzero and is not repeated', async () => {
  const endings: Record<string, Ending> = {
    'no proof': async () => ({ campaignId: null }),
    'a read-back that fails': async () => { throw new CmdError('page_not_ready', 'campaign page did not load.') },
    'signed out meanwhile': async () => { throw Object.assign(new Error('Sign in again.'), { code: 'auth_required' }) },
    'a busy session': async () => { throw Object.assign(new Error('Session is busy.'), { code: 'operation_busy' }) },
  }
  for (const [name, ending] of Object.entries(endings)) {
    const dry = await press(name, ending, [])
    assert.equal(dry.exitCode, 0, JSON.stringify(dry.result))
    await approveRequest(dry.result.approval.code)
    const { result, exitCode, clicks, attempts } = await press(name, ending)
    assert.deepEqual([result.ok, result.code, exitCode, clicks, attempts], [false, 'outcome_unknown', 1, 1, 1], `${name}: ${JSON.stringify(result)}`)
    assert.match(result.error, /check the account by hand, do not repeat/)
    assert.deepEqual(result.committed, ['Launch'])
  }
  const proven: Ending = async () => ({ proof: 'the new campaign shows this price' })
  const dry = await press('proven', proven, [])
  await approveRequest(dry.result.approval.code)
  const { result, exitCode, clicks } = await press('proven', proven)
  assert.deepEqual([result.ok, exitCode, clicks], [true, 0, 1], JSON.stringify(result))
})
