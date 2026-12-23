/**
 * Offline regression tests for the HTTP hardening: bind policy, Host / Origin /
 * token guards, the token file, the shared client, approvals and the dryRun default.
 *
 * Everything runs against 127.0.0.1 with a throw-away session directory that
 * holds no Amazon session, so a request that gets past the gate fails with
 * auth_required before any browser or network is touched.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { spawn } from 'node:child_process'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import express from 'express'

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kdp-authz-'))
process.env.KDP_SESSION_DIR = dir
process.env.KDP_APPROVALS_FILE = path.join(dir, 'approvals.json')
for (const k of ['KDP_API_TOKEN', 'KDP_BIND_HOST', 'KDP_CORS_ORIGINS', 'KDP_ALLOWED_HOSTS', 'KDP_ALLOW_NETWORK', 'KDP_API_URL']) delete process.env[k]

const { installGuards, parseHostHeader, setRuntimeToken } = await import('../server/src/httpAuth.js')
const { loadOrCreateApiToken } = await import('../server/src/apiToken.js')
const { approveRequest, consumeApproval, listApprovals, requestApproval, revokeRequest, ApprovalRequiredError } = await import('../server/src/approvals.js')
type Intent = Parameters<typeof consumeApproval>[0]

const TOKEN = 'correct-horse-battery-staple-0123456789'
const AUTH = { Authorization: `Bearer ${TOKEN}` }
const base = { apiToken: TOKEN, allowedOrigins: [] as string[] }
const { app, parsePricingUpdateBody, parsePublishBody, parseUpdateBody } = await import('../server/src/app.js')

type Res = { status: number; headers: http.IncomingHttpHeaders; body: any }

function request(
  port: number,
  method: string,
  url: string,
  opts: { headers?: Record<string, string>; json?: unknown } = {},
): Promise<Res> {
  return new Promise((resolve, reject) => {
    const payload = opts.json === undefined ? undefined : JSON.stringify(opts.json)
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: url,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...opts.headers,
        },
      },
      (res) => {
        let text = ''
        res.on('data', (c) => (text += c))
        res.on('end', () => {
          let body: unknown = text
          try { body = JSON.parse(text) } catch { /* not json */ }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body })
        })
      },
    )
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

async function serve(a: express.Express): Promise<{ port: number; close: () => Promise<void> }> {
  const server = http.createServer(a)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return {
    port: (server.address() as { port: number }).port,
    close: () => new Promise<void>((r) => server.close(() => r())),
  }
}

test.after(async () => { await fs.rm(dir, { recursive: true, force: true }) })

test('loopback only: the server has no network mode, and settings of the old one stop it', async () => {
  const start = (env: Record<string, string>) => run(['--import', 'tsx', 'server/src/index.ts'],
    { KDP_SESSION_DIR: path.join(dir, 'server'), KDP_SERVER_PORT: '0', ...env }, /listening on/)
  const old = { KDP_BIND_HOST: '0.0.0.0', KDP_ALLOW_NETWORK: 'behind-tls', KDP_API_TOKEN: TOKEN }
  const [refused, proxy, short, plain] = await Promise.all([
    start(old), start({ KDP_ALLOWED_HOSTS: 'kdp.example.org' }), start({ KDP_API_TOKEN: 'short' }), start({}),
  ])
  for (const r of [refused, proxy]) {
    assert.equal(r.code, 1, r.out)
    assert.match(r.err, /this machine only[\s\S]*SSH tunnel/)
    assert.equal(r.out.includes('listening'), false)
  }
  assert.equal(short.code, 1)
  assert.match(short.err, /at least 32/)
  assert.match(plain.out, /listening on http:\/\/127\.0\.0\.1:[1-9]\d*/, plain.err)
})

