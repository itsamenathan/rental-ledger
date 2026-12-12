# Taxes

- Tax report = the tax preparer's rental worksheet (`server/worksheet.ts`, `taxReport` in `reports.ts`), nothing
  more: no Schedule E math, rental-% split, depreciation or net; the preparer does the tax work. Direct and Indirect
  columns at full amounts. A category goes on the worksheet line it's named after (`WORKSHEET_LINES`, no mapping
  column, so renaming moves it); the rest are listed under "Other". Mortgage payment categories (`isMortgagePayments`)
  are never copied: the "Mortgage interest" line is the 1098 figure from `tax_years`, and escrow-paid property tax and
  insurance are added to their lines. The sheet's general information is `properties.worksheet_details` (flat fields
  in the API); the yearly 1098 and escrow amounts are `tax_years` columns. Categories have no tax-line field:
  mortgage payments are recognised by name (`isMortgagePayments`), which also sets a new category's default receipt
  rule. Only collect what the owner asked for: the sheet's other general-information boxes print blank. The
  preparer zip also holds the sheet filled in (`server/services/worksheet-pdf.ts`): our own drawing of organizer sheet
  18 (never commit the preparer's blank PDF; the repo is public), with a notes page for what the boxes can't say.
  Boxes the app has no data for stay blank. Look at a rendered page (`pdftoppm`) after changing the layout.
- Tax page (`src/pages/Reports.tsx`): the sheet's card (page 1 as `GET /api/reports/tax-worksheet.svg`, the PDF at
  `tax-worksheet.pdf`, `?download=1` to save, and the preparer zip), "Before you file", then General information, which
  holds everything the person fills in for the year (1098 and escrow, notes; one Save). Days rented and personal use
  are only shown: they come from occupancy and can't be typed over (the old `tax_years` override columns are unused). "Mortgage check"
  at the bottom only reads. The SVG is drawn by the PDF's own layout code (`worksheetSvg`, a stand-in page), so use
  only `drawText`/`drawLine`/`drawRectangle` there, or teach the stand-in the new call.
- Starter categories (`DEFAULT_CATEGORIES` in `server/seed.ts`) are the worksheet's lines (a test keeps them equal),
  each with a direct/indirect `default_allocation` that a new entry takes unless it names one
  (any entry can override it). Tests of transaction logic seed the fixed `TEST_CATEGORIES` (`server/test-categories.ts`)
  instead, so changing the starters doesn't touch them.
- Possibly depreciable flag (`possible_depreciation` + `depreciation_note` on an expense, `docs/depreciation.md`): a reminder
  for the preparer only. It changes no totals and calculates nothing; the tax report and preparer package list flagged entries.
- Quarterly state sales tax (`server/services/state-tax.ts`, State tax page `/p/<id>/state-tax`): the app never
  computes tax; the return takes only the gross = owner `payout` of every reservation whose channel doesn't match
  /airbnb/i (`isAirbnb`) and isn't cancelled, by CHECK-OUT date (Mar 31 → Apr 2 is Q2, Dec 30 → Jan 3 is Q1 of the new
  year; the whole payout, never split by night), read from ALL saved
  statements through `savedReservations` (`saved-paperwork.ts`) (deduped by reservation id, latest statement wins; also used by
  `managerContext` and the calendar). Sums in cents. Ended months of the quarter without a readable statement are
  warnings (a statement covers its month's check-outs, so the month after isn't needed); counted rows with no channel
  warn. Due date =
  the 20th after the quarter (Q4 → Jan 20 next year), always derived, never stored. Status: a `state_tax_filings`
  row = paid, else open / overdue (derived) / in_progress. Mark paid creates the expense in the same `tx()` (category
  "Taxes", else the starter "Taxes - other", or a given `category`; subcategory "", allocation direct, negative) or links an existing one (`transaction_id`, unique per filing);
  the confirmation file goes through `upload_ids` onto that expense. An identical replay returns the filing, a
  different payment for a paid quarter is a 409. Clearing keeps the expense unless `trash_expense` (soft delete);
  a trashed or changed linked expense shows as `expense_warning`. To do reminders (due within 14 days or overdue)
  only for properties with a Location ID (`properties.state_tax_location_id`) or a filing, back to the first saved
  statement/filing and at most 4 quarters. Summary.txt gets a line per quarter.
