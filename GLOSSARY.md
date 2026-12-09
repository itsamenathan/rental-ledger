# Rental Ledger

A ledger for one person's or household's rental properties: income and expenses per property, kept so a tax preparer can work from them.

## Language

**Entry**:
One dated income or expense line in a property's books, with a signed amount. The code and API call it a transaction.
_Avoid_: Transaction (in anything the user reads)

**Possible duplicate**:
An existing **Entry** in the same property with exactly the same signed amount, dated within 3 days either side of a new **Entry**, whatever its vendor or category. Deleted entries and payout fee rows never count.
_Avoid_: Duplicate (a possible duplicate is only a suspicion; the person decides)
