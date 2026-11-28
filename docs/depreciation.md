# Depreciation tags on expenses

An expense can be tagged to be depreciated rather than deducted in full: a $999 couch, a carpet replacement. The app
then estimates a yearly amount for it. **The estimate is for the preparer to confirm. It is not tax advice.** The
app only organizes records and shows the arithmetic.

## What the tag does

- The entry is left out of the **direct** and **indirect** expense totals, including the "not yet marked" group and
  the ≥ $2,500 "may need to be depreciated" check.
- Each tagged item gets a yearly amount on **Schedule E line 18** (depreciation), next to the property's building
  estimate. A `direct` item goes in whole. An `indirect` item (or one with no allocation) is split by the year's
  rental-use %, like other indirect expenses.
- The entry still counts as money spent in the Overview, the ledger, and the transaction exports. Only the tax report
  treats it differently.

## Fields

| Field                            | Meaning                                                                                |
| -------------------------------- | -------------------------------------------------------------------------------------- |
| `depreciation.class_years`       | Recovery period: 3, 5, 7, 10, 15, 20 (personal property) or 27.5, 39 (real property)   |
| `depreciation.basis`             | Depreciable cost in dollars. Defaults to the entry's amount when tagged                |
| `depreciation.placed_in_service` | Date the item was first used for the rental (YYYY-MM-DD). Defaults to the entry's date |

Set it on create (`POST /api/transactions`, `add_transaction`), on an existing entry (`PATCH /api/transactions/:id`,
`update_transaction`, or the Entry form's "Depreciate instead of expensing"), or on many at once (`bulk_update_transactions`).
Send `depreciation: null` to remove the tag. The three values are stored with the entry, so editing its date or
amount later does not move the basis or the placed-in-service date. Change them by tagging again.

The entry must be an expense (an expense category, a negative amount). Changing a tagged entry to income, or making
its amount positive, is refused until the tag is removed.

Entries show the stored values as `depreciation_class_years`, `depreciation_basis` (dollars) and
`depreciation_placed_in_service`; all three are `null` for an ordinary expense.

## Conventions

- **Straight line** over the class life, no salvage value. Each tax year's amount is the cumulative amount through the
  end of that year minus the cumulative amount through the end of the year before.
- **Real property (27.5 and 39 years): mid-month convention.** The first year gets (12 − month + ½) / 12 of a full
  year, counting from the placed-in-service month. This is also what the property's building estimate uses.
- **Everything else (3–20 years): half-year convention.** The first year gets half a year whatever the month. The last
  half-year falls in the year after the life ends. A 5-year item takes 10%, 20%, 20%, 20%, 20%, 10% of its basis over
  six tax years.
- Depreciation runs from the **placed-in-service date**, not the date the entry was paid. A couch paid in 2025 and
  placed in service in 2025 is depreciated in 2026 through 2030, even though the 2026 report has no 2025 expense.
- Only items placed in service by the end of the tax year are counted. An item whose depreciation is finished
  stops appearing once no amount is left for the year.

## Not handled

These need a preparer's decision, and the app does not attempt them:

- **MACRS rates.** Classes of 3–20 years normally use 200% or 150% declining balance, which takes more in the early
  years. This estimate is straight line, which is lower early on. Ask the preparer which method applies.
- **Elections and special rules:** bonus depreciation, §179 expensing, the de minimis safe harbor, the mid-quarter
  convention (triggered when more than 40% of a year's additions are placed in service in Q4), and the §280A
  personal-use allocation for the item itself.
- **Dispositions.** Selling, scrapping or giving away a tagged item does not stop its depreciation or create a gain
  or loss.
- **Basis adjustments:** improvements to an item, partial business use of a single item, or casualty losses.
- **Changes to earlier years.** Tagging, untagging, or changing the basis or date of an item changes this year's
  numbers and every later year's. Earlier years are not recalculated, and the app does not know which years were
  already filed. Earlier years already filed without depreciation (or with a different figure) need a preparer's
  treatment, such as a catch-up adjustment or an accounting method change.
- **Double counting.** A building improvement that is already part of the property's building basis should not also be
  tagged. The app does not check for this.

## Where it shows

- Tax report (`GET /api/reports/tax?year=`): `depreciation_items` lists each item with this year's amount, the amount
  taken in earlier years, the basis and the allocation. Schedule E line 18 includes them. A `depreciation_tags` check
  says how many there are.
- Preparer package (`GET /api/reports/tax-package.zip`): `Summary.txt` has a "Depreciation of tagged expenses" section
  with the basis, earlier-year depreciation and this year's amount for each item. `Tax summary <year>.csv` has a
  "Depreciation (tagged)" row for each item and a "Depreciation (building)" row for the property estimate.
- Entry form: "Depreciate instead of expensing" under the allocation choice on expenses.

## Code

- `server/services/depreciation.ts`: the math (`depreciationForYear`, `conventionFor`), the input schema and the rule
  that a tag is stored whole.
- `server/services/reports.ts`: the tagged-item query (by placed-in-service date) and the line 18 split.
- `server/services/preparer.ts`: the summary section.
- `server/services/ledger.ts`: the create and update paths, and the output fields.
- Tests: `server/depreciation.test.ts` (conventions, the transaction API and MCP tools, the tax report across years, the
  preparer package) and `server/api.test.ts` (the building estimate).
