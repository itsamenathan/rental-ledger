# Entries and entry lists

- Subcategories are free text on transactions (Grist layout, e.g. Management Fee → Acme PM). The `subcategories`
  table only remembers names for suggestions; categories, their subcategories and rename/remove/merge live in
  `server/services/categories.ts`.
- Month page (`src/pages/Month.tsx`, `src/components/MonthTransactions.tsx`): the Transactions card's filter chips,
  search, category, date order and List/By category layout live in the URL (`show`, `q`, `cat`, `sort`, `view`;
  `src/month-view.ts`, defaults left out) and are applied in the browser to the month's entries. The search and
  filters mean the same as the API's `q`/`kind`/`needs_review`/`needs_receipt`/`category`, so "Export CSV" sends them
  and downloads what's on screen. Month links and Add's `back` keep the view. `listTransactions` adds `needs_receipt`
  to each item (from `missingReceiptIds`, never a second rule). Row flag/receipt buttons use the normal PATCH and
  attachments routes (online only; no outbox). The recurring card folds done bills away and becomes one line when
  nothing needs attention.
- Transactions page (`src/pages/Transactions.tsx`) uses the same rows as the Month page (`TxRow` in
  `src/components/TxRows.tsx`: flag/receipt popovers, offline-pending note, optional select checkbox) and the same
  chips/search/order controls, but filters and pages on the server with the API's own params (`kind`, `needs_review`,
  `needs_receipt`, `sort=date_desc`…, not `month-view.ts`), so links from To do, Reports, Files etc. keep working.
  Less-used filters sit behind "Filters"; in date order rows are grouped under month headings that link to the Month
  page. Its chip numbers come from `counts=true` on the list (`transactionCounts`: the other filters, without
  kind/needs_review/needs_receipt). Every list of entries uses `TxRow` (Overview's Recently changed, Add's "Added just
  now" via the list's `ids` filter, Files' "Needs a receipt" with `onDropFiles` and its link picker with
  `actions: false`), and entries are named by `txParts` everywhere (Files, To do, the edit dialog, toasts); recurring
  series use the same rule on the server (`labelOf`: vendor · subcategory, else the category). Files has the Month
  page's `MonthPicker` and the same `tx-tools` search row. Ticking entries (`useTxSelection` in hooks.ts) is on both Month and Transactions with no
  mode to turn on: every row has a checkbox (faint until hover with a mouse; on touch screens hidden until a long press
  or the touch-only "Select", after which a tap ticks), shift-click ticks a range (rows in screen order within the
  card), `TxHeader` has select-all, Esc clears, and a page/filter/month change starts over. `BulkBar` (after the list,
  sticky at the bottom) shows while anything is ticked and acts only on the ticked entries still on screen: Edit…
  (`BulkEdit.tsx`: every field "No change" until set, fields that can't apply to the mix hidden or explained), Mark
  reviewed, Delete. `bulkUpdate` (ledger.ts) is all or nothing, names each entry that can't take the change in
  `details.failures`, and returns `before` (each entry's `RESTORABLE_ENTRY_FIELDS`, the same list change history puts
  back, + `refund: true` so a refund passes the sign check + `expected_updated_at`); Undo sends them back as
  `{changes: [{id, patch}]}` (`src/bulk-update.ts`), and a payout fee's partner follows as on any edit.
- Entry form (`src/components/TxForm.tsx`: Add, the edit dialog, and editing an entry waiting in the outbox) only
  renders a draft; its rules live in `src/entry-draft.ts` (no React, tested in `src/entry-draft.test.ts`): how a draft
  starts (saved entry, outbox payload or prefill), what each pick changes (the amount's sign from kind + refund,
  direct/indirect following the category until picked, a known payee filling the category, the category carried over
  by "Save & add another"), and the create payload and offline edit's patch (`changedFields`). A new entry field goes in
  that file only: `Seed`, `seedFromPayload`, `PATCH_KEYS`, `Draft`, `startDraft`, `EntryPayload` and `toSave`; payloads already in someone's outbox keep opening.
- Possible duplicates (`GLOSSARY.md`, `possibleDuplicates` in `existing-entries.ts`): a warning, never a refusal. One rule: live
  entries of the same property with exactly the same signed amount within `POSSIBLE_DUPLICATE_DAYS` (3,
  `server/services/duplicate-window.ts`, shared with the CSV import's default `window_days` and the app), payout fee rows
  (`notFeeImport`) and trashed entries left out. The entry form (new entries only, `onOpenEntry` from `AddEntry`) asks
  `GET /api/transactions/similar` (MCP `find_possible_duplicates`, read-only) as the amount, date and property are typed
  (`usePossibleDuplicates`, `DuplicateNotice`: `alert warn` + `TxRow`s) and Save is unchanged. An entry saved offline was
  never warned, so the outbox's replay sends `flag_if_duplicate: true` (added in `send()`; a REST-only field of `add_transaction`,
  `mcp.omit` in `server/operations/entries.ts`, not taken by bulk) and the server saves it with `needs_review` and a note naming the
  matches; an online "save anyway" is never flagged. The Manager review's preview adds `possible_duplicates` to the
  missing payouts and invoice lines it would add, leaving out every entry the review has claimed (matched deposits and
  lines in any saved statement, deposits tagged as another stay's); applying doesn't check again.
- "Is this already in the books?" is answered in `server/services/existing-entries.ts`: the candidates (live, this
  portfolio, payout fee rows left out: `candidateWhere`), how references compare (`sameReference`: case and spacing
  don't count; `referencesAgree`: a missing one never disagrees), and the two kinds of match. A possible duplicate is
  for the person to decide; the same bank line (`isSameBankLine`: same property, date and amount, references agree)
  is skipped by an import: bulk add with `skip_duplicates` (`findDuplicates`, after the external id) and the CSV
  preview's "duplicate" rows (`findMatches`, which tries equal references first). Payout fees and state tax match
  deposits by their own rules.
  The quick "Add $…" on a missing recurring bill (`RecurringAlertRow`) posts directly and doesn't warn.
  Entries already saved are scanned by the same rule (`server/services/duplicate-scan.ts`): connected groups (day 1, 4,
  7 are one) over the whole history, one To do row each ("Possible duplicates", `PossibleDuplicateRow`; the newest 5,
  then "Show all"), counted in the badge (`todoSummary`: `possible_duplicates` + `possible_duplicate_groups`; REST
  `GET /api/possible-duplicates`, MCP `list_possible_duplicates`; the To do page reads the newest 200 groups with their
  entries from `GET /api/todo/list`, `todoList`). A group a recurring bill's duplicate alert already
  names is left out (`recurring().duplicate_alert_ids`, which counts dismissed alerts too). It writes nothing and never
  sets `needs_review`. "Not a duplicate" (`POST /api/possible-duplicates/dismiss {ids}`, MCP
  `dismiss_possible_duplicates`, undo = `/restore`) stores each matching pair of the group in
  `possible_duplicate_dismissals` (lower id first), so edits keep it dismissed but a new entry joining the entries
  makes a new group. Deleting the entries uses the normal transaction delete.
