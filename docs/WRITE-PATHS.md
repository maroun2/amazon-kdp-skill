# Write paths and where each is checked

One file decides whether this tool may change an Amazon account:
[`server/src/writeGate.ts`](../server/src/writeGate.ts), with its in-page half
[`server/browser/writeGuard.js`](../server/browser/writeGuard.js). Every browser that carries the
saved session is opened by `withSavedBrowser()` ([`savedBrowser.ts`](../server/src/savedBrowser.ts)),
which installs the gate before the first page. Access is `read` unless the caller asks for `draft`.

## Changes that need an approval

The approval is spent in `pressIrreversible()`, between the last look at the page and the click.
Its button must carry the expected label, and the click works on that one button only.

| Write path | Entry points | Click and check | Approval covers |
| --- | --- | --- | --- |
| Publish, or publish changes to a live book | `POST /publish`, `publish:book --live`, `kdp-cli publish --live` | `publishOnPage()` in `kdpPublish.ts` | title, format, details, categories, prices, file hashes, print settings |
| Unpublish | `POST /titles/unpublish`, `title:unpublish` | `unpublishTitleOnPage()` in `kdpTitleActions.ts` | title, format |
| Delete a draft | `POST /titles/delete`, `title:delete` | `deleteTitleOnPage()` in `kdpTitleActions.ts` | title, format |
| Archive | `POST /titles/archive`, `title:archive` | `archiveTitleOnPage()` in `kdpTitleActions.ts` | title, format |
| Approve the print proof | `approve-proof`, and `publish:book` when it uploads print files | `approvePrintProof()` in `kdpContentWait.ts` | title, format, both files by name and hash |

The "Are you sure?" button that follows goes through `confirmIrreversible()`. It accepts only the
grant that `pressIrreversible()` returned, once, on the same page, within two minutes.

## Draft changes, no approval

These need `draft` access, so a dry run cannot do them. None can press a button from the table
above: the page swallows the click, and `clickDraftControl()` never picks such a button.

| Write path | Entry points | Check |
| --- | --- | --- |
| Save details | `POST /metadata/update`, `/batch`, `update:metadata --live`, `publish:book --live` | `saveDraft()` → `clickDraftControl()` |
| Save prices | `POST /pricing/update`, `/batch`, `publish:book --live` | `saveDraft()` → `clickDraftControl()`; "Save and Continue" is never used on this page |
| Save categories | `POST /categories/update`, `publish:book --live` | `requireDraftAccess()` in `kdpCategories.ts`, then `saveDraft()` |
| Save content page, assign free ISBN | `POST /content/upload`, `publish:book --live` | `clickDraftControl()` |
| Upload a file | `POST /content/upload`, `/batch`, `publish:book --live`, `upload:print-content`, `scripts/upload-*staging*.ts --live` | `uploadFile()` in `uploadQuota.ts` |
| Create an empty title | `POST /titles/create`, `title:create --live`, `publish:book --live` with `create` | `requireDraftAccess()` in `kdpCreateTitle.ts` |

## Everything else

Reads and dry runs have `read` access. The gate aborts every request that is not GET, HEAD or
OPTIONS, except Amazon sign-in (`/ap/`) and the bot check (`*.awswaf.com`), and never connects a
WebSocket. Direct writes through Playwright's request API are refused in both modes.

The one-off scripts under `scripts/` that are not listed here run with `read` access. If one tries
to save something, it stops with `write_blocked`.

## Tests

| What | Where |
| --- | --- |
| Each path in the first table fails without an approval, and with one for another title or value | `scripts/test-write-approvals.ts` |
| Pricing page with only "Save and Publish": a draft save stops, nothing is sent | `scripts/test-write-gate.ts` |
| Dry runs send no write request; draft paths fail with `read` access | `scripts/test-write-gate.ts` |
| Server token, `Host`, `Origin`, approval store, command line | `scripts/test-server-authz.ts` |
