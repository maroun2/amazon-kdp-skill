# Write paths and where each is checked

One file decides whether this tool may change an Amazon account:
[`server/src/writeGate.ts`](../server/src/writeGate.ts), with its in-page half
[`server/browser/writeGuard.js`](../server/browser/writeGuard.js). Every browser that carries the
saved session is opened by `withSavedBrowser()` ([`savedBrowser.ts`](../server/src/savedBrowser.ts)),
which installs the gate before the first page. Access is `read` unless the caller asks for `draft`.

## Changes that need an approval

The approval is spent in `pressIrreversible()`, between the last look at the page and the click.
Its button must carry the expected label, and the click works on that one button only. The last
column says what has to be seen on a freshly loaded page before the action is reported as done.

| Write path | Entry points | Click and check | Approval covers | Proof |
| --- | --- | --- | --- | --- |
| Publish, or publish changes to a live book | `POST /publish`, `publish:book --live` | `publishOnPage()` in `kdpPublish.ts` | the draft as KDP has it stored: Bookshelf status, details, keywords, categories, release settings, public domain, files with hashes, print settings, price per market, rights | Bookshelf status changes to "In review", "Publishing" or "Live" |
| Unpublish | `POST /titles/unpublish`, `title:unpublish` | `unpublishTitleOnPage()` in `kdpTitleActions.ts` | title, format | Bookshelf status "Unpublished" |
| Delete a draft | `POST /titles/delete`, `title:delete` | `deleteTitleOnPage()` in `kdpTitleActions.ts` | title, format | gone from a complete Bookshelf that still lists all other titles |
| Archive | `POST /titles/archive`, `title:archive` | `archiveTitleOnPage()` in `kdpTitleActions.ts` | title, format | same |
| Approve the print proof | `approve-proof`, and `publish:book` when it uploads print files | `approvePrintProof()` in `kdpContentWait.ts` | title, format, both files by name and hash. KDP shows no hash or revision, so the approval says "not verified" and both files are uploaded again in the run that approves the proof | pricing was locked before and is open after |
| Assign a free ISBN | `publish:book --live` with `assignFreeIsbn: true` | `assignFreeKdpIsbn()` in `kdpContentUpdate.ts` | title, format | an ISBN on the content page |

The "Are you sure?" button that follows goes through `confirmIrreversible()`. It accepts only the
grant that `pressIrreversible()` returned, once, on the same page, within two minutes. A dialog that
was open before the first click stops the action.

A publish approval lists every value it looked for. "not checked" next to a value means that the page
did not show it. The draft is read again directly before the click, and any difference stops it.

### Spec-driven commands

These need an approval for every write, also for a draft save. `approveRun()` in `writeGate.ts`
spends it before the first click and then lets each listed write through once. A command reaches it
through `ctx.authorize()` and `ctx.commit()` in `scripts/lib/command.ts`. After the first write,
`mustProve()` there turns every error and every missing proof into `outcome_unknown`.

| Write path | Command with `--confirm` | Writes in one approval | Approval covers | Proof |
| --- | --- | --- | --- | --- |
| Save an ad campaign draft | `ads:sp-auto-draft` | Save as draft | ASIN, names, budget, bid, placements | the draft, opened by its id, shows them |
| Launch a campaign (spends money) | `ads:sp-auto-launch` | Launch campaign | the same and the draft ID | the campaign's own pages show them |
| Change bids | `ads:set-bids` | one Save per changed bid | account, campaign, ad group, old and new value of each bid | after each Save the page, opened again at the address of this ad group, shows the new bid |
| Upload Kindle files, save content | `kindle:content` | each upload, Save as Draft | file hashes, DRM, AI answers | the content page, opened again, shows the exact file names and answers |
| Save Kindle prices | `kindle:pricing` | Save as Draft | prices, royalty, what changes | the pricing page, opened again, shows them |
| Publish a Kindle book | `kindle:publish` | Publish Your Kindle eBook | the draft as KDP has it stored, as for "Publish" above, with DRM, AI answers and the price of every market | Bookshelf status changes |
| Create an A+ draft | `aplus:draft` | each image upload, Save as draft | name, image hashes, alt texts, AI flags | the project, opened again, shows all pictures |
| Submit A+ content | `aplus:submit` | Apply content, open dialog, confirm | the one ASIN, the project's own id, its pictures, alt texts and a hash of its content | the project is no longer a draft and names this ASIN alone as applied |

