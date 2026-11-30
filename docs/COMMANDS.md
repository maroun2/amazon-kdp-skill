# Spec-driven Amazon commands

Ads, Kindle eBook, A+ and public-listing commands. Each one takes one JSON spec file
(examples in `examples/specs/`) and prints one JSON result line on stdout; progress goes
to stderr and `<out>/log.jsonl`, screenshots and page text to `<out>/` (default
`$TMPDIR/amazon-kdp-runs/<command>-<time>`, override with `--out DIR`). No book, ASIN,
campaign or path is built in.

```bash
npm run <command> -- /abs/spec.json [--confirm] [--out DIR]
```

## Safety contract (enforced in `scripts/lib/command.ts`)

| Rule | How |
|---|---|
| Write commands are dry runs by default | `--confirm` is required to save; `--dry-run --confirm` is refused; read commands refuse `--confirm` |
| A dry run cannot click a save | every state-changing click goes through `commit()`, which throws in a dry run |
| Never click twice | launch, publish, A+ draft save and A+ submit claim a key in `<session dir>/once.json` before the click; a claimed key refuses forever (read the state back instead) |
| No guessing at controls | a commit needs exactly one visible, enabled control; anything else stops the run |
| Dry runs and reads stay read-only | non-GET requests to KDP/Ads hosts are recorded; a save/submit-like one fails the run (`unexpected_write_request`) |
| Read back after saving | every write re-opens the page and compares with the spec; a mismatch stops without retry |
| Shared session lock | `operation_busy` waits 60 s and retries (30 min max); nothing is killed |
| Session expiry | `auth_required` before any commit: browser and lock released, the silent SSO refresh that `login:remote` runs first is tried once, then the command retries. If that fails the result says to run `login:remote`; no handoff URL ever appears in a command result |
| Memory | no browser starts below `KDP_MIN_AVAILABLE_MB` (default 400) available RAM |

Exit codes: 0 ok, 1 failed (see `code`), 2 invalid spec.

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
| `kindle:preview` | read | `titleId`, `preview` {device, from, maxPages, scale, locations} |
| `kindle:publish` | write | `titleId`, `drm`, `pricing` (re-checked against the page) |
| `aplus:draft` | write | `name`, `modules` [{type, image, alt, aiPeople}] |
| `aplus:preview` | read | `name` |
| `aplus:submit` | write | `name`, `asin`, `modules`? (count check) |
| `listing:check` | read, public | `asins`, `store`?, `zip`?, `expect`? |

## Lessons the commands encode

- **Ads drafts** do not restore the ad format and keep no rules: `ads:sp-auto-launch` sets
  "Standard ad", unticks "Increase bids for high-traffic days" and re-enters every value in
  the launch session, then checks the whole form before the one click.
- **Suggested bids and recommendations are never applied.** Bids come from the spec; rows are
  matched by targeting-group name, not position.
- **Placements**: the campaign Settings tab shows 0; the Bid adjustments tab holds the real
  values, so `ads:status` reads placements there.
- **Billing, payment or agreement prompts** stop the run; nothing accepts them.
- **Kindle DRM** cannot be changed after publishing; every DRM change carries the warning and a
  locked DRM control is reported (`drm_locked`), never forced.
- **Kindle layout** is judged only in KDP's online previewer (`kindle:preview`, Phone view);
  the previewer's "encountered a problem" overlay is handled by reload + resume.
- **A+ alt text** is capped at 100 characters by the editor; longer text is refused before any
  upload. Every image upload stays in Creative Assets, so the A+ dry run uploads nothing.
- **Public pages**: amazon.com blocks curl, so `listing:check` uses a throwaway logged-out
  browser over the owned egress route. Logged-out pages say "Sign in to see customer
  reviews" (reported as `reviewsSection: hidden_logged_out`, never as 0 reviews). A robot
  check is reported as `blocked`, never as "not orderable". A+ loads lazily; the page is
  scrolled before reading.