test('Host header: only exact host[:port] parses, so nothing can hide behind an IPv6 bracket', () => {
  assert.equal(parseHostHeader('[::1]:3001')?.name, '[::1]')
  assert.equal(parseHostHeader('LOCALHOST:3001')?.name, 'localhost')
  for (const bad of ['[::1].evil.example', '[::1]evil', '[::1]:3001.evil', '[::1]:80:80', '[evil]', '[::1', '::1', 'a b', 'localhost:99999', 'x@localhost', '']) {
    assert.equal(parseHostHeader(bad), null, bad)
  }
})

test('token file: created 0600, reused, replaced when others could read it, never through a link', async () => {
  const file = path.join(dir, 'tokens', 'api-token')
  const first = await loadOrCreateApiToken(file)
  assert.equal(first.created, true)
  assert.ok(first.token.length >= 43)
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600)
  assert.deepEqual(await loadOrCreateApiToken(file), { token: first.token, created: false })
  await fs.chmod(file, 0o644)
  const rotated = await loadOrCreateApiToken(file)
  assert.notEqual(rotated.token, first.token)
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600)
  await fs.rename(file, `${file}.real`)
  await fs.symlink(`${file}.real`, file)
  await assert.rejects(loadOrCreateApiToken(file), /symbolic link/)
})

test('guards: hostile Origin refused before the handler, no CORS reflection, rebinding Host refused', async () => {
  let handlerRuns = 0
  const a = express()
  installGuards(a, { ...base, allowedOrigins: ['http://ok.example'] })
  a.use(express.json())
  a.all('/x', (_req, res) => { handlerRuns++; res.json({ ok: true }) })
  const s = await serve(a)
  try {
    const evil = await request(s.port, 'POST', '/x', { headers: { Origin: 'https://evil.example' }, json: {} })
    assert.equal(evil.status, 403)
    assert.equal(evil.body.code, 'forbidden_origin')
    assert.equal(evil.headers['access-control-allow-origin'], undefined)
    assert.equal(handlerRuns, 0, 'handler must not run for a forbidden origin')

    const preflight = await request(s.port, 'OPTIONS', '/x', {
      headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' },
    })
    assert.equal(preflight.headers['access-control-allow-origin'], undefined)

    const ok = await request(s.port, 'GET', '/x', { headers: { Origin: 'http://ok.example', ...AUTH } })
    assert.equal(ok.status, 200)
    assert.equal(ok.headers['access-control-allow-origin'], 'http://ok.example')

    assert.equal((await request(s.port, 'GET', '/x', { headers: AUTH })).status, 200, 'no Origin (CLI) passes')

    const rebind = await request(s.port, 'GET', '/x', { headers: { Host: 'rebind.example' } })
    assert.equal(rebind.status, 403)
    assert.equal(rebind.body.code, 'forbidden_host')
    const suffix = await request(s.port, 'GET', '/x', { headers: { Host: '[::1].evil.example', ...AUTH } })
    assert.equal(suffix.body.code, 'forbidden_host')
    for (const host of ['localhost:3001', '127.0.0.1:3001', '[::1]:3001']) {
      assert.equal((await request(s.port, 'GET', '/x', { headers: { Host: host, ...AUTH } })).status, 200, host)
    }
    assert.equal(handlerRuns, 5)
  } finally { await s.close() }
})

test('guards: empty allowlist reflects no origin at all', async () => {
  const a = express()
  installGuards(a, base)
  a.get('/x', (_req, res) => res.json({ ok: true }))
  const s = await serve(a)
  try {
    const r = await request(s.port, 'GET', '/x', { headers: { Origin: 'https://evil.example' } })
    assert.equal(r.status, 403)
    assert.equal(r.headers['access-control-allow-origin'], undefined)
    assert.equal(r.headers['access-control-allow-credentials'], undefined)
  } finally { await s.close() }
})

