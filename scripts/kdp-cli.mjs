#!/usr/bin/env node
/**
 * Thin CLI for the local KDP sync server.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { api, fail, PUBLISH_TIMEOUT_MS, report, request } from './lib/apiClient.mjs'

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const print = (value) => console.log(JSON.stringify(value, null, 2))

function argValue(flag) {
  const i = process.argv.indexOf(flag)
  return i >= 0 ? process.argv[i + 1] : undefined
}

const COMMANDS = [
  'status',
  'login',
  'account',
  'catalog',
  'bookshelf',
  'download-report',
  'sync-metadata',
  'sync-book',
  'metadata-get',
  'metadata-analyze',
  'title-create',
  'title-delete',
  'title-unpublish',
  'title-archive',
  'publish',
  'api',
].join(' | ')

async function main() {
  const cmd = process.argv[2]
  if (!cmd) {
    console.error(`Commands: ${COMMANDS}`)
    process.exit(1)
  }

  if (cmd === 'status') {
    console.log(JSON.stringify(await api('/api/kdp/status'), null, 2))
    return
  }

  if (cmd === 'login') {
    console.log(JSON.stringify(await api('/api/kdp/login/start', { method: 'POST' }), null, 2))
    console.log('Complete sign-in in the Chromium window, then run: npm run status')
    return
  }

  if (cmd === 'account') {
    console.log(JSON.stringify(await api('/api/kdp/account'), null, 2))
    return
  }

  if (cmd === 'catalog') {
    const data = await api('/api/kdp/catalog')
    console.log(JSON.stringify({ count: data.count, books: data.books.slice(0, 5), truncated: data.count > 5 }, null, 2))
    return
  }

  if (cmd === 'bookshelf') {
    console.log(JSON.stringify(await api('/api/kdp/bookshelf'), null, 2))
    return
  }

  if (cmd === 'download-report') {
    const outArg = process.argv[3]?.startsWith('--') ? undefined : process.argv[3]
    const startMonth = argValue('--from')
    const endMonth = argValue('--to')
    const outPath = path.resolve(
      outArg || path.join(repoRoot, 'output', `kdp-royalties-${new Date().toISOString().slice(0, 10)}.xlsx`),
    )
    await fs.mkdir(path.dirname(outPath), { recursive: true })

    const endpoint = startMonth || endMonth ? '/api/kdp/reports/download' : '/api/kdp/sync'
    const res = await request(endpoint, {
      method: 'POST',
      body: startMonth || endMonth ? { startMonth, endMonth } : undefined,
      timeoutMs: 60 * 60 * 1000,
    })
    if (!res.ok) throw new Error(res.json().error || `HTTP ${res.status}`)
    const { buffer } = res
    await fs.writeFile(outPath, buffer)
    console.log(`Saved ${buffer.length} bytes → ${outPath}`)
    return
  }

  if (cmd === 'sync-metadata') {
    const data = await api('/api/kdp/metadata/sync', { method: 'POST', timeoutMs: 60 * 60 * 1000 })
    print({ syncedAt: data.syncedAt, count: data.count, stats: data.stats })
    return
  }

  if (cmd === 'sync-book') {
    const titleId = process.argv[3]
    const format = process.argv[4]
    if (!titleId || !format) {
      console.error('Usage: sync-book TITLE_ID FORMAT')
      process.exit(1)
    }
    const data = await api(`/api/kdp/metadata/sync/${titleId}/${format}`, { method: 'POST', timeoutMs: PUBLISH_TIMEOUT_MS })
    console.log(JSON.stringify(data.book, null, 2))
    return
  }

  if (cmd === 'metadata-get') {
    const data = await api('/api/kdp/metadata')
    const titleFilter = argValue('--title')?.toLowerCase()
    const formatFilter = argValue('--format')
    let books = data.books || []
    if (titleFilter) books = books.filter((b) => b.title.toLowerCase().includes(titleFilter))
    if (formatFilter) books = books.filter((b) => b.format === formatFilter)
    console.log(JSON.stringify({ syncedAt: data.syncedAt, count: books.length, books }, null, 2))
    return
  }

  if (cmd === 'metadata-analyze') {
    console.log(JSON.stringify(await api('/api/kdp/metadata/analyze'), null, 2))
    return
  }

  if (cmd === 'title-create') {
    const format = process.argv[3]
    if (!format) {
      console.error('Usage: title-create FORMAT [--live]')
      process.exit(1)
    }
    const dryRun = !process.argv.includes('--live')
    report(await api('/api/kdp/titles/create', { method: 'POST', body: { format, dryRun }, timeoutMs: PUBLISH_TIMEOUT_MS }), { live: !dryRun })
    if (dryRun) console.error('Dry run: no title was created. Add --live to create one.')
    return
  }

  // Without an approval these print a code and change nothing. After
  // "npm run approve -- CODE" the same command goes through once.
  const titleAction = /^title-(delete|unpublish|archive)$/.exec(cmd)?.[1]
  if (titleAction) {
    const [titleId, format] = process.argv.slice(3)
    if (!titleId || !format) {
      console.error(`Usage: ${cmd} TITLE_ID FORMAT`)
      process.exit(1)
    }
    report(await api(`/api/kdp/titles/${titleAction}`, {
      method: 'POST', body: { titleId, format }, timeoutMs: PUBLISH_TIMEOUT_MS,
    }), { live: true })
    return
  }

  // Dry run unless --live; "dryRun": true in the file keeps it one. With "publish": true
  // the run stops with a code when an approval is missing. After "npm run approve -- CODE"
  // the same command publishes, once. See docs/SECURITY-HARDENING.md.
  if (cmd === 'publish') {
    const args = process.argv.slice(3)
    const unknown = args.find((a) => a.startsWith('--') && a !== '--live')
    const files = args.filter((a) => !a.startsWith('--'))
    if (unknown || files.length !== 1) {
      if (unknown) console.error(`Unknown option ${unknown}.`)
      console.error('Usage: npm run publish:book -- spec.json [--live]')
      process.exit(2)
    }
    const spec = JSON.parse(await fs.readFile(path.resolve(files[0]), 'utf8'))
    const dryRun = !args.includes('--live') || spec.dryRun === true
    const data = await api('/api/kdp/publish', { method: 'POST', body: { ...spec, dryRun }, timeoutMs: PUBLISH_TIMEOUT_MS })
    report(data, { live: !dryRun, publish: spec.publish === true })
    if (dryRun) console.error(`Dry run: nothing was saved. ${args.includes('--live') ? 'Remove "dryRun": true from the file' : 'Add --live'} to save.`)
    for (const approval of data.approvals ?? []) {
      console.error(approval.approved
        ? `\nAlready approved (${approval.code}):\n${approval.summary}`
        : `\nTo allow exactly this, once: npm run approve -- ${approval.code}\n${approval.summary}`)
    }
    return
  }

  // Any endpoint, without putting the token on a curl command line where other
  // local users can read it. Body: JSON text, a file name, or "-" for stdin.
  if (cmd === 'api') {
    const [method, pathname, input] = process.argv.slice(3)
    if (!/^(GET|POST|DELETE)$/.test(method ?? '') || !pathname?.startsWith('/api/')) {
      console.error('Usage: npm run api -- GET|POST|DELETE /api/kdp/... [JSON | file.json | -]')
      process.exit(1)
    }
    const text = input === undefined || input.trimStart().startsWith('{')
      ? input : await fs.readFile(input === '-' ? 0 : path.resolve(input), 'utf8')
    const body = text === undefined ? undefined : JSON.parse(text)
    report(await api(pathname, { method, body, timeoutMs: PUBLISH_TIMEOUT_MS }), { live: body?.dryRun === false, publish: body?.publish === true })
    return
  }

  console.error(`Unknown command: ${cmd}`)
  process.exit(1)
}

main().catch(fail)
