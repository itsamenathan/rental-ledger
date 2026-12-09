# Files and receipts

- Receipts picked in the entry form upload right away to `pending_uploads` (`server/services/uploads.ts`,
  `POST /api/uploads`) and are attached by `upload_ids` on create/update inside the save's transaction; the form
  discards them when closed unsaved (`src/receipt-uploads.ts`), and stale ones are pruned after 24 hours. REST only.
- The Files page (`server/services/files.ts`) lists one item per stored file (sha256) with every entry it's attached
  to: receipts by their entry's date, manager paperwork by the month it covers. Trashed entries are left out.
- "Needs a receipt" is decided only by `needsReceipt()` in `server/services/receipts.ts`: the subcategory's rule
  (`subcategories.receipt_policy`/`receipt_min`, null = same as the category) else the category's
  (always/threshold/never + optional `receipt_min`), minus vendors on the `receipt_exclusions` never-ask list. To do,
  Files, the tax report check and the `needs_receipt` transaction filter all use it; don't add another amount filter
  for receipts. Setting a rule on a used-only subcategory saves its `subcategories` row first.
- Zip downloads stream through `gatedZipStream`/`zipStream` in `server/services/zip.ts` (files read and compressed
  one at a time, off the event loop); never build a whole archive in memory. Restores inflate one entry at a time.