test('guards: token required on every route, wrong/missing refused, other Host names too', async () => {
  const a = express()
  installGuards(a, base)
  a.get('/x', (_req, res) => res.json({ ok: true }))
  const s = await serve(a)
  try {
    assert.equal((await request(s.port, 'GET', '/x')).status, 401)
    assert.equal((await request(s.port, 'GET', '/x', { headers: { Authorization: 'Bearer nope' } })).status, 401)
    assert.equal((await request(s.port, 'GET', '/x', { headers: { Authorization: `Bearer ${TOKEN}` } })).status, 200)
    assert.equal((await request(s.port, 'GET', '/x', { headers: { 'X-KDP-Token': TOKEN } })).status, 200)
    const proxied = await request(s.port, 'GET', '/x', { headers: { Authorization: `Bearer ${TOKEN}`, Host: 'kdp.internal:8443' } })
    assert.equal(proxied.body.code, 'forbidden_host')
  } finally { await s.close() }

  // Without any configured token the server serves nobody, on loopback too.
  const open = express()
  installGuards(open, { ...base, apiToken: '' })
  open.get('/x', (_req, res) => res.json({ ok: true }))
  const o = await serve(open)
  try {
    for (const headers of [{}, { Authorization: 'Bearer ' }, { 'X-KDP-Token': '' }] as Record<string, string>[]) {
      assert.equal((await request(o.port, 'GET', '/x', { headers })).status, 401)
    }
  } finally { await o.close() }
})

test('approvals: bound to action, title, format and values; single-use, expiring, race-free', async () => {
  const fail = (p: Promise<unknown>, re: RegExp) => assert.rejects(p, (e: Error) => e instanceof ApprovalRequiredError && re.test(e.message))
  const intent = (over: Partial<Intent> = {}): Intent => ({ action: 'publish', titleId: 'B0AAAA', format: 'paperback', values: { pricing: { listPriceUsd: '9.99', territory: 'worldwide' } }, ...over })
  const code = async (i: Intent) => (await requestApproval(i)).code

  await fail(consumeApproval(intent()), /Not approved yet/)
  await approveRequest(await code(intent()))
  await fail(consumeApproval(intent({ action: 'delete' })), /Not approved/)
  await fail(consumeApproval(intent({ titleId: 'B0BBBB' })), /Not approved/)
  await fail(consumeApproval(intent({ format: 'kindle' })), /Not approved/)
  await fail(consumeApproval(intent({ values: { pricing: { listPriceUsd: '0.99', territory: 'worldwide' } } })), /different values/)
  await fail(consumeApproval(intent({ values: {} })), /different values/)
  // Key order is not a difference.
  await consumeApproval(intent({ values: { pricing: { territory: 'worldwide', listPriceUsd: '9.99' } } }))
  await fail(consumeApproval(intent()), /already used/)

  const short = intent({ titleId: 'B0CCCC' })
  await approveRequest(await code(short), 20)
  await new Promise((r) => setTimeout(r, 60))
  await fail(consumeApproval(short), /expired/)
  await assert.rejects(approveRequest(await code(short), 24 * 60 * 60 * 1000), /at most 120 minutes/)

  const gone = intent({ titleId: 'B0EEEE' })
  await approveRequest(await code(gone))
  await revokeRequest((await listApprovals()).find((r) => r.titleId === 'B0EEEE')!.code)
  await fail(consumeApproval(gone), /Not approved/)

  // Ten simultaneous spends of one approval: exactly one may win.
  const race = intent({ titleId: 'B0DDDD' })
  await approveRequest(await code(race))
  const results = await Promise.allSettled(Array.from({ length: 10 }, () => consumeApproval(race)))
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)

  // Values edited in the file after the person read them do not become approved.
  const file = process.env.KDP_APPROVALS_FILE!
  const forged = await code(intent({ titleId: 'B0FFFF' }))
  const data = JSON.parse(await fs.readFile(file, 'utf8'))
  data.records.find((r: { code: string }) => r.code === forged).values = { pricing: { listPriceUsd: '1.00' } }
  await fs.writeFile(file, JSON.stringify(data))
  await assert.rejects(approveRequest(forged), /altered/)
  await fs.unlink(file)
  await code(intent())
  assert.equal((await fs.stat(file)).mode & 0o077, 0, 'approvals file must be private')
})

