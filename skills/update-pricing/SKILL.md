---
name: amazon-kdp-update-pricing
description: Updates Amazon KDP book pricing — list price, territory prices, KDP Select enrollment, royalty plan. Use when changing book prices or Kindle Unlimited enrollment.
disable-model-invocation: true
---

# KDP Update Pricing

Edits the **pricing** page and saves. Always dry-run first.

## Single book (dry run)

```bash
npm run api -- POST /api/kdp/pricing/update '{
    "titleId": "YOUR_TITLE_ID",
    "format": "paperback",
    "dryRun": true,
    "changes": {
      "listPriceUsd": "9.99",
      "prices": { "GBP": "7.99", "EUR": "8.99" },
      "territory": "worldwide",
      "kdpSelect": true,
      "royaltyPlan": "70"
    }
  }'
```

Set `"dryRun": false` to save the draft.

If the page offers only "Save and Publish", as KDP does for live books, the update stops with
`draft_save_unavailable` and saves nothing. The new price then has to be published: use
`publish:book` with `titleId`, `"publish": true` and the pricing, which needs an approval.

## Supported fields

| Field | Formats |
|-------|---------|
| `listPriceUsd` | all |
| `prices` (currency code → value) | all |
| `territory` (`worldwide` / `individual`) | all |
| `kdpSelect` | kindle only |
| `royaltyPlan` (`35` / `70`) | kindle only |

## API

| Method | Path |
|--------|------|
| POST | `/api/kdp/pricing/update` |
| POST | `/api/kdp/pricing/update/batch` |

**Agents:** Update one title per request. Wait for each save to finish before starting the next book. Do not use the batch endpoint for multi-book agent work.

## Rate limiting

Same as metadata updates — a random 4-10s wait before every KDP request (`KDP_REQUEST_DELAY_MIN_MS` / `KDP_REQUEST_DELAY_MAX_MS`).
