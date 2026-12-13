# Utilities

Optional, per property: what a property uses each month and what its bills come to. The flag in the property editor
(`track_utilities`, off by default) controls the Money and More links for everyone using that property. Switching it off
keeps every record, in backups and in Download everything (`UtilityUsage.csv`, `UtilityBills.csv`). Nothing is created
when it is switched on: the first visit to the page opens "Utilities & bills" empty.

## Two things, not one

- A **Utility** is something measured each month, with a name and a unit (Electric, kWh). A **Reading** is one month's
  usage of a utility. Blank is no reading and zero is a real zero; usage takes decimals.
- A **Bill** is what a provider charges: a name and the utilities it covers (`covers`, utility ids; none for internet or
  trash), with one amount a month in positive cents including taxes and fees. A month's amount may be linked to the
  Utilities transaction that paid it.

A bill is not a meter and has no usage. The old model (a meter per bill, and a hidden "combined" meter covering others)
was replaced because a statement covering electric and water had to be built from three meters and a month showed
different columns depending on what had been typed. Migration `0031` converts it: a meter with a unit becomes a
utility, a meter without one becomes a bill, and a meter with a unit that had amounts gets a bill of its own.

There are no rates, cost per unit or year-over-year change text: the owner tracks usage and cost only. A shared bill
has no honest per-utility rate.

## Rules

- Names are unique within a property among utilities, and among bills (archived ones included). A utility's unit can't
  change once it has usage.
- Bills have no dates. When bills change (water moves onto the city bill), add the new bill and enter amounts from then
  on. A utility may be covered by several bills over time, but one month may not have amounts on two bills that cover the
  same utility (`billConflict` in `utility-values.ts`, checked by every save, the CSV preview and undo). The message names
  the month and both bills.
- Archive stops new entries: saving to an archived utility or bill says to restore it. The grid (`yearGrid`) still shows an
  archived column in any year that has something entered, read-only, and counts it in totals and charts, so history is
  never dropped. A column with nothing that year is hidden. Remove works only with no usage or amounts, and a utility on a
  bill must be taken off it first.
- Total is the sum of the month's bill amounts and the year row sums every column. Both are computed, never stored.

## Linking a payment

`candidates` suggests live Utilities expenses on the property from the month before through the month after, without payout
fees. Order: the exact amount typed for the bill, then a subcategory equal to the bill's name or one of its utilities, then
the date closest to mid-month. A link is one per bill per month. The typed amount stays; a blank one takes the payment's
amount once; a "Paid $X" flag shows when they differ. One payment can be linked from several bill months. Trashing a
payment or moving it to another property clears the links (`clearUtilityLinks`) and keeps the amounts. Undo restores a link
only if the amount is still unlinked and the payment is in the same property. The transaction's edit form lists the bills
it pays under "Goes with a utility bill".

## Page and editing

The grid opens read-only. Edit readings enables inputs and links until Save, Cancel or Discard, and one Save writes the
changed usage and amounts together (`saveMonths`), as one entry in the change history. The first visit with nothing set up
opens Utilities & bills. Charts under the grid: Bills by month (stacked by bill) and Usage this year against last year for
one utility.

## CSV import

A wide CSV: a date column and a column per utility or bill. `inspect` guesses from the header ("Electric (kWh)" is usage,
"Bill Power" or "City bill" an amount, a bare name is usage when a utility has it). Total is never guessed. An unmatched
column can create a utility (needs a bracketed unit) or a bill (covers nothing; the result says to set what it covers).
Preview reports each month as New, Existing, Repeated or Error; months and cells already entered are skipped, never
overwritten, and a month that would count a utility twice is an error. Unreadable dates or amounts leave the row out. One
Undo import removes only the unchanged values it added. Mappings are not saved.

## Operations

`server/operations/utilities.ts`: `list_utilities`, `save_utility`, `save_bill`, `list_utility_months`,
`set_utility_months`, `utility_payments` (REST and MCP), and the three CSV routes (REST only). Use `transaction_id` on an
amount to link and `null` to unlink.