`kindle:publish` reads the draft again directly before its click, `aplus:submit` before "Apply
content" and before the last click. `kindle:preview` saves nothing and needs only `--confirm`.

## What the click sends

An approval names an action, a title and values. [`dispatchGuard.ts`](../server/src/dispatchGuard.ts)
compares every request of the clicked page with it before the request leaves the browser, from the last
look at the page until the next write of this tool starts:

- **It names another title, format, action or value:** the request is stopped, and so is every later one.
  The result is `write_blocked`, or `outcome_unknown` when an earlier request had passed.
- **It names no title, and neither does the address of its page:** it is stopped, and the result says so.
- **It does not carry an approved price or right:** it passes only when a page loaded for that shows that the
  saved draft has the approved value. Otherwise the request has to carry it.
- **It has a price that cannot be read as an amount:** it is stopped, like one with another price. Common thousands
  and decimal forms are read. An empty price field says nothing.
- **It is redirected in a way that would repeat it at another address (307, 308):** the redirect is not followed.

Before the values are read, the active field is left and the page has to be quiet for a second
(`settlePage()`), so a value that KDP corrects or saves by itself is part of what is approved. The
"Are you sure?" dialog may not name another title, action or format either. `confirmIrreversible()`
reads it before it clicks.

### Assumptions about the live site

None of this was tried on a live account. Where an assumption is wrong, the action stops or ends as
`outcome_unknown`. It is not carried out differently.

- A request names its title in the address, in the query or in a body field called like an id, or it is
  sent by a page whose address names the title. The Bookshelf's address does not, so requests to unpublish,
  delete or archive have to name it themselves.
- A title id is 10 to 14 capital letters and digits with at least one of each. `B0` and eight more is an ASIN.
- Bodies are JSON, form fields or multipart. A body that cannot be read counts as naming nothing.
- The confirmation dialog may show no id. Then its request is the only check.
- Page statistics (`fls-na`, `unagi` and `unagi-na.amazon.com`) are stopped during an approved click.
- The previewer sends its approval without naming the files. That is why both are uploaded in the same run.
  KDP has an asset id for print files, but it is not known whether it changes with the content, so it is not used.

For the spec-driven commands:

- The address of an Ads page names origin, campaign, ad group and `entityId`. `ads:set-bids` stops with
  `wrong_page` when one is missing or different: when it reads, before it edits, at each Save and in the proof.
- Ad group ids exist in two forms, `A0…` and plain numbers. Which one belongs to which is not known, so a
  request that names the other form than the spec does counts as another ad group. If that stops a
  Save, look at the request in `blockedRequests` and use the form it names in the spec.
- Bids and budgets are sent in dollars. An amount in another unit counts as another amount.
- An A+ project page lists its applied products by ASIN in a table or list right after "Applied ASINs" and
  their number. ASINs elsewhere on the page do not count. If it shows only the number, or the number and the
  table differ, `aplus:submit` stops before its first click (`applied_products`), and later before its last. Print books count too: their ASIN is the ISBN-10.
  This also needs "Apply content" to be saved before the submit, so that the project, opened again, shows
  the product. Neither was seen on a live project. `aplus:preview` so far reads only a number there. If that is
  all the page has, every run stops with nothing clicked. Look at a live project page before you rely on this command.
- An A+ request names its project, or its page does. Creating a draft has no id yet, so only a
  contradiction stops it. The same goes for a new ad campaign, which is compared by ASIN, account, bid and budget.

## Success, failure, unknown

`proveOutcome()` in `writeGate.ts` wraps everything after a click or an upload that Amazon may have
acted on. If the proof is missing, for whatever reason, the result is `outcome_unknown`: HTTP 502,
exit code 1, and "check the account by hand, do not repeat". Such a write is never sent again by
itself, and a batch stops there. This holds for draft saves too: one save, then up to three looks at a
fresh page. A new title counts as created when a fresh page shows its details form with its id.

The command line reports success only when the answer says that the work was done
(`failureOf()` in `scripts/lib/apiClient.mjs`). A connection lost after a write was sent is
`outcome_unknown` too.

## Draft changes, no approval

