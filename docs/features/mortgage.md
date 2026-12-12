# Mortgage

Track mortgage is off by default. The property switch controls navigation, the Tax suggestion and the
preparer summary. Turning it off preserves the records and keeps them in backups and MortgageStatements.csv.
The export includes loans without statements. Amount columns ending in _cents are whole cents.

A property can have multiple loans. Close one to keep its statements after a refinance. Only empty loans
can be deleted. Save a statement by loan and calendar month to replace that month, or supply its id
to correct the date. Moving it onto another statement is rejected. Omit optional fields on an update
to preserve them or send null to clear them. An omitted rate on a new statement inherits the previous
effective annual percentage, falling back to the loan rate. Backfills recompute rates and warnings.

Principal includes any extra principal. Escrow deposit and balance are independent. Totals cover only
recorded statements. A missing month can explain a balance warning. Payment candidates are live mortgage
expenses in the same property within one calendar month either side, excluding payout fees and payments
linked elsewhere. Moving or trashing a payment clears its link. Undo restores an available link.

The payoff estimate compounds monthly from the last statement, rounding interest to cents each month.
It assumes the scheduled principal and interest payment continues at the latest rate. Extra monthly
payments in the calculator are temporary. No projection writes a ledger transaction or changes taxes.

The Form 1098 suggestion counts distinct calendar months across all loans, including closed loans.
Use this changes only the draft interest field. The preparer summary uses the last recorded balance
and total interest for each loan with statements in that year.
