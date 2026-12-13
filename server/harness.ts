/**
 * Test harness: a throwaway data folder filled with fictional data and known logins, so agents working in a
 * git worktree can run the app and check their changes. Run it through `scripts/harness` (it picks the Node
 * version from .node-version):
 *
 *   scripts/harness setup   install dependencies, then reset
 *   scripts/harness reset   wipe ./data and seed it again (stop the dev server first)
 *   scripts/harness dev     start `vp dev` on this worktree's own port
 *   scripts/harness preview build, then run the production server on that port (needed for the service worker)
 *       (dev and preview take --background: return once the server answers)
 *   scripts/harness stop    stop this worktree's servers
 *   scripts/harness shot    screenshot pages (server/harness-shot.ts)
 *   scripts/harness info    print logins, API key and URL (data/harness.json)
 *   scripts/harness curl    call the running server, signed in as admin@ or with an API key
 *
 * Reset only ever deletes a data folder that the harness created (it holds harness.json) or one that doesn't
 * exist yet, so it can't wipe a real ledger.
 *
 * Everything is fictional (names, vendors, amounts) and generated with a fixed seed relative to today, so
 * recurring-bill detection, the To do list and the tax report all have something to show.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.ts";

const MARKER = "harness.json";
// Shorter than the app's 10-character minimum on purpose; that rule is checked where users set passwords, not at login.
const PASSWORD = "password";
const USERS = [
  { email: "admin@example.com", name: "Alex Admin", role: "admin" },
  { email: "member@example.com", name: "Morgan Member", role: "member" },
  { email: "viewer@example.com", name: "Val Viewer", role: "viewer" },
] as const;
/** Admin of the second portfolio ("Jordan's rentals"); member@ is in both. */
const OTHER_ADMIN = { email: "jordan@example.com", name: "Jordan Lee" };

/** A stable port per worktree, so several worktrees can run `vp dev` side by side. */
export function harnessPort(dir = process.cwd()): number {
  const h = createHash("sha256").update(realpathSync(dir)).digest().readUInt32BE(0);
  return 5200 + (h % 700);
}

function assertSafeToWipe() {
  if (process.env.DATABASE_PATH || process.env.UPLOADS_DIR) {
    throw new Error("Unset DATABASE_PATH and UPLOADS_DIR: the harness only manages the data folder itself.");
  }
  const dir = config.dataDir;
  if (!existsSync(dir) || readdirSync(dir).length === 0 || existsSync(join(dir, MARKER))) return;
  throw new Error(
    `${dir} has data that the harness didn't create (no ${MARKER}). Refusing to delete it.\n` +
      `Run the harness in a git worktree, or point DATA_DIR at an empty folder.`,
  );
}

// ---------- deterministic fake data ----------

function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pad = (n: number) => String(n).padStart(2, "0");
const ymOf = (y: number, m: number) => `${y}-${pad(m)}`;
const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();

interface Row {
  date: string;
  amount: number;
  category: string;
  subcategory?: string;
  vendor?: string;
  description?: string;
  account?: string;
  allocation?: "direct" | "indirect" | null;
  needs_review?: boolean;
  review_note?: string;
  receipt?: boolean;
  trash?: boolean;
  refund?: boolean;
}