test('approvals file: anything but a private regular file with valid records is refused, not read as empty', async () => {
  const file = process.env.KDP_APPROVALS_FILE!
  const intent: Intent = { action: 'archive', titleId: 'B0FAKE0010', format: 'paperback', values: {} }
  await fs.rm(file, { force: true })
  await approveRequest((await requestApproval(intent)).code)
  const good = await fs.readFile(file, 'utf8')
  const refused = async (why: RegExp, what: string) => {
    const before = await fs.lstat(file)
    for (const use of [() => listApprovals(), () => consumeApproval(intent), () => requestApproval(intent)]) {
      await assert.rejects(use(), (e: Error & { code?: string }) => e.code === 'approvals_invalid' && why.test(e.message), what)
    }
    assert.equal((await fs.lstat(file)).ino, before.ino, `${what}: left as it is`)
    await fs.rm(file, { recursive: true, force: true })
  }

  await fs.rename(file, `${file}.real`)
  await fs.symlink(`${file}.real`, file)
  await refused(/symbolic link/, 'link')
  await fs.mkdir(file)
  await refused(/regular file/, 'directory')
  for (const mode of [0o644, 0o620, 0o606]) {
    await fs.writeFile(file, good)
    await fs.chmod(file, mode)
    await refused(/other users/, mode.toString(8))
  }

  const put = async (text: string) => { await fs.writeFile(file, text, { mode: 0o600 }) }
  const record = () => JSON.parse(good) as { version: number; records: Array<Record<string, unknown>> }
  const broken: Array<[string, string]> = [
    ['garbage', '{"version":2,'], ['empty', ''], ['old version', '{"version":1,"tickets":[]}'], ['no records', '{"version":2}'],
  ]
  const later = new Date(Date.now() + 90 * 24 * 3600_000).toISOString()
  for (const [field, value] of [['code', 'x'], ['action', 'anything'], ['titleId', 5], ['format', null], ['values', []],
    ['fingerprint', 'f'.repeat(64)], ['approvedAt', true], ['approvedAt', 'soon'], ['usedAt', undefined], ['expiresAt', later],
    ['titleId', 'B0FAKE0011']] as const) {
    const data = record()
    data.records[0][field] = value
    broken.push([`${field}=${String(value)}`, JSON.stringify(data)])
  }
  const twice = record()
  twice.records.push(twice.records[0])
  broken.push(['same code twice', JSON.stringify(twice)])
  for (const [what, text] of broken) { await put(text); await refused(/not a valid approvals file|altered/, what) }

  for (const mode of [0o777, 0o720]) {
    await put(good)
    await fs.chmod(dir, mode)
    try { await refused(/Other users can write/, `directory ${mode.toString(8)}`) } finally { await fs.chmod(dir, 0o700) }
  }

  await put(good)
  await consumeApproval(intent)
  // The lock file is not followed through a link either.
  await fs.rm(`${file}.lock`)
  await fs.symlink(path.join(dir, 'elsewhere'), `${file}.lock`)
  await assert.rejects(requestApproval(intent), /symbolic link/)
  await assert.rejects(fs.stat(path.join(dir, 'elsewhere')))
  await fs.rm(`${file}.lock`)
})

