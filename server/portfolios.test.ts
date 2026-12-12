/**
 * Portfolio isolation (docs/plans/portfolios.md). Two portfolios get the same kinds of data; portfolio B's carry
 * "canary" text and an odd amount. Signed in to A, every REST route and MCP tool is called (with B's ids where a route
 * takes one) and nothing may show a canary or change B's rows. List and summary endpoints leak with a 200, so the
 * canaries matter more than the status codes.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vite-plus/test";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "rental-portfolios-"));
const mortgage = await import("./services/mortgage.ts");
const utilities = await import("./services/utilities.ts");

const { openDb, setDb } = await import("./db.ts");
const { seedDefaults } = await import("./seed.ts");
const { createApp } = await import("./app.ts");
const { inPortfolio } = await import("./portfolio.ts");
const schema = await import("./db/schema.ts");
const ledger = await import("./services/ledger.ts");
const props = await import("./services/properties.ts");
const auth = await import("./services/auth.ts");
const rental = await import("./services/rental.ts");
const calendar = await import("./services/calendar.ts");
const ownerStays = await import("./services/owner-stays.ts");
const occCal = await import("./services/occupancy-calendar.ts");
const invoiceRepeats = await import("./services/invoice-repeats.ts");
const receipts = await import("./services/receipts.ts");
const recurring = await import("./services/recurring.ts");
const scan = await import("./services/duplicate-scan.ts");
const csvImport = await import("./services/csv-import.ts");
const attachments = await import("./services/attachments.ts");
const uploads = await import("./services/uploads.ts");
const cats = await import("./services/categories.ts");
const invites = await import("./services/invites.ts");
const portfolios = await import("./services/portfolios.ts");
const stateTax = await import("./services/state-tax.ts");
const { OWNED_TABLES, ownedBy } = await import("./ownership.ts");
const { getTableName } = await import("drizzle-orm");

const db = openDb(":memory:");
setDb(db);
const app = createApp();

const CANARY = "Canary";
const B_AMOUNT = "4321.09";
/** The same receipt bytes in both portfolios: one stored file, two owners. */
const SHARED_PDF = new TextEncoder().encode("%PDF-1.4\n% the same receipt in both portfolios\n%%EOF\n");

type Actor = import("./context.ts").Actor;
type Ids = Awaited<ReturnType<typeof seedPortfolio>>;

/** One portfolio, every kind of row. `tag` is "Alpha" (A) or "Canary" (B). */
async function seedPortfolio(actor: Actor, tag: string, amount: number) {
  seedDefaults(db);
  const property = props.createProperty(db, actor, { name: `${tag} Cottage`, address: `${tag} Lane` });
  props.updateProperty(db, actor, props.listProperties(db).find((p) => p.name === "My Rental")!.id, {
    archived: true,
  });
  const category = cats.createCategory(db, actor, { name: `${tag}Category`, kind: "expense" });
  cats.addSubcategory(db, actor, { category: category.id, name: `${tag}SavedSub` });
  const t = ledger.createTransaction(db, actor, {
    property_id: property.id,
    date: "2026-03-14",
    amount: -amount,
    category: category.id,
    subcategory: `${tag}Sub`,
    vendor: `${tag}Vendor`,
    account: `${tag}Acct`,
    description: `${tag} description`,
    reference: `${tag}Ref`,
    // the same ids in both portfolios: unique per portfolio, never across
    external_id: "bank-row-1",
    client_id: "client-id-shared-1",
    needs_review: true,
    review_note: `${tag} review note`,
  });
  const income = ledger.createTransaction(db, actor, {
    property_id: property.id,
    date: "2026-03-20",
    amount: amount,
    category: "Rental Income",
    vendor: `${tag}Guest`,
  });
  const trashed = ledger.createTransaction(db, actor, {
    property_id: property.id,
    date: "2026-03-21",
    amount: -amount,
    category: category.id,
    vendor: `${tag}Trashed`,
  });
  ledger.deleteTransaction(db, actor, trashed.id);
  const attachment = await attachments.addAttachment(db, actor, t.id, {
    filename: `${tag}-receipt.pdf`,
    contentType: "application/pdf",
    data: SHARED_PDF,
  });
  const pending = await uploads.stageUpload(db, actor, {
    filename: `${tag}-pending.pdf`,
    contentType: "application/pdf",
    data: SHARED_PDF,
  });
  const exclusion = receipts.addReceiptExclusion(db, actor, { name: `${tag}Exclude`, note: `${tag} note` });
  const profile = csvImport.saveProfile(db, actor, { name: `${tag}Profile`, headers: [`${tag}Header`], mapping: {} });
  const series = recurring.trackSeries(db, actor, { transaction_id: t.id, cadence: 1, name: `${tag}Series` });
  const dismissal = recurring.dismiss(db, actor, {
    series_id: series.id,
    month: "2026-02",
    note: `${tag} dismissal`,
  });
  const { loan } = mortgage.saveLoan(db, actor, property.id, {
    nickname: tag + " mortgage",
    rate: 5,
    original_cents: 20000000,
    payment_cents: 120000,
    term_months: 360,
    first_payment: "2026-01-01",
  });
  mortgage.saveStatement(db, actor, property.id, {
    loan_id: loan.id,
    date: "2026-01-01",
    total_cents: 120000,
    interest_cents: 80000,
    principal_cents: 40000,
    balance_cents: 19960000,
  });
  const utility = utilities.saveUtility(db, actor, property.id, { name: tag + " power", unit: "kWh" }).utility!;
  const utilityBill = utilities.saveBill(db, actor, property.id, { name: tag + " city", covers: [utility.id] }).bill!;
  utilities.saveMonths(db, actor, property.id, {
    readings: [{ utility_id: utility.id, month: "2026-02", usage: amount }],
    amounts: [{ bill_id: utilityBill.id, month: "2026-02", amount_cents: Math.round(amount * 100) }],
  });
  const occupancy = rental.upsertOccupancy(db, actor, {
    property_id: property.id,
    month: "2026-02",
    nights_booked: 11,
    notes: `${tag} occupancy`,
  });
  rental.setTaxYear(db, actor, { property_id: property.id, year: 2026, mortgage_interest: amount, notes: `${tag}Tax` });
  const stay = ownerStays.addOwnerStay(db, actor, {
    property_id: property.id,
    start_date: "2026-04-01",
    end_date: "2026-04-04",
    note: `${tag} stay`,
  });
  const feed = calendar.createFeed(db, actor, { property_id: property.id, name: `${tag}Feed` });
  calendar.syncFeedText(
    db,
    actor,
    feed.id,
    [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      `UID:${tag}-event-1`,
      "DTSTART;VALUE=DATE:20260305",
      "DTEND;VALUE=DATE:20260309",
      "SUMMARY:Reserved",
      `DESCRIPTION:${tag} guest`,
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n"),
    "2026-11-01",
  );
  const stayDismissal = occCal.dismissCandidate(db, actor, {
    property_id: property.id,
    start_date: "2026-06-01",
    end_date: "2026-06-03",
  });
  const keep = db
    .insert(schema.occupancyCalendarKeeps)
    .values({ propertyId: property.id, month: "2026-01", calendarNights: 3, calendarCheckIns: 1, note: `${tag} keep` })
    .returning()
    .get();
  const stored = db.select().from(schema.attachments).where(eq(schema.attachments.id, attachment.id)).get()!;
  const doc = db
    .insert(schema.managerDocuments)
    .values({
      propertyId: property.id,
      month: "2026-03",
      kind: "invoice",
      filename: `${tag}-invoice.pdf`,
      contentType: "application/pdf",
      size: stored.size,
      sha256: stored.sha256,
      storageKey: stored.storageKey,
      text: `${tag} invoice text`,
      reference: `${tag}Inv`,
    })
    .returning()
    .get();
  db.insert(schema.managerAcknowledgements)
    .values({ propertyId: property.id, month: "2026-03", checkKey: "w:abc", note: `${tag} ack` })
    .run();
  const repeatDismissal = invoiceRepeats.dismissRepeat(db, actor, {
    property_id: property.id,
    phrase: `${tag} light bulbs`,
    note: `${tag} recurs`,
  });
  // two equal entries a day apart, dismissed as not duplicates
  const same = ["2026-05-02", "2026-05-03"].map((date) =>
    ledger.createTransaction(db, actor, {
      property_id: property.id,
      date,
      amount: -amount,
      category: category.id,
      vendor: `${tag}Twin`,
    }),
  );
  scan.dismissPossibleDuplicates(db, actor, { ids: same.map((x) => x.id) });
  stateTax.markStateTaxPaid(db, actor, {
    property_id: property.id,
    year: 2026,
    quarter: 1,
    paid_date: "2026-04-15",
    amount_paid: amount,
  });
  const key = auth.createApiKey(db, actor, { name: `${tag}Key`, scope: "write" });
  const invite = invites.createInvite(db, actor, { role: "member", note: `${tag} invitee` });
  const audit = db.select({ id: schema.auditLog.id }).from(schema.auditLog).all().at(-1)!;
  return {
    property: property.id,
    category: category.id,
    transaction: t.id,
    income: income.id,
    trashed: trashed.id,
    attachment: attachment.id,
    pending: pending.id,
    exclusion: exclusion.id,
    profile: profile.id,
    dismissal: dismissal.id,
    series: series.id,
    occupancy: occupancy.id!,
    stay: stay.stay.id,
    feed: feed.id,
    stayDismissal: stayDismissal.id!,
    keep: keep.id,
    doc: doc.id,
    repeatDismissal: repeatDismissal.id,
    key: key.key,
    keyId: key.id,
    audit: audit.id,
    invite: invite.id,
  };
}

let A: Ids;
let B: Ids;
let bUserId: number;
let bActor: Actor;
const aCookie: Record<string, string> = {};
let viewBeforeB: Map<string, string>;

/** A's queries that don't name anything of B's. */
const A_QUERIES = [
  "",
  "?property=all",
  "?property=all&year=2026",
  "?year=2026",
  "?month=2026-03",
  "?property=all&month=2026-03",
  "?property=all&needs_receipt=true&counts=true",
  "?property=all&from=2026-01-01&to=2026-12-31",
];
/** Reads whose answer changes from one call to the next on its own (they log the reads, or are files with times in them). */
const UNSTABLE = (path: string) =>
  path.endsWith(".zip") ||
  path.endsWith(".pdf") ||
  ["/api/audit", "/api/api-keys", "/api/auth/me", "/api/backup"].includes(path);

async function mcp(method: string, params: unknown, key = A.key) {
  const res = await app.request("/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return res.text();
}

type Tool = {
  name: string;
  inputSchema: { properties?: Record<string, unknown> };
  annotations?: { readOnlyHint?: boolean };
};
async function mcpTools(): Promise<Tool[]> {
  await mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  return JSON.parse(await mcp("tools/list", {})).result.tools as Tool[];
}

/** Every stable REST read and read-only MCP tool, as A sees it now. */
async function viewOfA() {
  const out = new Map<string, string>();
  for (const r of apiRoutes().filter((r) => r.method === "GET" && !r.path.includes(":") && !UNSTABLE(r.path)))
    for (const q of A_QUERIES) {
      const res = await call("GET", r.path + q);
      out.set(`GET ${r.path}${q}`, `${res.status} ${res.text}`);
    }
  for (const tool of await mcpTools()) {
    if (!tool.annotations?.readOnlyHint || /audit/.test(tool.name)) continue;
    for (const args of [{}, { property: "all" }, { property: "all", year: 2026 }, { year: 2026 }])
      out.set(
        `mcp ${tool.name} ${JSON.stringify(args)}`,
        await mcp("tools/call", { name: tool.name, arguments: args }),
      );
  }
  return out;
}

beforeAll(async () => {
  // The server's administrator (first login) is in portfolio 1; A's own admin is not a server administrator.
  const root = await auth.createUser(db, null, {
    email: "root@example.com",
    name: "",
    password: "root password 1",
    role: "admin",
  });
  const aAdmin = await inPortfolio(1, () =>
    auth.createUser(
      db,
      { user: root, apiKeyId: null, canWrite: true, via: "cli" },
      {
        email: "alpha-admin@example.com",
        password: "alpha password 1",
        role: "admin",
        name: "",
      },
    ),
  );
  const actorA: Actor = { user: aAdmin, apiKeyId: null, canWrite: true, via: "web" };
  A = await inPortfolio(1, () => seedPortfolio(actorA, "Alpha", 1234.56));

  const login = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "alpha-admin@example.com", password: "alpha password 1" }),
  });
  expect(login.status).toBe(200);
  aCookie.cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  // What A sees before B exists; B's arrival must not change any of it (totals and counts included).
  viewBeforeB = await viewOfA();

  const p2 = db.insert(schema.portfolios).values({ name: "Canary portfolio", slug: "canaryslug" }).returning().get();
  const bAdmin = await inPortfolio(p2.id, () =>
    auth.createUser(db, null, {
      email: "canary-owner@example.com",
      password: "canary password",
      role: "admin",
      name: "Canary Owner",
    }),
  );
  bUserId = bAdmin.id;
  const actorB: Actor = { user: bAdmin, apiKeyId: null, canWrite: true, via: "web" };
  bActor = actorB;
  B = await inPortfolio(p2.id, () => seedPortfolio(actorB, CANARY, Number(B_AMOUNT)));
});