/** Every month from January two years ago through today; the current month stops at today's date. */
export function generate(today: Date) {
  const rand = rng(20261116);
  const between = (lo: number, hi: number) => Math.round((lo + rand() * (hi - lo)) * 100) / 100;
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)]!;

  const ty = today.getUTCFullYear();
  const tm = today.getUTCMonth() + 1;
  const todayIso = today.toISOString().slice(0, 10);
  const rows: Row[] = [];
  const occupancy: { month: string; nights_booked: number; owner_nights: number; check_ins: number }[] = [];
  /** booking calendar: platform stays, and owner stays the owner blocks on both platforms; end is the checkout day */
  const stayList: { platform: "airbnb" | "vrbo"; start: string; end: string; payout?: number }[] = [];
  /** booked through the manager's own site: only on the manager's statement (and in the ledger), not on a feed */
  const directStays: { start: string; end: string; payout: number }[] = [];
  const ownerStays: { start: string; end: string }[] = [];
  /** blocks on the Airbnb calendar only (a hold, not an owner stay) */
  const holds: { start: string; end: string }[] = [];

  const months: [number, number][] = [];
  for (let y = ty - 2; y <= ty; y++) for (let m = 1; m <= 12; m++) if (y < ty || m <= tm) months.push([y, m]);
  const prev = months.at(-2)!; // last complete month
  const prev2 = months.at(-3)!;
  /** the management fee booked each month, which the manager's invoice bills */
  const managementFee = new Map<string, number>();
  // State sales tax: the last quarter that has ended is unpaid (overdue once past the 20th), the one before is paid.
  // A direct booking crosses from the paid quarter into the unpaid one (it counts where it checks out).
  const lastQ = Math.floor((tm - 1) / 3) === 0 ? { y: ty - 1, q: 4 } : { y: ty, q: Math.floor((tm - 1) / 3) };
  const paidQ = lastQ.q === 1 ? { y: lastQ.y - 1, q: 4 } : { y: lastQ.y, q: lastQ.q - 1 };
  const boundary = [paidQ.y, paidQ.q * 3] as const;
  /** guest nights of a stay that started last month, counted in this month's occupancy */
  let carryNights = 0;

  for (const [y, m] of months) {
    const last = daysIn(y, m);
    const at = (d: number) => `${y}-${pad(m)}-${pad(Math.min(d, last))}`;
    const add = (d: number, row: Omit<Row, "date">) => {
      const date = at(d);
      if (date <= todayIso) rows.push({ account: "Checking", ...row, date });
    };
    const isPrev = y === prev[0] && m === prev[1];
    const isPrev2 = y === prev2[0] && m === prev2[1];
    const isBoundary = y === boundary[0] && m === boundary[1];
    const summer = m >= 5 && m <= 9;
    const winter = m <= 2 || m === 12;

    // Stays: Airbnb and VRBO payouts, a cleaning per stay, and the manager's cut.
    const stays = Math.max(2, Math.round((summer ? 6 : winter ? 2 : 4) + (rand() - 0.5) * 2));
    let booked = carryNights;
    carryNights = 0;
    let income = 0;
    let day = 2;
    // last month keeps room at the end for an owner block and a hold (below); the boundary month for the direct booking
    const lastStayDay = isPrev ? last - 11 : isBoundary ? last - 3 : last;
    for (let i = 0; i < stays && day < lastStayDay; i++) {
      const nights = 2 + Math.floor(rand() * 4);
      booked += Math.min(nights, lastStayDay - day);
      const payout = Math.round(nights * between(summer ? 210 : 150, summer ? 290 : 210) * 100) / 100;
      stayList.push({
        platform: i === 1 ? "vrbo" : "airbnb",
        start: at(day),
        end: at(day + Math.min(nights, lastStayDay - day)),
        payout,
      });
      income += payout;
      // The second stay each month is VRBO, so both platforms are steady monthly series.
      const vrbo = i === 1;
      add(day + 1, {
        amount: payout,
        category: "Rental Income",
        subcategory: vrbo ? "VRBO" : "Airbnb",
        vendor: vrbo ? "VRBO" : "Airbnb",
        description: `${nights}-night stay`,
      });
      add(day + nights, {
        amount: -between(110, 145),
        category: "Cleaning and maintenance",
        vendor: "Sparkle Clean Co",
        description: "Turnover clean",
        receipt: y < ty,
      });
      day += nights + 1 + Math.floor(rand() * 3);
    }
    const ownerNights = m === 7 || m === 12 ? 3 + Math.floor(rand() * 3) : 0;
    // on the calendar where the month has room after the last stay (Airbnb shows it as "Not available")
    if (ownerNights && day + ownerNights <= (isBoundary ? last - 2 : last))
      ownerStays.push({ start: at(day), end: at(day + ownerNights) });
    // Last month, for the Occupancy page: the owner blocked 3 nights on both calendars without typing them in, a
    // 2-night hold sits on Airbnb only (VRBO shows it open), and the typed guest nights are 2 short of the calendar.
    if (isPrev && !ownerNights) {
      ownerStays.push({ start: at(day), end: at(day + 3) });
      holds.push({ start: at(day + 4), end: at(day + 6) });
    }
    // The direct booking: checks in two days before the quarter ends, out on the 2nd of the next month.
    let checkIns = stays;
    if (isBoundary) {
      const [ny, nm] = m === 12 ? [y + 1, 1] : [y, m + 1];
      const payout = 3 * 245;
      directStays.push({ start: at(last - 1), end: `${ny}-${pad(nm)}-02`, payout });
      add(last, {
        amount: payout,
        category: "Rental Income",
        subcategory: "Direct booking",
        description: "3-night stay (booked direct)",
      });
      income += payout;
      booked += 2;
      carryNights = 1;
      checkIns += 1;
    }
    const monthDone = y < ty || m < tm;
    if (monthDone)
      occupancy.push({
        month: ymOf(y, m),
        nights_booked: isPrev ? booked - 2 : booked,
        owner_nights: ownerNights,
        check_ins: checkIns,
      });

    managementFee.set(ymOf(y, m), Math.round(income * 0.2 * 100) / 100);
    add(last, {
      amount: -Math.round(income * 0.2 * 100) / 100,
      category: "Management fees",
      subcategory: "Seabreeze Stays",
      vendor: "Seabreeze Stays",
      description: "20% management fee",
    });

    // Fixed monthly bills.
    add(1, {
      amount: -1482.37,
      category: "Mortgage interest",
      vendor: "Example Home Loans",
      description: "Monthly payment",
    });
    if (!isPrev) {
      // Internet is missing last month, so it shows up as a missed recurring bill.
      add(5, { amount: -79.99, category: "Utilities", subcategory: "Internet", vendor: "Example Fiber" });
    }
    const streaming = isPrev ? -17.99 : -15.49; // price change last month
    add(9, { amount: streaming, category: "Miscellaneous", subcategory: "Streaming", vendor: "StreamFlix" });

    // Variable utilities.
    const electric = -between(summer ? 160 : 90, summer ? 240 : 150);
    add(12, { amount: electric, category: "Utilities", subcategory: "Electric", vendor: "Springfield Power" });
    if (isPrev2) {
      // Charged twice: an exact duplicate.
      add(12, { amount: electric, category: "Utilities", subcategory: "Electric", vendor: "Springfield Power" });
    }
    add(18, {
      amount: -between(winter ? 90 : 25, winter ? 160 : 45),
      category: "Utilities",
      subcategory: "Gas",
      vendor: "Springfield Gas",
    });
    if (m % 3 === 1) {
      add(20, { amount: -between(60, 95), category: "Utilities", subcategory: "Water", vendor: "Springfield Water" });
      add(15, { amount: -95, category: "Pest control", vendor: "BugAway Pest Control" });
    }
    if (m >= 4 && m <= 10)
      add(22, { amount: -120, category: "Gardening", subcategory: "Lawn", vendor: "GreenCut Lawn" });

    // Receipt rules (fixed amounts, so the random sequence for everything below stays the same):
    // a quarterly sewer bill whose subcategory never asks, and Stripe fees whose vendor isn't on the never-ask list
    // yet (try adding it).
    if (m % 3 === 2)
      add(24, { amount: -168.5, category: "Utilities", subcategory: "Sewer", vendor: "Springfield Sewer District" });
    if (m % 2 === 0) add(26, { amount: -86.4, category: "Commissions", vendor: "Stripe", description: "Card fees" });

    // Yearly and twice-yearly bills.
    if (m === 3) add(10, { amount: -1864, category: "Insurance", vendor: "Example Mutual", receipt: true });
    if (m === 4 || m === 10) {
      add(28, {
        amount: -2153.5,
        category: "Taxes - real estate",
        vendor: "Springfield County Treasurer",
        receipt: true,
      });
    }
    if (m === 2)
      add(14, { amount: -650, category: "Legal and professional fees", vendor: "Ledger & Co CPAs", receipt: true });
    if (m === 1)
      add(15, { amount: -1240, category: "Taxes - other", subcategory: "Lodging tax", vendor: "State Revenue Dept" });

    // Supplies and the occasional repair or purchase.
    for (let i = 0, n = 1 + Math.floor(rand() * 2); i < n; i++) {
      const amount = -between(18, 140);
      add(3 + Math.floor(rand() * 24), {
        amount,
        category: "Supplies",
        vendor: pick(["Big Box Hardware", "Warehouse Club", "Online Store"]),
        description: pick(["Paper goods", "Coffee and pantry", "Linens", "Cleaning supplies", "Light bulbs"]),
        receipt: amount <= -75 && rand() < 0.6,
      });
    }
    if (rand() < 0.35) {
      add(6 + Math.floor(rand() * 20), {
        amount: -between(140, 820),
        category: "Repairs",
        vendor: pick(["Handy Helpers", "Coastal Plumbing", "Bright Spark Electric"]),
        description: pick(["Fix dripping faucet", "Replace disposal", "Repair deck boards", "HVAC service"]),
        receipt: rand() < 0.5,
      });
    }
    if (rand() < 0.1) {
      add(11, {
        amount: -between(300, 1400),
        category: "Supplies",
        subcategory: "Furnishings",
        vendor: "Home Furnishings Outlet",
        description: pick(["Sofa", "Patio set", "Mattress", "Smart TV"]),
        receipt: true,
      });
    }
  }

  // To do items: a flagged entry, one with no direct/indirect set, and an entry in the trash.
  const [py, pm] = prev;
  rows.push(
    {
      date: `${py}-${pad(pm)}-16`,
      amount: -212.4,
      category: "Supplies",
      vendor: "Online Store",
      description: "Unknown charge",
      needs_review: true,
      review_note: "Not sure this is for the rental",
      account: "Amex",
    },
    {
      date: `${py}-${pad(pm)}-19`,
      amount: -48,
      category: "Auto and travel",
      vendor: "Highway Tolls",
      description: "Trip to meet the plumber",
      allocation: null,
      account: "Amex",
    },
    {
      date: `${py}-${pad(pm)}-21`,
      amount: -33.1,
      category: "Supplies",
      vendor: "Big Box Hardware",
      description: "Entered by mistake",
      trash: true,
    },
    // Entered twice a day apart (the second from a card statement): not a recurring bill, so the To do page's
    // "Possible duplicates" lists them.
    {
      date: `${py}-${pad(pm)}-08`,
      amount: -67.84,
      category: "Supplies",
      vendor: "Big Box Hardware",
      description: "Cleaning supplies",
      receipt: true,
      account: "Checking",
    },
    {
      date: `${py}-${pad(pm)}-09`,
      amount: -67.84,
      category: "Supplies",
      vendor: "Big Box Hardware",
      description: "Cleaning supplies",
      account: "Amex",
    },
    // Money back on an expense category: never asks for a receipt.
    {
      date: `${py}-${pad(pm)}-23`,
      amount: 140,
      category: "Repairs",
      vendor: "Coastal Plumbing",
      description: "Refund for cancelled visit",
      refund: true,
    },
  );

  // The manager's invoices for the last three complete months (saved as paperwork by reset()). Minut and the hot tub
  // are on all three, so they count as recurring; last month's invoice bills a door latch, light bulbs and a $32 sheet
  // again from the month before (three repeat warnings), its Deep Clean "was scheduled" in a month that didn't
  // bill one (no warning), and a $15 supplies line has the same amount as Minut. The two older invoices' lines are
  // already in the ledger; last month's wait to be added.
  const managerInvoices: { month: string; number: string; text: string }[] = [];
  const monthName = (n: number) =>
    new Date(Date.UTC(2000, n - 1, 1)).toLocaleString("en-US", { month: "long", timeZone: "UTC" });
  const money = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  type InvoiceRow = [item: string, amount: number, detail: string[], category: string];
  const extraLines: InvoiceRow[][] = [
    [["Repairs and Maintenance", 185, ["Replaced smoke detector batteries", "Tightened deck railing"], "Repairs"]],
    [
      ["Repairs and Maintenance", 240, ["Installed washing machine door latch", "Light bulbs"], "Repairs"],
      ["Linens", 62, ["Queen flat sheet $32", "Bath towels $30"], "Cleaning and maintenance"],
    ],
    [
      ["Deep Clean", 540, [`Was scheduled in ${monthName(prev2[1])}`], "Cleaning and maintenance"],
      [
        "Repairs and Maintenance",
        310,
        ["Installed washing machine door latch", "Light bulbs", "Re-lit upstairs fireplace"],
        "Repairs",
      ],
      ["Linens", 56, ["Queen flat sheet $32", "(2) Pillow protectors $24"], "Cleaning and maintenance"],
      // Same amount as Minut: adding only one of the two must leave the other offered.
      ["Supplies", 15, ["Coffee filters and paper towels"], "Supplies"],
    ],
  ];
  months.slice(-4, -1).forEach(([y, m], k) => {
    const month = ymOf(y, m);
    const [iy, im] = m === 12 ? [y + 1, 1] : [y, m + 1];
    const lines: InvoiceRow[] = [
      ["Management", managementFee.get(month)!, [], "Management fees"],
      [
        "Minut",
        15,
        ["Monitor for noise, parties, excessive occupancy, hot or freezing temps, and humidity."],
        "Cleaning and maintenance",
      ],
      [
        "Hot tub service (monthly)",
        400,
        ["includes chemicals, drains/refills as needed, balancing at each checkout"],
        "Cleaning and maintenance",
      ],
      ...extraLines[k]!,
    ];
    const number = String(3101 + k);
    const total = lines.reduce((sum, l) => sum + Math.round(l[1] * 100), 0) / 100;
    managerInvoices.push({
      month,
      number,
      text: [
        "From",
        "Seabreeze Stays",
        "To",
        "Harbor View Cottage owner",
        `Invoice #${number}`,
        `Issued ${monthName(im)} 6, ${iy}`,
        "ITEM QUANTITY PRICE TOTAL",
        ...lines.flatMap(([item, amount, detail]) => [`${item} 1 ${money(amount)} ${money(amount)}`, ...detail]),
        "Subtotal:",
        `Total: ${money(total)}`,
      ].join("\n"),
    });
    // The two older invoices are already recorded (the management fee is booked above); the invoice is the receipt.
    if (k < 2)
      for (const [item, amount, detail, category] of lines.slice(1))
        rows.push({
          account: "Checking",
          date: `${month}-${pad(daysIn(y, m))}`,
          amount: -amount,
          category,
          subcategory: "Seabreeze Stays",
          vendor: "Seabreeze Stays",
          description: detail.join("; ") || item,
          receipt: true,
        });
    // Last month's hot tub charge, typed in by hand as a Supplies purchase two days before month-end: the review
    // still offers to add the invoice's $400 line, and warns that this entry looks like it (a possible duplicate).
    else
      rows.push({
        account: "Checking",
        date: `${month}-${pad(daysIn(y, m) - 2)}`,
        amount: -400,
        category: "Supplies",
        vendor: "Hot Tub Hut",
        description: "Hot tub chemicals and service",
        receipt: true,
      });
  });

  // Upcoming reservations for the next three months (own seed, so the history above doesn't change), with one
  // owner block next month.
  const ahead = rng(1116);
  for (let k = 1; k <= 3; k++) {
    const y = ty + Math.floor((tm - 1 + k) / 12);
    const m = ((tm - 1 + k) % 12) + 1;
    const last = daysIn(y, m);
    const at = (d: number) => `${y}-${pad(m)}-${pad(d)}`;
    let day = 3 + Math.floor(ahead() * 4);
    for (let i = 0; day + 2 < last && i < 4 - k; i++) {
      const nights = 2 + Math.floor(ahead() * 4);
      const end = Math.min(day + nights, last);
      stayList.push({ platform: i === 1 ? "vrbo" : "airbnb", start: at(day), end: at(end) });
      // the first guest leaves the morning the second arrives (a same-day turnover), then there's a gap
      const gap = 2 + Math.floor(ahead() * 5);
      day = i === 0 ? end : end + gap;
    }
    if (k === 1 && day + 3 <= last) ownerStays.push({ start: at(day), end: at(day + 3) });
  }

  // The manager's monthly owner statements for the two tax quarters (and the month after, if it's over), each stay on
  // the statement of the month it checks out, like the real ones. Taxes is the lodging tax VRBO/direct guests paid.
  const qMonths = (q: { y: number; q: number }) => [1, 2, 3].map((i) => ymOf(q.y, (q.q - 1) * 3 + i));
  const afterLast = lastQ.q === 4 ? ymOf(lastQ.y + 1, 1) : ymOf(lastQ.y, lastQ.q * 3 + 1);
  const statementMonths = [...qMonths(paidQ), ...qMonths(lastQ), afterLast].filter((mo) => mo < ymOf(ty, tm));
  const statements = statementMonths.map((month) => ({
    month,
    csv: statementCsv(
      [
        ...stayList
          .filter((st) => st.end.startsWith(month) && st.payout != null)
          .map((st) => ({ ...st, channel: st.platform === "vrbo" ? "VRBO" : "Airbnb", payout: st.payout! })),
        ...directStays.filter((st) => st.end.startsWith(month)).map((st) => ({ ...st, channel: "Booking Engine" })),
      ].sort((a, b) => a.start.localeCompare(b.start)),
    ),
  }));

  // Last month's owner statement lists a stay whose deposit isn't recorded, beside the invoice's lines to add: the
  // Manager month page then has a button under each of its two lists.
  const [lmy, lmm] = months.at(-2)!;
  const lastMonth = ymOf(lmy, lmm);
  const lastMonthStatement = {
    month: lastMonth,
    csv: statementCsv(
      [
        ...stayList
          .filter((st) => st.end.startsWith(lastMonth) && st.payout != null)
          .map((st) => ({ ...st, channel: st.platform === "vrbo" ? "VRBO" : "Airbnb", payout: st.payout! })),
        { channel: "Airbnb", start: `${lastMonth}-24`, end: `${lastMonth}-27`, payout: 1240 },
      ].sort((a, b) => a.start.localeCompare(b.start)),
    ),
  };

  return {
    rows: rows.sort((a, b) => a.date.localeCompare(b.date)),
    mortgageMonths: months.slice(-25, -1).map(([y, m]) => ymOf(y, m)),
    combinedBill: "City utilities",
    utilityMonths: months
      .slice(-25, -1)
      .map(([y, m]) => ymOf(y, m))
      .filter((_, i) => i !== 19),
    occupancy,
    stays: stayList,
    directStays,
    statements,
    lastMonthStatement,
    stateTax: {
      location_id: "12345678-0001",
      paid: { year: paidQ.y, quarter: paidQ.q },
      unpaid: { year: lastQ.y, quarter: lastQ.q },
    },
    ownerStays,
    holds,
    managerInvoices,
    years: [ty - 2, ty - 1, ty],
    /** vendors that never need a receipt (services/receipts.ts); Stripe is left off to try adding it */
    receiptExclusions: [] as string[],
    /** category receipt rules: Supplies asks at any amount, Cleaning only from $200 */
    receiptRules: [
      { category: "Supplies", receipt_policy: "always" as const },
      { category: "Cleaning and maintenance", receipt_policy: "threshold" as const, receipt_min: 200 },
    ],
    /** subcategory rules: Sewer never asks, Electric only from $200 */
    subcategoryRules: [
      { category: "Utilities", name: "Sewer", receipt_policy: "never" as const },
      { category: "Utilities", name: "Electric", receipt_policy: "threshold" as const, receipt_min: 200 },
    ],
    /** a second, smaller property, so the property switcher and "All properties" have something to show */
    second: generateSecond(today),
  };
}

