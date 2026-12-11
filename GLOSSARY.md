# Rental Ledger

A ledger for one person's or household's rental properties: income and expenses per property, kept so a tax preparer can work from them.

## Language

**Entry**:
One dated income or expense line in a property's books, with a signed amount. The code and API call it a transaction.
_Avoid_: Transaction (in anything the user reads)

**Possible duplicate**:
An **Entry** in the same property with exactly the same signed amount as another, dated within 3 days either side of it, whatever its vendor or category. It is checked for a new **Entry** before it is saved, and across every saved **Entry** as a list to review. Deleted entries and payout fee rows never count.
_Avoid_: Duplicate (a possible duplicate is only a suspicion; the person decides)

**Same bank line**:
An **Entry** with the same property, date and signed amount as a row being imported, and no different bank reference (case and spacing don't count; a missing reference never differs). An import skips it as already in the books. Deleted entries and payout fee rows never count.
_Avoid_: Exact duplicate (it is the same line of the bank statement, not a second entry)