/** Every row of portfolio B (by the ownership rules, plus its login and itself), to check nothing A does changes it. */
function snapshotB() {
  const out: Record<string, unknown[]> = {};
  const strip = (rows: Record<string, unknown>[]) => rows.map(({ lastUsedAt: _l, ...rest }) => rest);
  for (const table of OWNED_TABLES)
    out[getTableName(table)] = strip(
      db
        .select()
        .from(table)
        .where(ownedBy(db, table, 2))
        .all(),
    );
  out.portfolios = db.select().from(schema.portfolios).where(eq(schema.portfolios.id, 2)).all();
  out.users = db.select().from(schema.users).where(eq(schema.users.id, bUserId)).all();
  return JSON.stringify(out);
}

/** Rows of B that differ from a snapshot, readably. */
function changedB(before: string) {
  const a = JSON.parse(before) as Record<string, unknown[]>;
  const b = JSON.parse(snapshotB()) as Record<string, unknown[]>;
  const out: string[] = [];
  for (const t of Object.keys(b)) {
    const was = new Set((a[t] ?? []).map((r) => JSON.stringify(r)));
    const now = new Set(b[t]!.map((r) => JSON.stringify(r)));
    for (const r of now) if (!was.has(r)) out.push(`${t} + ${r.slice(0, 300)}`);
    for (const r of was) if (!now.has(r)) out.push(`${t} - ${r.slice(0, 300)}`);
  }
  return out;
}

const leaks = (body: string) =>
  body.toLowerCase().includes(CANARY.toLowerCase()) ||
  body.includes(B_AMOUNT) ||
  body.includes(B_AMOUNT.replace(".", ""));

/** Which of B's ids a route's `:id` means, by the path segment before it. */
function idsFor(path: string): number[] {
  const seg = path.endsWith("/:id/invites") ? path : path.split("/:id")[0]!;
  const m: Record<string, number[]> = {
    "/api/transactions": [B.transaction, B.income, B.trashed],
    "/api/attachments": [B.attachment],
    "/api/categories": [B.category],
    "/api/properties": [B.property],
    "/api/occupancy": [B.occupancy],
    "/api/occupancy/calendar/keep": [B.keep],
    "/api/owner-stays": [B.stay],
    "/api/owner-stays/dismissals": [B.stayDismissal],
    "/api/calendar/feeds": [B.feed],
    "/api/import/profiles": [B.profile],
    "/api/manager/documents": [B.doc],
    "/api/manager/repeat-dismissals": [B.repeatDismissal],
    "/api/receipt-exclusions": [B.exclusion],
    "/api/recurring/dismissals": [B.dismissal],
    "/api/recurring/series": [B.series],
    "/api/uploads": [B.pending],
    "/api/users": [bUserId],
    "/api/api-keys": [B.keyId],
    "/api/audit": [B.audit],
    "/api/invites": [B.invite],
    "/api/admin/portfolios": [2],
    "/api/admin/portfolios/:id/invites": [2],
    "/api/admin/users": [bUserId],
  };
  const ids = m[seg];
  if (!ids) throw new Error(`No portfolio B ids listed for ${path}; add them to idsFor`);
  return ids;
}

