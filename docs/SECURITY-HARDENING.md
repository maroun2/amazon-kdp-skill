# Security hardening

[AUDIT.md](../AUDIT.md) found three HIGH weaknesses in the control server. All three are fixed.
This server holds a live, MFA-satisfied Amazon session and can delete a published book, so
"who can reach it" and "what a request may do without asking" matter.

## H1 — reachable by anyone: fixed

`app.listen(PORT)` without a host binds every interface (Node answers on `::`, dual-stack),
and there was no authentication.

- Default bind is `127.0.0.1` (`KDP_BIND_HOST`).
- A non-loopback bind **without** `KDP_API_TOKEN` is a startup failure with both remedies printed.
- With `KDP_API_TOKEN` set, every route needs `Authorization: Bearer <token>` (or `X-KDP-Token`).
  The comparison is timing-safe over hashes. The CLI and npm scripts send it from the environment.
- On a loopback bind a `Host` header that is not `localhost`, `127.x.x.x` or `[::1]` is refused
  with `forbidden_host`. This closes DNS rebinding, where a web page re-points its own name at
  127.0.0.1 and sends plain GETs that carry no `Origin`. Behind a reverse proxy list its name in
  `KDP_ALLOWED_HOSTS`.

## H2 — any website could drive the API: fixed

`cors({ origin: true, credentials: true })` echoed back whatever origin the caller claimed.

- CORS is an allowlist (`KDP_CORS_ORIGINS`), empty by default, reflecting nothing.
- A request with an unexpected `Origin` is refused with `403 forbidden_origin` **before any
  handler runs**. Withholding CORS headers only stops a page *reading* the reply; for a delete
  the damage would already be done. Requests with no `Origin` (curl, Node fetch, the CLIs) are
  not browser traffic and pass.

## H3 — irreversible operations executed on arrival: fixed

- `dryRun` now defaults to **true** everywhere (metadata, pricing, content upload, publish, and
  their batch forms). Only the boolean `false` means live; `"false"`, `0` or a missing field mean dry-run.
- Live publish (`publish: true`, `dryRun: false`), unpublish, delete and archive need a one-shot
  approval ticket:

  ```bash
  npm run approve -- delete B0XXXXXXX paperback        # also: publish | unpublish | archive
  npm run approve -- publish new paperback --ttl 30    # create:true is scoped to the literal "new"
  ```

  Send the printed token as `approval` in the body (`--approval TOKEN` on `title-delete`,
  `title-unpublish`, `publish:book`). A ticket is bound to one action, one title and one format,
  expires (default 10 minutes), and is spent by its first use, even when the action then fails.
  Refusal is `403 approval_required` with the exact mint command. Two simultaneous requests
  cannot both spend one ticket (in-process queue plus a kernel file lock).

**What the gate buys:** a hallucinated, duplicated or replayed destructive call fails closed; an
approval cannot drift to a different book; every live change leaves a record of a separate step.

**What it does not buy:** proof that a human was present. Anything that can call the API can
usually run the mint command too. For a real human gate, mint as another user and point
`KDP_APPROVALS_FILE` at a file the agent cannot write.

## Not covered

- `POST /api/kdp/titles/create` (creates an empty draft) and `/api/kdp/categories/update` (no
  dry-run mode) are live writes with no ticket.
- Direct callers of the library functions (the scripts under `scripts/` that import
  `server/src` modules) bypass the HTTP gate by design.

## Turning a guard off

Set `KDP_BIND_HOST` plus a `KDP_API_TOKEN` to listen on a network interface; list origins in
`KDP_CORS_ORIGINS`; send `"dryRun": false` for live writes. There is no switch to disable the
approval tickets.

## Tests

`npm run test:server-authz` (offline, loopback only, throw-away session directory).
