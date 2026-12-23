import crypto from 'node:crypto'
import net from 'node:net'
import cors from 'cors'
import type express from 'express'
import { MIN_TOKEN_LENGTH } from './apiToken.js'
import { ALLOWED_HOSTS, ALLOWED_ORIGINS, API_TOKEN, BIND_HOST, NETWORK_OPT_IN } from './config.js'

/**
 * Guards on the way in.
 *
 * This server holds a live, MFA-satisfied Amazon session and can delete a
 * published book. It used to listen on every interface with no auth and an
 * any-origin CORS policy, which made "anyone who can reach the port" and "any
 * website the operator has open" equivalent to the account owner.
 *
 * Loopback keeps other machines out. It does not keep out a web page open in a
 * browser on this machine, nor another user account on it. The origin and host
 * guards stop the page; the token, readable by this user only, stops both.
 */

export type AuthConfig = {
  bindHost: string
  /** Empty means not configured yet, and then nothing is served. */
  apiToken: string
  networkOptIn: string
  allowedOrigins: readonly string[]
  allowedHosts: readonly string[]
}

export const defaultAuthConfig = (): AuthConfig => ({
  bindHost: BIND_HOST,
  apiToken: API_TOKEN,
  networkOptIn: NETWORK_OPT_IN,
  allowedOrigins: ALLOWED_ORIGINS,
  allowedHosts: ALLOWED_HOSTS,
})

let runtimeToken = ''
/** Set by index.ts once the token file has been read or created. */
export function setRuntimeToken(token: string): void { runtimeToken = token }
const activeAuthConfig = (): AuthConfig => {
  const cfg = defaultAuthConfig()
  return { ...cfg, apiToken: cfg.apiToken || runtimeToken }
}

type ConfigSource = AuthConfig | (() => AuthConfig)
const resolve = (source: ConfigSource): AuthConfig => (typeof source === 'function' ? source() : source)

const LOOPBACK_NAMES = new Set(['localhost', '::1', '[::1]'])
const isLoopbackIpv4 = (host: string): boolean => net.isIPv4(host) && host.startsWith('127.')

export function isLoopbackBind(host: string): boolean {
  const h = host.trim().toLowerCase()
  return LOOPBACK_NAMES.has(h) || isLoopbackIpv4(h)
}

/** Timing-safe compare that does not leak length. */
function tokenMatches(presented: string, expected: string): boolean {
  const a = crypto.createHash('sha256').update(presented).digest()
  const b = crypto.createHash('sha256').update(expected).digest()
  return crypto.timingSafeEqual(a, b)
}