/** A small body that passes validation where it can, so the request reaches the lookup. */
const bodyFor = (method: string, path: string) => {
  if (method === "GET" || method === "DELETE") return undefined;
  if (path.includes("/attachments/:id/link")) return { transaction_id: A.transaction };
  if (path.startsWith("/api/transactions/:id/attachments")) return undefined;
  if (path.startsWith("/api/attachments")) return { filename: "renamed.pdf" };
  if (path.startsWith("/api/transactions")) return { description: "changed by A" };
  if (path.startsWith("/api/properties")) return { notes: "changed by A" };
  if (path.startsWith("/api/categories")) return { description: "changed by A" };
  if (path.startsWith("/api/owner-stays")) return { note: "changed by A" };
  if (path.startsWith("/api/calendar/feeds")) return { name: "changed by A" };
  if (path.startsWith("/api/manager/documents")) return { month: "2026-04" };
  if (path.startsWith("/api/users")) return { name: "changed by A" };
  if (path.startsWith("/api/tax-years")) return { property_id: B.property, notes: "changed by A" };
  if (path.startsWith("/api/manager/months")) return { property: B.property, key: "w:abc", note: "changed by A" };
  return {};
};

async function call(method: string, url: string, body?: unknown, headers: Record<string, string> = aCookie) {
  const res = await app.request(url, {
    method,
    headers: {
      ...headers,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      origin: "http://localhost",
      host: "localhost",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, text: buf.toString("latin1") };
}

const apiRoutes = () => {
  const seen = new Set<string>();
  return app.routes
    .filter((r) => r.path.startsWith("/api/") && !r.path.includes("*") && r.method !== "ALL")
    .filter((r) => {
      const k = `${r.method} ${r.path}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
};

describe("portfolio ownership rules (ownership.ts), table by table", () => {
  // Both portfolios hold a row of every kind; the rules must split each table between them exactly.
  it.each(OWNED_TABLES.map((t) => [getTableName(t), t] as const))("%s", (_name, table) => {
    const rows = (portfolioId: number) =>
      db
        .select()
        .from(table)
        .where(ownedBy(db, table, portfolioId))
        .all()
        .map((r) => JSON.stringify(r));
    const a = rows(1);
    const b = rows(2);
    const all = db.select().from(table).all();
    expect(a.length, "portfolio A has rows").toBeGreaterThan(0);
    expect(b.length, "portfolio B has rows").toBeGreaterThan(0);
    expect(
      a.filter((r) => b.includes(r)),
      "rows in both",
    ).toEqual([]);
    // every row is one portfolio's: only the log's own entries for logins (no portfolio) are in neither
    const neither =
      table === schema.auditLog ? all.filter((r) => (r as { portfolioId: unknown }).portfolioId == null) : [];
    expect(a.length + b.length + neither.length, "rows in neither").toBe(all.length);
    expect(
      a.filter((r) => leaks(r)),
      "B's canaries among A's rows",
    ).toEqual([]);
  });
});

describe("portfolio isolation", () => {
  // First: the later tests call write routes and tools as A, which changes what A sees.
  it("sees exactly what it saw before the other portfolio existed: same totals, counts and lists", async () => {
    const now = await viewOfA();
    const changed = [...viewBeforeB.keys()].filter((k) => now.get(k) !== viewBeforeB.get(k));
    expect(changed).toEqual([]);
    expect(viewBeforeB.size).toBeGreaterThan(200);
  });

  it("shows a portfolio its own canaries (the test can see them at all)", async () => {
    const asB = { authorization: `Bearer ${B.key}` };
    expect(leaks((await call("GET", "/api/transactions?property=all", undefined, asB)).text)).toBe(true);
    expect(leaks((await call("GET", "/api/transactions?property=all")).text)).toBe(false);
  });

  it("links audit entries only to live transactions in the current portfolio", async () => {
    const response = await call("GET", "/api/audit?limit=500");
    expect(response.status).toBe(200);
    const rows = JSON.parse(response.text) as { entity: string; entity_id: number; transaction_id: number | null }[];
    expect(rows).toContainEqual(
      expect.objectContaining({ entity: "transaction", entity_id: A.transaction, transaction_id: A.transaction }),
    );
    expect(rows).toContainEqual(
      expect.objectContaining({ entity: "attachment", entity_id: A.attachment, transaction_id: A.transaction }),
    );
    const trashed = rows.filter((row) => row.entity === "transaction" && row.entity_id === A.trashed);
    expect(trashed.length).toBeGreaterThan(0);
    expect(trashed.every((row) => row.transaction_id === null)).toBe(true);
    expect(rows.some((row) => row.transaction_id === B.transaction)).toBe(false);
  });

  it("filters portfolio history and follows only that portfolio's import links", async () => {
    const originals = db.select().from(schema.auditLog).where(eq(schema.auditLog.id, A.audit)).get()!;
    const userId = originals.userId!;
    const audit = {
      at: "2025-06-15T12:00:00.000Z",
      via: "web",
      entity: "transaction",
      action: "bulk_create",
      userId,
      portfolioId: 1,
      changes: { ids: [A.transaction, A.income, A.trashed, B.transaction] },
    };
    const [mine, foreign, system] = db
      .insert(schema.auditLog)
      .values([audit, { ...audit, portfolioId: 2, userId: bUserId }, { ...audit, userId: null }])
      .returning({ id: schema.auditLog.id })
      .all();
    const dates = "from=2025-06-15T00:00:00.000Z&before=2025-06-16T00:00:00.000Z";
    const read = async (path: string) => {
      const response = await call("GET", path);
      expect(response.status).toBe(200);
      return JSON.parse(response.text);
    };
    expect(
      (await read(`/api/audit?${dates}&action=bulk_create&by=${userId}`)).map((row: { id: number }) => row.id),
    ).toEqual([mine!.id]);
    expect(
      (await read(`/api/audit?${dates}&action=bulk_create&by=system`)).map((row: { id: number }) => row.id),
    ).toEqual([system!.id]);
    expect(await read(`/api/audit?${dates}&action=update&by=${userId}`)).toEqual([]);
    const options = await read("/api/audit/filters");
    expect(options.actions).toContain("bulk_create");
    expect(options.people).toContainEqual(expect.objectContaining({ id: userId }));
    expect(options.people).not.toContainEqual(expect.objectContaining({ id: bUserId }));

    const list = await read(`/api/transactions?property=all&import_audit_id=${mine!.id}`);
    expect(list.items.map((row: { id: number }) => row.id)).toEqual(expect.arrayContaining([A.transaction, A.income]));
    expect(list.items).toHaveLength(2);
    expect((await read(`/api/transactions?property=all&import_audit_id=${foreign!.id}`)).items).toEqual([]);
    for (const { id } of [mine!, foreign!, system!]) db.delete(schema.auditLog).where(eq(schema.auditLog.id, id)).run();
  });

  it("keeps ids that are unique per portfolio usable in both", () => {
    const a = db.select().from(schema.transactions).where(eq(schema.transactions.externalId, "bank-row-1")).all();
    expect(a.map((r) => r.portfolioId).sort((x, y) => x - y)).toEqual([1, 2]);
  });

  it("shows nothing of B on any REST read, with or without a property", async () => {
    const before = snapshotB();
    const queries = [
      ...A_QUERIES,
      `?property=${B.property}`,
      `?property_id=${B.property}&year=2026`,
      "?property=all&q=Canary",
      `?property=all&ids=${B.transaction},${B.income}`,
    ];
    const failures: string[] = [];
    for (const r of apiRoutes().filter((r) => r.method === "GET" && !r.path.includes(":"))) {
      for (const q of queries) {
        const res = await call("GET", r.path + q);
        if (leaks(res.text)) failures.push(`GET ${r.path}${q} → ${res.status}: ${res.text.slice(0, 200)}`);
      }
      // B's property by name: unknown here (the error repeats the name that was sent, so check the status)
      const byName = await call("GET", `${r.path}?property=${encodeURIComponent(`${CANARY} Cottage`)}`);
      if (byName.status < 400 && leaks(byName.text))
        failures.push(`GET ${r.path}?property=<B's name> → ${byName.status}`);
    }
    expect(failures).toEqual([]);
    expect(changedB(before)).toEqual([]);
  });

  it("answers every route that takes one of B's ids as if it didn't exist, and changes nothing of B", async () => {
    const before = snapshotB();
    const failures: string[] = [];
    for (const r of apiRoutes().filter((r) => r.path.includes(":"))) {
      const urls: string[] = [];
      if (r.path.includes(":id")) for (const id of idsFor(r.path)) urls.push(r.path.replace(":id", String(id)));
      if (r.path.includes(":year")) urls.push(r.path.replace(":year", "2026") + `?property=${B.property}`);
      if (r.path.includes(":month")) urls.push(r.path.replace(":month", "2026-03") + `?property=${B.property}`);
      for (const url of urls) {
        const res = await call(r.method, url, bodyFor(r.method, r.path));
        // Discarding uploads skips ids that are gone (already saved or discarded), so another portfolio's is a no-op.
        const quietNoOp = r.method === "DELETE" && r.path === "/api/uploads/:id" && res.text === '{"discarded":0}';
        if (leaks(res.text) || (res.status >= 200 && res.status < 300 && !quietNoOp))
          failures.push(`${r.method} ${url} → ${res.status}: ${res.text.slice(0, 200)}`);
      }
    }
    expect(failures).toEqual([]);
    expect(changedB(before)).toEqual([]);
  });

  // Several hundred calls, which a slow CI runner can't fit in the default 5 s.
  it("shows nothing of B through any MCP tool, and changes nothing of B", async () => {
    const before = snapshotB();
    const tools = await mcpTools();
    expect(tools.length).toBeGreaterThan(40);
    const bIds = [
      B.transaction,
      B.income,
      B.trashed,
      B.attachment,
      B.category,
      B.occupancy,
      B.stay,
      B.feed,
      B.doc,
      B.series,
    ];
    const failures: string[] = [];
    for (const tool of tools) {
      const props = Object.keys(tool.inputSchema.properties ?? {});
      const variants: Record<string, unknown>[] = [{}, { property: "all" }, { property: B.property }];
      for (const id of bIds)
        variants.push(
          Object.fromEntries(
            props.flatMap((p): [string, unknown][] =>
              p === "id" || p.endsWith("_id")
                ? [[p, id]]
                : p === "ids"
                  ? [[p, [id]]]
                  : p === "property"
                    ? [[p, B.property]]
                    : p === "year"
                      ? [[p, 2026]]
                      : p === "month"
                        ? [[p, "2026-03"]]
                        : [],
            ),
          ),
        );
      for (const args of variants) {
        const text = await mcp("tools/call", { name: tool.name, arguments: args });
        if (leaks(text)) failures.push(`${tool.name}(${JSON.stringify(args)}): ${text.slice(0, 200)}`);
      }
    }
    expect(failures).toEqual([]);
    expect(changedB(before)).toEqual([]);
  }, 30_000);

  it("never matches B's entries when looking for possible duplicates, over REST or MCP", async () => {
    const before = snapshotB();
    // A's own entry (Alpha, 2026-03-14, -1234.56) is found, so the lookup works at all.
    const own = await call(
      "GET",
      `/api/transactions/similar?property_id=${A.property}&date=2026-03-14&amount=-1234.56`,
    );
    expect(own.status).toBe(200);
    expect(JSON.parse(own.text).total).toBe(1);
    // B's property is another portfolio's: refused. B's date and amount in A's property match nothing.
    const other = await call(
      "GET",
      `/api/transactions/similar?property_id=${B.property}&date=2026-03-14&amount=-${B_AMOUNT}`,
    );
    expect(other.status).toBe(400);
    expect(leaks(other.text)).toBe(false);
    const mine = await call(
      "GET",
      `/api/transactions/similar?property_id=${A.property}&date=2026-03-14&amount=-${B_AMOUNT}`,
    );
    expect(JSON.parse(mine.text)).toMatchObject({ total: 0, items: [] });
    for (const property of [B.property, A.property]) {
      const text = await mcp("tools/call", {
        name: "find_possible_duplicates",
        arguments: { property, date: "2026-03-14", amount: -Number(B_AMOUNT) },
      });
      expect(leaks(text.replace(/-?4321\.09/g, ""))).toBe(false);
      expect(text).not.toContain("Canary");
    }
    // The offline-replay marker never reaches B's rows from A.
    const replay = await call("POST", "/api/transactions", {
      property_id: B.property,
      date: "2026-03-14",
      amount: -Number(B_AMOUNT),
      category: "Supplies",
      flag_if_duplicate: true,
    });
    expect(replay.status).toBeGreaterThanOrEqual(400);
    expect(changedB(before)).toEqual([]);
  });

  it("scans only the caller's portfolio for possible duplicates, and dismissing B's entries from A changes nothing", async () => {
    const mk = (portfolio: number, property: number, category: number, date: string, amount: number) =>
      inPortfolio(portfolio, () =>
        ledger.createTransaction(db, null, { property_id: property, date, amount, category }),
      );
    const a1 = mk(1, A.property, A.category, "2026-04-01", -55.55);
    const a2 = mk(1, A.property, A.category, "2026-04-02", -55.55);
    const b1 = mk(2, B.property, B.category, "2026-04-01", -Number(B_AMOUNT));
    const b2 = mk(2, B.property, B.category, "2026-04-02", -Number(B_AMOUNT));
    const before = snapshotB();

    const mine = await call("GET", "/api/possible-duplicates?limit=200&property_id=all");
    expect(mine.status).toBe(200);
    expect(JSON.parse(mine.text).groups.map((g: { ids: number[] }) => g.ids)).toEqual([[a1.id, a2.id]]);
    expect(leaks(mine.text)).toBe(false);
    const todo = await call("GET", "/api/todo");
    expect(JSON.parse(todo.text).possible_duplicates).toBe(1);
    expect(leaks(todo.text)).toBe(false);

    // B's entries are another portfolio's, whether alone or mixed with A's own
    for (const ids of [
      [b1.id, b2.id],
      [a1.id, b2.id],
    ]) {
      for (const path of ["dismiss", "restore"]) {
        const res = await call("POST", `/api/possible-duplicates/${path}`, { ids });
        // dismissing needs the entries to be yours (404); restoring only ever touches your own pairs
        expect(res.status, path).toBe(path === "dismiss" ? 404 : 200);
        if (path === "restore") expect(JSON.parse(res.text)).toEqual({ restored: 0 });
        expect(leaks(res.text)).toBe(false);
      }
      const viaMcp = await mcp("tools/call", { name: "dismiss_possible_duplicates", arguments: { ids } });
      expect(viaMcp).toContain("isError");
    }
    for (const text of [
      await mcp("tools/call", { name: "list_possible_duplicates", arguments: { property: "all" } }),
      await mcp("tools/call", { name: "get_todo", arguments: { property: "all" } }),
    ]) {
      expect(leaks(text.replace(/-?4321\.09/g, ""))).toBe(false);
      expect(text).not.toContain("Canary");
    }
    expect(changedB(before)).toEqual([]);
    // restore also leaves B's own dismissals alone
    inPortfolio(2, () => scan.dismissPossibleDuplicates(db, bActor, { ids: [b1.id, b2.id] }));
    const afterB = snapshotB();
    const restored = await call("POST", "/api/possible-duplicates/restore", { ids: [a1.id, a2.id] });
    expect(restored.status).toBe(200);
    expect(changedB(afterB)).toEqual([]);
  });

  it("refuses B's ids sent in a request body, and changes nothing of B", async () => {
    const before = snapshotB();
    const entry = { date: "2026-05-01", amount: -5, property_id: A.property, category: "Cleaning" };
    const attempts: [string, string, unknown][] = [
      ["POST", "/api/transactions/bulk-update", { ids: [B.transaction], patch: { description: "x" } }],
      ["POST", "/api/transactions/bulk-delete", { ids: [B.transaction] }],
      ["POST", "/api/transactions", { ...entry, category: undefined, category_id: B.category }],
      ["POST", "/api/transactions", { ...entry, property_id: B.property }],
      ["POST", "/api/transactions", { ...entry, upload_ids: [B.pending] }],
      ["POST", "/api/transactions/bulk", { transactions: [{ ...entry, property_id: B.property }], dry_run: false }],
      ["PATCH", `/api/transactions/${A.transaction}`, { category_id: B.category }],
      ["PATCH", `/api/transactions/${A.transaction}`, { property_id: B.property }],
      ["PATCH", `/api/transactions/${A.transaction}`, { recurring_id: B.series }],
      ["POST", "/api/transactions", { ...entry, recurring_id: B.series }],
      ["POST", "/api/recurring/series", { transaction_id: B.transaction }],
      ["POST", "/api/recurring/dismissals", { series_id: B.series, month: "2026-05" }],
      ["PATCH", `/api/attachments/${A.attachment}`, { transaction_id: B.transaction }],
      ["POST", `/api/attachments/${A.attachment}/link`, { transaction_id: B.transaction }],
      ["POST", "/api/subcategories", { category: B.category, name: "x" }],
      ["POST", "/api/subcategories/rename", { category: B.category, from: `${CANARY}Sub`, to: "x" }],
      ["POST", "/api/subcategories/remove", { category: B.category, name: `${CANARY}Sub` }],
      ["PUT", "/api/occupancy", { property_id: B.property, month: "2026-05", nights_booked: 1 }],
      ["POST", "/api/owner-stays", { property_id: B.property, start_date: "2026-08-01", end_date: "2026-08-03" }],
      ["PUT", "/api/tax-years/2025", { property_id: B.property, notes: "x" }],
      ["POST", "/api/calendar/feeds", { property_id: B.property, name: "x" }],
    ];
    const failures: string[] = [];
    for (const [method, url, body] of attempts) {
      const res = await call(method, url, body);
      const created = (res.text.match(/"(created|updated|deleted)":(\d+|\[[^\]]+\])/g) ?? []).filter(
        (m) => !/:0$|:\[\]$/.test(m),
      );
      if (leaks(res.text) || (res.status < 300 && (method !== "POST" || !url.endsWith("/bulk") || created.length)))
        failures.push(`${method} ${url} ${JSON.stringify(body)} → ${res.status}: ${res.text.slice(0, 200)}`);
    }
    expect(failures).toEqual([]);
    expect(changedB(before)).toEqual([]);
    // A replayed save finds the entry of its own portfolio, never the other's with the same client_id.
    const replay = await call("POST", "/api/transactions", { ...entry, client_id: "client-id-shared-1" });
    expect(JSON.parse(replay.text).id).toBe(A.transaction);
  });

  it("lets a person pick only a portfolio they belong to", async () => {
    const res = await call("GET", "/api/transactions?property=all&portfolio=canaryslug");
    expect(res.status).toBe(403);
    expect(leaks(res.text)).toBe(false);
  });

  it("refuses a property or category of another portfolio at the database too", () => {
    expect(() =>
      db
        .insert(schema.transactions)
        .values({ portfolioId: 1, propertyId: B.property, categoryId: A.category, date: "2026-01-01", amountCents: -1 })
        .run(),
    ).toThrow(/FOREIGN KEY/);
    expect(() =>
      db
        .insert(schema.transactions)
        .values({ portfolioId: 1, propertyId: A.property, categoryId: B.category, date: "2026-01-01", amountCents: -1 })
        .run(),
    ).toThrow(/FOREIGN KEY/);
  });
});

