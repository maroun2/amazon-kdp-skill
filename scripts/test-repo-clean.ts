/** This repository is public: no real title ids, machine paths or one-off scripts in it. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { cwd: root, encoding: 'utf8' })
  .split('\n').filter((f) => f && f !== 'package-lock.json' && fs.existsSync(path.join(root, f)))
const find = (pattern: RegExp, allowed = /$^/): string[] => files.flatMap((f) =>
  [...fs.readFileSync(path.join(root, f), 'utf8').matchAll(pattern)].map((m) => m[0]).filter((hit) => !allowed.test(hit)).map((hit) => `${f}: ${hit}`))

test('no KDP title ids or ASINs except made-up ones', () => {
  // A KDP id mixes digits and letters; made-up ones say so or are all zeros.
  assert.deepEqual(find(/\b(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{10,14}\b/g, /TITLE|EXAMPLE|FAKE|^B0+\d$|^A0+/), [])
})

test('no home directories of real people', () => {
  assert.deepEqual(find(/\/(?:home|Users)\/[\w.-]+/g, /\/(?:home|Users)\/(?:you|user|me)$/), [])
})

test('no one-off scripts', () => {
  assert.deepEqual(files.filter((f) => /^scripts\/(?:.*(?:roulette|staging)|probe-|debug-)/.test(f)), [])
})
