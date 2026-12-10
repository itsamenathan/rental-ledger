import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "rental-test-"));

const { openDb } = await import("./db.ts");
const { seedDefaults } = await import("./seed.ts");
const { TEST_CATEGORIES } = await import("./test-categories.ts");
const { users } = await import("./db/schema.ts");
const ledger = await import("./services/ledger.ts");
const props = await import("./services/properties.ts");
const cats = await import("./services/categories.ts");
const stripe = await import("./services/stripe-import.ts");
const imp = await import("./services/csv-import.ts");
const { undoAudit } = await import("./services/undo.ts");

const HEAD =
  "id,Created date (UTC),Amount,Amount Refunded,Currency,Captured,Description,Fee,Mode,Refunded date (UTC),Status,Customer Description,Disputed Amount,Application Fee,Transfer";
const row = (
  id: string,
  date: string,
  amount: string,
  fee: string,
  transfer: string,
  extra: {
    status?: string;
    refunded?: string;
    refundedOn?: string;
    disputed?: string;
    mode?: string;
    app?: string;
    guest?: string;
  } = {},
) =>
  [
    id,
    `${date} 22:05:57`,
    amount,
    extra.refunded ?? "0.00",
    "usd",
    extra.status === "Failed" ? "false" : "true",
    `"Charge Id: 1, Reservation Id: 6${id.slice(-4)}"`,
    fee,
    extra.mode ?? "Live",
    extra.refunded ? `${extra.refundedOn ?? "2026-08-01"} 00:00:00` : "",
    extra.status ?? "Paid",
    `"Channel: homeaway - Guest: ""${extra.guest ?? "Ann Guest"}"" - Stay 2026.09.17 -> 2026.09.20 - Payout Fee: 1 USD"`,
    extra.disputed ?? "",
    extra.app ?? "0.00",
    transfer,
  ].join(",");

function setup() {
  const db = openDb(":memory:");
  seedDefaults(db, TEST_CATEGORIES);
  cats.createCategory(db, null, { name: "Commissions", kind: "expense", default_allocation: "direct" });
  const user = db.insert(users).values({ email: "t@example.com", role: "admin" }).returning().get();
  const actor = { user: { ...user, role: "admin" as const }, apiKeyId: null, canWrite: true, via: "web" as const };
  const add = (date: string, amount: number, category = "Rental Income", extra: Record<string, unknown> = {}) =>
    ledger.createTransaction(db, null, { date, amount, category, ...extra });
  return { db, actor, add };
}

const FILE = [
  HEAD,
  // two charges paid out together, net 1380.50 + 1222.15 = 2602.65
  row("ch_0001", "2026-06-17", "1460.63", "80.13", "po_A", { app: "37.47", guest: "Corbin" }),
  row("ch_0002", "2026-06-17", "1272.06", "49.91", "po_A", { app: "12.72", guest: "Audrey" }),
  // one charge, net 978.04
  row("ch_0003", "2026-07-01", "1018.04", "40.00", "po_B"),
  // no deposit in the ledger
  row("ch_0004", "2026-08-20", "1479.50", "58.01", "po_C"),
  // failed, test mode: ignored
  row("ch_0005", "2026-07-02", "500.00", "0.00", "", { status: "Failed" }),
  row("ch_0006", "2026-07-03", "500.00", "20.00", "po_T", { mode: "Test" }),
  // not paid out yet
  row("ch_0007", "2026-11-30", "300.00", "9.00", ""),
].join("\n");

