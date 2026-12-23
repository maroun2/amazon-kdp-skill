---
name: amazon-kdp-upload-content
description: Uploads interior PDF or cover file to Amazon KDP title-setup content page. Use when replacing manuscript, cover, or updating print files.
disable-model-invocation: true
---

# KDP Upload Content

Uploads files to the **content** page for an existing title.

## Dry run (verify file input exists)

```bash
npm run api -- POST /api/kdp/content/upload '{
    "titleId": "YOUR_TITLE_ID",
    "format": "paperback",
    "fileType": "interior",
    "filePath": "/absolute/path/to/manuscript.pdf",
    "dryRun": true
  }'
```

## Upload

Set `"dryRun": false`. File must exist on disk.

```bash
npm run api -- POST /api/kdp/content/upload '{
    "titleId": "YOUR_TITLE_ID",
    "format": "paperback",
    "fileType": "cover",
    "filePath": "/absolute/path/to/cover.pdf",
    "dryRun": false
  }'
```

## fileType

- `interior` — manuscript PDF
- `cover` — cover PDF

## API

| Method | Path |
|--------|------|
| POST | `/api/kdp/content/upload` |
| POST | `/api/kdp/content/upload/batch` |

**Agents:** Upload interior and/or cover for **one title at a time**. Complete and verify each upload before the next title. Do not use the batch endpoint or parallel uploads.

Upload processing can take 1–2 minutes. The flow waits for the upload, saves, and reads the stored file
name back. KDP shows the file under a new name that ends in the start of its hash, for example
`manuscript-1a2b3c4d5e6f.pdf`. `outcome_unknown` means: check the account by hand, do not send it again.

## Current print content page

For modern React print setup, use `npm run upload:print-content -- /absolute/spec.json --dry-run`, then same command without `--dry-run`. The CLI uses current upload buttons, requires expected print settings, uploads one PDF and saves draft. It never approves the proof or publishes (`npm run approve-proof` does the former, with an approval). On headless Linux it starts a private Xvfb display for headful Chromium; install Xvfb if missing. Saved Amazon session still comes from login:remote.

```json
{
  "titleId": "YOUR_TITLE_ID",
  "format": "paperback",
  "fileType": "interior",
  "filePath": "/absolute/manuscript.pdf",
  "expected": {
    "trimSize": "8x10",
    "bleed": true,
    "inkAndPaper": "Premium color interior, white paper",
    "coverFinish": "GLOSSY",
    "hasPublisherBarcode": false
  }
}
```

Optional `aiImages` is exact visible disclosure option; change it only from verified project facts. `confirmAiDisclosure: true` confirms current disclosure after checking every answer. No disclosure values are invented by default.

Upload/save HTTP 200 and persisted filename prove file transfer, not PDF acceptance. Run `npm run content:status -- TITLE_ID paperback --json` afterward. `NOT_READY` / `*_PROCESSING_NOT_COMPLETED` is pending; `FAILED` is failure. No blind retry loops. Unknown forms, CAPTCHA, settings mismatch or auth prompts stop without writing. Legacy REST endpoint still targets legacy forms.

All upload paths reserve shared slot before transfer. Limit is 20 attempts per rolling hour, including failures and uncertain outcomes. Dry-run consumes no slot. `upload_limit` stops operation; wait until reported slot time. Never clear ledger to retry. All account commands must share session directory.
