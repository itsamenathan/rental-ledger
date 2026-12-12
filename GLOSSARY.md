# Rental Ledger

A ledger for one person's or household's rental properties: income and expenses per property, kept so a tax preparer can work from them.

## Language

### Portfolios and properties

**Portfolio**:
One person's or household's **Properties** together, with the people who can open them.
_Avoid_: Account, books (for several properties), workspace

**Property**:
One rental with its own **Books** inside a **Portfolio**.
_Avoid_: Listing, unit, rental

**Owner**:
The person or household a **Portfolio**'s **Properties** belong to, as opposed to guests and the property manager. Whoever is using the app is "you", not the **Owner**.
_Avoid_: Landlord, host, and "owner" for whoever is signed in

**Books**:
A single **Property**'s own accounting: its **Transactions**, **Occupancy** and paperwork.
_Avoid_: Using "books" for a **Portfolio** or for all properties together; "ledger" (that is the app's name, not a place the data lives)

**Login**:
Someone's sign-in to the server, which can open several **Portfolios**.
_Avoid_: User, account

**Role**:
What a **Login** can do in one **Portfolio**: **Admin** (also decides who has access), **Member** (keeps the **Books**) or **Viewer** (only looks).
_Avoid_: Member (for anyone with access: say "people with access")

**Server administrator**:
Whoever runs the server: makes **Portfolios**, manages **Logins** and backups, and can look into any **Portfolio** without changing it. Not a **Role**.
_Avoid_: Instance admin, superuser

### Transactions

**Transaction**:
One dated income or expense line in a **Property**'s **Books**, with a signed amount, whether typed in or imported from a bank or card export. One imported transaction can bring others with it (a **Deposit** and its **Payout fee**), and some never touch the bank (**Manager invoice** lines taken out of a **Payout**).
_Avoid_: Entry, line item, record, "in the ledger" for the list of **Transactions**

**Deleted**:
A **Transaction** taken out of the **Books** that Change history can still bring back.
_Avoid_: Trash, trashed, archived

**Archived**:
A **Category**, **Property** or **Portfolio** no longer offered for new **Transactions**, with its history kept.
_Avoid_: Deleted, hidden, inactive

**Refund**:
Money back on an expense, recorded in that expense's **Category** so it lowers it.
_Avoid_: Reversal, credit

**Guest refund**:
Money returned to a guest for a **Reservation**, which lowers income.
_Avoid_: Refund (on its own), reversal, chargeback

**Category**:
The kind of income or expense a **Transaction** is, named after the **Tax worksheet** line it lands on where there is one.
_Avoid_: Account, tax line

**Subcategory**:
A grouping inside a **Category**, often whoever was paid (Management Fee → the manager) and sometimes a kind of thing (Utilities → Electric). Only the **Category** matters for taxes.
_Avoid_: Tag, sub-account

**Payee**:
Who a **Transaction** was paid to or received from, as named on the receipt or statement. A known **Payee** suggests its usual **Category**, and it may repeat the **Subcategory**.
_Avoid_: Vendor, merchant

**Flagged**:
A **Transaction** marked to be looked at again before the **Books** are trusted, with a note saying why. You or the app can **Flag** one; **Unflag** takes the mark off once it's fixed or fine.
_Avoid_: Needs review, mark reviewed, cleared (that's the bank's word), approved

**Allocation**:
Whether an expense is **Direct** (for the rental alone) or **Indirect** (shared with personal use), always recorded at its full amount.
_Avoid_: Split, rental percentage

**Possible duplicate**:
A **Transaction** in the same property with exactly the same signed amount as another, dated within 3 days either side of it, whatever its **Payee** or **Category**. It is checked for a new **Transaction** before it is saved, and across every saved **Transaction** as a list to review. Deleted transactions and **Payout fees** never count.
_Avoid_: Duplicate (a possible duplicate is only a suspicion; the person decides)

**Same bank line**:
A **Transaction** with the same property, date and signed amount as a row being imported, and no different bank reference (case and spacing don't count; a missing reference never differs). An import skips it as already in the books. Deleted transactions and **Payout fees** never count.
_Avoid_: Exact duplicate (it is the same line of the bank statement, not a second transaction)

**Import settings**:
What's remembered for one bank's or card's export, such as which column holds what and its **Skip rules**.
_Avoid_: Profile, saved settings, mapping

**Skip rule**:
Text that makes an import leave out the export's rows containing it, such as money-market sweeps.
_Avoid_: Filter, ignore rule

**Waiting to send**:
Changes saved on this device without a connection, sent when it comes back.
_Avoid_: Outbox, queue, waiting to sync

### Receipts and files

**Receipt**:
A file attached to a **Transaction** as proof of it: a photo, scan, PDF, invoice or statement.
_Avoid_: Attachment, document

**Manager paperwork**:
The **Manager statements** and **Manager invoices** saved for a month, which belong to the month rather than to one **Transaction**.
_Avoid_: Manager documents

**File**:
Either a **Receipt** or **Manager paperwork**, when it doesn't matter which.
_Avoid_: Upload, attachment

**Receipt rule**:
A **Category**'s or **Subcategory**'s answer to when its **Transactions** need a **Receipt**: always, at or above an amount, or never. A **Subcategory** without one follows its **Category**, and some **Payees** never need one.
_Avoid_: Receipt policy

**Needs a receipt**:
A **Transaction** whose **Receipt rule** asks for a **Receipt** and that has none.
_Avoid_: Missing receipt, receipt required

### Recurring transactions

**Recurring transaction**:
A **Transaction** expected on a schedule, income or expense, such as the water bill or a monthly parking rental; the ledger notices when one is missing but never adds it ahead of time.
_Avoid_: Bill, series, subscription, scheduled transaction

**Suggestion**:
**Transactions** that look like a **Recurring transaction** but that nobody has confirmed.
_Avoid_: Detected bill

**Not recurring**:
An answer that a **Suggestion** isn't a **Recurring transaction**, so it isn't suggested again.
_Avoid_: Not a bill, ignored

**Nothing was due**:
An answer that a **Recurring transaction** had no payment in a given month on purpose.
_Avoid_: Skipped, dismissed

### Money coming in

**Deposit**:
An income **Transaction** for money that reached the bank, at exactly the amount the bank shows.
_Avoid_: Payout (for the bank side)

**Payout**:
Money a platform (Stripe, Airbnb) or the property manager sends to the **Owner**. A **Payout** arrives as one or more **Deposits**; one batched transfer can also cover several **Reservations**.
_Avoid_: Deposit, transfer

**Owner payout**:
What a **Manager statement** says the **Owner** earns from one **Reservation**, however many **Deposits** it arrives in.
_Avoid_: Net, payout amount

**Payout fee**:
What a platform kept out of a **Payout**, recorded as an expense plus the same amount back as income so the **Deposit** stays at the bank's figure.
_Avoid_: Commission (that's the **Category** it goes in)

### Mortgage

**Loan**:
A mortgage on one **Property**, with its own terms and payment history. A closed loan keeps its history.

**Statement**:
A lender’s record of one month’s payment breakdown and ending balances for a **Loan**. Say “Mortgage statement” where it could be confused with a **Manager statement**.

### Utilities

**Utility**:
Something a **Property** uses and measures each month, such as electric in kWh or water in thousand gallons, with a name and a unit.
_Avoid_: Meter

**Reading**:
One month's usage of a **Utility**.
_Avoid_: Bill

**Bill**:
What a provider charges a **Property** for one or more **Utilities**, with one amount a month that includes taxes and fees, optionally linked to a **Transaction**. A bill can cover no utility (internet), is archived when it is no longer paid, and is not a **Manager invoice** or a **Recurring transaction**.
_Avoid_: Meter, combined bill, statement

### Stays and occupancy

**Reservation**:
A guest's paid time at a **Property**, from check-in to the checkout day, whether it came from a **Booking calendar**, a reservations export or a **Manager statement**.
_Avoid_: Booking, stay, guest stay

**Channel**:
Where a **Reservation** was booked: Airbnb, VRBO, or "Booked direct" with the **Owner** or manager.
_Avoid_: Platform, source, "direct booking" (**Direct** is an **Allocation**)

**Booking calendar**:
A calendar feed from a **Channel** that lists a **Property**'s **Reservations** and **Blocks**.
_Avoid_: Booking (for what's on it)

**Block**:
Dates closed on a **Booking calendar** with no **Reservation** behind them, often a sign of an **Owner stay**.
_Avoid_: Hold, closed dates

**Owner stay**:
Nights the **Owner** used a **Property** personally, from the first night to the checkout day.
_Avoid_: Personal booking, block

**Occupancy**:
A **Property**'s count, per month, of nights available, nights rented, check-ins and nights of personal use, which the **Tax worksheet** reports as days rented and days of personal use.
_Avoid_: Utilisation

### Manager paperwork

**Manager statement**:
The property manager's monthly report of the **Reservations** they handled and what they paid the **Owner** for each.
_Avoid_: Owner report

**Manager invoice**:
The property manager's monthly bill for work and supplies, each line becoming an expense **Transaction**.
_Avoid_: Bill

**Repeat charge**:
A line the property manager puts on their **Manager invoice** most months, so seeing it again is expected rather than a warning.
_Avoid_: Recurring (that's a **Recurring transaction**)

### To do and warnings

**To do**:
The one list of everything in a **Portfolio** waiting on you, such as a missing **Recurring transaction**, a **Possible duplicate**, a **Flagged** transaction or a **State sales tax** **Filing** coming due; each row is a **To do item**.
_Avoid_: Alerts, tasks, attention, inbox

**Mark as explained**:
An answer that a warning is fine as it stands, so it stays quiet until the numbers behind it change.
_Avoid_: Dismiss, ignore, keep mine, acknowledge

**Not a duplicate**:
An answer that a **Possible duplicate** is two real **Transactions**; a new **Transaction** joining them asks again.
_Avoid_: Dismiss, merge

**Not a stay**:
An answer that a **Block** wasn't an **Owner stay**.
_Avoid_: Dismiss

**Keep mine / Keep theirs**:
The choice, when a change saved without a connection clashes with a newer one, of which version of the **Transaction** wins.
_Avoid_: Using "keep mine" for any other warning

### Records and access

**Change history**:
A **Portfolio**'s record of who changed what and when, from which a change can be put back; **Server activity** is the same for the **Server administrator**.
_Avoid_: Audit log, activity log

**Backup**:
A copy of the whole server that only the **Server administrator** can make and restore.
_Avoid_: Export, Download everything

**Download everything**:
A **Portfolio**'s own copy of its **Books** and **Files** for its people to keep; it can't be restored.
_Avoid_: Backup, export

**API key**:
What lets an **Agent** read, or read and change, one **Portfolio** without a **Login**.
_Avoid_: Token, password

**Agent**:
An AI assistant or script that works in a **Portfolio** through an **API key**.
_Avoid_: Bot, integration

### Taxes

**Tax preparer**:
The person who prepares the **Owner**'s tax return from the ledger; the ledger never does tax math itself.
_Avoid_: Accountant, CPA

**Tax worksheet**:
The preparer's yearly rental organizer sheet for one **Property**, filled in from its **Books**.
_Avoid_: Tax report, Schedule E, tax return

**Before you file**:
The checks still open for a **Property**'s tax year, such as receipts still missing or months without **Occupancy**.
_Avoid_: Tax report checks, warnings

**Preparer package**:
The download handed to the **Tax preparer** for a year: the **Tax worksheet** filled in, a summary, and the receipts and statements behind it.
_Avoid_: Preparer zip, export, tax report

**State sales tax**:
The quarterly sales tax return for a **Property**, owed on the **Owner payouts** of **Reservations** whose **Channel** doesn't collect the tax itself, counted by checkout date. The ledger adds up the amounts but never works out the tax.
_Avoid_: Lodging tax, occupancy tax

**Filing**:
One quarter's **State sales tax** return, open until it's marked paid with the payment as an expense **Transaction**.
_Avoid_: Return (for the record in the ledger), payment

**Possibly depreciable**:
A note on an expense **Transaction** asking the **Tax preparer** whether it should be depreciated; it changes no totals.
_Avoid_: Capital expense, asset
