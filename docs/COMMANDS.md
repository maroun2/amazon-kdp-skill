# Spec-driven Amazon commands

Ads, Kindle eBook, A+ and public-listing commands. Each one takes one JSON spec file
(examples in `examples/specs/`) and prints one JSON result line on stdout; progress goes
to stderr and `<out>/log.jsonl`, screenshots and page text to `<out>/` (default
`$TMPDIR/amazon-kdp-runs/<command>-<time>`, override with `--out DIR`). No book, ASIN,
campaign or path is built in.

```bash
npm run <command> -- /abs/spec.json [--confirm] [--out DIR]
```

A write takes three steps:

```bash
npm run kindle:pricing -- spec.json             # dry run; "approval" in the result has a summary and a code
npm run approve -- K7M2QX                       # only after the user agreed to that summary
npm run kindle:pricing -- spec.json --confirm   # writes once, within 30 minutes
```

`--confirm` alone changes nothing: it stops with `approval_required` and prints the same code. The
approval covers the values in the summary and the listed `writes`. If a value, a file or, for bids,
the current bid changes, it no longer matches. "not checked" next to a value means
that the page did not show it. See [SECURITY-HARDENING.md](SECURITY-HARDENING.md).

## Safety contract (enforced in `scripts/lib/command.ts` and `server/src/writeGate.ts`)

| Rule | How |
|---|---|
| Write commands are dry runs by default | `--confirm` and an approval are required to save; `--dry-run --confirm` is refused; read commands refuse `--confirm` |
| Reads and dry runs cannot write | their browser aborts every non-GET request except the two in `READ_ONLY_POSTS` (exact host and path) and Amazon's sign-in and bot check, and swallows clicks on save buttons |
| Every write is approved | `commit()` spends the approval before the first click; each write listed in it works once, nothing else does |
| Never click twice | launch, publish, A+ draft save and A+ submit claim a key in `<session dir>/once.json` before the click; a claimed key refuses forever (read the state back instead). The Kindle publish key includes a hash of the pricing, DRM and manuscript, so a deliberate republish with a new spec gets a new key |
| No guessing at controls | a commit needs exactly one visible, enabled control with the expected label; a "Save as Draft" button that reads "Save and Publish" stops the run |
| Previews | `kindle:preview` changes nothing in the book, but makes KDP build the preview. It therefore needs `--confirm`; a plain run only looks for the button |
| Nothing is hidden | every blocked request is listed in `blockedRequests`, telemetry too. A page may then show less than it has. For a write, run it with `--confirm`: without an approval that stops before the first write and prints the code. For a read, find out what the request does, and add its exact address to `READ_ONLY_POSTS` only if it cannot change anything |
| Success needs proof | a command reports success only with `proof`, read from a page that was opened again after the write. Any error or missing proof after the first approved write is `outcome_unknown`: check the account by hand, do not repeat. The run stops, and claimed keys stay claimed |
| The approval covers what is there | `kindle:publish` shows the whole saved draft and reads it again directly before the click; `aplus:submit` covers the project's own id and a fingerprint of its content, not its name |
| Shared session lock | before any write, `operation_busy` waits 60 s and retries (30 min max); nothing is killed |
| Session expiry | `auth_required` before any commit: browser and lock released, `login:remote` runs once and only its status word is kept. `already_connected` retries the command; `input_needed` stops the desktop it opened and the result says to run `login:remote` yourself. No handoff URL ever appears in a command result |
| Memory | no browser starts below `KDP_MIN_AVAILABLE_MB` (default 400) available RAM |

`listing:check` uses a logged-out throwaway browser without the saved session, so there is no account
that it could change; setting its delivery ZIP takes a POST.

Exit codes: 0 ok, 1 not done or not proven (see `code`), 2 invalid spec.

## Commands