test('real app: no token no answer; destructive routes need an approval, which survives a failure before the click', async () => {
  const s = await serve(app)
  const post = (url: string, json: unknown, headers: Record<string, string> = AUTH) => request(s.port, 'POST', url, { json, headers })
  try {
    assert.equal((await post('/api/kdp/titles/delete', {}, {})).status, 401, 'nothing configured yet')
    setRuntimeToken(TOKEN)
    assert.equal((await post('/api/kdp/titles/delete', {}, {})).status, 401)
    assert.equal((await request(s.port, 'GET', '/api/kdp/health')).status, 401, 'health too')

    const body = { titleId: 'B0FAKE0001', format: 'paperback' }
    for (const action of ['delete', 'unpublish', 'archive']) {
      const r = await post(`/api/kdp/titles/${action}`, { ...body, approval: 'old-style-token' })
      assert.equal(r.status, 403, action)
      assert.equal(r.body.code, 'approval_required')
      assert.equal(r.body.remedy, `npm run approve -- ${r.body.approvalCode}`)
      assert.match(r.body.summary, new RegExp(`${action} B0FAKE0001 \\(paperback\\)`))
    }
    const refused = await post('/api/kdp/titles/delete', body)
    await approveRequest(refused.body.approvalCode)
    for (let i = 0; i < 2; i++) {
      const passed = await post('/api/kdp/titles/delete', body)
      assert.equal(passed.status, 401, 'approved, then stopped by the missing Amazon session (no browser started)')
      assert.equal(passed.body.code, 'auth_required')
    }

    const evil = await post('/api/kdp/titles/delete', body, { ...AUTH, Origin: 'https://evil.example' })
    assert.equal(evil.body.code, 'forbidden_origin')
    assert.equal(evil.headers['access-control-allow-origin'], undefined)
  } finally { await s.close() }
})

test('real app: publish, create and categories', async () => {
  setRuntimeToken(TOKEN)
  const s = await serve(app)
  const post = (url: string, json: unknown) => request(s.port, 'POST', url, { json, headers: AUTH })
  const spec = { format: 'paperback', titleId: 'B0FAKE0002', publish: true, pricing: { listPriceUsd: '9.99' } }
  try {
    // The approval is for the draft as KDP shows it, so without a session there is nothing to approve.
    assert.equal((await post('/api/kdp/publish', { ...spec, dryRun: false })).body.code, 'auth_required')
    for (const [bad, why] of [
      [{ ...spec, create: true, dryRun: false }, /not both/],
      [{ ...spec, titleId: undefined, create: true, dryRun: false }, /run that creates it/],
      [{ ...spec, titleId: undefined, dryRun: false }, /titleId is required/],
      [{ ...spec, pricing: undefined, dryRun: false }, /listPriceUsd/],
      [{ ...spec, content: { printSettings: { trimWidth: 8 } } }, /printSettings/],
    ] as const) {
      const r = await post('/api/kdp/publish', bad)
      assert.equal(r.status, 400)
      assert.match(r.body.error, why)
    }
    // Neither a dry run nor a draft save needs an approval; both stop at the absent session.
    assert.equal((await post('/api/kdp/publish', spec)).body.code, 'auth_required')
    assert.equal((await post('/api/kdp/publish', { ...spec, publish: false, dryRun: false })).body.code, 'auth_required')
    // Missing dryRun creates nothing and opens no browser.
    assert.deepEqual((await post('/api/kdp/titles/create', { format: 'kindle' })).body, { dryRun: true, titleId: null, url: null })
    assert.equal((await post('/api/kdp/titles/create', { format: 'kindle', dryRun: false })).body.code, 'auth_required')
    const printed = parsePublishBody({ ...spec, content: { printSettings: { trimWidthIn: 8.5 } } })
    assert.deepEqual((printed as { content: unknown }).content, { printSettings: { trimWidthIn: 8.5 } })
  } finally { await s.close() }
})

/** Run a script as a user would, against a stub or the real app. */
function run(args: string[], env: Record<string, string>, stopAt?: RegExp): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (c) => { out += c; if (stopAt?.test(out)) child.kill() })
    child.stderr.on('data', (c) => (err += c))
    child.on('close', (code) => resolve({ code, out, err }))
  })
}

