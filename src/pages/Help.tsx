import { useEffect, useState, type ReactNode } from "react";
import { Link, useLocation } from "react-router";
import { markHelpSeen } from "../help-seen.ts";

/**
 * How the app works, one section per feature, grouped in the contents list on the left (a row of links on a phone)
 * and searchable. Pages link to their section with `HelpLink` (`/help#<id>`), which scrolls to it. Links to outside services are the generic pages: they open the person's own
 * account once signed in (never put an account id here; the repo is public).
 */
interface Section {
  id: string;
  /** Heading in the contents list */
  group: string;
  title: string;
  /** One line under the title */
  summary: string;
  body: ReactNode;
}

/** "Getting the file": the steps in a highlighted box, with a button to the provider's page. */
const GetFile = ({ href, label, children }: { href: string; label: string; children: ReactNode }) => (
  <div className="help-callout">
    <div className="help-callout-head">
      <strong>Getting the file</strong>
      <a className="btn small" href={href} target="_blank" rel="noreferrer">
        {label} ↗
      </a>
    </div>
    {children}
  </div>
);

const HELP_SECTIONS: Section[] = [
  {
    id: "start",
    group: "Basics",
    summary: "Portfolios, properties and where to begin.",
    title: "Getting started",
    body: (
      <>
        <p>
          A <strong>portfolio</strong> is one person's or household's rentals. Each <strong>property</strong> in it
          keeps its own books: transactions, occupancy, calendar, tax year and manager paperwork. The box at the top of
          the sidebar always shows where you are: the portfolio's name above the property's. Click it to pick another
          property, or <strong>All properties</strong> added together (Overview, Month, Categories, Recurring, To do,
          Transactions and Files). If you can open other portfolios, they're listed under{" "}
          <strong>Switch portfolio</strong> in the same menu; switching keeps the page you're on where it can.
        </p>
        <p>
          Start with <Link to="/settings/properties">Settings → Properties</Link> (one per rental) and{" "}
          <Link to="/settings/categories">Settings → Categories</Link>. The starter categories are the lines of your tax
          preparer's rental worksheet, so most transactions land on the right line without extra work.
        </p>
      </>
    ),
  },
  {
    id: "entries",
    group: "Basics",
    summary: "Adding income and expenses, and marking what needs a second look.",
    title: "Transactions, categories and review",
    body: (
      <>
        <p>
          Every amount is a <strong>transaction</strong>: income is positive, expenses negative. Pick a category and,
          optionally, a subcategory (free text, e.g. Management Fee › Acme PM), a payee and a note. Each transaction is{" "}
          <strong>direct</strong> (only for the rental) or <strong>indirect</strong> (shared with personal use); the
          category's default fills it in and you can change it per transaction.
        </p>
        <p>
          On a phone, Add transaction keeps Save at the bottom. Open <strong>Other ways to add</strong> to import a CSV
          or record this month's payments. On a computer, choose <strong>Edit filters</strong> above a filtered list to
          return to the search controls.
        </p>
        <ul>
          <li>
            <strong>Needs review</strong>: tick it when you're not sure about a category or amount. It shows on To do
            until you clear it.
          </li>
          <li>
            <strong>Possibly depreciable</strong>: a reminder for your preparer (e.g. a new appliance). It changes no
            totals; the tax report lists these transactions.
          </li>
          <li>
            <strong>Possible duplicate</strong>: while you add a transaction, a yellow note appears above Save when
            another transaction in the same property has exactly this amount (income and expense are different amounts)
            within 3 days either side of the date, whatever its payee or category. Tap a match to open it; what you
            typed stays. It only warns, so Save works as usual. Saved without a connection, the check can't run, so the
            transaction is flagged for review once it syncs if it looks like one you already have.
          </li>
          <li>
            Deleting acts at once and offers <strong>Undo</strong> in the message at the bottom. Every change is in{" "}
            <Link to="/settings/audit">Change history</Link>.
          </li>
          <li>
            Without a connection, new transactions and edits wait on the device and are sent when you're back online. A
            new recurring schedule travels with the edit that starts it. If someone changed the same transaction
            meanwhile, you choose which version to keep. Signing out leaves unsynced changes from all your portfolios on
            this device.
          </li>
        </ul>
        <p>
          On Month and Transactions, the chips and search pick the transactions shown; "Export CSV" downloads exactly
          what's on screen.
        </p>
        <p>
          <strong>Changing several transactions at once:</strong> tick the box at the start of each row (with a mouse it
          shows when you point at the row; shift-click ticks every row in between, and the box over the Date column
          ticks them all). On a phone, press and hold a transaction, or tap <strong>Select</strong>; then tap the
          others. A bar at the bottom shows how many are ticked and their total. <strong>Edit…</strong> changes the
          category, subcategory, name, direct/indirect, property, flag, possibly depreciable or recurring transaction
          for all of them; anything you leave at "No change" stays as each transaction has it. If some transactions
          can't take the change (an income transaction can't go in an expense category), nothing is saved until you say
          to leave them out. Every change, Mark reviewed and Delete offer <strong>Undo</strong>. Esc or × lets go of the
          selection.
        </p>
      </>
    ),
  },
  {
    id: "receipts",
    group: "Basics",
    summary: "Attaching, scanning and finding receipts.",
    title: "Receipts and files",
    body: (
      <>
        <p>
          Attach receipts to a transaction when you add or edit it: drop a file, take a <strong>Photo</strong>, or use{" "}
          <strong>Scan</strong>, which finds the page edges, flattens it, makes a PDF (several pages in one) and reads
          the total and date to fill an empty amount. Scanning happens on your device.
        </p>
        <p>
          Whether a transaction <strong>needs a receipt</strong> follows one rule set in{" "}
          <Link to="/settings/categories">Categories</Link>: each category (and, if you like, each subcategory) asks
          always, above an amount, or never; payees on the "never ask" list are skipped everywhere. The Files page lists
          every stored file by month and the transactions still missing one.
        </p>
      </>
    ),
  },
  {
    id: "import",
    group: "Bringing data in",
    summary: "Add a bank or credit card download without typing.",
    title: "Importing a bank or card CSV",
    body: (
      <>
        <ol className="help-steps">
          <li>Download transactions from your bank or card as CSV.</li>
          <li>
            Open <strong>Import</strong> (a button on Transactions) and drop the file. The app suggests which column is
            the date, amount and description; check them, and save the settings so the next file from that bank is set
            up for you.
          </li>
          <li>
            We compare each row with your transactions and label it <strong>Already recorded</strong>,{" "}
            <strong>Possible match</strong> (same amount a few days apart) or <strong>New</strong>. Skip rules leave out
            rows you never want (e.g. transfers between your own accounts).
          </li>
        </ol>
        <p>Stripe and Airbnb exports are recognised on their own and go to their fee imports below.</p>
      </>
    ),
  },
  {
    id: "stripe",
    group: "Bringing data in",
    summary: "Book the card fees Stripe keeps from direct and VRBO payouts.",
    title: "Stripe card fees",
    body: (
      <>
        <p>
          Stripe pays out what guests paid by card <em>minus its fees</em>, so the deposit you record is the amount that
          reached your bank. For taxes the fees are an expense and income is what guests paid. The import adds, for each
          payout that matches a deposit, the fees as an expense (Commissions › Stripe) and the same amount back as
          income (Rental Income › Stripe fees), on the deposit's date and linked to it. The deposit itself isn't
          changed, so your bank, manager statements and state tax still match.
        </p>
        <GetFile href="https://dashboard.stripe.com/payments" label="Open Stripe Payments">
          <ol className="help-steps">
            <li>
              Sign in to Stripe and open <strong>Payments</strong> (the button opens your own account).
            </li>
            <li>Set the date range you want (e.g. the whole year, or all time).</li>
            <li>
              Click <strong>Export</strong> and under Columns choose <strong>All columns</strong>. The default columns
              leave out the payout (Transfer) and fee details the import needs.
            </li>
            <li>
              Drop the downloaded file (unified_payments.csv) on <strong>Import</strong>.
            </li>
          </ol>
        </GetFile>
        <p>
          Importing the same file again adds nothing, and Undo on the done screen removes what was added. The fee and
          its add-back stay a pair: changing one's amount changes the other, deleting one deletes both, and moving or
          deleting the deposit moves or deletes them with it (Undo brings them back). The first import sets Commissions
          › Stripe to never need a receipt; the export is the record.
        </p>
        <p>
          Stripe takes a refund out of a payout, which makes that deposit smaller, or out of your bank account. The
          import matches the smaller deposit and says so on the payout; that deposit already counts the refund, so don't
          enter it again. A payout refunded in full before it was paid out shows as Refunded; no deposit is coming, so
          don't add one. A refund it can't account for is listed under Refunds to check until there's a negative Rental
          Income transaction for it, which you only need when the money left your bank on its own. The same list shows a
          transaction that counts a refund twice. Disputes are only listed.
        </p>
      </>
    ),
  },
  {
    id: "airbnb",
    group: "Bringing data in",
    summary: "Book the host fee Airbnb keeps from each payout.",
    title: "Airbnb host fees",
    body: (
      <>
        <p>
          Airbnb deposits your earnings <em>minus its host service fee</em>. The import works like Stripe's: for each
          payout that matches a deposit it adds the fee as an expense (Commissions › Airbnb) and the same amount back as
          income (Rental Income › Airbnb fees), linked to the deposit, which isn't changed. Resolution adjustments are
          already in the deposit and are only noted. Taxes Airbnb collected and paid for you aren't income and are left
          out.
        </p>
        <GetFile href="https://www.airbnb.com/earnings" label="Open Airbnb Earnings">
          <ol className="help-steps">
            <li>
              Sign in to Airbnb and open <strong>Earnings</strong>, then the <strong>Paid</strong> tab.
            </li>
            <li>
              Use <strong>Export CSV</strong>. Pick the dates, and under <strong>What to include</strong> select
              everything.
            </li>
            <li>
              If you host several listings, export one listing at a time, open the property it belongs to, and drop the
              file on <strong>Import</strong>.
            </li>
          </ol>
        </GetFile>
        <p>
          A payout that hasn't reached your bank yet shows as "Not in the bank yet": import the file again once you’ve
          recorded the deposit. The first import sets Commissions › Airbnb to never need a receipt.
        </p>
      </>
    ),
  },
  {
    id: "manager",
    group: "Bringing data in",
    summary: "Check the manager's monthly statement and invoice against your books.",
    title: "Manager statements and invoices",
    body: (
      <>
        <p>
          If a property manager sends a monthly owner statement (CSV) and invoice (PDF), drop them on the{" "}
          <strong>Manager</strong> page. Each is filed under the month it covers and compared with your transactions:
        </p>
        <ul>
          <li>
            <strong>Owner payouts</strong>: what the statement says you earned from each reservation is looked for among
            your deposits (Airbnb as one deposit; VRBO as a deposit plus balance, or inside a Stripe payout). A missing
            Airbnb deposit can be added.
          </li>
          <li>
            <strong>Invoice lines</strong> that aren't recorded yet can be added under the manager's name your earlier
            transactions used (change it under the invoice, "Filed under", then "Check again"). Tick what to add in the
            Owner payouts and Invoice lists; each list has its own "Add" button at the bottom, and it adds only that
            list's ticks. If a line or deposit you're about to add looks like a transaction you already have (same
            amount within 3 days, and not already matched to something on the statement or invoice), a yellow{" "}
            <strong>Possible duplicate</strong> note under it names that transaction so you can check first.
          </li>
          <li>
            <strong>Linking the paperwork</strong>: adding transactions also attaches the invoice to each of its
            transactions and the statement to the management fee (untick "Attach" under the invoice to skip that), and
            puts the reservation number in the description of a recorded deposit that has none. If transactions were
            recorded some other way and don't have their paperwork yet, a "Link manager paperwork" button at the bottom
            of the page attaches it.
          </li>
          <li>
            <strong>Checks</strong> that find nothing wrong sit under the list they are about: whether the invoice adds
            up and matches your transactions, whether the fees match the statement, the sales tax in the payouts.
          </li>
          <li>
            <strong>Warnings</strong> point out differences (a deposit that doesn't match its owner payout, a charge
            billed again). "Mark as explained" hides one until the amounts change.
          </li>
        </ul>
      </>
    ),
  },
  {
    id: "mortgage",
    group: "Staying on top",
    title: "Mortgage",
    summary: "Track statements, loan balances and estimated payoff dates.",
    body: (
      <>
        <p>
          In property settings, turn on Track mortgage. Open Mortgage under Money and add a loan. Enter the scheduled
          monthly principal and interest without escrow. Turning tracking off keeps your history.
        </p>
        <p>
          Copy each statement’s payment breakdown and ending balances. Include extra principal in principal paid. Leave
          the rate blank to carry forward the previous rate. Saving another statement for the same month updates it.
          Check any warnings against the lender’s figures.
        </p>
        <p>
          Link a mortgage payment from the same month or either adjacent month. A link leaves the transaction and your
          statement amounts unchanged. Deleting the payment clears its link.
        </p>
        <p>
          The estimate starts with the latest balance and assumes the same rate and scheduled payment. Try an extra
          monthly amount to see the interest saved. Close a refinanced loan to keep its history and add a new loan for
          the replacement.
        </p>
        <p>
          On Tax, compare the statement total and months covered with Form 1098. Use this copies the interest into the
          form. Review it before saving.
        </p>
      </>
    ),
  },
  {
    id: "utilities",
    group: "Staying on top",
    title: "Utilities",
    summary: "Track what a property uses each month and what its bills come to.",
    body: (
      <>
        <p>
          In property settings, edit the property and turn on Track utility usage. Open Utilities under Money. Switching
          it off keeps everything you entered.
        </p>
        <p>
          The first time, Utilities &amp; bills opens empty. Add each <strong>utility</strong> you measure, such as
          Electric in kWh or Water in TGAL. Then add each <strong>bill</strong> you get and tick the utilities it
          covers. One bill can cover several utilities, such as electric and water on one city statement with taxes and
          fees, while gas has a bill of its own. A bill that covers nothing is for something you only pay for, such as
          internet.
        </p>
        <p>
          Choose Edit readings to change a month. Enter the amount used during the month, not the running number on a
          meter, and the full amount of each bill. Leave a month blank if you have no reading and enter 0 for no use.
          Save all your changes together.
        </p>
        <p>
          If your bills change, say water moves onto the city bill, add the new bill and enter its amounts from then on.
          The old bills keep their earlier months. Archive a bill or utility you no longer use: its column stays in the
          years where it has something entered and counts in the totals, but you can’t add to it until you restore it.
          Saving is blocked if a month would have amounts on two bills that cover the same utility, because the cost
          would be counted twice.
        </p>
        <p>
          Link a bill to a Utilities payment from the same month or either adjacent month. An exact amount comes first,
          then a subcategory like the bill’s name or one of its utilities. A blank amount takes the payment’s amount. A
          different amount stays as entered, so one payment can cover several months. Unlink keeps your amount.
        </p>
        <p>
          Import CSV takes a date column, usage columns and bill columns. Check the column choices and preview before
          importing. A column that matches nothing can create a utility or a bill. A new bill covers nothing until you
          edit it in Utilities &amp; bills. Months you have already entered stay as they are, and only the first row for
          each month is used. Undo import keeps anything you changed afterward.
        </p>
        <p>
          Below the grid, Bills by month stacks what each bill came to, and Usage compares a utility with the same
          months last year.
        </p>
      </>
    ),
  },
  {
    id: "recurring",
    group: "Staying on top",
    summary: "Payments the app expects, and the ones that are missing.",
    title: "Recurring transactions",
    body: (
      <>
        <p>
          A recurring transaction is one you've confirmed is paid on a steady schedule (monthly, quarterly, yearly),
          like the water bill. The Recurring and To do pages suggest payments that look like one: press "Track it", or
          "Not recurring" to stop being asked. Every payment belongs to its recurring transaction, so changing a payee
          or subcategory later doesn't make it look unpaid.
        </p>
        <p>
          A new transaction joins a recurring transaction by itself when it has the same property, category and
          subcategory as its payments and a payee it has seen (or one side has no payee). Anything else stays out: the
          Month page asks "Is it …?" with a Link button for a transaction that may be a missing payment, and in the
          transaction's "More" section, "Recurring" adds it to one, takes it out, or starts a new one from it. "Add it"
          on a missing payment makes the new transaction that payment. On the Recurring page, "New recurring
          transaction" starts one from any of its payments, and Edit changes its name and schedule, or deletes it (its
          payments stay). When an expected payment doesn't show up it's flagged on the Month page and To do. Tell the
          app a month is fine, or stop tracking one that has ended, and it stops asking. Either way, the payments stay
          in your books.
        </p>
      </>
    ),
  },
  {
    id: "todo",
    group: "Staying on top",
    summary: "Everything waiting for you, in one list.",
    title: "To do",
    body: (
      <>
        <p>
          One list of what needs a look: transactions flagged for review or not marked direct/indirect, missing
          receipts, possible duplicates, missing recurring transactions, manager months with lines to add, occupancy
          that differs from the calendar, likely owner stays, and state tax due soon. The number next to To do in the
          menu counts them.
        </p>
        <p>
          <strong>Possible duplicates</strong> are saved transactions of one property with exactly the same amount
          (income and expense are different amounts) dated within 3 days of each other, whatever their payee or
          category. Transactions that follow one another every 3 days or less are one group. Delete the repeat (Undo is
          in the message), tap a transaction to look at it, or press <strong>Not a duplicate</strong> when they're
          separate: the group stays gone, even if you edit the transactions later. Nothing is flagged or changed for
          you. A recurring transaction recorded twice in a month shows under Recurring transactions instead. It lists
          the newest five groups; "Show all" has the rest.
        </p>
      </>
    ),
  },
  {
    id: "calendar",
    group: "Occupancy",
    summary: "Booking calendars, older reservations and your owner stays.",
    title: "Calendar, reservations and owner stays",
    body: (
      <>
        <p>
          In <strong>Property</strong> settings, add each listing's calendar link (Airbnb: the listing's Availability →
          Connect calendars → Export calendar; VRBO: Calendar → Import/Export → Export). The Calendar page shows each
          reservation as a bar from check-in to checkout and refreshes the links on its own. The checkout day stays free
          for the next guest; click a bar for its details.
        </p>
        <p>
          A <strong>hatched bar</strong> means the dates are blocked on a channel. The calendar can't tell whether
          that's an owner stay or another channel's reservation: click it and choose <strong>Mark as owner stay</strong>{" "}
          if you stayed.
        </p>
        <p>
          Airbnb's calendar link only reaches back about 60 days. For older reservations, export them from Airbnb
          (Reservations → Export) and use <strong>Import reservations CSV</strong> in Property settings. Saved manager
          statements add their reservations too.
        </p>
        <p>
          <strong>Owner stays</strong> are your own nights at the property (personal use). Add them on the Occupancy
          page; blocked calendar dates that look like an owner stay are suggested on To do.
        </p>
      </>
    ),
  },
  {
    id: "occupancy",
    group: "Occupancy",
    summary: "Nights rented and personal use, month by month.",
    title: "Occupancy",
    body: (
      <p>
        Nights rented, check-ins and personal nights per month, which the tax report needs. For months that have ended,
        the app compares your numbers with the calendar and offers to fill them in; it never overwrites them on its own.
        "Mark as explained" keeps your numbers until either side changes.
      </p>
    ),
  },
  {
    id: "taxes",
    group: "Taxes",
    summary: "Your preparer's worksheet, filled in.",
    title: "Tax report",
    body: (
      <>
        <p>
          The <strong>Taxes</strong> page fills in your preparer's rental worksheet from your records: each category on
          the line it's named after, direct and indirect at full amounts. The preparer does the tax math.
        </p>
        <ul>
          <li>
            Under <strong>General information</strong>, enter the year's 1098 mortgage interest and anything your escrow
            paid (property tax, insurance). Mortgage payments themselves are never copied.
          </li>
          <li>Days rented and personal use come from Occupancy.</li>
          <li>
            "Before you file" lists what's still open. The preparer package (zip) holds the filled-in sheet, a summary
            and the year's receipts.
          </li>
        </ul>
      </>
    ),
  },
  {
    id: "state-tax",
    group: "Taxes",
    summary: "Quarterly sales tax on reservations whose channel doesn't collect it.",
    title: "State sales tax",
    body: (
      <>
        <p>
          For the quarterly sales tax on reservations whose channel doesn't collect it: the page adds up the owner
          payout of every non-Airbnb reservation by checkout date, from your saved manager statements. It doesn't
          compute the tax; enter the gross on the state's return.
        </p>
        <p>
          The return is due the 20th after the quarter ends. Add your Location ID on the page to get reminders on To do.
          "Mark paid" records the payment as a Taxes expense, with the confirmation attached.
        </p>
      </>
    ),
  },
  {
    id: "sharing",
    group: "Your account",
    summary: "Inviting people, and keys for scripts and AI assistants.",
    title: "People, access and agents",
    body: (
      <>
        <p>
          <Link to="/settings/people">Who has access</Link>: invite people by link (valid 7 days) as admin, member (can
          edit) or viewer (read only). A portfolio always keeps at least one admin.
        </p>
        <p>
          Admins can do everything members can, plus decide who has access (invites, roles, removing people), rename the
          portfolio, and delete or merge categories. "What can each role do?" on that page spells it out.
        </p>
        <p>
          The server's administrator (whoever runs this server, not a portfolio role) manages every login under Settings
          → Server → Logins: passwords, disabling, a login's role in each of its portfolios, and deleting a login. A
          deleted login can't sign in and leaves every portfolio; transactions and history keep its name, and its email
          can be used for a new login.
        </p>
        <p>
          <Link to="/settings/api-keys">API keys & agents</Link>: keys for scripts or an AI assistant (MCP). A key
          belongs to this portfolio and can be read-only.
        </p>
      </>
    ),
  },
  {
    id: "change-history",
    group: "Your account",
    summary: "See who changed a portfolio and undo supported changes.",
    title: "Change history",
    body: (
      <p>
        <Link to="/settings/audit">Change history</Link> groups this portfolio's changes by day. Filter the full history
        by date, person or action. Pick both dates in the Date range calendar. Select a linked transaction to open it,
        or use View affected transactions on a bulk import to see its transactions. Edits show the old and new values.
        Turn on Show sign-ins to include sign-ins and sign-outs. If you can edit this portfolio, supported changes have
        an Undo button.
      </p>
    ),
  },
  {
    id: "server-activity",
    group: "Your account",
    summary: "Recent activity across the server and seven days of counts.",
    title: "Server activity",
    body: (
      <>
        <p>
          The server administrator can open <Link to="/settings/server/activity">Server activity</Link> to see
          transaction and receipt changes grouped by login, action and day. The feed uses abbreviated names and leaves
          out transaction dates, amounts, categories and receipt filenames. For the details of a change, open that
          portfolio's Change history.
        </p>
        <p>
          Time range starts at 7 days. The 24-hour option counts back from now. Other ranges start at midnight UTC and
          include today. The totals compare with the same span and cutoff in the prior period. The charts count each
          active login once per interval and show the date or time each interval starts. The time range also applies to
          Server events, which shows backups, login changes and other server administration.
        </p>
        <p>
          Use Action above the portfolio activity feed to see one kind of change. Choose All actions to reset the
          filter.
        </p>
      </>
    ),
  },
  {
    id: "data",
    group: "Your account",
    summary: "Getting a copy of everything.",
    title: "Your data",
    body: (
      <p>
        <Link to="/settings/download">Download everything</Link> gives a zip of this portfolio's transactions, files and
        utility readings (UtilityUsage.csv). Whole-server backups and restores are for the server's admin (Settings →
        Server).
      </p>
    ),
  },
];