/** An owner-statement CSV in the shape the app reads (columns matched by suffix; the manager's name is a prefix). */
function statementCsv(stays: { channel: string; start: string; end: string; payout: number }[]) {
  const nights = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);
  const money = (n: number) =>
    `"$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}"`;
  const lines = [
    'Guest,Channel,"Check-in date","Check-out date",SeabreezeOwnerPayout,SeabreezeTaxes,Nights,"Reservation ID"',
  ];
  for (const st of stays) {
    const taxes = /airbnb/i.test(st.channel) ? 0 : Math.round(st.payout * 0.1 * 100) / 100;
    const id = `${st.channel.slice(0, 2).toUpperCase()}${st.start.replace(/-/g, "")}`;
    lines.push(
      [
        `"Guest ${id.slice(-4)}"`,
        st.channel,
        st.start,
        st.end,
        money(st.payout),
        money(taxes),
        nights(st.start, st.end),
        id,
      ].join(","),
    );
  }
  return lines.join("\n") + "\n";
}

/**
 * The second property: a cabin self-managed on Airbnb since January last year, with its own seed so the first
 * property's data never changes. It has one flagged entry of its own (To do differs per property).
 */
function generateSecond(today: Date) {
  const rand = rng(4242);
  const between = (lo: number, hi: number) => Math.round((lo + rand() * (hi - lo)) * 100) / 100;
  const ty = today.getUTCFullYear();
  const tm = today.getUTCMonth() + 1;
  const todayIso = today.toISOString().slice(0, 10);
  const rows: Row[] = [];
  const occupancy: { month: string; nights_booked: number; owner_nights: number; check_ins: number }[] = [];
  const stays: { platform: "airbnb" | "vrbo"; start: string; end: string }[] = [];
  const months: [number, number][] = [];
  for (let y = ty - 1; y <= ty; y++) for (let m = 1; m <= 12; m++) if (y < ty || m <= tm) months.push([y, m]);
  for (const [y, m] of months) {
    const last = daysIn(y, m);
    const at = (d: number) => `${y}-${pad(m)}-${pad(Math.min(d, last))}`;
    const add = (d: number, row: Omit<Row, "date">) => {
      const date = at(d);
      if (date <= todayIso) rows.push({ account: "Cabin checking", ...row, date });
    };
    const winter = m <= 2 || m === 12; // ski season is the busy time here
    const count = winter ? 3 : 1 + Math.floor(rand() * 2);
    let booked = 0;
    let day = 4;
    for (let i = 0; i < count && day < last - 2; i++) {
      const nights = 2 + Math.floor(rand() * 3);
      const n = Math.min(nights, last - day);
      booked += n;
      stays.push({ platform: "airbnb", start: at(day), end: at(day + n) });
      add(day + 1, {
        amount: Math.round(n * between(winter ? 240 : 160, winter ? 320 : 210) * 100) / 100,
        category: "Rental Income",
        subcategory: "Airbnb",
        vendor: "Airbnb",
        description: `${n}-night stay`,
      });
      add(day + n, {
        amount: -95,
        category: "Cleaning and maintenance",
        vendor: "Pine Ridge Cleaning",
        description: "Turnover",
      });
      day += nights + 3 + Math.floor(rand() * 4);
    }
    if (y < ty || m < tm)
      occupancy.push({ month: ymOf(y, m), nights_booked: booked, owner_nights: 0, check_ins: count });
    // The vendor was only filled in for the last two months: those entries join the Internet bill (they used to look
    // like a new bill, and the old one unpaid).
    const named = (y - ty) * 12 + m - tm >= -1;
    add(8, {
      amount: -64.99,
      category: "Utilities",
      subcategory: "Internet",
      vendor: named ? "Mountain Wireless" : "",
    });
    add(14, {
      amount: -between(winter ? 140 : 60, winter ? 220 : 95),
      category: "Utilities",
      subcategory: "Electric",
      vendor: "Pine Ridge Electric Co-op",
    });
    if (m === 6) add(10, { amount: -1290, category: "Insurance", vendor: "Example Mutual", receipt: true });
  }
  const [py, pm] = months.at(-2)!;
  rows.push({
    date: `${py}-${pad(pm)}-20`,
    amount: -310,
    category: "Repairs",
    vendor: "Snowline Plowing",
    description: "Driveway plowing",
    needs_review: true,
    review_note: "Should this be split with the neighbor?",
    account: "Cabin checking",
  });
  // A credit bigger than the month's other spending: that month's expenses add up below zero (the charts draw it).
  rows.push({
    date: `${py}-${pad(pm)}-26`,
    amount: 1450,
    category: "Insurance",
    vendor: "Example Mutual",
    description: "Premium refund after the policy change",
    refund: true,
    account: "Cabin checking",
  });
  return {
    property: {
      name: "Pine Ridge Cabin",
      address: "48 Sample Road",
      city: "Lakeview",
      state: "CO",
      zip: "00000",
      property_type: 3,
    },
    rows: rows.sort((a, b) => a.date.localeCompare(b.date)),
    occupancy,
    stays,
    ownerStays: [] as { start: string; end: string }[],
    years: [ty - 1, ty],
  };
}

