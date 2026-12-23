/**
 * Client for the local KDP server, shared by every script that calls it.
 *
 * The token comes from KDP_API_TOKEN or from the file the server wrote for this
 * user (api-token in the session directory). It is never taken from an argument
 * or a spec file, and never printed. Before it is sent, the server has to prove
 * that it knows the same token, so another program listening on the port gets
 * nothing. It is sent to this machine only; for another one use an SSH tunnel.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { sessionDir } from './sessionPaths.mjs'

// "localhost" can mean ::1 or 127.0.0.1. The server listens on 127.0.0.1, and another
// program could sit on ::1 and pass the handshake on to it.
export const API_BASE = (process.env.KDP_API_URL || 'http://127.0.0.1:3001')
  .replace(/\/+$/, '').replace(/^http:\/\/localhost(?=[:/]|$)/i, 'http://127.0.0.1')

/** Server requests are throttled one by one, so a long run can take this long. */
export const PUBLISH_TIMEOUT_MS = 1_200_000

const isLoopback = (name) => name === 'localhost' || name === '::1' || /^127(\.\d{1,3}){3}$/.test(name)

/** URL.hostname keeps the brackets of an IPv6 address; sockets want it without. */
const socketHost = (url) => url.hostname.replace(/^\[|\]$/g, '')

export function readApiToken() {
  const fromEnv = (process.env.KDP_API_TOKEN || '').trim()
  if (fromEnv) return fromEnv
  const file = path.join(sessionDir(), 'api-token')
  let fd
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
    throw new Error('No API token yet. Start the server once with "npm run server:start"; it creates one.')
  }
  try {
    if ((fs.fstatSync(fd).mode & 0o077) !== 0) {
      throw new Error(`${file} is readable by other users. Restart the server to replace it.`)
    }
    return fs.readFileSync(fd, 'utf8').trim()
  } finally { fs.closeSync(fd) }
}

function send(url, { method = 'GET', headers = {}, body, timeoutMs = PUBLISH_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: socketHost(url),
      port: url.port || 80,
      path: url.pathname + url.search,
      method,
      headers: { Host: url.host, ...headers, ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}) },
      timeout: timeoutMs,
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('error', (e) => reject(Object.assign(e, { sent: true })))
      res.on('end', () => {
        const buffer = Buffer.concat(chunks)
        const status = res.statusCode ?? 500
        resolve({
          ok: status >= 200 && status < 300,
          status,
          headers: res.headers,
          buffer,
          json: () => { try { return JSON.parse(buffer.toString('utf8') || '{}') } catch { return {} } },
        })
      })
    })
    req.on('error', (e) => reject(e.code === 'ECONNREFUSED'
      ? new Error(`No KDP server at ${url.origin}. Start it with "npm run server:start".`) : Object.assign(e, { sent: true })))
    req.on('timeout', () => req.destroy(new Error(`No answer from ${url.origin} within ${Math.round(timeoutMs / 1000)} s.`)))
    if (body) req.write(body)
    req.end()
  })
}

let verified = null

/** The server answers a random challenge with an HMAC of it; the token itself stays here. */
async function proveServer(base, token) {
  const nonce = crypto.randomBytes(32).toString('hex')
  const res = await send(new URL(`${base}/api/kdp/handshake?nonce=${nonce}`), { timeoutMs: 10_000 })
  const expected = crypto.createHmac('sha256', token).update(`kdp-server:${nonce}`).digest()
  const answer = Buffer.from(String(res.json().proof ?? ''), 'hex')
  if (answer.length !== expected.length || !crypto.timingSafeEqual(answer, expected)) {
    throw new Error(
      `The program at ${base} does not know this user's API token. ` +
        'It is another program, another user\'s server, or a server started with a different token. The token was not sent.',
    )
  }
}

/** Raw response; use api() for JSON. */
export async function request(pathname, { method = 'GET', body, timeoutMs } = {}) {
  const url = new URL(`${API_BASE}${pathname}`)
  if (url.protocol !== 'http:' || !isLoopback(socketHost(url))) {
    throw new Error('KDP_API_URL must be http://127.0.0.1:PORT. To reach another machine, open an SSH tunnel to its port and use that address.')
  }
  const token = readApiToken()
  verified ??= proveServer(API_BASE, token)
  // Nothing but the challenge has been sent when this fails.
  await verified.catch((e) => { throw Object.assign(e, { sent: false }) })
  return send(url, {
    method,
    timeoutMs,
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
  })
}

/** The request was sent, but nothing says what it did. */
function outcomeUnknown(pathname, why) {
  return Object.assign(
    new Error(`${pathname}: the outcome is unknown (${why}). It may have gone through: check the account by hand, do not repeat.`),
    { code: 'outcome_unknown' },
  )
}

/** JSON call. Throws an Error with the server's message, code and status. */
export async function api(pathname, options = {}) {
  const writes = (options.method ?? 'GET') !== 'GET' && options.body?.dryRun !== true
  let res
  try { res = await request(pathname, options) } catch (e) {
    if (writes && e.sent) throw outcomeUnknown(pathname, e.message)
    throw e
  }
  let data
  try { data = JSON.parse(res.buffer.toString('utf8')) } catch {
    if (writes) throw outcomeUnknown(pathname, `HTTP ${res.status} without a readable answer`)
    throw new Error(`HTTP ${res.status} without a readable answer`)
  }
  if (!res.ok) {
    throw Object.assign(new Error(data.error || `HTTP ${res.status}`), {
      code: data.code ?? 'unknown', status: res.status, remedy: data.remedy,
    })
  }
  return data
}

/**
 * Why an answer with HTTP 200 is still no success, or null. A live run counts only
 * when the answer says so: with a missing or false "saved", "published" and so on
 * it failed.
 */
export function failureOf(data, { live = false, publish = false } = {}) {
  if (data.code) return data.code
  if (data.errors?.length) return data.errors.join('; ')
  if (data.failed > 0) return `${data.failed} failed`
  if (data.success === false) return 'not done'
  if (live) {
    if (data.dryRun) return 'the server answered with a dry run'
    if (publish && data.published !== true) return 'not published'
    if (Array.isArray(data.results)) {
      const failed = data.results.map((r) => failureOf(r, { live })).filter(Boolean)
      if (failed.length > 0) return failed.join('; ')
    } else if (data.saved === false || data.uploaded === false) {
      return 'not saved'
    } else if (![data.titleId, data.saved, data.uploaded, data.published, data.success].some(Boolean)) {
      return 'the answer does not say that anything was saved'
    }
  }
  return null
}

/** Print the answer and set the exit code from it. */
export function report(data, wanted) {
  console.log(JSON.stringify(data, null, 2))
  const failure = failureOf(data, wanted)
  if (!failure) return
  console.error(`Failed: ${failure}`)
  process.exitCode = 1
}

export function fail(e) {
  console.error(JSON.stringify({ code: e.code ?? 'unknown', error: e instanceof Error ? e.message : String(e), remedy: e.remedy }))
  process.exit(1)
}