export default function Help() {
  const { hash } = useLocation();
  const [q, setQ] = useState("");
  const [current, setCurrent] = useState(HELP_SECTIONS[0]!.id);
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shown = words.length
    ? HELP_SECTIONS.filter((s) => {
        const text = `${s.title} ${s.summary} ${document.getElementById(s.id)?.textContent ?? ""}`.toLowerCase();
        return words.every((w) => text.includes(w));
      })
    : HELP_SECTIONS;
  const groups = [...new Set(HELP_SECTIONS.map((s) => s.group))];

  // `/help#stripe` (from a page's "?" link) scrolls to that section.
  useEffect(() => {
    if (!hash) return;
    document.getElementById(hash.slice(1))?.scrollIntoView({ block: "start" });
    markHelpSeen(hash.slice(1));
  }, [hash]);
  // The contents list marks the section being read.
  useEffect(() => {
    const seen = new IntersectionObserver(
      (entries) => {
        const top = entries
          .filter((e) => e.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
        if (top) setCurrent(top.target.id);
      },
      { rootMargin: "0px 0px -70% 0px" },
    );
    for (const s of HELP_SECTIONS) {
      const el = document.getElementById(s.id);
      if (el) seen.observe(el);
    }
    return () => seen.disconnect();
  }, []);

  return (
    <div className="page help-page">
      <header className="help-hero">
        <h1>Help</h1>
        <p>How each part of the app works, and where to get the files it reads.</p>
        <input
          type="search"
          className="help-search"
          placeholder="Search help, e.g. Stripe, receipts, 1098"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          aria-label="Search help"
        />
      </header>
      <div className="help-layout">
        <nav className="help-toc" aria-label="Contents">
          {groups.map((g) => (
            <div key={g} className="help-toc-group">
              <div className="nav-title">{g}</div>
              {HELP_SECTIONS.filter((s) => s.group === g).map((s) => (
                <Link
                  key={s.id}
                  to={`/help#${s.id}`}
                  className={[current === s.id ? "current" : "", shown.includes(s) ? "" : "dim"].join(" ").trim()}
                >
                  {s.title}
                </Link>
              ))}
            </div>
          ))}
        </nav>
        <div className="help-sections">
          {!shown.length && <p className="empty">Nothing in Help mentions “{q.trim()}”.</p>}
          {HELP_SECTIONS.map((s) => (
            <section key={s.id} id={s.id} className="card help-section" hidden={!shown.includes(s)}>
              <div className="help-section-head">
                <span className="help-group">{s.group}</span>
                <h2>{s.title}</h2>
                <p className="help-summary">{s.summary}</p>
              </div>
              <div className="help-body">{s.body}</div>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}