const airbnbCode = (start: string) => "HM" + createHash("sha256").update(start).digest("hex").slice(0, 8).toUpperCase();
const GUESTS = [
  "Avery Park",
  "Jordan Blake",
  "Sam Rivera",
  "Casey Morgan",
  "Riley Chen",
  "Taylor Brooks",
  "Drew Patel",
];

/**
 * Airbnb's earnings export (Earnings → Paid → Export CSV) for the host-fee import, newest first: each deposit as a
 * payout sent 2 days before it with its reservation (15.5% host fee), the fourth with a resolution adjustment, plus
 * one payout the ledger doesn't have and one still on its way. Starts with a BOM like the real file.
 */
export function sampleAirbnbTransactionsCsv(deposits: { date: string; amount: number }[], todayIso: string) {
  const shiftIso = (iso: string, n: number) =>
    new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
  const usDate = (iso: string) => `${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(0, 4)}`;
  const guests = ["Avery Lane", "Blake Moreno", "Casey Ward", "Devon Price", "Emery Stone", "Finley Shaw"];
  const blocks: string[][] = [];
  const payout = (n: number, sent: string, paid: number, lines: { amount: number; type?: string }[]) => {
    const guest = guests[(n + 3) % guests.length]!;
    const code = `HMHARNESS${String(n).padStart(2, "0")}`;
    blocks.push([
      `${usDate(sent)},${usDate(shiftIso(sent, 7))},Payout,,,,,,,,,,,,,"Transfer to Alex, Checking 0000 (USD)",M-HARNESS${String(n).padStart(4, "0")},USD,,${paid.toFixed(2)},,,,,,,`,
      ...lines.map((l) => {
        if (l.type)
          return `${usDate(sent)},,${l.type},${code},,,,,,${guest},,,,,,,,USD,${l.amount.toFixed(2)},,,,,,${l.amount.toFixed(2)},,`;
        const grossCents = Math.round((l.amount / 0.845) * 100);
        const fee = (grossCents - Math.round(l.amount * 100)) / 100;
        const start = shiftIso(sent, -1);
        return `${usDate(sent)},,Reservation,${code},Past guest,${usDate(shiftIso(sent, -30))},${usDate(start)},${usDate(shiftIso(start, 3))},3,${guest},,2,0,0,Harbor View Cottage,,,USD,${l.amount.toFixed(2)},,${fee.toFixed(2)},,95.00,,${(grossCents / 100).toFixed(2)},${((grossCents * 0.09) / 100).toFixed(2)},${sent.slice(0, 4)}`;
      }),
    ]);
  };
  deposits.forEach((r, n) =>
    payout(
      n,
      shiftIso(r.date, -2),
      r.amount,
      n === 3 ? [{ amount: r.amount + 45 }, { amount: -45, type: "Resolution Adjustment" }] : [{ amount: r.amount }],
    ),
  );
  payout(90, shiftIso(todayIso, -25), 641.3, [{ amount: 641.3 }]);
  payout(91, shiftIso(todayIso, -1), 488.75, [{ amount: 488.75 }]);
  return (
    [
      "Date,Arriving by date,Type,Confirmation code,Booking status,Booking date,Start date,End date,Nights,Guest,Contact,Adults,Children,Infants,Listing,Details,Reference code,Currency,Amount,Paid out,Service fee,Fast pay fee,Cleaning fee,Resort fee,Gross earnings,Airbnb remitted tax,Earnings year",
      ...blocks.reverse().flat(),
    ].join("\n") + "\n"
  );
}

