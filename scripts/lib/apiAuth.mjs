/**
 * Auth for clients of the local KDP server. When the server runs with
 * KDP_API_TOKEN, every request must carry it; with no token set this adds nothing.
 * The token comes from the environment only: never put it in a spec file or log it.
 */
export const AUTH_HEADERS = process.env.KDP_API_TOKEN
  ? { Authorization: `Bearer ${process.env.KDP_API_TOKEN}` }
  : {}

/** Merge auth into fetch() options. */
export function withAuth(options = {}) {
  return { ...options, headers: { ...AUTH_HEADERS, ...(options.headers ?? {}) } }
}
