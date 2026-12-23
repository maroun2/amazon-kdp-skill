import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '../..')

export const PORT = Number(process.env.KDP_SERVER_PORT || 3001)

/**
 * Interface to listen on. Loopback by default: this server drives a live,
 * MFA-satisfied Amazon session and can publish and delete books, so it must not
 * be reachable from the network unless someone says so (and sets a token).
 */
export const BIND_HOST = process.env.KDP_BIND_HOST?.trim() || '127.0.0.1'

/**
 * Token required on every request. Normally empty here: the server then creates
 * one in API_TOKEN_FILE at startup, and local clients read that file. Setting
 * KDP_API_TOKEN overrides it, and is mandatory for a network bind.
 */
export const API_TOKEN = (process.env.KDP_API_TOKEN || '').trim()

/** Must be exactly "behind-tls" before the server binds a non-loopback address. */
export const NETWORK_OPT_IN = (process.env.KDP_ALLOW_NETWORK || '').trim()

/**
 * Extra Host header values accepted on a loopback bind (comma separated, with or
 * without port), for a reverse proxy that forwards its own hostname.
 */
export const ALLOWED_HOSTS = (process.env.KDP_ALLOWED_HOSTS || '')
  .split(',')
  .map((h) => h.trim().toLowerCase())
  .filter(Boolean)

/**
 * Browser origins allowed to call the API. Empty by default: every bundled
 * client is server-side (Node fetch sends no Origin), so nothing legitimate
 * needs cross-origin access.
 */
export const ALLOWED_ORIGINS = (process.env.KDP_CORS_ORIGINS || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean)

function envInt(name: string): number | null {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return null
  const n = Number(raw)
  return Number.isFinite(n) ? n : null
}

/**
 * Gap between KDP page loads and API calls, drawn uniformly at random from
 * [KDP_REQUEST_DELAY_MIN_MS, KDP_REQUEST_DELAY_MAX_MS] before every request.
 * A fixed cadence is the easiest automation tell there is; jitter also spreads
 * bursts out so Amazon is less likely to answer with "Server Busy".
 *
 * Back-compat: the single-value KDP_REQUEST_DELAY_MS (and its legacy alias
 * KDP_UPDATE_DELAY_MS) pins both ends, reproducing the old fixed delay exactly.
 */
const FIXED_DELAY_MS = envInt('KDP_REQUEST_DELAY_MS') ?? envInt('KDP_UPDATE_DELAY_MS')

const rawMin = FIXED_DELAY_MS ?? envInt('KDP_REQUEST_DELAY_MIN_MS') ?? 4000
const rawMax = FIXED_DELAY_MS ?? envInt('KDP_REQUEST_DELAY_MAX_MS') ?? 10_000

export const KDP_REQUEST_DELAY_MIN_MS = Math.max(0, rawMin)

/** Never below the minimum — a misconfigured max must not shorten the throttle. */
export const KDP_REQUEST_DELAY_MAX_MS = Math.max(
  KDP_REQUEST_DELAY_MIN_MS,
  rawMax,
)

/**
 * Directory for Playwright storage state (Amazon session cookies).
 * Defaults outside the repo so a live Amazon session is never one bad glob away
 * from a commit. Legacy in-repo `.kdp-session/` is still honoured if present.
 */
export const SESSION_DIR = resolveSessionDir()

function resolveSessionDir(): string {
  const explicit = process.env.KDP_SESSION_DIR
  if (explicit && explicit.trim() !== '') return path.resolve(explicit)

  const legacy = path.join(repoRoot, '.kdp-session')
  if (fs.existsSync(path.join(legacy, 'amazon-kdp.json'))) return legacy

  return path.join(
    process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'),
    'amazon-kdp-skill',
  )
}

export const SESSION_FILE = path.join(SESSION_DIR, 'amazon-kdp.json')

export const API_TOKEN_FILE = path.join(SESSION_DIR, 'api-token')

/** Requests and one-time approvals for actions that change a live book. */
export const APPROVALS_FILE =
  process.env.KDP_APPROVALS_FILE?.trim() || path.join(SESSION_DIR, 'approvals.json')

export const KDP_REPORTS_ORIGIN = 'https://kdpreports.amazon.com'

export const KDP_ROYALTIES_PAGE = `${KDP_REPORTS_ORIGIN}/reports/royalties`

export const KDP_PMR_PAGE = `${KDP_REPORTS_ORIGIN}/reports/pmr`

export const KDP_API = {
  accountInfo: `${KDP_REPORTS_ORIGIN}/metadata/customer/accountInfo`,
  /** Full catalog: titles, ASINs, authors (no titleId — use Bookshelf for that). */
  reportsMetadata: `${KDP_REPORTS_ORIGIN}/metadata/reports/reportsMetadata`,
  customerMetadata: `${KDP_REPORTS_ORIGIN}/api/v2/reports/customerMetadata`,
  booksMetadata: `${KDP_REPORTS_ORIGIN}/api/v2/reports/booksMetadata`,
  pagesReadByAsin: `${KDP_REPORTS_ORIGIN}/api/v2/reports/pagesReadByAsin`,
  /** Amazon’s URL uses `.xslx` (typo) — keep as-is. */
  generateReport: `${KDP_REPORTS_ORIGIN}/download/report/royaltiesestimator/en_US/royaltiesEstimatorReport.xslx`,
  pmrReport: `${KDP_REPORTS_ORIGIN}/download/report/pmr/en_US/pmrReport.xslx`,
} as const
