#!/usr/bin/env tsx
/**
 * Upload all pending books from Picture_Book_Generator/kdp_staging sequentially.
 * Dry run unless --live. Saves drafts only; never publishes.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseKdpUploaderFile } from '../lib/parseKdpUploaderWorkbook.js'
import { PUBLISH_TIMEOUT_MS, request } from './lib/apiClient.mjs'
import { sanitizeDescriptionHtml } from '../server/src/kdpMetadataUpdate.js'

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const STAGING = '/Users/joshuaattridge/Documents/Personal/Picture_Book_Generator/kdp_staging'
const XLSX = `${STAGING}/KDPUploader.xlsx`
const live = process.argv.includes('--live')

type BookJob = {
  title: string
  create: boolean
  titleId?: string
}

const BOOKS: BookJob[] = [
  { title: 'Basketball For Babies', create: true },
  { title: 'Lawyer For Babies', create: true },
  { title: 'Stock Market For Babies', create: true },
  { title: 'Day Trading For Babies', create: false, titleId: '60VQHE1RHSW' },
  { title: 'Football For Babies', create: false, titleId: 'C1PY35QSWHE' },
  { title: 'Lottery For Babies', create: false, titleId: 'TJANS9C34C6' },
]

async function buildSpec(job: BookJob) {
  const spec = parseKdpUploaderFile(XLSX, {
    assetsDir: STAGING,
    format: 'paperback',
    titleMatch: job.title,
    dryRun: !live,
    publish: false,
  })
  if (spec.details?.descriptionHtml) {
    spec.details.descriptionHtml = sanitizeDescriptionHtml(spec.details.descriptionHtml)
  }
  spec.create = job.create
  spec.dryRun = !live
  spec.publish = false
  if (!job.create && job.titleId) {
    spec.titleId = job.titleId
  }
  return spec
}

async function main() {
  await fs.mkdir(path.join(repoRoot, 'output'), { recursive: true })
  const summary: Array<{ title: string; ok: boolean; titleId?: string | null; errors: string[] }> = []

  for (const job of BOOKS) {
    console.log(`\n========== ${job.title} ==========`)
    const spec = await buildSpec(job)
    const specPath = path.join(
      repoRoot,
      'output',
      `${job.title.replace(/[^\w]+/g, '_')}.publish.json`,
    )
    await fs.writeFile(specPath, `${JSON.stringify(spec, null, 2)}\n`)
    console.log('Spec:', specPath)

    try {
      const res = await request('/api/kdp/publish', { method: 'POST', body: spec, timeoutMs: PUBLISH_TIMEOUT_MS })
      const data = res.json() as {
        titleId?: string | null
        errors?: string[]
        steps?: Array<{ step: string; success: boolean; errors: string[] }>
      }
      console.log(JSON.stringify(data, null, 2))

      const stepOk = (name: string) => data.steps?.find((s) => s.step === name)?.success === true
      const ok =
        res.ok &&
        !!data.titleId &&
        stepOk('content') &&
        (stepOk('pricing') || !spec.pricing) &&
        (stepOk('save-details') || stepOk('details'))

      summary.push({
        title: job.title,
        ok,
        titleId: data.titleId,
        errors: data.errors ?? [],
      })
      console.log(ok ? `✓ ${job.title} (${data.titleId})` : `✗ ${job.title} — see errors above`)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      console.error('FAILED:', msg)
      summary.push({ title: job.title, ok: false, errors: [msg] })
    }
  }

  console.log('\n========== SUMMARY ==========')
  for (const row of summary) {
    console.log(`${row.ok ? 'OK' : 'FAIL'} | ${row.title} | ${row.titleId ?? '-'} | ${row.errors.join('; ')}`)
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
