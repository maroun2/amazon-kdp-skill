/**
 * Offline regression tests for the HTTP hardening: loopback bind policy, Host /
 * Origin / token guards, one-shot approval tickets and the dryRun default.
 *
 * Everything runs against 127.0.0.1 with a throw-away session directory that
 * holds no Amazon session, so a request that gets past the gate fails with
 * auth_required before any browser or network is touched.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import express from 'express'

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kdp-authz-'))
process.env.KDP_SESSION_DIR = dir
process.env.KDP_APPROVALS_FILE = path.join(dir, 'approvals.json')
for (const k of ['KDP_API_TOKEN', 'KDP_BIND_HOST', 'KDP_CORS_ORIGINS', 'KDP_ALLOWED_HOSTS']) delete process.env[k]

const { assertSafeBindConfig, installGuards, isLoopbackBind } = await import('../server/src/httpAuth.js')
const { consumeApproval, mintApproval, ApprovalRequiredError } = await import('../server/src/approvals.js')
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

test('bind policy: loopback by default, network bind needs a token', () => {
  for (const h of ['127.0.0.1', '127.0.0.5', 'localhost', '::1']) assert.equal(isLoopbackBind(h), true, h)
  for (const h of ['0.0.0.0', '::', '192.168.1.5', '203.0.113.7']) assert.equal(isLoopbackBind(h), false, h)
  const base = { allowedOrigins: [], allowedHosts: [] }
  assert.throws(() => assertSafeBindConfig({ ...base, bindHost: '0.0.0.0', apiToken: '' }), /Refusing to start/)
  assert.throws(() => assertSafeBindConfig({ ...base, bindHost: '::', apiToken: '' }), /Refusing to start/)
  assert.doesNotThrow(() => assertSafeBindConfig({ ...base, bindHost: '0.0.0.0', apiToken: 'secret' }))
  assert.doesNotThrow(() => assertSafeBindConfig({ ...base, bindHost: '127.0.0.1', apiToken: '' }))
})

test('guards: hostile Origin refused before the handler, no CORS reflection, rebinding Host refused', async () => {
  let handlerRuns = 0
  const a = express()
  installGuards(a, { bindHost: '127.0.0.1', apiToken: '', allowedOrigins: ['http://ok.example'], allowedHosts: [] })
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

    const ok = await request(s.port, 'GET', '/x', { headers: { Origin: 'http://ok.example' } })
    assert.equal(ok.status, 200)
    assert.equal(ok.headers['access-control-allow-origin'], 'http://ok.example')

    assert.equal((await request(s.port, 'GET', '/x')).status, 200, 'no Origin (CLI) passes')

    const rebind = await request(s.port, 'GET', '/x', { headers: { Host: 'rebind.example' } })
    assert.equal(rebind.status, 403)
    assert.equal(rebind.body.code, 'forbidden_host')
    for (const host of ['localhost:3001', '127.0.0.1:3001', '[::1]:3001']) {
      assert.equal((await request(s.port, 'GET', '/x', { headers: { Host: host } })).status, 200, host)
    }
    assert.equal(handlerRuns, 5)
  } finally { await s.close() }
})

test('guards: empty allowlist reflects no origin at all', async () => {
  const a = express()
  installGuards(a, { bindHost: '127.0.0.1', apiToken: '', allowedOrigins: [], allowedHosts: [] })
  a.get('/x', (_req, res) => res.json({ ok: true }))
  const s = await serve(a)
  try {
    const r = await request(s.port, 'GET', '/x', { headers: { Origin: 'https://evil.example' } })
    assert.equal(r.status, 403)
    assert.equal(r.headers['access-control-allow-origin'], undefined)
    assert.equal(r.headers['access-control-allow-credentials'], undefined)
  } finally { await s.close() }
})

test('guards: token required on every route, wrong/missing refused, KDP_ALLOWED_HOSTS honoured', async () => {
  const a = express()
  installGuards(a, { bindHost: '127.0.0.1', apiToken: 'correct-horse', allowedOrigins: [], allowedHosts: ['kdp.internal'] })
  a.get('/x', (_req, res) => res.json({ ok: true }))
  const s = await serve(a)
  try {
    assert.equal((await request(s.port, 'GET', '/x')).status, 401)
    assert.equal((await request(s.port, 'GET', '/x', { headers: { Authorization: 'Bearer nope' } })).status, 401)
    assert.equal((await request(s.port, 'GET', '/x', { headers: { Authorization: 'Bearer correct-horse' } })).status, 200)
    assert.equal((await request(s.port, 'GET', '/x', { headers: { 'X-KDP-Token': 'correct-horse' } })).status, 200)
    const proxied = await request(s.port, 'GET', '/x', { headers: { Authorization: 'Bearer correct-horse', Host: 'kdp.internal:8443' } })
    assert.equal(proxied.status, 200)
  } finally { await s.close() }
})

test('approval tickets: scoped, single-use, expiring, race-free', async () => {
  const fail = (p: Promise<unknown>, re: RegExp) => assert.rejects(p, (e: Error) => e instanceof ApprovalRequiredError && re.test(e.message))

  await fail(consumeApproval({ action: 'delete', titleId: 'B0AAAA', format: 'paperback', token: undefined }), /No approval ticket/)
  await fail(consumeApproval({ action: 'delete', titleId: 'B0AAAA', format: 'paperback', token: 'bogus' }), /Unknown/)

  const t = await mintApproval({ action: 'delete', titleId: 'B0AAAA', format: 'paperback' })
  await fail(consumeApproval({ action: 'archive', titleId: 'B0AAAA', format: 'paperback', token: t.token }), /do not transfer/)
  await fail(consumeApproval({ action: 'delete', titleId: 'B0BBBB', format: 'paperback', token: t.token }), /do not transfer/)
  await fail(consumeApproval({ action: 'delete', titleId: 'B0AAAA', format: 'kindle', token: t.token }), /do not transfer/)
  await consumeApproval({ action: 'delete', titleId: 'B0AAAA', format: 'paperback', token: t.token })
  await fail(consumeApproval({ action: 'delete', titleId: 'B0AAAA', format: 'paperback', token: t.token }), /already used/)

  const short = await mintApproval({ action: 'unpublish', titleId: 'B0CCCC', format: 'kindle', ttlMs: 20 })
  await new Promise((r) => setTimeout(r, 60))
  await fail(consumeApproval({ action: 'unpublish', titleId: 'B0CCCC', format: 'kindle', token: short.token }), /expired/)

  // Ten simultaneous spends of one ticket: exactly one may win.
  const race = await mintApproval({ action: 'delete', titleId: 'B0DDDD', format: 'paperback' })
  const results = await Promise.allSettled(
    Array.from({ length: 10 }, () =>
      consumeApproval({ action: 'delete', titleId: 'B0DDDD', format: 'paperback', token: race.token }),
    ),
  )
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)

  // Concurrent mints must not lose each other (shared-array / lost-update regressions).
  const minted = await Promise.all(
    Array.from({ length: 8 }, (_, i) => mintApproval({ action: 'delete', titleId: `B0M${i}`, format: 'paperback' })),
  )
  for (const [i, m] of minted.entries()) {
    await consumeApproval({ action: 'delete', titleId: `B0M${i}`, format: 'paperback', token: m.token })
  }
  const stat = await fs.stat(process.env.KDP_APPROVALS_FILE!)
  assert.equal(stat.mode & 0o077, 0, 'ticket file must be private')
})

test('real app: destructive routes demand a ticket; a valid ticket reaches the KDP layer and stops at auth', async () => {
  const s = await serve(app)
  try {
    for (const action of ['delete', 'unpublish', 'archive']) {
      const r = await request(s.port, 'POST', `/api/kdp/titles/${action}`, { json: { titleId: 'B0FAKE0001', format: 'paperback' } })
      assert.equal(r.status, 403, action)
      assert.equal(r.body.code, 'approval_required')
      assert.equal(r.body.remedy, `npm run approve -- ${action} B0FAKE0001 paperback`)
    }

    const other = await mintApproval({ action: 'delete', titleId: 'B0OTHER', format: 'paperback' })
    const wrongBook = await request(s.port, 'POST', '/api/kdp/titles/delete', {
      json: { titleId: 'B0FAKE0001', format: 'paperback', approval: other.token },
    })
    assert.equal(wrongBook.status, 403)

    const t = await mintApproval({ action: 'delete', titleId: 'B0FAKE0001', format: 'paperback' })
    const body = { titleId: 'B0FAKE0001', format: 'paperback', approval: t.token }
    const passed = await request(s.port, 'POST', '/api/kdp/titles/delete', { json: body })
    assert.equal(passed.status, 401, 'past the gate, stopped by the missing Amazon session (no browser started)')
    assert.equal(passed.body.code, 'auth_required')
    const replay = await request(s.port, 'POST', '/api/kdp/titles/delete', { json: body })
    assert.equal(replay.status, 403, 'ticket is spent even though the action failed')
    assert.match(replay.body.error, /already used/)

    // Hostile browser origin never reaches a handler on the real app.
    const evil = await request(s.port, 'POST', '/api/kdp/titles/delete', {
      headers: { Origin: 'https://evil.example' }, json: { titleId: 'B0FAKE0001', format: 'paperback' },
    })
    assert.equal(evil.status, 403)
    assert.equal(evil.body.code, 'forbidden_origin')
    assert.equal(evil.headers['access-control-allow-origin'], undefined)
  } finally { await s.close() }
})

test('real app: live publish needs a ticket, dry-run publish and draft save do not', async () => {
  const s = await serve(app)
  try {
    const live = await request(s.port, 'POST', '/api/kdp/publish', {
      json: { format: 'paperback', titleId: 'B0FAKE0002', publish: true, dryRun: false },
    })
    assert.equal(live.status, 403)
    assert.equal(live.body.code, 'approval_required')
    const created = await request(s.port, 'POST', '/api/kdp/publish', {
      json: { format: 'paperback', create: true, publish: true, dryRun: false },
    })
    assert.equal(created.status, 403)
    assert.equal(created.body.titleId, 'new')
    // Missing dryRun means dry run: no ticket is asked for, and publish:true on a
    // dry run is refused by publishBook itself before any browser starts.
    const implicit = await request(s.port, 'POST', '/api/kdp/publish', {
      json: { format: 'paperback', titleId: 'B0FAKE0002', publish: true },
    })
    assert.equal(implicit.status, 502)
    assert.match(implicit.body.error, /Cannot publish with dryRun=true/)
    // A draft save without publish needs no ticket; it stops at the absent Amazon session.
    const draft = await request(s.port, 'POST', '/api/kdp/publish', {
      json: { format: 'paperback', titleId: 'B0FAKE0002', dryRun: false },
    })
    assert.equal(draft.status, 401)
    assert.equal(draft.body.code, 'auth_required')
  } finally { await s.close() }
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
  assert.equal(dry(parsePublishBody({ format: 'paperback', titleId: 'B0X' })), true)
  assert.equal(dry(parsePublishBody({ format: 'paperback', titleId: 'B0X', dryRun: false })), false)
})

test('no inline `dryRun === true` is left in the routes (batch and upload routes parse inline)', async () => {
  const src = await fs.readFile(new URL('../server/src/app.ts', import.meta.url), 'utf8')
  assert.equal(/dryRun\s*===\s*true/.test(src), false)
  assert.equal((src.match(/dryRun !== false/g) ?? []).length >= 7, true)
})
