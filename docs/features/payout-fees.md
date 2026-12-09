# Stripe and Airbnb payout fees

- Payout fees (`server/services/payout-fees.ts`, shared by `stripe-import.ts` for Stripe's payments export and
  `airbnb-import.ts` for Airbnb's earnings export; the Import page switches to `PayoutFeeImport` when
  `feeExportKind` in `src/fee-exports.ts` recognises the header): deposits are booked net (they match the bank) and
  are never changed, because manager reconciliation, the bank-CSV duplicate check and state tax match deposits by
  exact amount. Each payout (Stripe `Transfer` po_…, dated by its last charge; Airbnb `Reference code` M-…, dated by
  the payout row, with the reservation/adjustment rows under it) that matches an unclaimed income row (no live fee rows linked to it yet) with
  exactly its net amount (±35 days) gets two rows on the deposit's date: the fees as an expense (default Commissions, subcategory
  "Stripe"/"Airbnb") and the same amount back as income ("Stripe fees"/"Airbnb fees"), `source` = "stripe"/"airbnb"
  (`FEE_SOURCES` in `fee-sources.ts`, mirrored in month-view.ts), external ids `<source>:<payout>:fee`/`:gross`, and
  `linked_to` = the deposit. `transactions.linked_to` is a general "belongs with" link: lists and the single-entry
  read add `links` (parent / child / sibling, with `source`; live entries only, `linksFor` in ledger.ts). In date
  order the Month and Transactions lists move a fee and its add-back under their deposit (`nestLinked`), each with a
  plain-words line (`linkSummary`: "Guest paid … by card; Stripe kept …", "Earned …; Airbnb kept …"); the edit dialog
  shows the payout's breakdown (`LinkedPanel`, from `feePayout` in month-view.ts) above Delete/Save, each line opening
  that entry. Anything that matches entries by amount filters them out with `notFeeImport` (manager `ledgerRows`, bank
  CSV `findMatches`, recurring, and the fee imports' own deposit matching). Stripe refunds and disputes are warnings
  only (the export doesn't say which payout they hit); Stripe's `Fee` already includes `Application Fee` (the booking
  platform's share). Airbnb: fees = Service fee + Fast pay fee, gross = Paid out + fees (resolution adjustments are
  already in the deposit, noted only), remitted tax is left out, and a payout whose "arriving by" date hasn't passed
  is pending and can only match a deposit dated on or after the payout. A fee and its add-back are deleted and
  restored together (`feePartner` in ledger.ts), an edit to one's amount, date or property changes the other to match,
  and a deposit moved to another date or property takes its fee rows along (`syncFeeRows`), as does deleting it (one
  shared `deleted_at`, which restoring the deposit uses to bring them back); re-adding a deleted payout frees the old rows' external ids, and those
  rows can't be restored beside the new pair. Header tests live in `fee-export-headers.ts`, shared with the app. The
  first import into a fee subcategory with no receipt rule of its own sets it to "never" (the
  export is the record; `receipt_rule_set` in the result).
