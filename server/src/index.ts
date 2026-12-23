import { app } from './app.js'
import { loadOrCreateApiToken } from './apiToken.js'
import { ALLOWED_ORIGINS, API_TOKEN, API_TOKEN_FILE, BIND_HOST, PORT } from './config.js'
import { assertSafeBindConfig, isLoopbackBind, setRuntimeToken } from './httpAuth.js'

assertSafeBindConfig()

// Created here, not on import, so that loading the app in a test touches no files.
if (!API_TOKEN) setRuntimeToken((await loadOrCreateApiToken(API_TOKEN_FILE)).token)

app.listen(PORT, BIND_HOST, () => {
  console.log(`KDP sync server listening on http://${BIND_HOST}:${PORT}`)
  console.log(
    isLoopbackBind(BIND_HOST)
      ? '  bind: loopback only'
      : `  bind: ${BIND_HOST} — REACHABLE FROM THE NETWORK, expected behind a TLS proxy`,
  )
  console.log(`  api token: required, from ${API_TOKEN ? 'KDP_API_TOKEN' : API_TOKEN_FILE}`)
  console.log(
    `  cross-origin: ${
      ALLOWED_ORIGINS.length > 0 ? ALLOWED_ORIGINS.join(', ') : 'refused'
    }`,
  )
  console.log('  publish/unpublish/delete/archive/approve-proof: one-time approval required')
})