test('scripts: documented usage works with the token file, over IPv6 too, and prints no secret', async () => {
  const token = (await loadOrCreateApiToken(path.join(dir, 'api-token'))).token
  setRuntimeToken(token)
  const got: Array<{ url: string; body: any; auth?: string }> = []
  const a = express()
  installGuards(a, { ...base, apiToken: token })
  a.use(express.json())
  a.all(/.*/, (req, res) => { got.push({ url: req.url, body: req.body, auth: req.get('authorization') }); res.json({ dryRun: req.body?.dryRun, success: true, saved: true, published: true, errors: [], approvals: [{ code: 'ABC234', approved: false, summary: 'publish X' }] }) })
  const v6 = http.createServer(a)
  await new Promise<void>((r) => v6.listen(0, '::1', r))
  const url = { KDP_API_URL: `http://[::1]:${(v6.address() as { port: number }).port}` }
  const spec = path.join(dir, 'spec.json')
  await fs.writeFile(spec, JSON.stringify({ format: 'paperback', titleId: 'B0FAKE0003', dryRun: false }))
  const held = path.join(dir, 'held.json')
  await fs.writeFile(held, JSON.stringify({ dryRun: true, updates: [{ titleId: 'B0FAKE0003', format: 'paperback', changes: { title: 'T' } }] }))
  const updates = path.join(dir, 'updates.json')
  await fs.writeFile(updates, JSON.stringify({ dryRun: false, updates: [{ titleId: 'B0FAKE0003', format: 'paperback', changes: { title: 'T' } }] }))
  try {
    const cases: Array<[string[], string, unknown]> = [
      [['scripts/kdp-cli.mjs', 'publish', spec], '/api/kdp/publish', true],
      [['scripts/kdp-cli.mjs', 'publish', spec, '--live'], '/api/kdp/publish', false],
      [['scripts/kdp-cli.mjs', 'publish', '--live', spec], '/api/kdp/publish', false],
      [['scripts/kdp-cli.mjs', 'publish', held, '--live'], '/api/kdp/publish', true],
      [['scripts/update-kdp-metadata.mjs', updates], '/api/kdp/metadata/update', true],
      [['scripts/update-kdp-metadata.mjs', updates, '--live'], '/api/kdp/metadata/update', false],
      [['scripts/update-kdp-metadata.mjs', held, '--live'], '/api/kdp/metadata/update', true],
      [['scripts/kdp-cli.mjs', 'title-create', 'paperback'], '/api/kdp/titles/create', true],
      [['scripts/kdp-cli.mjs', 'title-delete', 'B0FAKE0003', 'paperback'], '/api/kdp/titles/delete', undefined],
      [['scripts/kdp-cli.mjs', 'api', 'POST', '/api/kdp/pricing/update', '{"dryRun":true}'], '/api/kdp/pricing/update', true],
      [['scripts/kdp-cli.mjs', 'title-archive', 'B0FAKE0003', 'paperback'], '/api/kdp/titles/archive', undefined],
    ]
    const runs = await Promise.all(cases.map(([args]) => run(args, url)))
    cases.forEach(([args, , ], i) => {
      assert.equal(runs[i].code, 0, `${args.join(' ')}: ${runs[i].err}`)
      assert.equal((runs[i].out + runs[i].err).includes(token), false)
    })
    assert.ok(got.every((r) => r.auth === `Bearer ${token}`))
    const seen = got.map((r) => `${r.url} ${r.body.dryRun}`).sort()
    assert.deepEqual(seen, cases.map(([, path_, dry]) => `${path_} ${dry}`).sort())

    // Wrong usage says so and sends nothing.
    const before = got.length
    for (const args of [['scripts/kdp-cli.mjs', 'publish'], ['scripts/kdp-cli.mjs', 'publish', spec, '--approval', 'x']]) {
      const r = await run(args, url)
      assert.equal(r.code, 2)
      assert.match(r.err, /Usage: npm run publish:book/)
    }
    assert.equal(got.length, before)
  } finally { await new Promise<void>((r) => v6.close(() => r())) }
})

