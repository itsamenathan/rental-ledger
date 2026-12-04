# Possibly depreciable expenses

An expense can be flagged for the preparer to decide whether it should be depreciated rather than deducted in full:
a $999 couch, a carpet replacement. The flag and a short note are all the app stores. It does not calculate
depreciation, pick a class, or change any totals. **The flag is a reminder for the preparer. It is not tax advice.**

## What it does

- The entry keeps its normal category, allocation and amount. The direct, indirect and unallocated totals are the
  same whether it is flagged or not.
- The worksheet line an entry is on notes how much of it is flagged.
- The tax report lists flagged entries in a "Possibly depreciable" check (with links to them), and the preparer
  package lists them in `Summary.txt` under "POSSIBLY DEPRECIABLE" with their note. The tax CSV has a
  "Possibly depreciable (preparer to decide)" row for each.
- Only expenses can be flagged. Flagging an income entry is refused.

## Fields

| Field                   | Meaning                                                                 |
| ----------------------- | ----------------------------------------------------------------------- |
| `possible_depreciation` | `true` flags the expense. Default `false`.                              |
| `depreciation_note`     | Why it was flagged, for the preparer. Cleared when the flag is removed. |

Set them on create (`POST /api/transactions`, `add_transaction`), on an existing entry (`PATCH /api/transactions/:id`,
`update_transaction`, or the Entry form's "Possibly depreciable" checkbox under "More"), or on many at once
(`bulk_update_transactions`). Filter with `possible_depreciation=true` on `GET /api/transactions`
(`search_transactions` in MCP).

## Not handled

Everything about the depreciation itself is for the preparer: the recovery period, the convention (mid-month,
half-year, MACRS or straight line), §179, bonus depreciation, the de minimis safe harbor, the mid-quarter convention,
the basis, when the item was placed in service, and what happens when it is sold. The app records none of these.

## Code

- `server/db/schema.ts`: the two columns on `transactions`.
- `server/services/ledger.ts`: create, update, list filter and the expense-only rule (`assertFlagOk`).
- `server/services/reports.ts`: the flagged list and its check in the tax report.
- `server/services/preparer.ts`: the summary section.
- Tests: `server/possible-depreciation.test.ts` (flags, totals unchanged, list, preparer package, MCP tools).
