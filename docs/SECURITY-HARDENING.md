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
run `npm run approve`, or write the approvals file itself.

**The approvals file** must be a regular file of the same user, not a link, closed to other users
(mode 0600), and hold only valid records whose values match their fingerprint. Otherwise every
command that needs it stops with `approvals_invalid`. The file is left as it is, so you can look at
it. Remove it afterwards and ask for the approvals again.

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

## Use from another machine

The server listens on `127.0.0.1` only. There is no setting to change that, and it does not start
if `KDP_BIND_HOST`, `KDP_ALLOW_NETWORK` or `KDP_ALLOWED_HOSTS` from an older version is still set.
Remote use goes through an SSH tunnel, which adds the encryption and the login that this server
does not have:

```bash
ssh -N -L 3001:127.0.0.1:3001 user@host    # then, on your machine:
KDP_API_TOKEN=... npm run status           # the token from the host's api-token file
```

The client sends the token to loopback addresses only.

## Other request checks

- `Host` must be exactly `localhost`, `127.x.x.x` or `[::1]`, with an optional port. Anything else
  gets `forbidden_host`.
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
