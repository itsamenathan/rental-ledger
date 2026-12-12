# Recurring bills

- Recurring bills (`server/services/recurring.ts`) are stored: `recurring_series` (property, name override, cadence,
  `tracked`) and `transactions.recurring_id`, so a vendor or subcategory edit, a category merge or a rename can't make a
  bill look unpaid (it used to be a text key of property:category:vendor:subcategory, recomputed per request). A
  series' category/vendor/subcategory/allocation are its latest entry's, never stored. History, schedule, missing
  months and alerts are computed from the series' live entries (`describe`, with the stored cadence). A new entry joins
  a series in `insertRow` (`autoLinkEntry`: same property + category + subcategory, then vendor equal, or a blank vendor
  on either side; ambiguous = no link); a patch to `property`/`category` takes it out, a patch to `vendor`/`subcategory`
  keeps it (or links it if it had none), `recurring_id` in a create/patch sets or clears it by hand (`assertSeriesFits`:
  same property). Payout-fee rows never join. Unlinked entries on a steady schedule are `suggestions` (`detectCadence`),
  confirmed with `trackSeries` (`tracked: false` = "Not recurring": the entries link to an untracked series so later ones
  join it and nothing is suggested again). "Not tracked" is the series' flag, "nothing was due" is `recurring_dismissals`
  (`series_id` + month). Record payments, "Add it" (`addLinkFor` → `/add?recurring_id=`) and To do's quick add pass
  `recurring_id`; the entry form's More → Recurring sets it, or starts a bill from the entry (`start_cadence` calls `trackSeries` inside the
  same guarded edit, including replay). `monthChecklist` items carry `candidates`: unlinked entries of the month with the bill's property, category and
  subcategory, offered as "Is it …? Link" while the bill is unpaid. Suggestions also show on To do ("Might be recurring",
  and `recurring_suggestions` in `todoSummary`; the page reads series, alerts and suggestions from `todoList`, `GET
  /api/todo/list`, which works them out once with the counts), never counted in the badge. `backfillRecurringSeries` (db.ts, after migrating, once per
  portfolio via `portfolios.recurring_backfilled`; the migration set existing portfolios to false) converted the old
  detection's bills and legacy dismissals (`series_key`, read only there) and linked later entries by the same rule;
  the `series_key` column and the `recurring_dismissals` month = '' meaning are legacy. Tests in `server/recurring.test.ts`
  pin the rules with a fixed `today`.