These need `draft` access, so a dry run cannot do them. None can press a button from the table
above: the page swallows the click, and `clickDraftControl()` never picks such a button. Each save and
upload checks that the open page belongs to exactly this title and format (`requireBookPage()`), and is
proven by reading the stored values back.

| Write path | Entry points | Check |
| --- | --- | --- |
| Save details | `POST /metadata/update`, `/batch`, `update:metadata --live`, `publish:book --live` | `saveDraft()` → `clickDraftControl()` |
| Save prices | `POST /pricing/update`, `/batch`, `publish:book --live` | `saveDraft()` → `clickDraftControl()`; "Save and Continue" is never used on this page |
| Save categories | `POST /categories/update`, `publish:book --live` | `requireDraftAccess()` in `kdpCategories.ts`, then `saveDraft()` |
| Save content page | `POST /content/upload`, `publish:book --live` | `saveDraft()` → `clickDraftControl()` |
| Upload a file | `POST /content/upload`, `/batch`, `publish:book --live`, `upload:print-content` | `uploadFile()` in `uploadQuota.ts` |
| Create an empty title | `POST /titles/create`, `title:create --live`, `publish:book --live` with `create` | `requireDraftAccess()` in `kdpCreateTitle.ts` |

## Everything else

Reads and dry runs have `read` access. The gate aborts every request that is not GET, HEAD or
OPTIONS, except a sign-in that is sent to exactly `https://www.amazon.com/ap/signin`, and never connects
a WebSocket. The spec-driven commands add two exact addresses of the Ads form (`READ_ONLY_POSTS` in
`scripts/lib/command.ts`). None of them may be redirected to another address. Direct writes through
Playwright's request API are refused in both modes, without exception.

Amazon's bot check (`*.awswaf.com`) is not on that list, because its exact addresses are not known. If
Amazon asks for it during a read, the read fails. Sign in again with `login:remote`, or add the exact
address to `READ_WRITES` in `writeGate.ts` once it is known.

Error recovery (`kdpRecovery.ts`) closes dialogs, waits and reloads. It saves nothing and approves nothing.

## Not covered: requests without a button

In draft mode the gate checks buttons. A request that a page sends by itself has none, and this code
names no KDP endpoint for publishing, deleting or submitting that could be blocked by its address. So
every new host and path that is not GET, HEAD or OPTIONS is written to
`~/.config/amazon-kdp-skill/draft-requests.txt` (mode 0600, ids replaced by `*`, no query strings).
With `KDP_DRAFT_REQUESTS=allowlist` only the listed requests leave the browser.

**This list has to be made and switched on before the tool may be used without a person watching:**

1. Save one draft of each kind (details, categories, content, pricing) while a person watches.
2. Read the file. Delete lines that are not needed. Lines starting with `approved` followed an
   approved click and never allow a draft request.
3. Set `KDP_DRAFT_REQUESTS=allowlist` and save each kind once more.

## Tests

| What | Where |
| --- | --- |
| Each path in the first table fails without an approval, and with one for another title or value | `scripts/test-write-approvals.ts` |
| Pricing page with only "Save and Publish": a draft save stops, nothing is sent | `scripts/test-write-gate.ts` |
| Success only with proof; approvals of the stored draft; free ISBN; request log and allowlist | `scripts/test-outcomes.ts` |
| An approved click sends other content, or acts on another title; a save is sent once | `scripts/test-dispatch.ts` |
| A proof is approved only for files of the same run | `scripts/test-print-proof.ts` |
| Lock and state directory | `scripts/test-session-safety.ts` |
| Dry runs send no write request; draft paths fail with `read` access | `scripts/test-write-gate.ts` |
| Each spec-driven command: dry run, refusal without the approval, one approved write, unknown outcomes | `scripts/test-kindle-approvals.ts`, `test-ads-approvals.ts`, `test-aplus-approvals.ts` |
| Bids of another ad group and a second A+ product are never saved or submitted, nor taken as proof | `scripts/test-ads-approvals.ts`, `test-aplus-approvals.ts` |
| After a write a command ends with proof or as `outcome_unknown`, exit code 1, without a retry | `scripts/test-command-runner.ts` |
| Server token, `Host`, `Origin`, approval store, command line and its exit codes | `scripts/test-server-authz.ts` |
