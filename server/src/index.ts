import { app } from './app.js'
import { ALLOWED_ORIGINS, API_TOKEN, BIND_HOST, PORT } from './config.js'
import { assertSafeBindConfig, isLoopbackBind } from './httpAuth.js'

assertSafeBindConfig()

app.listen(PORT, BIND_HOST, () => {
  console.log(`KDP sync server listening on http://${BIND_HOST}:${PORT}`)
  console.log(
    isLoopbackBind(BIND_HOST)
      ? '  bind: loopback only'
      : `  bind: ${BIND_HOST} — REACHABLE FROM THE NETWORK`,
  )
  console.log(`  api token: ${API_TOKEN ? 'required' : 'not set'}`)
  console.log(
    `  cross-origin: ${
      ALLOWED_ORIGINS.length > 0 ? ALLOWED_ORIGINS.join(', ') : 'refused'
    }`,
  )
  console.log('  publish/unpublish/delete/archive: approval ticket required')
})