/**
 * Airbnb's reservations export (Reservations → Export → CSV) for every Airbnb stay, plus one cancelled request,
 * for trying "Import reservations CSV". Its codes match the sample .ics feed.
 */
export function sampleReservationsCsv(
  data: Pick<ReturnType<typeof generate>, "stays">,
  listing: string,
  today: string,
) {
  const us = (iso: string) => `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}/${iso.slice(0, 4)}`;
  const nights = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);
  const rows = data.stays
    .filter((st) => st.platform === "airbnb")
    .map((st, i) => {
      const status = st.start > today ? "Confirmed" : st.end > today ? "Currently hosting" : "Past guest";
      const n = nights(st.start, st.end);
      return [
        airbnbCode(st.start),
        status,
        GUESTS[i % GUESTS.length],
        "",
        2,
        0,
        0,
        us(st.start),
        us(st.end),
        n,
        us(new Date(Date.parse(st.start) - (20 + (i % 5) * 9) * 86_400_000).toISOString().slice(0, 10)),
        listing,
        `$${(n * 185).toFixed(2)}`,
      ];
    });
  const first = data.stays.find((st) => st.platform === "airbnb")!;
  rows.push([
    "HMCANCEL01",
    "Canceled by guest",
    "Morgan Lee",
    "",
    2,
    0,
    0,
    us(first.start),
    us(first.end),
    2,
    us(first.start),
    listing,
    "$0.00",
  ]);
  const header =
    "Confirmation code,Status,Guest name,Contact,# of adults,# of children,# of infants,Start date,End date,# of nights,Booked,Listing,Earnings";
  return (
    [header, ...rows.map((r) => r.map((v) => (String(v).includes(",") ? `"${String(v)}"` : String(v))).join(","))].join(
      "\n",
    ) + "\n"
  );
}

/**
 * An iCal export as a platform writes it: its own stays as reservations, the other platform's stays and owner
 * stays as blocks (calendars synced between platforms look like that).
 */
export function sampleIcs(
  data: Pick<ReturnType<typeof generate>, "stays" | "ownerStays"> & { holds?: { start: string; end: string }[] },
  platform: "airbnb" | "vrbo",
  extra: string[] = [],
  /** Leave out events that ended before this day (Airbnb only exports recent past stays). */
  since = "",
) {
  const ymd = (d: string) => d.replace(/-/g, "");
  const ev = (uid: string, start: string, end: string, summary: string, description = "") =>
    [
      "BEGIN:VEVENT",
      `DTEND;VALUE=DATE:${ymd(end)}`,
      `DTSTART;VALUE=DATE:${ymd(start)}`,
      `UID:${uid}`,
      ...(description ? [`DESCRIPTION:${description}`] : []),
      `SUMMARY:${summary}`,
      "END:VEVENT",
    ].join("\r\n");
  const events = data.stays
    .filter((st) => st.end >= since)
    .map((st) => {
      const uid = `${platform}-${st.start}@harness.example`;
      if (st.platform !== platform)
        return ev(uid, st.start, st.end, platform === "airbnb" ? "Airbnb (Not available)" : "Blocked");
      return platform === "airbnb"
        ? ev(
            uid,
            st.start,
            st.end,
            "Reserved",
            `Reservation URL: https://www.airbnb.com/hosting/reservations/details/${airbnbCode(st.start)}`,
          )
        : ev(uid, st.start, st.end, "Reserved - Guest");
    });
  for (const o of data.ownerStays.filter((x) => x.end >= since))
    events.push(
      ev(
        `${platform}-block-${o.start}@harness.example`,
        o.start,
        o.end,
        platform === "airbnb" ? "Airbnb (Not available)" : "Blocked",
      ),
    );
  if (platform === "airbnb")
    for (const h of (data.holds ?? []).filter((x) => x.end >= since))
      events.push(ev(`airbnb-hold-${h.start}@harness.example`, h.start, h.end, "Airbnb (Not available)"));
  return [
    "BEGIN:VCALENDAR",
    "PRODID:-//Harness//Sample Calendar//EN",
    "VERSION:2.0",
    ...events,
    ...extra,
    "END:VCALENDAR",
    "",
  ].join("\r\n");
}

// ---------- reset ----------

/** The dev server keeps the database open, so a reset underneath it would leave it serving the deleted file. */
async function assertServerStopped(port: number) {
  const up = await fetch(`http://localhost:${port}/healthz`, { signal: AbortSignal.timeout(1000) }).then(
    () => true,
    () => false,
  );
  if (up)
    throw new Error(
      `The dev server is running on port ${port}. Stop it (scripts/harness stop), reset, then start it again.`,
    );
}

