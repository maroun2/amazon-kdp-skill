import crypto from 'node:crypto'
import cors from 'cors'
import type express from 'express'
import { ALLOWED_HOSTS, ALLOWED_ORIGINS, API_TOKEN, BIND_HOST } from './config.js'

/**
 * Guards on the way in.
 *
 * This server holds a live, MFA-satisfied Amazon session and can delete a
 * published book. It used to listen on every interface with no auth and an
 * any-origin CORS policy, which made "anyone who can reach the port" and "any
 * website the operator has open" equivalent to the account owner.
 */

export type AuthConfig = {
  bindHost: string
  apiToken: string
  allowedOrigins: readonly string[]
  allowedHosts: readonly string[]
}

export const defaultAuthConfig = (): AuthConfig => ({
  bindHost: BIND_HOST,
  apiToken: API_TOKEN,
  allowedOrigins: ALLOWED_ORIGINS,
  allowedHosts: ALLOWED_HOSTS,
})

const LOOPBACK_NAMES = new Set(['localhost', '::1', '[::1]'])

export function isLoopbackBind(host: string): boolean {
  const h = host.trim().toLowerCase()
  return LOOPBACK_NAMES.has(h) || /^127(\.\d{1,3}){3}$/.test(h)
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
 */
export function assertSafeBindConfig(cfg: AuthConfig = defaultAuthConfig()): void {
  if (!isLoopbackBind(cfg.bindHost) && !cfg.apiToken) {
    throw new Error(
      [
        `Refusing to start: KDP_BIND_HOST is "${cfg.bindHost}", which is reachable from` +
          ' the network, but KDP_API_TOKEN is not set.',
        '',
        'This server can publish and delete books on a live Amazon account. Either:',
        '  - bind loopback only (unset KDP_BIND_HOST, the default is 127.0.0.1), or',
        '  - set KDP_API_TOKEN to a long random secret and send it as',
        '    "Authorization: Bearer <token>" on every request.',
        '',
        'See docs/SECURITY-HARDENING.md',
      ].join('\n'),
    )
  }
}

/** Hostname part of a Host header, lower-cased, port and IPv6 brackets handled. */
function hostOf(header: string): { name: string; withPort: string } {
  const withPort = header.trim().toLowerCase()
  const name = withPort.startsWith('[')
    ? withPort.slice(0, withPort.indexOf(']') + 1)
    : withPort.replace(/:\d+$/, '')
  return { name, withPort }
}

/**
 * DNS-rebinding guard. A page on evil.example can re-point its own DNS name at
 * 127.0.0.1 and then talk to a loopback-only server as "same origin", sending no
 * Origin header on plain GETs. The browser still sends `Host: evil.example`, so
 * on a loopback bind only loopback names (and KDP_ALLOWED_HOSTS) are served.
 * Not applied to a deliberate network bind, where the token is the control.
 */
export function hostGuard(cfg: AuthConfig = defaultAuthConfig()): express.RequestHandler {
  const extra = new Set(cfg.allowedHosts)
  return (req, res, next) => {
    if (!isLoopbackBind(cfg.bindHost)) return next()
    const host = req.get('host')
    if (host) {
      const { name, withPort } = hostOf(host)
      if (
        LOOPBACK_NAMES.has(name) ||
        /^127(\.\d{1,3}){3}$/.test(name) ||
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
export function originGuard(cfg: AuthConfig = defaultAuthConfig()): express.RequestHandler {
  return (req, res, next) => {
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

/** Require the shared secret on every route when KDP_API_TOKEN is set. */
export function tokenGuard(cfg: AuthConfig = defaultAuthConfig()): express.RequestHandler {
  return (req, res, next) => {
    if (!cfg.apiToken) return next()
    const presented = presentedToken(req)
    if (presented && tokenMatches(presented, cfg.apiToken)) return next()
    res.status(401).json({
      error:
        'Missing or invalid API token. Send "Authorization: Bearer <KDP_API_TOKEN>".',
      code: 'unauthorized',
    })
  }
}

/** Install every guard, in order, ahead of any route. */
export function installGuards(app: express.Express, cfg: AuthConfig = defaultAuthConfig()): void {
  app.use(hostGuard(cfg))
  // Empty allowlist = no cross-origin access. `origin: true` would echo any caller.
  app.use(
    cors({
      origin: cfg.allowedOrigins.length > 0 ? [...cfg.allowedOrigins] : false,
      credentials: true,
    }),
  )
  app.use(originGuard(cfg))
  app.use(tokenGuard(cfg))
}