async function loginAs(email: string, password: string) {
  const res = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  expect(res.status).toBe(200);
  return { cookie: res.headers.get("set-cookie")!.split(";")[0]! };
}
const viewRows = () =>
  db
    .select()
    .from(schema.auditLog)
    .where(and(eq(schema.auditLog.portfolioId, 2), eq(schema.auditLog.action, "view")))
    .all();

describe("roles, the server's administrator and invites", () => {
  it("lets the server's administrator look at another portfolio read-only, and records it there once a day", async () => {
    const root = await loginAs("root@example.com", "root password 1");
    const before = snapshotB();
    const read = await call("GET", "/api/transactions?property=all&portfolio=canaryslug", undefined, root);
    expect(read.status).toBe(200);
    expect(leaks(read.text)).toBe(true);
    await call("GET", "/api/overview?portfolio=canaryslug", undefined, root);
    const write = await call(
      "PATCH",
      `/api/transactions/${B.transaction}?portfolio=canaryslug`,
      { description: "root was here" },
      root,
    );
    expect(write.status).toBe(403);
    const me = JSON.parse((await call("GET", "/api/auth/me?portfolio=canaryslug", undefined, root)).text);
    expect(me).toMatchObject({ can_write: false, portfolio: { slug: "canaryslug", role: "viewer", viewing: true } });
    expect(viewRows()).toHaveLength(1);
    expect(JSON.stringify(JSON.parse(snapshotB()).audit_log)).not.toBe(JSON.stringify(JSON.parse(before).audit_log));
    // The B admin sees that entry in their audit log.
    const owner = await loginAs("canary-owner@example.com", "canary password");
    const log = JSON.parse((await call("GET", "/api/audit?limit=5", undefined, owner)).text) as { action: string }[];
    expect(log.some((r) => r.action === "view")).toBe(true);
  });

  it("keeps one portfolio's admin away from a shared login's password, status and role elsewhere", async () => {
    const root: Actor = {
      user: { ...auth.getUser(db, 1), instance_admin: true },
      apiKeyId: null,
      canWrite: true,
      via: "cli",
    };
    const both = await inPortfolio(1, () =>
      auth.createUser(db, root, { email: "both@example.com", name: "", password: "both password 1", role: "member" }),
    );
    portfolios.addMember(db, null, 2, both.id, "admin");
    expect((await call("PATCH", `/api/users/${both.id}`, { password: "taken over!!" })).status).toBe(403);
    expect((await call("PATCH", `/api/users/${both.id}`, { disabled: true })).status).toBe(403);
    expect((await call("PATCH", `/api/users/${both.id}`, { role: "viewer" })).status).toBe(200);
    const roles = db.select().from(schema.memberships).where(eq(schema.memberships.userId, both.id)).all();
    expect(Object.fromEntries(roles.map((m) => [m.portfolioId, m.role]))).toEqual({ 1: "viewer", 2: "admin" });
    expect((await call("DELETE", `/api/users/${both.id}`)).status).toBe(200);
    expect(db.select().from(schema.memberships).where(eq(schema.memberships.userId, both.id)).all()).toHaveLength(1);
    // still signs in, and lands in B (the only portfolio left)
    const s = await loginAs("both@example.com", "both password 1");
    expect(JSON.parse((await call("GET", "/api/auth/me", undefined, s)).text).portfolio.slug).toBe("canaryslug");
  });

  it("undoes removing someone: their role and the API keys the removal stopped, nothing else", async () => {
    const root: Actor = {
      user: { ...auth.getUser(db, 1), instance_admin: true },
      apiKeyId: null,
      canWrite: true,
      via: "cli",
    };
    const u = await inPortfolio(1, () =>
      auth.createUser(db, root, { email: "undo@example.com", name: "", password: "undo password 1", role: "member" }),
    );
    expect((await call("PATCH", `/api/users/${u.id}`, { role: "viewer" })).status).toBe(200);
    const self: Actor = { user: auth.getUser(db, u.id), apiKeyId: null, canWrite: true, via: "cli" };
    const live = inPortfolio(1, () => auth.createApiKey(db, self, { name: "live", scope: "read" }));
    const off = inPortfolio(1, () => auth.createApiKey(db, self, { name: "off", scope: "read" }));
    // Same millisecond for the earlier revoke and the removal: undo must go by key, not by timestamp.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date());
    inPortfolio(1, () => auth.revokeApiKey(db, self, off.id));
    const revokedAt = (id: number) =>
      db.select().from(schema.apiKeys).where(eq(schema.apiKeys.id, id)).get()!.revokedAt;
    const offAt = revokedAt(off.id);

    expect((await call("DELETE", `/api/users/${u.id}`)).status).toBe(200);
    vi.useRealTimers();
    expect(revokedAt(live.id)).not.toBeNull();
    expect((await call("POST", `/api/users/${u.id}/restore`)).status).toBe(200);
    const m = db
      .select()
      .from(schema.memberships)
      .where(and(eq(schema.memberships.userId, u.id), eq(schema.memberships.portfolioId, 1)))
      .get();
    expect(m?.role).toBe("viewer");
    expect(revokedAt(live.id)).toBeNull();
    expect(revokedAt(off.id)).toBe(offAt); // revoked on purpose before: stays revoked
    // nothing left to undo
    expect((await call("POST", `/api/users/${u.id}/restore`)).status).toBe(400);
  });

  it("undoes revoking an invite link, which then works again", async () => {
    const made = JSON.parse((await call("POST", "/api/invites", { role: "member" })).text) as {
      id: number;
      token: string;
    };
    expect((await call("DELETE", `/api/invites/${made.id}`)).status).toBe(200);
    expect(JSON.parse((await call("GET", `/api/auth/invites/${made.token}`, undefined, {})).text).valid).toBe(false);
    expect((await call("POST", `/api/invites/${made.id}/restore`)).status).toBe(200);
    expect(JSON.parse((await call("GET", `/api/auth/invites/${made.token}`, undefined, {})).text).valid).toBe(true);
    expect((await call("POST", `/api/invites/${made.id}/restore`)).status).toBe(404);
  });

  it("never leaves a portfolio without an admin", async () => {
    const aAdmin = db.select().from(schema.users).where(eq(schema.users.email, "alpha-admin@example.com")).get()!;
    // portfolio A has two admins (root and A's own); with root demoted, A's admin is the last one
    expect((await call("PATCH", "/api/users/1", { role: "member" })).status).toBe(200);
    const r = await call("PATCH", `/api/users/${aAdmin.id}`, { role: "member" });
    expect(r.status).toBe(400);
    expect(r.text).toMatch(/at least one admin/);
    expect((await call("DELETE", `/api/users/${aAdmin.id}`)).status).toBe(400);
    // nor does disabling the last admin's login
    const root = await loginAs("root@example.com", "root password 1");
    const off = await call("PATCH", `/api/admin/users/${aAdmin.id}`, { disabled: true }, root);
    expect(off.status).toBe(400);
    expect(off.text).toMatch(/only admin of/);
    expect((await call("PATCH", "/api/users/1", { role: "admin" })).status).toBe(200);
    // an admin who isn't the last one can be disabled
    const spare = await inPortfolio(1, () =>
      auth.createUser(
        db,
        { user: { ...auth.getUser(db, 1), instance_admin: true }, apiKeyId: null, canWrite: true, via: "cli" },
        { email: "spare-admin@example.com", name: "", role: "admin" },
      ),
    );
    expect((await call("PATCH", `/api/admin/users/${spare.id}`, { disabled: true }, root)).status).toBe(200);
  });

  it("doesn't show the server administrator's changes to a login in other portfolios' audit logs", async () => {
    const root = await loginAs("root@example.com", "root password 1");
    expect((await call("PATCH", `/api/admin/users/${bUserId}`, { name: "Canary renamed" }, root)).status).toBe(200);
    const asA = await call("GET", "/api/audit?limit=1000");
    expect(leaks(asA.text)).toBe(false);
    // ...but B's own admin sees what happened to their member
    const owner = await loginAs("canary-owner@example.com", "canary password");
    expect((await call("GET", "/api/audit?limit=50", undefined, owner)).text).toContain("Canary renamed");
  });

  it("changes nothing in a portfolio the server's administrator is only looking at", async () => {
    const root = await loginAs("root@example.com", "root password 1");
    await call("GET", "/api/overview?portfolio=canaryslug", undefined, root); // today's view entry, first
    const before = snapshotB();
    const failures: string[] = [];
    const withSlug = (url: string) => `${url}${url.includes("?") ? "&" : "?"}portfolio=canaryslug`;
    // /api/admin/* is the server administrator's own job; /api/auth/* is about the login (and would sign root out)
    const inPortfolioPath = (path: string) => !path.startsWith("/api/admin/") && !path.startsWith("/api/auth/");
    for (const r of apiRoutes().filter((r) => r.method !== "GET" && inPortfolioPath(r.path))) {
      const urls = r.path.includes(":id")
        ? idsFor(r.path).map((id) => r.path.replace(":id", String(id)))
        : [r.path.replace(":year", "2026").replace(":month", "2026-03")];
      for (const url of urls) {
        const res = await call(r.method, withSlug(url), bodyFor(r.method, r.path) ?? {}, root);
        if (res.status === 401)
          failures.push(`${r.method} ${url} → 401: root got signed out, the sweep proves nothing`);
        else if (res.status < 300 && r.path !== "/api/uploads/:id")
          failures.push(`${r.method} ${url} → ${res.status}: ${res.text.slice(0, 160)}`);
      }
    }
    const add = await call(
      "POST",
      withSlug("/api/users"),
      { email: "sneaky@example.com", password: "sneaky password", role: "admin" },
      root,
    );
    if (add.status !== 403) failures.push(`POST /api/users → ${add.status}: ${add.text}`);
    expect(failures).toEqual([]);
    expect(changedB(before)).toEqual([]);
  });

  it("lets the server's administrator add a login into a chosen portfolio, audited there", async () => {
    expect((await call("POST", "/api/admin/users", { email: "x1@example.com", portfolio_id: 2 })).status).toBe(403);
    const root = await loginAs("root@example.com", "root password 1");
    const r = await call(
      "POST",
      "/api/admin/users",
      { email: "helper@example.com", password: "helper password", role: "viewer", portfolio_id: 2 },
      root,
    );
    expect(r.status).toBe(201);
    expect(JSON.parse(r.text).portfolios).toEqual([{ slug: "canaryslug", name: "Canary portfolio", role: "viewer" }]);
    const helper = db.select().from(schema.users).where(eq(schema.users.email, "helper@example.com")).get()!;
    const joined = db
      .select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.entity, "membership"), eq(schema.auditLog.entityId, helper.id)))
      .all();
    expect(joined.map((j) => j.portfolioId)).toEqual([2]);
  });

  it("lets the server's administrator change a login's role anywhere and delete a login, keeping its history", async () => {
    const root = await loginAs("root@example.com", "root password 1");
    const made = await call(
      "POST",
      "/api/admin/users",
      { email: "Gone@example.com", password: "gone password 1", role: "viewer", portfolio_id: 2 },
      root,
    );
    expect(made.status).toBe(201);
    const goneId = JSON.parse(made.text).id as number;
    // a portfolio admin who doesn't run the server can't use either
    expect(
      (await call("PATCH", `/api/admin/users/${goneId}/membership`, { portfolio_id: 2, role: "admin" })).status,
    ).toBe(403);
    expect((await call("DELETE", `/api/admin/users/${goneId}`)).status).toBe(403);

    // a role in a portfolio root only looks into, audited there
    const role = await call(
      "PATCH",
      `/api/admin/users/${goneId}/membership`,
      { portfolio_id: 2, role: "member" },
      root,
    );
    expect(role.status).toBe(200);
    expect(JSON.parse(role.text).portfolios).toEqual([
      { slug: "canaryslug", name: "Canary portfolio", role: "member" },
    ]);
    const changed = db
      .select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.entity, "membership"), eq(schema.auditLog.action, "update")))
      .all()
      .filter((r) => r.entityId === goneId);
    expect(changed.map((r) => r.portfolioId)).toEqual([2]);

    // what they made keeps their name after the login is deleted
    const gone = await loginAs("gone@example.com", "gone password 1");
    const actor: Actor = { user: auth.getUser(db, goneId), apiKeyId: null, canWrite: true, via: "web" };
    const entry = inPortfolio(2, () =>
      ledger.createTransaction(
        db,
        { ...actor, user: { ...actor.user, role: "member" } },
        {
          property_id: B.property,
          date: "2026-03-22",
          amount: -12,
          category: B.category,
          vendor: "GoneVendor",
        },
      ),
    );
    await inPortfolio(2, () =>
      uploads.stageUpload(db, actor, {
        filename: "gone.pdf",
        contentType: "application/pdf",
        data: new TextEncoder().encode("%PDF-1.4\n% gone's unsaved upload\n%%EOF\n"),
      }),
    );

    expect((await call("DELETE", "/api/admin/users/1", undefined, root)).status).toBe(400); // not yourself
    // a portfolio's last admin stays: neither demoted nor deleted
    const solo = JSON.parse(
      (await call("POST", "/api/admin/portfolios", { name: "Solo portfolio", join: false }, root)).text,
    ) as { id: number };
    const soloAdmin = JSON.parse(
      (
        await call(
          "POST",
          "/api/admin/users",
          { email: "solo@example.com", password: "solo password 1", role: "admin", portfolio_id: solo.id },
          root,
        )
      ).text,
    ) as { id: number };
    const demote = await call(
      "PATCH",
      `/api/admin/users/${soloAdmin.id}/membership`,
      { portfolio_id: solo.id, role: "member" },
      root,
    );
    expect(demote.status).toBe(400);
    const alone = await call("DELETE", `/api/admin/users/${soloAdmin.id}`, undefined, root);
    expect(alone.status).toBe(400);
    expect(alone.text).toMatch(/only admin of Solo portfolio/);
    await call("PATCH", `/api/admin/portfolios/${solo.id}`, { archived: true }, root);

    expect((await call("DELETE", `/api/admin/users/${goneId}`, undefined, root)).status).toBe(200);
    expect(JSON.parse((await call("GET", "/api/auth/me", undefined, gone)).text).user).toBeNull(); // signed out
    const signIn = await app.request("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "gone@example.com", password: "gone password 1" }),
    });
    expect(signIn.status).toBe(401);
    expect(db.select().from(schema.memberships).where(eq(schema.memberships.userId, goneId)).all()).toEqual([]);
    expect(db.select().from(schema.pendingUploads).where(eq(schema.pendingUploads.createdBy, goneId)).all()).toEqual(
      [],
    );
    const row = db.select().from(schema.users).where(eq(schema.users.id, goneId)).get()!;
    expect([row.email, row.passwordHash, !!row.deletedAt]).toEqual(["gone@example.com", null, true]);
    const kept = db.select().from(schema.transactions).where(eq(schema.transactions.id, entry.id)).get()!;
    expect(kept.createdBy).toBe(goneId);
    expect(
      JSON.parse((await call("GET", "/api/admin/users", undefined, root)).text).map((u: { id: number }) => u.id),
    ).not.toContain(goneId);
    expect((await call("DELETE", `/api/admin/users/${goneId}`, undefined, root)).status).toBe(404);
    expect((await call("PATCH", `/api/admin/users/${goneId}`, { name: "x" }, root)).status).toBe(404);

    // the email is free again, for a new login
    const again = await call(
      "POST",
      "/api/admin/users",
      { email: "gone@example.com", password: "gone password 2", role: "viewer", portfolio_id: 2 },
      root,
    );
    expect(again.status).toBe(201);
    expect(JSON.parse(again.text).id).not.toBe(goneId);
  });

  it("keeps the server's own activity on the Server pages, out of every portfolio's log", async () => {
    expect((await call("GET", "/api/admin/audit")).status).toBe(403);
    const root = await loginAs("root@example.com", "root password 1");
    const server = JSON.parse((await call("GET", "/api/admin/audit?limit=500", undefined, root)).text) as {
      entity: string;
    }[];
    expect(server.some((r) => r.entity === "portfolio")).toBe(true);
    expect(server.some((r) => r.entity === "transaction")).toBe(false);
    const mine = JSON.parse((await call("GET", "/api/audit?limit=1000", undefined, root)).text) as { entity: string }[];
    expect(mine.some((r) => r.entity === "backup")).toBe(false);
  });

  it("shows only grouped cross-portfolio activity to the server administrator's browser session", async () => {
    const path = "/api/admin/activity";
    expect((await call("GET", path)).status).toBe(403);
    const root = await loginAs("root@example.com", "root password 1");
    const key = await call("POST", "/api/api-keys", { name: "Root test key", scope: "read" }, root);
    expect(key.status).toBe(201);
    expect((await call("GET", path, undefined, { authorization: `Bearer ${JSON.parse(key.text).key}` })).status).toBe(
      403,
    );

    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const row = {
      at: `${yesterday}T12:00:00.000Z`,
      portfolioId: 2,
      userId: bUserId,
      via: "web",
      entity: "transaction",
      action: "create",
      changes: { date: "1999-07-24", amount: 3210.23, vendor: "Private utility vendor" },
    };
    db.insert(schema.auditLog)
      .values([
        row,
        row,
        { ...row, action: "bulk_create", changes: { ids: [68, 69, 70] } },
        { ...row, action: "update", changes: { needs_review: [true, false] } },
        { ...row, at: "1999-07-24T12:00:00.000Z" },
      ])
      .run();

    const response = await call("GET", path, undefined, root);
    expect(response.status).toBe(200);
    expect(response.text).not.toMatch(
      /Private utility vendor|3210.23|1999-07-24|@example.com|portfolio_id|user_id|entity_id/,
    );
    const result = JSON.parse(response.text) as ReturnType<typeof import("./services/audit.ts").serverActivity>;
    expect(result.chart).toHaveLength(7);
    expect(result.active_portfolios).toBeGreaterThanOrEqual(2);
    expect(result.recent.filter((event) => event.day === yesterday)).toEqual([
      { day: yesterday, actor: "Canary R.", kind: "reviewed", count: 1 },
      { day: yesterday, actor: "Canary R.", kind: "imported", count: 3 },
      { day: yesterday, actor: "Canary R.", kind: "added", count: 2 },
    ]);
    expect(result.chart.find((point) => point.start.startsWith(yesterday))).toMatchObject({
      changes: 6,
      active_logins: 1,
    });
    expect(result.by_type).toContainEqual({ kind: "imported", count: 3 });
    expect(result.by_type.reduce((sum, type) => sum + type.count, 0)).toBe(result.changes);

    const today = new Date(`${yesterday}T10:00:00.000Z`);
    today.setUTCDate(today.getUTCDate() + 1);
    const timestamp = (daysAgo: number, time: string) => {
      const date = new Date(today);
      date.setUTCDate(date.getUTCDate() - daysAgo);
      return `${date.toISOString().slice(0, 10)}T${time}Z`;
    };
    db.insert(schema.auditLog)
      .values([
        { ...row, at: timestamp(13, "00:00:00.000") },
        { ...row, at: timestamp(7, "09:59:59.999"), portfolioId: 1 },
        { ...row, at: timestamp(8, "12:00:00.000"), userId: null },
        { ...row, at: timestamp(7, "10:00:00.000") },
        { ...row, at: timestamp(14, "23:59:59.999") },
      ])
      .run();
    const { serverActivity } = await import("./services/audit.ts");
    const snapshot = serverActivity(
      db,
      {
        user: { id: 1, name: "", email: "root@example.com", role: "admin", instance_admin: true },
        apiKeyId: null,
        canWrite: true,
        via: "web",
      },
      today,
    );
    expect(snapshot.previous).toEqual({ active_logins: 1, active_portfolios: 2, changes: 3 });

    const rolling = await call("GET", `${path}?period=24h`, undefined, root);
    expect(rolling.status).toBe(200);
    const hours = JSON.parse(rolling.text) as typeof result;
    expect(hours.chart).toHaveLength(8);
    expect(Date.parse(hours.chart.at(-1)!.end) - Date.parse(hours.chart[0]!.start)).toBe(86_400_000);
    expect(hours.chart.reduce((sum, point) => sum + point.changes, 0)).toBe(hours.changes);

    const year = JSON.parse((await call("GET", `${path}?period=365d`, undefined, root)).text) as typeof result;
    expect(year.chart).toHaveLength(12);
    expect(year.changes).toBeGreaterThanOrEqual(result.changes + 5);
    expect(year.chart.reduce((sum, point) => sum + point.changes, 0)).toBe(year.changes);
    expect((await call("GET", `${path}?period=forever`, undefined, root)).status).toBe(400);
    expect((await call("GET", "/api/admin/audit?period=24h", undefined, root)).status).toBe(200);

    expect(result.chart.reduce((sum, point) => sum + point.changes, 0)).toBe(result.changes);
  });

  it("keeps an API key to its own portfolio", async () => {
    const r = await call("GET", "/api/transactions?property=all&portfolio=canaryslug", undefined, {
      authorization: `Bearer ${A.key}`,
    });
    expect(r.status).toBe(403);
    expect(leaks(r.text)).toBe(false);
  });

  it("joins a portfolio with an invite link once, and only that portfolio", async () => {
    const owner = await loginAs("canary-owner@example.com", "canary password");
    const made = JSON.parse((await call("POST", "/api/invites", { role: "viewer", note: "accountant" }, owner)).text);
    expect(made.path).toMatch(/^\/invite\//);
    const token = made.path.split("/").pop();
    const info = JSON.parse((await call("GET", `/api/auth/invites/${token}`, undefined, {})).text);
    expect(info).toMatchObject({ valid: true, portfolio: "Canary portfolio", role: "viewer" });

    const signup = { email: "accountant@example.com", name: "Acc", password: "accountant pw 1" };
    const joined = await app.request(`/api/auth/invites/${token}/accept`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(signup),
    });
    expect(joined.status).toBe(200);
    const cookie = { cookie: joined.headers.get("set-cookie")!.split(";")[0]! };
    const me = JSON.parse((await call("GET", "/api/auth/me", undefined, cookie)).text);
    expect(me).toMatchObject({ can_write: false, portfolio: { slug: "canaryslug", role: "viewer" } });
    // the change history says the person joined themselves, from the web
    const joinedLog = db
      .select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.entity, "membership"), eq(schema.auditLog.entityId, me.user.id)))
      .get()!;
    expect(joinedLog).toMatchObject({ userId: me.user.id, via: "web", portfolioId: 2 });
    expect(leaks((await call("GET", "/api/transactions?property=all", undefined, cookie)).text)).toBe(true);
    const aSlug = db.select().from(schema.portfolios).where(eq(schema.portfolios.id, 1)).get()!.slug;
    expect((await call("GET", `/api/transactions?property=all&portfolio=${aSlug}`, undefined, cookie)).status).toBe(
      403,
    );

    // used once
    const again = await call("POST", `/api/auth/invites/${token}/accept`, { ...signup, email: "x@example.com" }, {});
    expect(again.status).toBe(400);
    // an existing email has to sign in instead
    const second = invites.createInviteFor(
      db,
      { user: { ...auth.getUser(db, 1), instance_admin: true }, apiKeyId: null, canWrite: true, via: "cli" },
      2,
      {},
    );
    const taken = await call(
      "POST",
      `/api/auth/invites/${second.token}/accept`,
      { ...signup, email: "alpha-admin@example.com" },
      {},
    );
    expect(taken.status).toBe(400);
    // signed in, it joins with that login
    const aAdmin = await loginAs("alpha-admin@example.com", "alpha password 1");
    expect((await call("POST", `/api/auth/invites/${second.token}/accept`, {}, aAdmin)).status).toBe(200);
    // already in: refused, and the link stays unused for someone else
    const spare = invites.createInviteFor(
      db,
      { user: { ...auth.getUser(db, 1), instance_admin: true }, apiKeyId: null, canWrite: true, via: "cli" },
      2,
      { role: "admin" },
    );
    const twice = await call("POST", `/api/auth/invites/${spare.token}/accept`, {}, aAdmin);
    expect(twice.status).toBe(400);
    expect(JSON.parse((await call("GET", `/api/auth/invites/${spare.token}`, undefined, {})).text).valid).toBe(true);
    // expired
    const third = invites.createInviteFor(
      db,
      { user: { ...auth.getUser(db, 1), instance_admin: true }, apiKeyId: null, canWrite: true, via: "cli" },
      2,
      {},
    );
    db.update(schema.invites)
      .set({ expiresAt: "2000-01-01T00:00:00.000Z" })
      .where(eq(schema.invites.id, third.id))
      .run();
    expect(JSON.parse((await call("GET", `/api/auth/invites/${third.token}`, undefined, {})).text).valid).toBe(false);
  });

  it("lets only the server's administrator create portfolios, and seeds new ones on their own", async () => {
    expect((await call("POST", "/api/admin/portfolios", { name: "Sneaky" })).status).toBe(403);
    const root = await loginAs("root@example.com", "root password 1");
    const aSlug = db.select().from(schema.portfolios).where(eq(schema.portfolios.id, 1)).get()!.slug;
    const r = await call("POST", "/api/admin/portfolios", { name: "Third portfolio", copy_from: aSlug }, root);
    expect(r.status).toBe(201);
    const p = JSON.parse(r.text);
    const cats3 = db.select().from(schema.categories).where(eq(schema.categories.portfolioId, p.id)).all();
    expect(cats3.some((c) => c.name === "AlphaCategory")).toBe(true);
    expect(cats3.some((c) => c.name === `${CANARY}Category`)).toBe(false);
    // server start-up seeding is a no-op with several portfolios, not an error
    const { seedFirstRun } = await import("./seed.ts");
    expect(() => seedFirstRun(db)).not.toThrow();
  });

  it("downloads everything in one's own portfolio, and nothing of anyone else's", async () => {
    const { readZip } = await import("./services/zip.ts");
    // A's admin joined B by invite earlier in this file, so their session names the portfolio it means
    const aSlug = db.select().from(schema.portfolios).where(eq(schema.portfolios.id, 1)).get()!.slug;
    const download = async (headers: Record<string, string>, query = "") => {
      const res = await app.request(`/api/export/portfolio.zip${query}`, { headers });
      expect(res.status).toBe(200);
      const entries = readZip(Buffer.from(await res.arrayBuffer()));
      const texts = await Promise.all(entries.map(async (e) => `${e.name}\n${(await e.read()).toString("latin1")}`));
      return { names: entries.map((e) => e.name), all: texts.join("\n") };
    };
    const a = await download(aCookie, `?portfolio=${aSlug}`);
    expect(a.names).toEqual(
      expect.arrayContaining(["Transactions.csv", "Categories.csv", "UtilityUsage.csv", "README.txt"]),
    );
    expect(a.names.some((n) => n.startsWith("Receipts/Alpha Cottage/"))).toBe(true);
    expect(a.all).toContain("AlphaVendor");
    expect(leaks(a.all)).toBe(false);
    const b = await download({ authorization: `Bearer ${B.key}` });
    expect(b.all).toContain(`${CANARY}Vendor`);
    expect(b.all).not.toContain("AlphaVendor");
  });

  it("lets someone leave a portfolio, after which they get a no-access answer", async () => {
    const helper = await loginAs("helper@example.com", "helper password");
    expect((await call("DELETE", "/api/portfolio/membership", undefined, helper)).status).toBe(200);
    const after = await call("GET", "/api/overview", undefined, helper);
    expect(after.status).toBe(403);
    expect(JSON.parse(after.text).details).toEqual({ code: "no_access" });
    const log = JSON.parse(
      (
        await call(
          "GET",
          "/api/audit?limit=20",
          undefined,
          await loginAs("canary-owner@example.com", "canary password"),
        )
      ).text,
    ) as { entity: string; action: string; changes: { left?: boolean } }[];
    expect(log.some((r) => r.entity === "membership" && r.action === "delete" && r.changes?.left)).toBe(true);
  });

  it("tells an agent which portfolio its key works in", async () => {
    await mcp("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "t", version: "1" },
    });
    const res = JSON.parse(await mcp("tools/call", { name: "get_overview", arguments: {} }));
    const overview = JSON.parse(res.result.content[0].text);
    expect(overview.portfolio).toEqual({
      name: db.select().from(schema.portfolios).where(eq(schema.portfolios.id, 1)).get()!.name,
    });
  });

  it("gives portfolios and properties readable web addresses that renaming keeps", async () => {
    // Filled from the name after migrating (portfolio 1 is made by migration 0017).
    expect(db.select().from(schema.portfolios).where(eq(schema.portfolios.id, 1)).get()!.slug).toBe("my-books");
    const root = await loginAs("root@example.com", "root password 1");
    const made = async (name: string) =>
      JSON.parse((await call("POST", "/api/admin/portfolios", { name }, root)).text).slug;
    expect(await made("Sam's Rentals")).toBe("sams-rentals");
    expect(await made("Sam's rentals")).toBe("sams-rentals-2");
    expect(await made("Settings")).toBe("portfolio-settings");

    const owner = await loginAs("canary-owner@example.com", "canary password");
    const patch = (body: object) => call("PATCH", "/api/portfolio", body, owner);
    // only the server's administrator: a "taken" answer would tell a portfolio admin what other portfolios are called
    expect((await patch({ slug: "my-books" })).status).toBe(403);
    expect(JSON.parse((await patch({ name: "Canary portfolio, renamed" })).text).slug).toBe("canaryslug");
    expect((await patch({})).status).toBe(200);
    await patch({ name: "Canary portfolio" });
    const edit = (slug: string) => call("PATCH", "/api/admin/portfolios/2", { slug }, root);
    for (const slug of ["api", "invite", "transactions", "my-books", "Has Spaces", "1234"])
      expect((await edit(slug)).status, slug).toBe(400);
    expect(JSON.parse((await edit("canary-portfolio")).text).slug).toBe("canary-portfolio");
    expect((await call("GET", "/api/overview?portfolio=canary-portfolio", undefined, owner)).status).toBe(200);
    await edit("canaryslug");

    const key = { authorization: `Bearer ${B.key}` };
    const created = async (body: object) => call("POST", "/api/properties", body, key);
    const cottage = JSON.parse((await created({ name: "Lake & Pines Café" })).text);
    expect(cottage.slug).toBe("lake-and-pines-cafe");
    expect(JSON.parse((await created({ name: "Settings place" })).text).slug).toBe("settings-place");
    expect(JSON.parse((await created({ name: "#1" })).text).slug).toBe("property");
    // per portfolio: A's property's slug is free in B
    const aSlug = inPortfolio(1, () => props.listProperties(db)).find((p) => p.id === A.property)?.slug;
    expect(aSlug).toBe("alpha-cottage");
    const renamed = await call("PATCH", `/api/properties/${cottage.id}`, { name: "Lakeside" }, key);
    expect(JSON.parse(renamed.text).slug).toBe("lake-and-pines-cafe");
    for (const slug of ["all", "settings", "p", "42", `${CANARY.toLowerCase()}-cottage`])
      expect((await call("PATCH", `/api/properties/${cottage.id}`, { slug }, key)).status, slug).toBe(400);
    expect((await call("PATCH", `/api/properties/${cottage.id}`, { slug: "alpha-cottage" }, key)).status).toBe(200);
  });

  it("keeps invite tokens out of request logs and traces", async () => {
    const { loggablePath } = await import("./telemetry.ts");
    expect(loggablePath("/invite/abcDEF_123")).toBe("/invite/:token");
    expect(loggablePath("/api/auth/invites/abcDEF_123")).toBe("/api/auth/invites/:token");
    expect(loggablePath("/api/auth/invites/abcDEF_123/accept")).toBe("/api/auth/invites/:token/accept");
    expect(loggablePath("/api/invites/7")).toBe("/api/invites/7");
  });
});
