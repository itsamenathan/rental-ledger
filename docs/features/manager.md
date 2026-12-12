# Manager paperwork

- Manager paperwork: statements/invoices are saved per month in `manager_documents` (file + text) by
  `server/services/manager-documents.ts`. Reading them is `server/services/saved-paperwork.ts` (`savedPaperwork`): each
  file is parsed once and kept per database and row, and that module alone decides which copy wins (a month's latest
  statement; a reservation from the latest statement it is on) and what an unreadable file does (left out of
  everything, a warning in its own month). Calendar, State tax and the month review all read it; parsing the CSV and
  invoice text is `manager-parse.ts`, reconciliation `manager-statement.ts`.
  Payout matching runs across every saved statement at once (`managerContext`), so a deposit goes to the stay it
  belongs to whichever month is viewed. Airbnb = one deposit; VRBO = ~30% deposit + balance, or batched in Stripe
  transfers (never offered for creation). Invoice lines are matched one-to-one (not `bulkCreate`, which would drop
  equal-amount lines): first an entry the page created from that line (same amount, reference `Invoice <n>` and the
  line's text; then reference alone, for an edited description), then amount + category, then amount on the manager's
  subcategory (only when there is one). Never match a created entry by reference + amount before every line has had
  its exact match, or one of two equal-amount lines takes the other's entry and that line is offered again. Known
  limit: an entry whose description was changed can still be taken by an earlier equal-amount line that is missing
  (entries don't record which line they came from). Never touch `external_id`/`reference` on existing rows; manager
  names are never
  hard-coded (CSV columns match by suffix, the subcategory comes from history).
- A payout that "differs" (a deposit near the stay, close to but not the statement's amount) is flagged for review
  when the month is saved (apply), once per transaction: the ids go in `flagged` on the `manager_statement` audit row,
  so a flag cleared by hand stays cleared. Its warning spells out the difference and the management fee's likely share.
- A month's review is three steps: `analyze` (manager-statement.ts) loads the paperwork and candidate entries,
  `matchMonth` (manager-match.ts, no database) matches stays and invoice lines and returns the checks as `Finding`s
  (a `kind`, a stable `id` and the facts), and `checkText` (manager-wording.ts) words them. Test a matching or check
  rule in `server/manager-match.test.ts`, without a database.
- The month page has one Add button at the foot of each list (Owner payouts, the invoice), sending only that list's ticks
  to `apply` (`create_income` or `create_lines`), grayed out at 0 ticked and absent once the list is all recorded. A
  card at the bottom, "Link manager paperwork to N transactions", shows only when `summary.to_link` > 0: the recorded
  transactions that lack their saved document (an invoice on each of its lines' transactions, the statement on the
  anchor), counted by `missingPaperwork` (which also names the documents, `unlinked_documents`) with the same checksum test `attachStored` uses, from the same
  `paperworkTargets` that apply attaches. Never write the pairs twice. After an Add the review reloads, and
  `src/review-ticks.ts` keeps what you unticked and the categories you picked in the other list.
- Checks that need no action show under the list they are about, never in a box of their own: `checkPlace`
  (`manager-check.ts`) says "payouts", "invoice" or none for each kind (none = the page already says it: the headline's
  counts, the payouts list's unexplained-deposits note, the invoice heading's "paid" date). The invoice adding up and
  the manager's transactions matching it is one check (`manager_total` with `linesAddUp`; `invoice_total` is then not
  emitted). "Filed under" (the manager's name) and "Attach" sit in the invoice card's foot; noting the reservation on
  deposits is always on (`tag_income` still defaults to true for API callers).
- Manager warnings can be "marked as explained" (`manager_acknowledgements`, keyed by a hash of the check's `id`).
  The id carries the amounts where a changed amount should ask again (a payout that differs: the reservation, payout,
  difference and deposit date), never the wording, so rewording a check in manager-wording.ts keeps its marks. A new
  check gets its own kind and id; changing an existing id drops its marks. Warnings from reading a file (`file`)
  have their text as their id, so rewording one in the parser asks again; "billed again" (`repeat`) by the invoice, the phrase and the earlier invoices
  (invoice-repeats.ts). Marks made before checks had ids (`w:` keys, a hash of the wording) are moved to their id key once,
  at startup (`rekeyExplainedChecks`); one that matches no warning any more becomes `old:…`. Months with entries to add or unexplained warnings count on the To do page.
- Invoice repeats (`server/services/invoice-repeats.ts`): each month's invoice lines are compared with the property's
  earlier saved invoices (`managerContext().paperwork.invoices`) at the detail level: `description` split on
  "; " into sub-items, normalized by `normalizePhrase` (months, years, dates, punctuation, a leading "(2)"/"2 x"
  stripped; a plain leading number kept). Amounts count only where a sub-item carries its own price; a line with no
  comparable detail is compared as item + amount. Recurring = the phrase is on 3+ months' invoices counting only
  months up to the one reviewed, never later ones (a later invoice must never change an earlier month's warnings).
  Same-month invoices are compared in (issued, saved) order; an invoice passed in directly is never compared with its
  saved copy (same number). Waiver/commission lines are skipped (reconciled against the statement). "Was scheduled
  in August" only warns if August's invoice billed the same item. Warnings are checks with `phrase`; "Repeat charge" is
  `invoice_repeat_dismissals` (per property, by normalized phrase), "Explained" is the usual acknowledgement.
- A statement row whose dates or money can't be read (`provider-values.ts`: not on the calendar, a stray letter in an
  amount) is left out with a warning naming the cells; an unreadable TOTALS payout is reported instead of checked.
  Invoice dates ("Issued November 6, 2026") are read the same way.
