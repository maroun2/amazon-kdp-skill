# Security hardening

This tool holds a signed-in Amazon session. It can publish, change and delete books, so two
questions matter: who may talk to it, and what may happen without asking a person. The findings
that started this work are in [AUDIT.md](../AUDIT.md) (H1, H2, H3, M2). Every write path and the
place of its check is listed in [WRITE-PATHS.md](WRITE-PATHS.md).

## Approvals

Publishing, unpublishing, deleting, archiving and approving a print proof change a live book or
cannot be undone. Each needs an approval, and the check sits directly before the click
(`pressIrreversible` in `server/src/writeGate.ts`). A route, a script or a later caller cannot go
around it, because the browser page itself swallows clicks on such buttons.

```bash
npm run title:delete -- TITLE_ID paperback   # refused; prints what it would do and a code
npm run approve -- K7M2QX                    # a person has read it and agrees
npm run title:delete -- TITLE_ID paperback   # the same command now goes through, once
```

`npm run approve -- list`, `show CODE` and `revoke CODE` manage them.

- An approval covers one action, one title, one format and the exact values: price, metadata,
  categories, and uploaded files by content hash. If any of them changes, it no longer matches.
- It works once. It is spent immediately before the click, so a run that stops earlier keeps it.
  After the click it is gone, even if Amazon then reports an error: look at the book before retrying.
- It expires after 30 minutes (`--ttl MINUTES`, 120 at most).
- The code names a request. It is not a secret and gives nobody any access.
- Creating and publishing in one run is refused. A new book has no title ID to approve yet.
- Publishing needs `pricing.listPriceUsd`. The page is reloaded and compared with the approved
  price before the click.
- Publishing a print book whose files are uploaded in the same run also needs an approval for the
  proof. A dry run lists all codes at once.

**What this buys:** a mistaken, repeated or altered command cannot change a live book, and an
approval cannot drift to another book or price.

**What it does not buy:** proof that a person was there. A program that can run the tool can also
run `npm run approve`. For a real barrier, run approvals as another user and point
`KDP_APPROVALS_FILE` at a file the agent can read but not write; the agent must then not be able
to change this code either.

## Draft saves

Saving a draft, uploading a file and creating an empty title need no approval. A draft save reads
the label of the button it is about to press. If the page offers only "Save and Publish", it stops
with `draft_save_unavailable`, and nothing is saved.

Assigning a free ISBN counts as a draft step here, although KDP does not take an ISBN back. Set
`content.printSettings.assignFreeIsbn` to `false` to prevent it.

## Dry runs

Everything is a dry run unless the caller says otherwise: `--live` on the command line, or exactly
`"dryRun": false` in a request. A dry run gets a browser that cannot write. Every request other
than GET, HEAD and OPTIONS is aborted, except Amazon sign-in and its bot check. Save buttons and
uploads are refused. A dry run of `create` opens no browser at all.

`upload:print-content` is the one exception to the default: it uploads unless `--dry-run` is given.

## API token

Every request to the server needs a token, also on this machine. There is nothing to set up: on
first start the server writes a random token to `~/.config/amazon-kdp-skill/api-token` (mode 0600)
and the npm scripts read it from there. For an endpoint without its own script:

```bash
npm run api -- GET /api/kdp/catalog
npm run api -- POST /api/kdp/pricing/update body.json
```

Avoid `curl -H "Authorization: Bearer ..."`: other users of the machine can see command lines.

Why a token on loopback, where no other machine can connect:

- **A web page open in your browser** can send requests to `127.0.0.1`. The `Origin` and `Host`
  checks stop the known ways, including DNS rebinding. The token stops the rest, because a page
  cannot read the file.
- **Another user on the machine** can connect to the port like you can. `Origin` and `Host` mean
  nothing there, since that user can send any header. Only the token stops them.
- **Another program that took the port first** would receive your token. So the client asks the
  server to prove that it knows the token (a keyed hash over a random challenge) before sending it.
  This does not help if that program can pass the question on to your real server on another port.

If the token file is ever readable by others, the server replaces it at the next start.

A program running as your own user can read the token and the Amazon session. Nothing here
protects against that.

## Network access

The server listens on `127.0.0.1` only. To use it from another machine, prefer an SSH tunnel. It
needs no change here:

```bash
ssh -N -L 3001:127.0.0.1:3001 user@host    # then, on your machine:
KDP_API_TOKEN=... npm run status           # the token from the host's api-token file
```

With a TLS proxy on the same host, keep the default bind address and name the proxy's host:

```bash
KDP_ALLOWED_HOSTS=kdp.example.org          # server; the proxy forwards to 127.0.0.1:3001
KDP_API_URL=https://kdp.example.org        # client, together with KDP_API_TOKEN
```

```
kdp.example.org {
    reverse_proxy 127.0.0.1:3001
}
```

Only if the proxy runs elsewhere, for example in another container, listen on a network address.
The server then refuses to start unless both are set:

- `KDP_API_TOKEN`, 32 characters or more (`openssl rand -hex 32`)
- `KDP_ALLOW_NETWORK=behind-tls`, by which you confirm that the port can be reached only through
  the TLS proxy. The server itself speaks plain http, so without TLS the token and your book data
  can be read on the way. Block the port for everyone but the proxy.

The client refuses to send the token over plain http to another machine.

## Other request checks

- `Host` must be exactly `localhost`, `127.x.x.x` or `[::1]`, with an optional port, or be listed in
  `KDP_ALLOWED_HOSTS`. Anything else gets `forbidden_host`. This applies to a loopback bind.
- A request with an `Origin` that is not in `KDP_CORS_ORIGINS` gets `forbidden_origin` before any
  handler runs. The list is empty by default.

There is no switch that turns off the token, the approvals or the write gate.

## Limits

- The write gate recognises buttons by their English labels and by KDP's element ids. Set the KDP
  site language to English.
- In draft mode it stops clicks and key presses on such buttons, form submits through them, and
  direct calls through Playwright's request API. It does not stop code inside a page that sends a
  request without a button, by `fetch()` or `form.submit()`. Nothing in this repo does that.
- KDP does not show the content of an uploaded file. A proof approval for a file that was not
  uploaded by this tool is bound to its name only.
- The tests use local pages that imitate KDP. They cannot notice when Amazon changes a page.

## Tests

`npm run test:offline` needs no network and no Amazon session.