| Command | Kind | Spec keys |
|---|---|---|
| `ads:status` | read | `campaignId`, `entityId`?, `adGroupIds`? |
| `ads:sp-auto-draft` | write | `asin`, `campaignName`, `dailyBudget`, `defaultBid`, `placements`, `entityId`? |
| `ads:sp-auto-launch` | write | same + `draftId`? (omitted: fresh create form) |
| `ads:set-bids` | write | `campaignId`, `allBids` or `defaultBid` / `targetingGroups`, `expectCurrent`?, `adGroupId`? |
| `kindle:status` | read | `titleId` |
| `kindle:content` | write | `titleId`, `manuscript`?, `cover`?, `aiContent`?, `drm`? |
| `kindle:pricing` | write | `titleId`, `pricing` |
| `kindle:preview` | `--confirm`, no approval | `titleId`, `preview` {device, from, maxPages, scale, locations} |
| `kindle:publish` | write | `titleId`, `drm`, `pricing` (re-checked against the page), `republish`? (needed when the title is already live) |
| `aplus:draft` | write | `name`, `modules` [{type, image, alt, aiPeople}] |
| `aplus:preview` | read | `name` |
| `aplus:submit` | write | `name`, `asin`, `modules`? (count check) |
| `listing:check` | read, public | `asins`, `store`?, `zip`?, `expect`? |

## Lessons the commands encode

- **Ads drafts** do not restore the ad format and keep no rules: `ads:sp-auto-launch` sets
  "Standard ad", unticks "Increase bids for high-traffic days" and re-enters every value in
  the launch session, then checks the whole form before the one click.
- **Suggested bids and recommendations are never applied.** Bids come from the spec. The
  targeting grid freezes its name column, so each row's bid button is found by vertical
  position next to the group name, never by index or from row text (which also holds the
  suggested bid).
- **Duplicate campaigns**: an old draft URL still opens after its campaign was launched, with
  the product already added. The form's own name check (`/cb/create/duplicate-name`,
  `{"isUnique":false}`) is a hard pre-launch check, and a draft that does not hold the spec's
  ASIN stops as `draft_not_found`.
- **Read-only POSTs on the Ads form** (name check, ad preview render) are allow-listed by exact
  path (`READ_ONLY_POSTS` in `scripts/lib/command.ts`); reads and dry runs block all others.
- **Ad group ids** appear as `A0…` and as plain numbers; both are accepted, but they are not
  translated. `ads:set-bids` stops when a page or a request names the other form.
- **Redirects**: Amazon can lead a link to another ad group that looks the same, so the address of
  the opened page is compared with the one asked for (`wrong_page`).
- **A+ products**: a project can be applied to more products than the one in the spec. The whole list
  is read, also below the visible part, and has to be exactly that ASIN (`applied_products`).
- **Placements**: the campaign Settings tab shows 0; the Bid adjustments tab holds the real
  values, so `ads:status` reads placements there.
- **Billing, payment or agreement prompts** stop the run; nothing accepts them.
- **Kindle DRM** cannot be changed after publishing. KDP leaves the radios enabled on a live
  title, so a DRM change is refused from the Bookshelf status (`drm_locked`); every DRM change
  carries the warning.
- **Kindle layout** is judged only in KDP's online previewer (`kindle:preview`, Phone view);
  the previewer's "encountered a problem" overlay is handled by reload + resume.
- **A+ alt text** is capped at 100 characters by the editor; longer text is refused before any
  upload. Every image upload stays in Creative Assets, so the A+ dry run uploads nothing.
- **Public pages**: amazon.com blocks curl, so `listing:check` uses a throwaway logged-out
  browser over the owned egress route. Logged-out pages say "Sign in to see customer
  reviews" (reported as `reviewsSection: hidden_logged_out`, never as 0 reviews). A robot
  check is reported as `blocked`, never as "not orderable". A+ loads lazily; the page is
  scrolled before reading, and the A+ block is the placeholder that holds images (an empty
  brand-story block comes first).
- **A+ content manager** renders names and header values inside shadow DOM: rows are found
  with Playwright locators and values from shadow-piercing text. Only the first list page
  (newest 10) is searched.