async function reset() {
  assertSafeToWipe();
  await assertServerStopped(harnessPort());
  rmSync(config.dataDir, { recursive: true, force: true });
  mkdirSync(config.dataDir, { recursive: true });
  // Write the marker first, so a failed seed can still be reset.
  writeFileSync(join(config.dataDir, MARKER), "{}\n");

  const { getDb, tx, closeDb } = await import("./db.ts");
  const { seedDefaults } = await import("./seed.ts");
  const ledger = await import("./services/ledger.ts");
  const props = await import("./services/properties.ts");
  const cats = await import("./services/categories.ts");
  const auth = await import("./services/auth.ts");
  const rental = await import("./services/rental.ts");
  const { addAttachment } = await import("./services/attachments.ts");
  const { addReceiptExclusion } = await import("./services/receipts.ts");
  const { setSubcategoryReceiptRule } = await import("./services/categories.ts");
  const calendar = await import("./services/calendar.ts");
  const ownerStaysService = await import("./services/owner-stays.ts");
  const db = getDb();

  const property = props.createProperty(db, null, {
    track_utilities: true,
    track_mortgage: true,
    name: "Harbor View Cottage",
    slug: "harbor-view",
    address: "12 Example Lane",
    city: "Springfield",
    state: "CO",
    zip: "00000",
    property_type: 3,
  });
  seedDefaults(db);

  const users: Awaited<ReturnType<typeof auth.createUser>>[] = [];
  for (const u of USERS) users.push(await auth.createUser(db, null, { ...u, password: PASSWORD }));
  const admin = { user: users[0]!, apiKeyId: null, canWrite: true, via: "cli" as const };
  const writeKey = auth.createApiKey(db, admin, { name: "harness (write)", scope: "write" });
  const readKey = auth.createApiKey(db, admin, { name: "harness (read)", scope: "read" });
  const session = auth.createSession(db, admin.user.id);

  const today = process.env.HARNESS_TODAY ? new Date(`${process.env.HARNESS_TODAY}T12:00:00Z`) : new Date();
  const data = generate(today);
  const mortgage = await import("./services/mortgage.ts");
  const utilities = await import("./services/utilities.ts");
  const todayIso = today.toISOString().slice(0, 10);
  const airbnbSince = new Date(today.getTime() - 60 * 86_400_000).toISOString().slice(0, 10);
  const receipts: { id: number; row: Row }[] = [];
  tx(db, () => {
    for (const { category, ...rule } of data.receiptRules)
      cats.updateCategory(db, admin, cats.resolveCategory(db, category).id, rule);
    for (const name of data.receiptExclusions) addReceiptExclusion(db, admin, { name });
    const payments = new Map<string, number>();
    for (const r of data.rows) {
      const { receipt, trash, ...input } = r;
      const t = ledger.createTransaction(db, admin, { ...input, property_id: property.id });
      if (!trash && r.category === "Mortgage interest") payments.set(r.date.slice(0, 7), t.id);
      if (!trash && r.category === "Utilities") payments.set(r.date.slice(0, 7) + r.subcategory, t.id);
      if (receipt) receipts.push({ id: t.id, row: r });
      if (trash) ledger.deleteTransaction(db, admin, t.id);
    }
    for (const r of data.subcategoryRules) setSubcategoryReceiptRule(db, admin, r);
    let balance = 22000000;
    const { loan } = mortgage.saveLoan(db, admin, property.id, {
      nickname: "Cottage mortgage",
      lender: "Example Home Loans",
      original_cents: balance,
      rate: 5,
      term_months: 360,
      first_payment: data.mortgageMonths[0] + "-01",
      payment_cents: 118100,
    });
    for (const month of data.mortgageMonths) {
      const interest = Math.round((balance * 5) / 1200),
        principal = loan.payment_cents - interest;
      balance -= principal;
      mortgage.saveStatement(db, admin, property.id, {
        loan_id: loan.id,
        date: month + "-25",
        total_cents: 148237,
        principal_cents: principal,
        interest_cents: interest,
        escrow_cents: 30137,
        balance_cents: balance,
        escrow_balance_cents: 34000 + Number(month.slice(5)) * 30137,
        transaction_id: payments.get(month),
      });
    }
    // What the cottage measures, and the bills it gets: separate electric and water bills until the city began
    // billing both on one statement at the start of 2026, and gas on its own.
    const measured = (
      [
        ["Electric", "kWh"],
        ["Water", "TGAL"],
        ["Gas", "therms"],
      ] as const
    ).map(([name, unit]) => utilities.saveUtility(db, admin, property.id, { name, unit }).utility!);
    const [electric, water, gas] = measured as [
      (typeof measured)[number],
      (typeof measured)[number],
      (typeof measured)[number],
    ];
    const bill = (name: string, covers: number[]) => utilities.saveBill(db, admin, property.id, { name, covers }).bill!;
    const electricBill = bill("Electric", [electric.id]);
    const waterBill = bill("Water", [water.id]);
    const gasBill = bill("Gas", [gas.id]);
    const cityBill = bill(data.combinedBill, [electric.id, water.id]);
    const readings: { utility_id: number; month: string; usage: number }[] = [];
    const amounts: { bill_id: number; month: string; amount_cents?: number; transaction_id?: number }[] = [];
    for (const [i, month] of data.utilityMonths.entries()) {
      const used = [
        780 + Math.round(220 * Math.cos((i * Math.PI) / 6)) + i * 4,
        i === 12 ? 0 : 3 + (i % 6),
        40 + Math.round(25 * Math.cos((i * Math.PI) / 6)),
      ];
      for (const [j, utility] of measured.entries()) readings.push({ utility_id: utility.id, month, usage: used[j]! });
      if (month < "2026-01") {
        amounts.push({ bill_id: electricBill.id, month, amount_cents: 14000 + i * 90 });
        amounts.push({ bill_id: waterBill.id, month, amount_cents: 4400 + i * 25 });
      } else amounts.push({ bill_id: cityBill.id, month, amount_cents: 18450 + i * 61 });
      const payment = payments.get(month + "Gas");
      amounts.push(
        payment
          ? { bill_id: gasBill.id, month, transaction_id: payment }
          : { bill_id: gasBill.id, month, amount_cents: 5500 + i * 31 },
      );
    }
    utilities.saveMonths(db, admin, property.id, { readings, amounts });
    // The old separate electric and water bills are no longer paid: archived, they stay in 2025 and leave 2026.
    for (const old of [electricBill, waterBill])
      utilities.saveBill(db, admin, property.id, { id: old.id, archived: true });
    for (const o of data.occupancy) rental.upsertOccupancy(db, admin, { ...o, property_id: property.id });
    // Booking calendar: two platform feeds from "files" (no link, so nothing hits the network).
    const since = (platform: "airbnb" | "vrbo") => (platform === "airbnb" ? airbnbSince : "");
    for (const platform of ["airbnb", "vrbo"] as const) {
      const feed = calendar.createFeed(db, admin, {
        property_id: property.id,
        name: platform === "airbnb" ? "Airbnb (sample file)" : "VRBO (sample file)",
      });
      // Like the real thing, Airbnb's export only has the last couple of months of past stays; the rest is in
      // sample-airbnb-reservations.csv for trying "Import reservations CSV".
      calendar.syncFeedText(db, admin, feed.id, sampleIcs(data, platform, [], since(platform)), todayIso);
    }
    // Earlier years' owner stays were entered by date; this year's wait on the Occupancy page to be confirmed.
    const { addOwnerStay } = ownerStaysService;
    for (const o of data.ownerStays.filter((x) => x.end < `${today.getUTCFullYear()}-01-01`))
      addOwnerStay(db, admin, { property_id: property.id, start_date: o.start, end_date: o.end, kind: "owner" });
    for (const year of data.years.slice(0, 2)) {
      rental.setTaxYear(db, admin, {
        property_id: property.id,
        year,
        mortgage_interest: 11240.55 - (year % 10) * 180,
        // Property tax is paid directly (entries above); escrow pays a flood policy that has no entry of its own.
        escrow_property_tax: 0,
        escrow_insurance: 612.4,
      });
    }

    // The second property: its own entries, occupancy, Airbnb calendar and tax year.
    const cabin = props.createProperty(db, admin, data.second.property);
    for (const r of data.second.rows) {
      const { receipt, trash: _t, ...input } = r;
      const t = ledger.createTransaction(db, admin, { ...input, property_id: cabin.id });
      if (receipt) receipts.push({ id: t.id, row: r });
    }
    for (const o of data.second.occupancy) rental.upsertOccupancy(db, admin, { ...o, property_id: cabin.id });
    const cabinFeed = calendar.createFeed(db, admin, { property_id: cabin.id, name: "Airbnb (sample file)" });
    calendar.syncFeedText(db, admin, cabinFeed.id, sampleIcs(data.second, "airbnb"), todayIso);
    rental.setTaxYear(db, admin, { property_id: cabin.id, year: data.second.years[0]!, notes: "No mortgage" });
  });
  // Saved manager statements, the property's state tax Location ID, and the earlier quarter's return paid.
  const { saveDocuments } = await import("./services/manager-documents.ts");
  const stateTax = await import("./services/state-tax.ts");
  for (const s of data.statements)
    await saveDocuments(
      db,
      admin,
      [{ filename: `Owner statement ${s.month}.csv`, contentType: "text/csv", data: new TextEncoder().encode(s.csv) }],
      { property_id: property.id, month: s.month },
    );
  // The sample has no manager invoices: mark "No invoice saved" as explained so these months stay off the To do list.
  const managerStatement = await import("./services/manager-statement.ts");
  for (const s of data.statements)
    for (const c of managerStatement.previewManagerMonth(db, { property_id: property.id, month: s.month }).checks)
      if (c.key && /^No invoice saved/.test(c.text))
        managerStatement.acknowledgeCheck(db, admin, {
          property_id: property.id,
          month: s.month,
          key: c.key,
          note: "Invoices aren't part of the sample data",
        });
  stateTax.setLocationId(db, admin, { property_id: property.id, location_id: data.stateTax.location_id });
  const paidQ = stateTax.stateTaxQuarter(db, { property_id: property.id, ...data.stateTax.paid, today: todayIso });
  stateTax.markStateTaxPaid(db, admin, {
    property_id: property.id,
    ...data.stateTax.paid,
    paid_date: `${paidQ.due_date.slice(0, 8)}16`,
    // fictional: the state works out the real tax from the gross
    amount_paid: Math.round(paidQ.gross * 2.9) / 100,
    confirmation: "0000123456",
  });

  for (const { id, row } of receipts) {
    const text = `RECEIPT\n${row.vendor}\n${row.date}\n${row.description ?? row.category}\nTotal: $${(-row.amount).toFixed(2)}\n`;
    await addAttachment(db, admin, id, {
      filename: `${row.vendor} ${row.date}.txt`,
      contentType: "text/plain",
      data: new TextEncoder().encode(text),
    });
  }

  // Last month's owner statement, then the manager's invoices, saved as paperwork. The older invoices' months have no
  // owner statement, so that warning is marked as explained. So are the older months' other warnings (the second month repeats Minut and the hot tub, which only
  // count as recurring from the third), leaving last month with its lines to add and the repeat warnings.
  const managerDocs = await import("./services/manager-documents.ts");
  await managerDocs.saveDocuments(
    db,
    admin,
    [
      {
        filename: `Owner statement ${data.lastMonthStatement.month}.csv`,
        contentType: "text/csv",
        data: new TextEncoder().encode(data.lastMonthStatement.csv),
      },
    ],
    { property_id: property.id, month: data.lastMonthStatement.month },
  );
  for (const [k, inv] of data.managerInvoices.entries()) {
    await managerDocs.saveDocuments(
      db,
      admin,
      [{ filename: `Invoice ${inv.number}.txt`, contentType: "text/plain", data: new TextEncoder().encode(inv.text) }],
      { property_id: property.id, month: inv.month },
    );
    const last = k === data.managerInvoices.length - 1;
    const review = managerStatement.previewManagerMonth(db, { property_id: property.id, month: inv.month });
    for (const c of review.checks.filter((x) => x.level === "warn" && x.key)) {
      const noStatement = /^No owner statement saved/.test(c.text);
      if (last && !noStatement) continue;
      managerStatement.acknowledgeCheck(db, admin, {
        property_id: property.id,
        month: inv.month,
        key: c.key!,
        note: noStatement ? "The sample manager sends invoices only" : "Monthly service",
      });
    }
  }

  // Recurring bills: what the history shows becomes stored bills with their entries linked, as the app does once for an
  // existing ledger when it first starts with them. Pine Ridge's Internet entries only gained a vendor recently and
  // are still part of their bill. Then a bill nobody has confirmed yet, for the "Look like bills" list.
  const { backfillRecurringSeries } = await import("./services/recurring.ts");
  db.$client.prepare("UPDATE portfolios SET recurring_backfilled = 0").run();
  backfillRecurringSeries(db);
  for (let back = 4; back >= 1; back--) {
    const m = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - back, 15));
    ledger.createTransaction(db, admin, {
      property_id: property.id,
      date: m.toISOString().slice(0, 10),
      amount: -85,
      category: "Cleaning and maintenance",
      subcategory: "Lawn care",
      vendor: "Green Thumb Lawn",
    });
  }

  // A second portfolio (someone else's): its own admin, property, categories and a few months of entries.
  // member@example.com belongs to both, so the portfolio switcher shows; admin@ runs the server and can look in.
  const { portfolios: portfoliosTable } = await import("./db/schema.ts");
  const { inPortfolio } = await import("./portfolio.ts");
  const { addMember, newSlug } = await import("./services/portfolios.ts");
  const { eq } = await import("drizzle-orm");
  db.update(portfoliosTable)
    .set({ name: "Alex's portfolio", slug: "alexs-portfolio" })
    .where(eq(portfoliosTable.id, 1))
    .run();
  const other = db
    .insert(portfoliosTable)
    .values({ name: "Jordan's rentals", slug: newSlug(db, "Jordan's rentals") })
    .returning({ id: portfoliosTable.id })
    .get();
  await inPortfolio(other.id, async () => {
    seedDefaults(db);
    const jordan = await auth.createUser(db, null, {
      email: OTHER_ADMIN.email,
      name: OTHER_ADMIN.name,
      password: PASSWORD,
      role: "admin",
    });
    const jordanActor = { user: jordan, apiKeyId: null, canWrite: true, via: "cli" as const };
    // The new portfolio's starter property, renamed (as its owner would).
    const duplex = props.updateProperty(db, jordanActor, props.listProperties(db)[0]!.id, {
      name: "Lakeside Duplex",
      slug: "lakeside-duplex",
      address: "7 Shore Drive, Lakeview",
    });
    tx(db, () => {
      for (let back = 5; back >= 0; back--) {
        const m = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - back, 1));
        const ym = m.toISOString().slice(0, 7);
        const day = (d: number) => `${ym}-${String(d).padStart(2, "0")}`;
        if (day(3) > todayIso) continue;
        const add = (d: number, amount: number, category: string, vendor: string) =>
          ledger.createTransaction(db, jordanActor, { property_id: duplex.id, date: day(d), amount, category, vendor });
        add(3, 1850, "Rental Income", "Unit A tenant");
        add(3, 1725, "Rental Income", "Unit B tenant");
        add(12, -1210.4, "Mortgage interest", "Lakeview Credit Union");
        add(18, -96.25, "Utilities", "Lakeview Water");
        if (back % 2 === 0) add(22, -240, "Plumbing and electrical", "Shoreline Plumbing");
      }
    });
    addMember(db, null, other.id, users[1]!.id, "member");
  });

  // A small bank export for trying CSV import: two new rows and one that's already in the ledger.
  const existing = data.rows.find((r) => r.vendor === "Springfield Power")!;
  const csv = [
    "Date,Description,Amount",
    `${existing.date},SPRINGFIELD POWER AUTOPAY,${existing.amount.toFixed(2)}`,
    `${today.toISOString().slice(0, 10)},BIG BOX HARDWARE #123,-64.12`,
    `${today.toISOString().slice(0, 10)},AIRBNB PAYOUT,845.00`,
  ].join("\n");
  writeFileSync(join(config.dataDir, "sample-bank-export.csv"), csv + "\n");

  // A brokerage cash account export (Fidelity's layout) for trying skip rules: Airbnb deposits mixed with money
  // market reinvestment/dividend pairs that shouldn't be imported, a blank first line and footer text.
  const usDate = (iso: string) => `${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(0, 4)}`;
  const daysAgo = (n: number) => new Date(today.getTime() - n * 86_400_000).toISOString().slice(0, 10);
  const brokerageRows: [number, string, string, string, number][] = [
    [2, "DIRECT DEPOSIT AIRBNB PAYMENTS (Cash)", "", "No Description", 729.96],
    [
      5,
      "REINVESTMENT FIDELITY GOVERNMENT MONEY MARKET (SPAXX) (Cash)",
      "SPAXX",
      "FIDELITY GOVERNMENT MONEY MARKET",
      -41.18,
    ],
    [
      5,
      "DIVIDEND RECEIVED FIDELITY GOVERNMENT MONEY MARKET (SPAXX) (Cash)",
      "SPAXX",
      "FIDELITY GOVERNMENT MONEY MARKET",
      41.18,
    ],
    [9, "DIRECT DEPOSIT AIRBNB PAYMENTS (Cash)", "", "No Description", 562.91],
    [16, "DIRECT DEPOSIT AIRBNB PAYMENTS (Cash)", "", "No Description", 1138.67],
    [
      35,
      "REINVESTMENT FIDELITY GOVERNMENT MONEY MARKET (SPAXX) (Cash)",
      "SPAXX",
      "FIDELITY GOVERNMENT MONEY MARKET",
      -39.72,
    ],
    [
      35,
      "DIVIDEND RECEIVED FIDELITY GOVERNMENT MONEY MARKET (SPAXX) (Cash)",
      "SPAXX",
      "FIDELITY GOVERNMENT MONEY MARKET",
      39.72,
    ],
  ];
  const brokerage = [
    "",
    "Run Date,Action,Symbol,Description,Type,Price ($),Quantity,Commission ($),Fees ($),Accrued Interest ($),Amount ($),Cash Balance ($),Settlement Date",
    ...brokerageRows.map(
      ([ago, action, symbol, description, amount]) =>
        `${usDate(daysAgo(ago))},"${action}",${symbol},${description},Cash,1,${symbol ? amount.toFixed(2) : 0},,,,${amount.toFixed(2)},,`,
    ),
    "",
    '"The data and information in this spreadsheet is provided to you solely for your use and is not for distribution."',
    `"Date downloaded ${usDate(todayIso)} 9:41 am"`,
  ].join("\n");
  writeFileSync(join(config.dataDir, "sample-brokerage-export.csv"), brokerage + "\n");

  // A Stripe payments export (Payments → Export) for trying the card-fee import: the last VRBO deposits, each paid
  // out after Stripe's fee, one payout the ledger doesn't have, a failed charge and one not paid out yet.
  const vrboDeposits = data.rows.filter((r) => r.vendor === "VRBO" && r.date <= todayIso).slice(-10);
  const shiftIso = (iso: string, n: number) =>
    new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
  const guests = ["Avery Lane", "Blake Moreno", "Casey Ward", "Devon Price", "Emery Stone", "Finley Shaw"];
  const charge = (
    n: number,
    date: string,
    gross: number,
    fee: number,
    payout: string,
    status = "Paid",
    refund?: { amount: number; date: string },
  ) => {
    const guest = guests[n % guests.length]!;
    return [
      `ch_harness${String(n).padStart(4, "0")}`,
      `${date} 22:05:57`,
      gross.toFixed(2),
      (refund?.amount ?? 0).toFixed(2),
      "usd",
      status === "Paid" ? "true" : "false",
      `"Charge Id: ${9000 + n}, Reservation Id: ${70000 + n}"`,
      status === "Paid" ? fee.toFixed(2) : "0.00",
      "Live",
      refund ? `${refund.date} 15:00:00` : "",
      status,
      `"Channel: homeaway - Guest: ""${guest}"" - Stay ${date.replace(/-/g, ".")} -> ${shiftIso(date, 3).replace(/-/g, ".")} - Payout Fee: ${gross.toFixed(2)} USD"`,
      "",
      status === "Paid" ? (Math.round(gross) / 100).toFixed(2) : "0.00",
      status === "Paid" ? payout : "",
    ].join(",");
  };
  const stripeLines = vrboDeposits.map((r, n) => {
    // gross such that gross − (3.9% + 30¢) is the deposit
    const grossCents = Math.round(((r.amount + 0.3) / 0.961) * 100);
    // The newest one had $150 refunded before it was paid out: the deposit is that much less than charges − fees.
    const refund = n === vrboDeposits.length - 1 ? { amount: 150, date: shiftIso(r.date, -1) } : undefined;
    return charge(
      n,
      shiftIso(r.date, -2),
      grossCents / 100 + (refund?.amount ?? 0),
      (grossCents - Math.round(r.amount * 100)) / 100,
      `po_harness${n}`,
      "Paid",
      refund,
    );
  });
  const recent = shiftIso(todayIso, -20);
  // Also refunded since, with nothing in the ledger to show for it: warned about.
  stripeLines.push(
    charge(90, recent, 512.4, 20.28, "po_harness_missing", "Paid", { amount: 60, date: shiftIso(recent, 3) }),
  );
  stripeLines.push(charge(91, shiftIso(recent, 1), 512.4, 0, "", "Failed"));
  // Cancelled the day it was charged: refunded in full, so no deposit ever comes.
  const cancelled = shiftIso(recent, 3);
  stripeLines.push(charge(93, cancelled, 340, 13.56, "po_harness_cancelled", "Paid", { amount: 340, date: cancelled }));
  stripeLines.push(charge(92, shiftIso(todayIso, -1), 288.1, 11.54, ""));
  const stripeCsv =
    [
      "id,Created date (UTC),Amount,Amount Refunded,Currency,Captured,Description,Fee,Mode,Refunded date (UTC),Status,Customer Description,Disputed Amount,Application Fee,Transfer",
      ...stripeLines.reverse(),
    ].join("\n") + "\n";
  writeFileSync(join(config.dataDir, "sample-stripe-payments.csv"), stripeCsv);
  // The older half already imported, so lists show fees linked to their deposits ("↳") and the file shows both
  // "Added" and "To add" payouts.
  const stripeImport = await import("./services/stripe-import.ts");
  await inPortfolio(1, async () => {
    const preview = stripeImport.previewStripe(db, { text: stripeCsv, property: property.id });
    const ready = preview.payouts.filter((x) => x.status === "ready"); // newest first
    const older = ready.slice(Math.ceil(ready.length / 2)).map((x) => x.payout_id!);
    if (older.length) stripeImport.commitStripe(db, admin, { text: stripeCsv, property: property.id, payouts: older });
  });

  // Airbnb's earnings export for the host-fee import (sampleAirbnbTransactionsCsv)
  const airbnbCsv = sampleAirbnbTransactionsCsv(
    data.rows.filter((r) => r.vendor === "Airbnb" && r.date <= todayIso).slice(-10),
    todayIso,
  );
  writeFileSync(join(config.dataDir, "sample-airbnb-transactions.csv"), "﻿" + airbnbCsv);
  const airbnbImport = await import("./services/airbnb-import.ts");
  await inPortfolio(1, async () => {
    const preview = airbnbImport.previewAirbnb(db, { text: airbnbCsv, property: property.id });
    const ready = preview.payouts.filter((x) => x.status === "ready"); // newest first
    const older = ready.slice(Math.ceil(ready.length / 2)).map((x) => x.payout_id!);
    if (older.length) airbnbImport.commitAirbnb(db, admin, { text: airbnbCsv, property: property.id, payouts: older });
  });

  // An updated Airbnb export with one new reservation, for trying "Import .ics file" on the Calendar page.
  const lastStay = data.stays.at(-1)!;
  const newStart = new Date(Date.parse(`${lastStay.end}T00:00:00Z`) + 4 * 86_400_000).toISOString().slice(0, 10);
  const newEnd = new Date(Date.parse(`${newStart}T00:00:00Z`) + 3 * 86_400_000).toISOString().slice(0, 10);
  const newStay = [
    "BEGIN:VEVENT",
    `DTEND;VALUE=DATE:${newEnd.replace(/-/g, "")}`,
    `DTSTART;VALUE=DATE:${newStart.replace(/-/g, "")}`,
    "UID:airbnb-new@harness.example",
    "SUMMARY:Reserved",
    "END:VEVENT",
  ].join("\r\n");
  writeFileSync(join(config.dataDir, "sample-airbnb.ics"), sampleIcs(data, "airbnb", [newStay], airbnbSince));
  writeFileSync(
    join(config.dataDir, "sample-airbnb-reservations.csv"),
    sampleReservationsCsv(data, property.name, todayIso),
  );

  const port = harnessPort();
  const info = {
    url: `http://localhost:${port}`,
    port,
    password: PASSWORD,
    users: [
      ...USERS.map((u) => ({ email: u.email, role: u.role, portfolios: u.role === "member" ? 2 : 1 })),
      { email: OTHER_ADMIN.email, role: "admin", portfolios: 1 },
    ],
    portfolios: ["Alex's portfolio (Harbor View, Pine Ridge)", "Jordan's rentals (Lakeside Duplex)"],
    api_keys: { write: writeKey.key, read: readKey.key },
    admin_session_cookie: `rental_session=${session.token}`,
    property: property.name,
    properties: [property.name, data.second.property.name],
    transactions: data.rows.length + data.second.rows.length,
    receipts: receipts.length,
    sample_csv: join(config.dataDir, "sample-bank-export.csv"),
    sample_brokerage_csv: join(config.dataDir, "sample-brokerage-export.csv"),
    sample_stripe_csv: join(config.dataDir, "sample-stripe-payments.csv"),
    sample_airbnb_transactions_csv: join(config.dataDir, "sample-airbnb-transactions.csv"),
    sample_ics: join(config.dataDir, "sample-airbnb.ics"),
    sample_reservations_csv: join(config.dataDir, "sample-airbnb-reservations.csv"),
    seeded_for: today.toISOString().slice(0, 10),
  };
  writeFileSync(join(config.dataDir, MARKER), JSON.stringify(info, null, 2) + "\n");
  closeDb(db);
  return info;
}

function printInfo(info: Awaited<ReturnType<typeof reset>>) {
  console.log(
    [
      `Test harness ready in ${config.dataDir}`,
      `  URL        ${info.url}   (start it with: scripts/harness dev)`,
      `  Login      admin@example.com / member@example.com / viewer@example.com, password ${info.password}`,
      `             ${OTHER_ADMIN.email} has a second portfolio; member@ is in both, admin@ runs the server`,
      `  API key    ${info.api_keys.write}   (Authorization: Bearer …)`,
      `  Details    ${join(config.dataDir, MARKER)}`,
    ].join("\n"),
  );
}

if (import.meta.main) {
  const command = process.argv[2];
  if (command === "reset") printInfo(await reset());
  else if (command === "port") console.log(harnessPort());
  else {
    console.error(`Unknown command ${command ?? ""}. Use: reset | port`);
    process.exitCode = 1;
  }
}