test('scripts: exit code 0 only when the answer says it was done; a lost answer is an unknown outcome', async () => {
  const token = (await loadOrCreateApiToken(path.join(dir, 'api-token'))).token
  setRuntimeToken(token)
  let answer: unknown = {}
  const a = express()
  installGuards(a, { ...base, apiToken: token })
  a.use(express.json())
  a.all(/.*/, (req, res) => {
    if (answer === 'hang up') return void req.socket.destroy()
    if (answer === 'cut off') { res.writeHead(200, { 'Content-Length': 500 }); res.write('{"published":'); return void setTimeout(() => req.socket.destroy(), 20) }
    if (answer === 'no JSON') return void res.end('<html>')
    res.json(answer)
  })
  const s = await serve(a)
  const url = { KDP_API_URL: `http://127.0.0.1:${s.port}` }
  const file = async (name: string, json: unknown) => { await fs.writeFile(path.join(dir, name), JSON.stringify(json)); return path.join(dir, name) }
  const update = { titleId: 'B0FAKE0003', format: 'paperback', changes: { title: 'T' } }
  const publish = ['scripts/kdp-cli.mjs', 'publish', await file('live.json', { format: 'paperback', titleId: 'B0FAKE0003', publish: true }), '--live']
  const metadata = ['scripts/update-kdp-metadata.mjs', await file('one.json', { updates: [update] }), '--live']
  const batch = ['scripts/update-kdp-metadata.mjs', await file('two.json', { updates: [update, update] }), '--live']
  const create = ['scripts/kdp-cli.mjs', 'title-create', 'paperback', '--live']
  const raw = ['scripts/kdp-cli.mjs', 'api', 'POST', '/api/kdp/pricing/update', '{"dryRun":false}']
  const done = { dryRun: false, errors: [] }
  try {
    const cases: Array<[unknown, string[], number]> = [
      [{ ...done, published: true }, publish, 0],
      [{ ...done, published: false }, publish, 1],
      [{ ...done, published: true, errors: ['x'] }, publish, 1],
      [{ dryRun: true, errors: [] }, publish, 1],
      [{ ...done, saved: true }, metadata, 0],
      [{ ...done, saved: false }, metadata, 1],
      [{ ...done, results: [{ saved: true, dryRun: false }], failed: 0 }, batch, 0],
      [{ ...done, results: [{ saved: true, dryRun: false }, { saved: false, dryRun: false }], failed: 0 }, batch, 1],
      [{ ...done, results: [], failed: 0, code: 'outcome_unknown' }, batch, 1],
      [{ ...done, titleId: 'B0FAKE0004' }, create, 0],
      [{ ...done, titleId: null }, create, 1],
      [{ ...done, saved: true }, raw, 0],
      [{ ...done, saved: false, errors: ['x'] }, raw, 1],
      [{}, raw, 1],
    ]
    for (const [given, args, code] of cases) {
      answer = given
      const r = await run(args, url)
      assert.equal(r.code, code, `${args.slice(1, 3).join(' ')} ${JSON.stringify(given)}: ${r.err}`)
    }
    for (const lost of ['hang up', 'cut off', 'no JSON']) {
      answer = lost
      const r = await run(publish, url)
      assert.equal(r.code, 1)
      assert.match(r.err, /outcome_unknown.*check the account by hand, do not repeat/, lost)
    }
    answer = 'hang up'
    assert.equal((await run(['scripts/kdp-cli.mjs', 'status'], url)).err.includes('outcome_unknown'), false, 'a read changes nothing')
  } finally { await s.close() }
})