describe("Stripe payments export", () => {
  it("recognises the export and reads charges", () => {
    expect(stripe.isStripeExport(HEAD.split(","))).toBe(true);
    expect(stripe.isStripeExport(["Date", "Amount", "Description"])).toBe(false);
    const p = stripe.parseStripeCsv(FILE);
    expect(p.skipped).toBe(2);
    expect(p.charges).toHaveLength(5);
    expect(p.charges[0]).toMatchObject({
      guest: "Corbin",
      channel: "homeaway",
      payout_id: "po_A",
      application_fee: 37.47,
    });
  });

  it("matches payouts to deposits by net amount and adds fee + add-back rows", () => {
    const { db, actor, add } = setup();
    const depA = add("2026-06-22", 2602.65);
    // a hand-entered deposit dated weeks before its charge still matches, with a note
    const depB = add("2026-06-10", 978.04);
    const p = stripe.previewStripe(db, { text: FILE });
    const byId = Object.fromEntries(p.payouts.map((x) => [x.payout_id ?? "pending", x]));
    expect(byId.po_A).toMatchObject({ status: "ready", gross: 2732.69, fees: 130.04, net: 2602.65 });
    expect(byId.po_A!.deposit?.id).toBe(depA.id);
    expect(byId.po_B!.deposit?.id).toBe(depB.id);
    expect(byId.po_B!.notes.join(" ")).toMatch(/21 days before/);
    expect(byId.po_C!.status).toBe("unmatched");
    expect(byId.pending!.status).toBe("pending");
    expect(p.years).toEqual([
      expect.objectContaining({ year: 2026, gross: 5230.23, fees: 228.05, ready_fees: 170.04 }),
    ]);

    const r = stripe.commitStripe(db, actor, { text: FILE, payouts: ["po_A", "po_B", "po_C"] });
    expect(r).toMatchObject({ created: 4, payouts: 2, fees: 170.04 });
    expect(r.skipped).toEqual([{ payout_id: "po_C", reason: "unmatched" }]);
    const rows = ledger.listTransactions(db, { year: 2026, limit: 100 }).items;
    const fee = rows.find((x) => x.external_id === "stripe:po_A:fee")!;
    const back = rows.find((x) => x.external_id === "stripe:po_A:gross")!;
    expect(fee).toMatchObject({
      date: "2026-06-22",
      amount: -130.04,
      category: "Commissions",
      subcategory: "Stripe",
      source: "stripe",
    });
    expect(fee.description).toBe("Stripe fee");
    // both belong with the deposit: it lists them, and each lists the deposit (parent) and the other (sibling)
    expect([fee.linked_to, back.linked_to]).toEqual([depA.id, depA.id]);
    const dep = rows.find((x) => x.id === depA.id)!;
    expect(dep.links.map((l) => [l.id, l.relation])).toEqual([
      [fee.id, "child"],
      [back.id, "child"],
    ]);
    expect(fee.links.map((l) => [l.id, l.relation])).toEqual([
      [depA.id, "parent"],
      [back.id, "sibling"],
    ]);
    expect(back).toMatchObject({
      date: "2026-06-22",
      amount: 130.04,
      category: "Rental Income",
      subcategory: "Stripe fees",
    });
    // the deposits are untouched; deposit + add-back = what guests paid
    expect(ledger.getTransaction(db, depA.id).amount).toBe(2602.65);
    const income = rows.filter((x) => x.kind === "income").reduce((a, x) => a + x.amount, 0);
    expect(Math.round(income * 100) / 100).toBe(2602.65 + 978.04 + 170.04);

    // importing the same file again adds nothing
    const again = stripe.previewStripe(db, { text: FILE });
    expect(again.summary).toMatchObject({ ready: 0, imported: 2, unmatched: 1 });
    expect(stripe.commitStripe(db, actor, { text: FILE, payouts: ["po_A"] }).created).toBe(0);

    // Undo removes both rows of every payout, and they can be added again
    undoAudit(db, actor, r.audit_id!);
    expect(stripe.previewStripe(db, { text: FILE }).summary.ready).toBe(2);
    expect(stripe.commitStripe(db, actor, { text: FILE, payouts: ["po_A", "po_B"] }).created).toBe(4);
    expect(stripe.previewStripe(db, { text: FILE }).summary.imported).toBe(2);
  });

  it("lists refunds and warns about disputes instead of guessing", () => {
    const { db } = setup();
    const text = [
      HEAD,
      row("ch_0010", "2026-07-01", "1000.00", "30.00", "po_R", { refunded: "200.00" }),
      row("ch_0011", "2026-07-02", "800.00", "25.00", "po_D", { disputed: "800.00" }),
    ].join("\n");
    const p = stripe.previewStripe(db, { text });
    expect(p.refunds).toEqual([
      {
        kind: "check",
        amount: 200,
        refunded_date: "2026-08-01",
        charge_date: "2026-07-01",
        guest: "Ann Guest",
        reservation_id: "60010",
        entry: null,
      },
    ]);
    expect(p.warnings).toEqual([expect.stringMatching(/disputed \(\$800\.00\)/)]);
  });

  it("matches a payout whose deposit is smaller by its own refund", () => {
    const { db, actor, add } = setup();
    // 1000 − 30 fee − 200 refunded before the payout went out
    const dep = add("2026-07-06", 770);
    const text = [
      HEAD,
      row("ch_0030", "2026-07-01", "1000.00", "30.00", "po_R", { refunded: "200.00", refundedOn: "2026-07-02" }),
    ].join("\n");
    const p = stripe.previewStripe(db, { text });
    expect(p.payouts[0]).toMatchObject({ status: "ready", deposit: { id: dep.id, amount: 770 } });
    expect(p.payouts[0]!.notes.join(" ")).toMatch(/\$200\.00 refund.*Ann Guest.*don't enter it again/);
    // handled, so nothing to warn about
    expect(p.refunds).toEqual([]);
    // "Deposited" is what reached the bank
    expect(p.years).toEqual([expect.objectContaining({ gross: 1000, fees: 30, net: 770 })]);

    expect(stripe.commitStripe(db, actor, { text, payouts: ["po_R"] })).toMatchObject({ created: 2, fees: 30 });
    const entry = ledger.listTransactions(db, { year: 2026, limit: 100 }).items.find((x) => x.id === dep.id)!;
    expect(entry.links.map((l) => l.description)).toEqual([
      "Stripe fee (after a refund)",
      "Stripe fee added back (after a refund)",
    ]);
    const again = stripe.previewStripe(db, { text });
    expect(again.payouts[0]!.status).toBe("imported");
    expect(again.payouts[0]!.notes.join(" ")).toMatch(/don't enter it again/);
    expect(again.refunds).toEqual([]);
  });

  it("matches a later payout that two refunds came out of", () => {
    const { db, add } = setup();
    add("2026-03-06", 970);
    // 2000 − 60 fee, less 300 and 120 of the March charge refunded in April
    const dep = add("2026-04-22", 1520);
    const march = { refundedOn: "2026-04-15", guest: "Bea" };
    const text = [
      HEAD,
      row("ch_0040", "2026-03-02", "1000.00", "30.00", "po_M", { refunded: "300.00", ...march }),
      row("ch_0041", "2026-03-02", "0.00", "0.00", "po_M", { refunded: "120.00", ...march }),
      row("ch_0042", "2026-04-18", "2000.00", "60.00", "po_N"),
    ].join("\n");
    const p = stripe.previewStripe(db, { text });
    const byId = Object.fromEntries(p.payouts.map((x) => [x.payout_id, x]));
    expect(byId.po_N).toMatchObject({ status: "ready", refunded: 420, deposit: { id: dep.id } });
    expect(byId.po_M).toMatchObject({ status: "ready", deposit: { amount: 970 } });
    expect(byId.po_M!.refunded).toBeUndefined();
    expect(p.refunds).toEqual([]);
  });

  it("prefers a deposit of the exact amount over one a refund would explain", () => {
    const { db, add } = setup();
    add("2026-07-04", 770);
    const exact = add("2026-07-12", 970);
    const text = [
      HEAD,
      row("ch_0050", "2026-07-01", "1000.00", "30.00", "po_R", { refunded: "200.00", refundedOn: "2026-07-02" }),
    ].join("\n");
    const p = stripe.previewStripe(db, { text });
    expect(p.payouts[0]!.deposit?.id).toBe(exact.id);
    expect(p.refunds).toHaveLength(1);
  });

  it("stops warning about a refund once it's entered", () => {
    const { db, add } = setup();
    const charge = (id: string, refunded: string, refundedOn: string) =>
      row(id, "2026-07-01", "1000.00", "30.00", "po_R", { refunded, refundedOn });
    const text = [
      HEAD,
      charge("ch_0060", "200.00", "2026-08-10"),
      // the same day, taken by one withdrawal
      charge("ch_0061", "50.00", "2026-09-10"),
      charge("ch_0062", "70.00", "2026-09-10"),
    ].join("\n");
    expect(stripe.previewStripe(db, { text }).refunds).toHaveLength(3);
    add("2026-08-12", -200, "Rental Income", { refund: true });
    add("2026-09-11", -120, "Rental Income", { refund: true });
    expect(stripe.previewStripe(db, { text }).refunds).toEqual([]);
  });

  it("says when a refund is both taken out of a deposit and entered by hand", () => {
    const { db, add } = setup();
    add("2026-07-06", 770);
    add("2026-07-02", -200, "Rental Income", { refund: true });
    const text = [
      HEAD,
      row("ch_0070", "2026-07-01", "1000.00", "30.00", "po_R", { refunded: "200.00", refundedOn: "2026-07-02" }),
    ].join("\n");
    expect(stripe.previewStripe(db, { text }).refunds).toMatchObject([
      { kind: "counted_twice", amount: 200, entry: { date: "2026-07-02", amount: -200 } },
    ]);
  });

  const refunded = (
    id: string,
    date: string,
    transfer: string,
    amount: string,
    refundedOn: string,
    gross = "1000.00",
  ) => row(id, date, gross, "30.00", transfer, { refunded: amount, refundedOn });

  it("only matches a smaller deposit dated just after the payout", () => {
    const { db, add } = setup();
    add("2026-06-10", 770); // weeks before the charge: some other income
    add("2026-07-25", 770); // weeks after it
    const text = [HEAD, refunded("ch_0080", "2026-07-01", "po_R", "200.00", "2026-07-02")].join("\n");
    expect(stripe.previewStripe(db, { text }).payouts[0]!.status).toBe("unmatched");
  });

  it("explains a smaller deposit by the payout's own refund before a nearer one by another's", () => {
    const { db, add } = setup();
    add("2026-07-04", 870);
    const own = add("2026-07-09", 770);
    const text = [
      HEAD,
      refunded("ch_0081", "2026-07-01", "po_R", "200.00", "2026-07-02"),
      refunded("ch_0082", "2026-06-01", "po_OLD", "100.00", "2026-06-29"),
    ].join("\n");
    const p = stripe.previewStripe(db, { text });
    expect(p.payouts.find((x) => x.payout_id === "po_R")!.deposit?.id).toBe(own.id);
  });

  it("reads imported payouts' refunds the way they were matched", () => {
    const { db, actor, add } = setup();
    add("2026-07-04", 870); // po_1, less an older charge's refund (too old for po_2)
    add("2026-07-18", 870); // po_2, less its own
    const text = [
      HEAD,
      refunded("ch_0083", "2026-07-15", "po_2", "100.00", "2026-07-05"),
      refunded("ch_0084", "2026-05-01", "po_old", "100.00", "2026-06-05"),
      row("ch_0088", "2026-07-01", "1000.00", "30.00", "po_1"),
    ].join("\n");
    const before = stripe.previewStripe(db, { text });
    expect(before.refunds).toEqual([]);
    stripe.commitStripe(db, actor, { text, payouts: ["po_1", "po_2"] });
    const after = stripe.previewStripe(db, { text });
    expect(after.refunds).toEqual([]);
    expect(after.payouts.map((x) => x.refunded)).toEqual(before.payouts.map((x) => x.refunded));
  });

  it("says one entry for two refunds counts them twice when a deposit already does", () => {
    const { db, add } = setup();
    add("2026-07-02", -120, "Rental Income", { refund: true });
    const text = [
      HEAD,
      refunded("ch_0085", "2026-07-01", "po_R", "50.00", "2026-07-02"),
      refunded("ch_0086", "2026-07-01", "po_R", "70.00", "2026-07-02", "0.00"),
    ].join("\n");
    // 1000 − 30 − 30 − 120
    add("2026-07-05", 820);
    expect(stripe.previewStripe(db, { text }).refunds).toMatchObject([
      { kind: "counted_twice", amount: 120, entry: { amount: -120 } },
    ]);
  });

  it("hides an entered refund when the export has no refund date", () => {
    const { db, add } = setup();
    const text = [HEAD, refunded("ch_0087", "2026-07-01", "po_R", "200.00", "2026-07-02")]
      .join("\n")
      .replace("2026-07-02 00:00:00", "");
    expect(stripe.previewStripe(db, { text }).refunds).toHaveLength(1);
    add("2026-07-09", -200, "Rental Income", { refund: true });
    expect(stripe.previewStripe(db, { text }).refunds).toEqual([]);
  });

  it("expects no deposit for a payout refunded in full before it went out", () => {
    const { db, add } = setup();
    const text = [
      HEAD,
      refunded("ch_0090", "2026-07-01", "po_F", "700.00", "2026-07-01", "700.00"),
      refunded("ch_0091", "2026-07-01", "po_F", "300.00", "2026-07-01", "300.00"),
    ].join("\n");
    const p = stripe.previewStripe(db, { text });
    expect(p.payouts[0]).toMatchObject({ status: "refunded", deposit: null });
    expect(p.payouts[0]!.notes.join(" ")).toMatch(/don't add one.*\$60\.00 fee/);
    expect(p.refunds).toEqual([]);
    expect(p.years).toEqual([expect.objectContaining({ gross: 1000, fees: 60, net: 0 })]);

    // an entry for money that never arrived would take it out of income
    add("2026-07-02", -700, "Rental Income", { refund: true });
    expect(stripe.previewStripe(db, { text }).refunds).toMatchObject([
      { kind: "never_paid", amount: 700, entry: { date: "2026-07-02", amount: -700 } },
    ]);
  });

  it("still looks for the deposit when the full refund came after the payout", () => {
    const { db } = setup();
    const text = [HEAD, refunded("ch_0092", "2026-07-01", "po_L", "1000.00", "2026-07-20")].join("\n");
    const p = stripe.previewStripe(db, { text });
    expect(p.payouts[0]!.status).toBe("unmatched");
    expect(p.refunds).toHaveLength(1);
  });

  it("refuses an income category for the fees and a file that isn't a Stripe export", () => {
    const { db, actor } = setup();
    expect(() => stripe.commitStripe(db, actor, { text: FILE, payouts: ["po_A"], category: "Rental Income" })).toThrow(
      /income category/,
    );
    expect(() => stripe.previewStripe(db, { text: "Date,Amount\n2026-01-01,5" })).toThrow(/Stripe payments export/);
  });

  it("keeps a fee and its add-back equal, and with their deposit when it moves", () => {
    const { db, actor, add } = setup();
    const dep = add("2026-07-03", 978.04);
    stripe.commitStripe(db, actor, { text: FILE, payouts: ["po_B"] });
    const pair = () => {
      const rows = ledger.listTransactions(db, { year: 2026, limit: 100, property: "all" }).items;
      const fee = rows.find((x) => x.external_id === "stripe:po_B:fee")!;
      const back = rows.find((x) => x.external_id === "stripe:po_B:gross")!;
      return { fee, back };
    };
    // changing either half changes the other
    ledger.updateTransaction(db, actor, pair().fee.id, { amount: -50 });
    expect([pair().fee.amount, pair().back.amount]).toEqual([-50, 50]);
    ledger.updateTransaction(db, actor, pair().back.id, { amount: 45 });
    expect([pair().fee.amount, pair().back.amount]).toEqual([-45, 45]);
    // the sign can't flip, even as a "refund"
    expect(() => ledger.updateTransaction(db, actor, pair().fee.id, { amount: 45, refund: true })).toThrow(/sign/);
    expect(() => ledger.updateTransaction(db, actor, pair().back.id, { amount: -45, refund: true })).toThrow(/sign/);
    expect([pair().fee.amount, pair().back.amount]).toEqual([-45, 45]);
    // moving the deposit takes both along
    const other = props.createProperty(db, actor, { name: "Other" }).id;
    ledger.updateTransaction(db, actor, dep.id, { date: "2026-07-05", property_id: other });
    for (const r of Object.values(pair())) expect(r).toMatchObject({ date: "2026-07-05", property_id: other });
    // and undoing the move brings them back
    const moved = db.$client
      .prepare("select id from audit_log where action = 'update' and entity_id = ? order by id desc limit 1")
      .get(dep.id) as { id: number };
    undoAudit(db, actor, moved.id);
    for (const r of Object.values(pair()))
      expect(r).toMatchObject({ date: "2026-07-03", property_id: dep.property_id });
  });

  it("deletes and restores a deposit's fee rows with it", () => {
    const { db, actor, add } = setup();
    const dep = add("2026-07-03", 978.04);
    stripe.commitStripe(db, actor, { text: FILE, payouts: ["po_B"] });
    const live = () =>
      ledger
        .listTransactions(db, { year: 2026, limit: 100 })
        .items.map((x) => x.id)
        .sort((a, b) => a - b);
    const all = live();
    expect(all).toHaveLength(3);
    const r = ledger.deleteTransaction(db, actor, dep.id);
    expect(r.linked_ids).toHaveLength(2);
    expect(live()).toEqual([]);
    ledger.restoreTransaction(db, actor, dep.id);
    expect(live()).toEqual(all);
    // and in a bulk delete that names them too
    expect(ledger.bulkDelete(db, actor, all).deleted.sort((a, b) => a - b)).toEqual(all);
  });

  it("doesn't take a real entry for a duplicate of a fee row", () => {
    const { db, actor, add } = setup();
    add("2026-07-03", 978.04);
    stripe.commitStripe(db, actor, { text: FILE, payouts: ["po_B"] });
    const r = ledger.bulkCreate(db, actor, {
      transactions: [{ date: "2026-07-03", amount: 40, category: "Rental Income" }],
    });
    expect(r.results[0]!.status).toBe("created");
  });

  it("counts an imported payout in its deposit's year", () => {
    const { db, actor, add } = setup();
    const text = [HEAD, row("ch_0020", "2025-12-30", "1000.00", "30.00", "po_Y")].join("\n");
    add("2026-01-02", 970);
    const before = stripe.previewStripe(db, { text });
    expect(before.years.map((y) => y.year)).toEqual([2026]);
    stripe.commitStripe(db, actor, { text, payouts: ["po_Y"] });
    const after = stripe.previewStripe(db, { text });
    expect(after.payouts[0]).toMatchObject({ status: "imported", deposit: { date: "2026-01-02" } });
    expect(after.years).toEqual([expect.objectContaining({ year: 2026, imported_fees: 30 })]);
  });

  it("keeps the fee and add-back rows out of the bank CSV duplicate check", () => {
    const { db, actor, add } = setup();
    add("2026-07-03", 978.04);
    stripe.commitStripe(db, actor, { text: FILE, payouts: ["po_B"] });
    const bank = "Date,Description,Amount\n2026-07-03,FEE REFUND,40.00\n2026-07-03,CARD,-40.00\n";
    const p = imp.previewImport(db, {
      text: bank,
      mapping: { columns: { date: "Date", reference: "Description", amount: "Amount" }, date_format: "YMD" },
    });
    expect(p.rows.map((r) => r.status)).toEqual(["new", "new"]);
  });
});
