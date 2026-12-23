import fs from 'node:fs'
import path from 'node:path'
import type { BrowserContext } from 'playwright'
import { SESSION_DIR } from './config.js'

/**
 * What the browser sends while drafts may be saved. The write gate checks buttons;
 * a request that a page sends by itself has no button. Which requests a draft save
 * needs is only known from the live site, so this keeps a list of them:
 *
 *   default                          every new one is added to DRAFT_REQUESTS_FILE
 *   KDP_DRAFT_REQUESTS=allowlist     only listed ones leave the browser
 *
 * A line is "draft POST host/path" or, for requests that follow an approved click,
 * "approved POST host/path". An "approved" line never allows a draft request.
 * Paths have ids replaced by * and carry no query string.
 */
export const DRAFT_REQUESTS_FILE = path.join(SESSION_DIR, 'draft-requests.txt')

export function requestLine(method: string, rawUrl: string): string {
  let url: URL
  try { url = new URL(rawUrl) } catch { return `${method} (unparsable URL)` }
  // Title ids, ASINs, UUIDs, hashes and upload keys differ each time and identify the account's books.
  const parts = url.pathname.split('/').map((part) => /^[A-Z0-9]{10,14}$/.test(part) || (/\d/.test(part) && part.length >= 6) || part.length > 40 ? '*' : part)
  return `${method} ${url.host}${parts.join('/')}`
}

function readList(): Set<string> {
  try {
    return new Set(fs.readFileSync(DRAFT_REQUESTS_FILE, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return new Set()
    throw e
  }
}

export async function watchDraftRequests(context: BrowserContext, gate: {
  isRead: (method: string, url: string) => boolean
  isApproved: () => boolean
  blocked: (what: string) => void
}): Promise<void> {
  const mode = process.env.KDP_DRAFT_REQUESTS?.trim() || 'log'
  if (mode !== 'log' && mode !== 'allowlist') throw new Error('KDP_DRAFT_REQUESTS must be "log" or "allowlist".')
  const known = readList()

  if (mode === 'log') {
    context.on('request', (request) => {
      if (gate.isRead(request.method(), request.url())) return
      const line = `${gate.isApproved() ? 'approved' : 'draft'} ${requestLine(request.method(), request.url())}`
      if (known.has(line)) return
      known.add(line)
      fs.mkdirSync(SESSION_DIR, { recursive: true, mode: 0o700 })
      fs.appendFileSync(DRAFT_REQUESTS_FILE, `${line}\n`, { mode: 0o600 })
    })
    return
  }
  // As in read access: never connected, because a message on one would not be seen here.
  await context.routeWebSocket(/.*/, () => {})
  await context.route('**/*', async (route) => {
    const { method, url } = { method: route.request().method(), url: route.request().url() }
    const line = requestLine(method, url)
    if (gate.isRead(method, url) || known.has(`draft ${line}`) || (gate.isApproved() && known.has(`approved ${line}`))) {
      return route.fallback()
    }
    gate.blocked(line)
    console.error(`Blocked a request that is not in ${DRAFT_REQUESTS_FILE}: ${line}`)
    return route.abort('blockedbyclient')
  })
}
