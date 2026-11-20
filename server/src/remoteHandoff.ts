/** Never forward desktop metadata/credentials after automatic recovery. */
export function decideRemoteResult(state: {status:string}, healthy: boolean, reachable: boolean,
  service: string, session?: {url:string; expires_at?:string}) {
  if (state.status === 'already_connected') return {status:'already_connected', service}
  if (state.status !== 'input_needed' || !healthy || !reachable || !session?.url) {
    throw new Error('Desktop or public route unavailable. No handoff URL published.')
  }
  return {status:'input_needed', service, url:session.url, expires_at:session.expires_at,
    instruction:'Finish Amazon sign-in, CAPTCHA or MFA in this desktop. Disconnect when dashboard loads.'}
}

/** After saving cookies, keep a published desktop alive without holding session lock. */
export async function keepPublishedDesktop(options: {
  isPublished: () => Promise<boolean>
  isCancelled?: () => Promise<boolean>
  health: () => {active?:boolean; healthy?:boolean; phase?:string}
  wait: (ms:number) => Promise<void>
  now?: () => number
}) {
  const now = options.now ?? Date.now
  const decisionDeadline = now() + 60_000
  let published = await options.isPublished()
  while (!published && now() < decisionDeadline) {
    if (await options.isCancelled?.()) return
    const health = options.health()
    if (!health.active || !health.healthy || health.phase === 'handed_off') return
    await options.wait(100)
    published = await options.isPublished()
  }
  const deadline = now() + 10 * 60 * 1000
  while (published && now() < deadline) {
    const health = options.health()
    if (!health.active || !health.healthy || health.phase === 'handed_off') return
    await options.wait(1000)
  }
}
