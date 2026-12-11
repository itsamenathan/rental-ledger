# Stripe and Airbnb payout fees

- Payout fees (`server/services/payout-fees.ts`, shared by `stripe-import.ts` for Stripe's payments export and
  `airbnb-import.ts` for Airbnb's earnings export; the Import page switches to `PayoutFeeImport` when
  `feeExportKind` in `src/fee-exports.ts` recognises the header): deposits are booked net (they match the bank) and
  are never changed, because manager reconciliation, the bank-CSV duplicate check and state tax match deposits by
  exact amount. Each payout (Stripe `Transfer` po_…, dated by its last charge; Airbnb `Reference code` M-…, dated by
  the payout row, with the reservation/adjustment rows under it) that matches an unclaimed income row (no live fee rows linked to it yet) with
  exactly its net amount (±35 days; or, for Stripe, one smaller by refunds, below) gets two rows on the deposit's date: the fees as an expense (default Commissions, subcategory
  "Stripe"/"Airbnb") and the same amount back as income ("Stripe fees"/"Airbnb fees"), `source` = "stripe"/"airbnb"
  (`FEE_SOURCES` in `fee-sources.ts`, mirrored in month-view.ts), external ids `<source>:<payout>:fee`/`:gross`, and
  `linked_to` = the deposit. `transactions.linked_to` is a general "belongs with" link: lists and the single-entry
  read add `links` (parent / child / sibling, with `source`; live entries only, `linksFor` in ledger.ts). In date
  order the Month and Transactions lists move a fee and its add-back under their deposit (`nestLinked`), each with a
  plain-words line (`linkSummary`: "Guest paid … by card; Stripe kept …", "Earned …; Airbnb kept …"); the edit dialog
  shows the payout's breakdown (`LinkedPanel`, from `feePayout` in month-view.ts) above Delete/Save, each line opening
  that entry. Anything that matches entries by amount filters them out with `notFeeImport` (manager `ledgerRows`, bank
  CSV `findMatches`, recurring, and the fee imports' own deposit matching). Stripe's export doesn't say
  which payout a refund came out of, so none is ever added: payouts with no exact deposit are then tried against
  smaller ones dated 0–14 days after the payout, short by refunds made from 35 days before its date to 7 after (exact
  matches go first, then each payout's own charges' refunds before another's; each refund is used once). Their fee
  rows' descriptions end "(after a refund)", which the lists read to not call the total what the guest paid, and
  "Deposited" per year counts the matched deposit. A payout with no exact deposit whose own charges' refunds, made by
  the day after its last charge, cover the net is "refunded": no deposit is expected, matched or counted. The
  preview's `refunds` (the app's "Refunds to check" rows) holds those the ledger needs a look at: `check` (neither a
  deposit nor a negative income entry of its amount, or of that day's refunds together, accounts for it),
  `counted_twice` (both do) and `never_paid` (an entry for a refunded payout). Disputes are `warnings`. Stripe's `Fee` already includes `Application Fee` (the booking
  platform's share). Airbnb: fees = Service fee + Fast pay fee, gross = Paid out + fees (resolution adjustments are
  already in the deposit, noted only), remitted tax is left out, and a payout whose "arriving by" date hasn't passed
  is pending and can only match a deposit dated on or after the payout. The deposit and its pair have one owner,
  `server/services/fee-pair.ts` (making the rows, their external ids, and what an edit, delete or restore takes along;
  `ledger.ts` asks it and writes): a fee and its add-back are deleted and restored together, an edit to one's amount,
  date or property changes the other to match, and a deposit moved to another date or property takes its fee rows
  along, as does deleting it (one shared `deleted_at`, which restoring the deposit uses to bring them back); re-adding a
  deleted payout frees the old rows' external ids, and those rows can't be restored beside the new pair. Header tests live in `fee-export-headers.ts`, shared with the app. The
  first import into a fee subcategory with no receipt rule of its own sets it to "never" (the
  export is the record; `receipt_rule_set` in the result).
- The Stripe and Airbnb exports are read through `rowReader` (`provider-values.ts`): a charge, reservation line or
  payout with a date or amount that can't be read is left out and becomes a preview warning (`unreadable` from the
  parser), never an amount of 0. An unreadable Airbnb payout takes its reservations with it.
