# Utilities

Tracking belongs to a property because its meters and payments belong to the same books. The flag in
the property editor controls the Money and More links for everyone using that property. It starts off.
Enabling with no meters creates Electric (kWh), Water (TGAL) and Gas (therms). Switching off preserves
all records, including in backups and UtilityUsage.csv in Download everything.

A meter name is unique within the property, even when archived. Archive hides the meter from the grid,
totals and charts. Restore brings it back. Only empty meters can be removed. Once a meter has usage, add a new meter to change units. A meter without a unit
tracks bills alone. Each reading records that month's use and positive bill cents independently.
Blank is missing, zero is measured. The grid shows the difference in units from last year's same month
and the rate in dollars per unit for positive usage. Rates, changes and totals are derived.

The grid opens in view mode. Edit readings enables inputs and payment links until Save, Cancel or Discard.
In Meters & bills, Combine bills creates a bill-only meter with `covers` set to two or more usage meter ids
from that property. A meter can be on only one active combined bill. Its usage remains independent.
Enter the full statement amount once, including taxes and fees. No rate is inferred from a shared amount.
Earlier months with separate charges retain their bills, links and rates. The grid, CSV preview and writes
prevent counting both types of bill in one month. Use separate bills clears the grouping and keeps the former
combined bill as a bill-only column. Archive hides that column and its history from totals.

The picker considers live Utilities expenses on this property in the adjacent months and the reading
month, excluding payout fees. Exact amount takes priority over subcategory, then proximity to mid-month.
Several readings can point to one payment. A new link fills a blank bill once. The amount stays independent
when the payment changes, moves to another property or is deleted. Moving or deleting clears the link. Undo restores it if the reading still belongs to the same property and has no replacement link.

The web import reads a wide CSV with a Date column, Electric (kWh), Bill Electric and similar columns.
Check the suggested mapping and choose whether to create meters from unmatched headers. Total is ignored
by default. An unmatched header without a unit offers a bill-only meter. Preview reports invalid and repeated rows. Commit checks again, skipping each meter and month
already present. Undo import removes unchanged imported readings. New meters have their own history entries.
Mappings are discarded. See server/services/utility-import.ts and server/services/utilities.ts.

The operations in server/operations/utilities.ts expose meters, reading batches and suggested payments to
REST and MCP. Use transaction_id on an individual reading to link a payment or null to unlink it.