test('client: the token never goes to a stranger on the port, nor to another machine', async () => {
  await loadOrCreateApiToken(path.join(dir, 'api-token'))
  const headers: http.IncomingHttpHeaders[] = []
  const squatter = http.createServer((req, res) => { headers.push(req.headers); res.setHeader('Content-Type', 'application/json'); res.end('{"proof":"00","ok":true}') })
  await new Promise<void>((r) => squatter.listen(0, '127.0.0.1', r))
  const port = (squatter.address() as { port: number }).port
  try {
    const r = await run(['scripts/kdp-cli.mjs', 'status'], { KDP_API_URL: `http://127.0.0.1:${port}` })
    assert.equal(r.code, 1)
    assert.match(r.err, /does not know this user's API token/)
    assert.equal(headers.length, 1, 'only the challenge was sent')
    assert.equal(headers[0].authorization, undefined)
    // A program on ::1 is not reached through the name "localhost".
    const other = http.createServer((req, res) => { headers.push(req.headers); res.end('{}') })
    await new Promise<void>((r) => other.listen(0, '::1', r))
    const named = await run(['scripts/kdp-cli.mjs', 'status'], { KDP_API_URL: `http://localhost:${(other.address() as { port: number }).port}` })
    await new Promise<void>((r) => other.close(() => r()))
    assert.match(named.err, /No KDP server at http:\/\/127\.0\.0\.1/)
    assert.equal(headers.length, 1)
    const far = await run(['scripts/kdp-cli.mjs', 'status'], { KDP_API_URL: 'http://192.0.2.1:3001' })
    assert.match(far.err, /SSH tunnel/)
    const tls = await run(['scripts/kdp-cli.mjs', 'status'], { KDP_API_URL: 'https://kdp.example.org' })
    assert.match(tls.err, /SSH tunnel/)
  } finally { await new Promise<void>((r) => squatter.close(() => r())) }
})

test('approve command: approves by code, shows the values, refuses nonsense', async () => {
  const cli = (...args: string[]) => run(['node_modules/tsx/dist/cli.mjs', 'scripts/kdp-approve.ts', ...args], {})
  const intent: Intent = { action: 'publish', titleId: 'B0FAKE0009', format: 'kindle', values: { pricing: { listPriceUsd: '4.99' } } }
  const { code } = await requestApproval(intent)
  const [shown, wrong, long] = await Promise.all([cli('show', code), cli('delete', 'B0FAKE0009', 'kindle'), cli(code, '--ttl', '9999')])
  assert.match(shown.out, /waiting for approval[\s\S]*listPriceUsd: 4\.99/)
  assert.equal(wrong.code, 2)
  assert.equal(long.code, 2)
  const ok = await cli(code.toLowerCase())
  assert.equal(ok.code, 0, ok.err)
  assert.match(ok.out, /Approved [A-Z0-9]{6} once, until/)
  await consumeApproval(intent)
})

test('dryRun defaults to true unless the caller sends boolean false', () => {
  const change = { changes: { title: 'T' }, titleId: 'B0X', format: 'paperback' }
  const price = { changes: { listPriceUsd: '9.99' }, titleId: 'B0X', format: 'paperback' }
  const dry = (v: unknown) => (v as { dryRun: boolean }).dryRun
  assert.equal(dry(parseUpdateBody(change)), true)
  assert.equal(dry(parseUpdateBody({ ...change, dryRun: true })), true)
  assert.equal(dry(parseUpdateBody({ ...change, dryRun: 'false' })), true, 'string "false" is not boolean false')
  assert.equal(dry(parseUpdateBody({ ...change, dryRun: 0 })), true)
  assert.equal(dry(parseUpdateBody({ ...change, dryRun: false })), false)
  assert.equal(dry(parsePricingUpdateBody(price)), true)
  assert.equal(dry(parsePricingUpdateBody({ ...price, dryRun: false })), false)
  assert.equal(dry(parsePublishBody({ format: 'paperback', titleId: 'B0X', dryRun: 'false' })), true)
  assert.equal(dry(parsePublishBody({ format: 'paperback', titleId: 'B0X' })), true)
  assert.equal(dry(parsePublishBody({ format: 'paperback', titleId: 'B0X', dryRun: false })), false)
})

test('no inline `dryRun === true` is left in the routes (batch and upload routes parse inline)', async () => {
  const src = await fs.readFile(new URL('../server/src/app.ts', import.meta.url), 'utf8')
  assert.equal(/dryRun\s*===\s*true/.test(src), false)
  assert.equal((src.match(/dryRun !== false/g) ?? []).length >= 7, true)
})
