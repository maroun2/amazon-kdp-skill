---
name: amazon-kdp-publish-book
description: Creates a new KDP title or completes the full publish wizard — details, categories, content upload, pricing, optional publish. Use when publishing a book start-to-finish on KDP.
disable-model-invocation: true
---

# KDP Publish Book (full wizard)

Orchestrates the KDP title-setup flow in **one browser session**:

1. Create title (optional) or open existing draft
2. Fill details (title, author, description, keywords, flags)
3. Set categories (browse node IDs or modal path)
4. Upload interior/cover PDFs
5. Set pricing
6. Optionally click **Publish** (requires explicit opt-in)

## Safety

- **Default is dry-run** — fills forms without saving.
- Live saves need `--live`. `"dryRun": true` in the file keeps it a dry run, also with `--live`.
- **Never set `"publish": true`** unless the user explicitly asks to go live.
- `"publish": true` also needs an approval for the draft as saved on KDP, and `pricing.listPriceUsd`.
  See the write rules in the main [SKILL.md](../../SKILL.md).
- A new title cannot be created and published in one run. Create the draft, then publish by `titleId`.

## Full paperback upload from KDPUploader.xlsx

```bash
npm run uploader:to-publish -- /path/KDPUploader.xlsx --title "Book Title" --assets /path/pdfs
npm run publish:book -- output/Book_Title.publish.json --live
```

The wizard waits for KDP to process manuscript/cover (up to 10 min) before opening pricing. It does **not** click Publish unless `"publish": true` in the JSON.

## Multiple books

Upload or update **one title per run**. Do not batch several books into one script or one API call.

```bash
# Book 1 — wait until this finishes and verify
npm run uploader:to-publish -- /path/KDPUploader.xlsx --title "Book One" --assets /path/pdfs
npm run publish:book -- output/Book_One.publish.json --live

# Book 2 — only after book 1 succeeded
npm run uploader:to-publish -- /path/KDPUploader.xlsx --title "Book Two" --assets /path/pdfs
npm run publish:book -- output/Book_Two.publish.json --live
```

Each `publish:book --live` opens a headed browser session and may take several minutes. Running them in parallel causes timeouts and session conflicts.

**Error recovery:** If KDP shows blockers (modals, release date, etc.), the server retries with automatic recoveries and saves what worked to `.kdp-session/recovery-learnings.json`. Check `recoveryLog` in the publish API response.

## Dry run (new paperback draft)

```bash
npm run publish:book -- examples/publish-book.example.json
```

## Live save (draft only, no publish)

```bash
npm run publish:book -- my-book.json --live
```

Set in JSON: `"publish": false`.

## Publish

```bash
npm run publish:book -- my-book.json          # "publish": true; lists what is not saved yet
npm run publish:book -- my-book.json --live   # saves it, then stops with a summary and a code
npm run approve -- CODE                       # only after the user agreed to that summary
npm run publish:book -- my-book.json --live   # publishes, without saving again
```

If nothing is left to save, the dry run prints the code and the first live run is not needed. New
print files need one round more: the first code is for the proof, the second for publishing.

`"published": true` and exit code 0 mean that the Bookshelf shows it. `outcome_unknown` means the
click may have gone through: tell the user to check the account by hand, and do not repeat.

## Category formats

```json
{ "browseNodeId": "3398" }
```

```json
{ "path": ["Children's Books", "Humor"] }
```

Up to 3 categories. KDP asks about adult content first: set `isAdultContent` in `details`. A category
that KDP does not have stops the run.

## Print settings

`content.printSettings` changes only what it names. `assignFreeIsbn: true` needs its own approval.
Without it, a book that has no ISBN keeps none.

## Existing title (skip create)

```json
{
  "format": "paperback",
  "titleId": "YOUR_TITLE_ID",
  "dryRun": true,
  "details": { "keywords": ["new keyword"] },
  "pricing": { "listPriceUsd": "8.99" }
}
```

## API

| Method | Path | Body |
|--------|------|------|
| POST | `/api/kdp/publish` | Full wizard spec (see example JSON) |
| POST | `/api/kdp/titles/create` | `{ "format": "paperback", "dryRun": false }` |
| POST | `/api/kdp/categories/update` | `{ titleId, format, categories, isAdultContent?, dryRun? }` |
| POST | `/api/kdp/titles/unpublish` | `{ titleId, format }` — needs approval |
| POST | `/api/kdp/titles/delete` | `{ titleId, format }` — drafts only, needs approval |
| POST | `/api/kdp/titles/archive` | `{ titleId, format }` — needs approval |

## CLI helpers

```bash
npm run publish:book -- spec.json          # dry-run
npm run title:create -- paperback --live   # create an empty draft
npm run title:delete -- TITLE_ID paperback # refused until approved; also title:unpublish, title:archive
npm run approve-proof -- TITLE_ID paperback INTERIOR.pdf COVER.pdf # uploads both again, then approves the proof; needs approval
```