function presentedToken(req: express.Request): string | null {
  const auth = req.get('authorization')
  if (auth && /^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim()
  const header = req.get('x-kdp-token')
  if (header) return header.trim()
  return null
}

/**
 * Refuse to start in a configuration that exposes the account to the network.
 * Called before listen() so a mistake is a startup failure, not a quiet risk.
 * A token alone is not enough: this server speaks plain http, so on a network
 * the token itself could be read. Hence the separate opt-in that names TLS.
 */
export function assertSafeBindConfig(cfg: AuthConfig = defaultAuthConfig()): void {
  if (cfg.apiToken && cfg.apiToken.length < MIN_TOKEN_LENGTH) {
    throw new Error(`Refusing to start: KDP_API_TOKEN must have at least ${MIN_TOKEN_LENGTH} characters. Try: openssl rand -hex 32`)
  }
  if (isLoopbackBind(cfg.bindHost)) return
  const missing = [
    !cfg.apiToken && '  - KDP_API_TOKEN: a long random secret you distribute yourself (openssl rand -hex 32)',
    cfg.networkOptIn !== 'behind-tls' &&
      '  - KDP_ALLOW_NETWORK=behind-tls: confirms that a TLS proxy is the only way to reach this port',
  ].filter(Boolean)
  if (missing.length === 0) return
  throw new Error(
    [
      `Refusing to start: KDP_BIND_HOST is "${cfg.bindHost}", which is reachable from the network.`,
      'This server can publish and delete books on a live Amazon account.',
      '',
      'Keep the default (127.0.0.1) and use an SSH tunnel, or set:',
      ...missing,
      '',
      'See "Network access" in docs/SECURITY-HARDENING.md',
    ].join('\n'),
  )
}

/**
 * Split a Host header. Null for anything that is not exactly host[:port], so
 * "[::1].evil.example" or "[::1]evil" cannot pass as an IPv6 loopback address.
 */
export function parseHostHeader(header: string): { name: string; withPort: string } | null {
  const withPort = header.trim().toLowerCase()
  const match = withPort.match(/^(\[[0-9a-f:.]+\]|[a-z0-9._-]+)(?::(\d{1,5}))?$/)
  if (!match || (match[2] !== undefined && Number(match[2]) > 65535)) return null
  if (match[1].startsWith('[') && !net.isIPv6(match[1].slice(1, -1))) return null
  return { name: match[1], withPort }
}

/**
 * DNS-rebinding guard. A page on evil.example can re-point its own DNS name at
 * 127.0.0.1 and then talk to a loopback-only server as "same origin", sending no
 * Origin header on plain GETs. The browser still sends `Host: evil.example`, so
 * on a loopback bind only loopback names (and KDP_ALLOWED_HOSTS) are served.
 * Not applied to a deliberate network bind, where the token is the control.
 */
export function hostGuard(source: ConfigSource = activeAuthConfig): express.RequestHandler {
  return (req, res, next) => {
    const cfg = resolve(source)
    const extra = new Set(cfg.allowedHosts)
    if (!isLoopbackBind(cfg.bindHost)) return next()
    const host = req.get('host')
    const parsed = host ? parseHostHeader(host) : null
    if (parsed) {
      const { name, withPort } = parsed
      if (
        LOOPBACK_NAMES.has(name) ||
        isLoopbackIpv4(name) ||
        extra.has(name) ||
        extra.has(withPort)
      ) {
        return next()
      }
    }
    res.status(403).json({
      error:
        `Host "${host ?? ''}" refused: this server is bound to loopback. ` +
        'Add it to KDP_ALLOWED_HOSTS if a reverse proxy forwards it.',
      code: 'forbidden_host',
    })
  }
}

/**
 * Reject cross-origin browser traffic outright.
 *
 * Without CORS headers a browser cannot read our responses, but a request can
 * still *arrive* and take effect. So an unexpected Origin is refused before any
 * handler runs, rather than merely having its response withheld.
 */
export function originGuard(source: ConfigSource = activeAuthConfig): express.RequestHandler {
  return (req, res, next) => {
    const cfg = resolve(source)
    const origin = req.get('origin')
    if (!origin) return next() // curl, fetch from Node, the CLI — no browser involved
    if (cfg.allowedOrigins.includes(origin)) return next()
    res.status(403).json({
      error:
        `Cross-origin request from "${origin}" refused. Add it to KDP_CORS_ORIGINS ` +
        'if this is intentional.',
      code: 'forbidden_origin',
    })
  }
}

/**
 * Lets a client check that this is the server that knows the token before it
 * sends the token. Answers with an HMAC of the client's own random challenge.
 */
export function handshake(source: ConfigSource = activeAuthConfig): express.RequestHandler {
  return (req, res) => {
    const { apiToken } = resolve(source)
    const nonce = req.query.nonce
    if (!apiToken || typeof nonce !== 'string' || !/^[0-9a-f]{64}$/.test(nonce)) {
      res.status(400).json({ error: 'nonce must be 64 hex characters.', code: 'validation' })
      return
    }
    res.json({ proof: crypto.createHmac('sha256', apiToken).update(`kdp-server:${nonce}`).digest('hex') })
  }
}

/** Require the token on every route, on loopback too. No configured token means no access. */
export function tokenGuard(source: ConfigSource = activeAuthConfig): express.RequestHandler {
  return (req, res, next) => {
    const { apiToken } = resolve(source)
    const presented = presentedToken(req)
    if (apiToken && presented && tokenMatches(presented, apiToken)) return next()
    res.status(401).json({
      error:
        'Missing or invalid API token. The npm scripts send it by themselves. For curl see "API token" in docs/SECURITY-HARDENING.md.',
      code: 'unauthorized',
    })
  }
}

/** Install every guard, in order, ahead of any route. */
export function installGuards(app: express.Express, source: ConfigSource = activeAuthConfig): void {
  const { allowedOrigins } = resolve(source)
  app.use(hostGuard(source))
  // Empty allowlist = no cross-origin access. `origin: true` would echo any caller.
  app.use(cors({ origin: allowedOrigins.length > 0 ? [...allowedOrigins] : false, credentials: true }))
  app.use(originGuard(source))
  app.get('/api/kdp/handshake', handshake(source))
  app.use(tokenGuard(source))
}
