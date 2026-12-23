import { KdpAuthError } from './kdpClient.js'
import { kdpThrottle } from './kdpRateLimit.js'
import { OutcomeUnknownError } from './writeGate.js'

/**
 * Run one write after another. A normal failure is recorded and the next item runs.
 * After an unknown outcome or a sign-out nothing more is started.
 */
export async function runBatch<Item, Result>(
  items: readonly Item[],
  run: (item: Item) => Promise<Result>,
  failed: (item: Item, error: string) => Result,
): Promise<{ results: Result[]; code?: string }> {
  const results: Result[] = []
  let code: string | undefined
  for (const [i, item] of items.entries()) {
    if (code) {
      results.push(failed(item, `Not started, because an earlier item ended with ${code}.`))
      continue
    }
    if (i > 0) await kdpThrottle()
    try {
      results.push(await run(item))
    } catch (e) {
      results.push(failed(item, e instanceof Error ? e.message : 'Failed.'))
      if (e instanceof OutcomeUnknownError || e instanceof KdpAuthError) code = e.code
    }
  }
  return { results, code }
}
