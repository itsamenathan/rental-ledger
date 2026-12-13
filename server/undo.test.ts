/**
 * Undo from the change history, swept over every audited `entity:action` (`services/audit-registry.ts`). Each reversible
 * pair makes the write through its service, undoes it and reads the earlier state back; then does the same with the
 * audit row replaced by a literal one, in the shape rows already in people's logs have, so old entries keep working.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vite-plus/test";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "rental-test-"));
const mortgage = await import("./services/mortgage.ts");
const utilities = await import("./services/utilities.ts");

const { openDb } = await import("./db.ts");
const { seedDefaults } = await import("./seed.ts");
const { TEST_CATEGORIES } = await import("./test-categories.ts");
const schema = await import("./db/schema.ts");
const ledger = await import("./services/ledger.ts");
const props = await import("./services/properties.ts");
const cats = await import("./services/categories.ts");
const rental = await import("./services/rental.ts");
const recurring = await import("./services/recurring.ts");
const receipts = await import("./services/receipts.ts");
const stays = await import("./services/owner-stays.ts");
const repeats = await import("./services/invoice-repeats.ts");
const scan = await import("./services/duplicate-scan.ts");
const occ = await import("./services/occupancy-calendar.ts");
const cal = await import("./services/calendar.ts");
const { listAudit } = await import("./services/audit.ts");
const { annotate, undoAudit } = await import("./services/undo.ts");
const { AUDITS } = await import("./services/audit-registry.ts");
const { audit } = await import("./context.ts");
const { inPortfolio } = await import("./portfolio.ts");
const { transactionPatch } = ledger;

const TODAY = "2026-11-20";

function world() {
  const db = openDb(":memory:");
  seedDefaults(db, TEST_CATEGORIES);
  const user = db.insert(schema.users).values({ email: "t@example.com", role: "admin" }).returning().get();
  const actor = { user: { ...user, role: "admin" as const }, apiKeyId: null, canWrite: true, via: "web" as const };
  const pid = props.listProperties(db)[0]!.id;
  const add = (amount = -50, extra: Record<string, unknown> = {}) =>
    ledger.createTransaction(db, actor, {
      property_id: pid,
      date: "2026-06-10",
      amount,
      category: "Supplies",
      ...extra,
    });
  const category = (name: string) => cats.resolveCategory(db, name);
  /** The newest audit entry of a pair, with what undo would do. */
  const last = (pair: string) =>
    annotate(db, listAudit(db, { limit: 200 })).find((r) => `${r.entity}:${r.action}` === pair)!;
  return { db, actor, pid, add, category, last };
}
type World = ReturnType<typeof world>;

// What the person would see, without ids or timestamps (a re-created row gets new ones).
const entries = ({ db }: World) =>
  ledger
    .listTransactions(db, {})
    .items.map(({ updated_at: _u, updated_by: _b, created_at: _c, ...t }) => t)
    .sort((a, b) => a.id - b.id);
const subcategories = ({ db, category }: World) => ({
  used: cats
    .listSubcategories(db)
    .filter((s) => s.category_id === category("Utilities").id && s.count)
    .map((s) => ({ name: s.name, count: s.count, receipt_policy: s.receipt_policy })),
});
const savedNames = ({ db, category }: World) =>
  cats
    .listSubcategories(db)
    .filter((s) => s.category_id === category("Utilities").id)
    .map((s) => s.name);
const occupancy = ({ db }: World) => rental.listOccupancy(db, {}).map(({ id: _i, ...o }) => o);
const ownerStays = ({ db }: World) =>
  stays.listOwnerStays(db).map(({ start_date, end_date, kind, note }) => ({ start_date, end_date, kind, note }));
const exclusions = ({ db }: World) => receipts.listReceiptExclusions(db).map(({ name, note }) => ({ name, note }));
const repeatPhrases = ({ db, pid }: World) =>
  repeats.listRepeatDismissals(db, { property_id: pid }).map(({ phrase, note }) => ({ phrase, note }));
const billNotes = ({ db }: World) =>
  db
    .select()
    .from(schema.recurringDismissals)
    .all()
    .map(({ seriesId, month }) => ({ seriesId, month }));
const bills = (w: World) => ({
  bills: w.db
    .select()
    .from(schema.recurringSeries)
    .all()
    .map(({ name, cadence, tracked }) => ({ name, cadence, tracked })),
  linked: entries(w).map((t) => t.recurring_id != null),
});
const notStays = ({ db }: World) =>
  db
    .select()
    .from(schema.ownerStayDismissals)
    .all()
    .map(({ startDate, endDate }) => ({ startDate, endDate }));
const kept = ({ db }: World) =>
  db
    .select()
    .from(schema.occupancyCalendarKeeps)
    .all()
    .map(({ month, note }) => ({ month, note }));

interface Case {
  /** Does the write, and returns the audit row for it as it is written today. */
  write: () => { entityId: number | null; changes: unknown };
  state: () => unknown;
  /** The Undo button's confirmation. */
  describe: () => string;
}

/** A calendar with one September stay, and saved occupancy that disagrees with it. */
function differingMonth(w: World) {
  const feed = cal.createFeed(w.db, w.actor, { property_id: w.pid, name: "Airbnb" });
  const ics = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    "UID:1",
    "DTSTART;VALUE=DATE:20260903",
    "DTEND;VALUE=DATE:20260906",
    "SUMMARY:Reserved",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
  cal.syncFeedText(w.db, w.actor, feed.id, ics, TODAY);
  rental.upsertOccupancy(w.db, w.actor, { property_id: w.pid, month: "2026-09", nights_booked: 9 });
}

const STAY = { start_date: "2026-04-03", end_date: "2026-04-06" };
const MONTH = { month: "2026-03", nights_booked: 10 };

const CASES: Record<string, (w: World) => Case> = {
  "transaction:update": (w) => {
    const t = w.add();
    return {
      write: () => {
        ledger.updateTransaction(w.db, w.actor, t.id, {
          amount: -42.5,
          vendor: "Costco",
          possible_depreciation: true,
          depreciation_note: "New dryer",
        });
        return {
          entityId: t.id,
          changes: {
            amount: [-50, -42.5],
            vendor: ["", "Costco"],
            possible_depreciation: [false, true],
            depreciation_note: ["", "New dryer"],
          },
        };
      },
      state: () => entries(w),
      describe: () => `Put back amount, payee, possible_depreciation, depreciation_note on transaction #${t.id}`,
    };
  },
  "transaction:create": (w) => {
    let id = 0;
    return {
      write: () => {
        id = w.add().id;
        return { entityId: id, changes: { date: "2026-06-10", amount: -50 } };
      },
      state: () => entries(w),
      describe: () => `Delete transaction #${id}`,
    };
  },
  "transaction:delete": (w) => {
    const t = w.add();
    return {
      write: () => {
        ledger.deleteTransaction(w.db, w.actor, t.id);
        return { entityId: t.id, changes: { date: "2026-06-10", amount: -50 } };
      },
      state: () => entries(w),
      describe: () => `Restore transaction #${t.id}`,
    };
  },
  "transaction:restore": (w) => {
    const t = w.add();
    ledger.deleteTransaction(w.db, w.actor, t.id);
    return {
      write: () => {
        ledger.restoreTransaction(w.db, w.actor, t.id);
        return { entityId: t.id, changes: null };
      },
      state: () => entries(w),
      describe: () => `Delete transaction #${t.id} again`,
    };
  },
  "transaction:bulk_create": (w) => ({
    write: () => {
      const row = { property_id: w.pid, date: "2026-06-10", category: "Supplies" };
      const { results } = ledger.bulkCreate(w.db, w.actor, {
        transactions: [
          { ...row, amount: -1 },
          { ...row, amount: -2 },
        ],
      });
      return { entityId: null, changes: { ids: results.map((r) => r.id) } };
    },
    state: () => entries(w),
    describe: () => "Delete the 2 transaction(s) that were added",
  }),

  "category:update": (w) => {
    const { id } = w.category("Supplies");
    return {
      write: () => {
        cats.updateCategory(w.db, w.actor, id, { name: "Stuff", receipt_min: 10 });
        return { entityId: id, changes: { name: ["Supplies", "Stuff"], receipt_min: [null, 10] } };
      },
      state: () => cats.listCategories(w.db),
      describe: () => "Put back name, receipt_min on the category",
    };
  },
  "category:create": (w) => ({
    write: () => {
      const c = cats.createCategory(w.db, w.actor, { name: "Boats", kind: "expense" });
      return { entityId: c.id, changes: { name: "Boats", kind: "expense" } };
    },
    state: () => cats.listCategories(w.db),
    describe: () => "Delete the category (only if unused)",
  }),
  "property:update": (w) => {
    const { name, slug } = props.getProperty(w.db, w.pid);
    return {
      write: () => {
        props.updateProperty(w.db, w.actor, w.pid, { name: "Beach House", city: "Bend", slug: "beach-house" });
        return {
          entityId: w.pid,
          changes: { name: [name, "Beach House"], slug: [slug, "beach-house"], city: ["", "Bend"] },
        };
      },
      state: () => props.getProperty(w.db, w.pid),
      describe: () => "Put back name, slug, city on the property",
    };
  },

  "subcategory:rename": (w) => {
    const ids = [1, 2].map(() => w.add(-10, { category: "Utilities", subcategory: "Gas" }).id);
    return {
      write: () => {
        cats.renameSubcategory(w.db, w.actor, { category: "Utilities", from: "Gas", to: "Propane" });
        return {
          entityId: w.category("Utilities").id,
          changes: {
            category: "Utilities",
            from: "Gas",
            to: "Propane",
            transactions: ids,
            saved: { from: null, to: null },
          },
        };
      },
      state: () => subcategories(w),
      describe: () => 'Set 2 transaction(s) back to subcategory "Gas"',
    };
  },
  "subcategory:delete": (w) => {
    const ids = [1, 2].map(() => w.add(-10, { category: "Utilities", subcategory: "Gas" }).id);
    return {
      write: () => {
        cats.removeSubcategory(w.db, w.actor, { category: "Utilities", name: "Gas" });
        return {
          entityId: w.category("Utilities").id,
          changes: { category: "Utilities", name: "Gas", moved_to: null, transactions: ids, saved: null },
        };
      },
      state: () => subcategories(w),
      describe: () => 'Set 2 transaction(s) back to subcategory "Gas"',
    };
  },
  "subcategory:create": (w) => ({
    write: () => {
      cats.addSubcategory(w.db, w.actor, { category: "Utilities", name: "Water" });
      return { entityId: w.category("Utilities").id, changes: { category: "Utilities", name: "Water" } };
    },
    state: () => savedNames(w),
    describe: () => 'Remove saved subcategory "Water"',
  }),
  "subcategory:update": (w) => {
    w.add(-10, { category: "Utilities", subcategory: "Gas" });
    return {
      write: () => {
        cats.setSubcategoryReceiptRule(w.db, w.actor, { category: "Utilities", name: "Gas", receipt_policy: "never" });
        return {
          entityId: w.category("Utilities").id,
          changes: { category: "Utilities", name: "Gas", receipt_policy: [null, "never"], receipt_min: [null, null] },
        };
      },
      state: () => subcategories(w),
      describe: () => "Put back the receipt rule on Gas",
    };
  },

  "loan:save": (w) => ({
    write: () => {
      const { loan } = mortgage.saveLoan(w.db, w.actor, w.pid, {
        nickname: "Home",
        rate: 5,
        original_cents: 20000000,
        payment_cents: 120000,
        term_months: 360,
        first_payment: "2026-01-01",
      });
      return { entityId: loan.id, changes: { before: null, after: loan } };
    },
    state: () => mortgage.loans(w.db, w.pid),
    describe: () => "Undo loan change",
  }),
  "mortgage_statement:save": (w) => {
    const { loan } = mortgage.saveLoan(w.db, w.actor, w.pid, {
      nickname: "Home",
      rate: 5,
      original_cents: 20000000,
      payment_cents: 120000,
      term_months: 360,
      first_payment: "2026-01-01",
    });
    return {
      write: () => {
        const { statement } = mortgage.saveStatement(w.db, w.actor, w.pid, {
          loan_id: loan.id,
          date: "2026-01-01",
          total_cents: 120000,
          interest_cents: 80000,
          principal_cents: 40000,
          balance_cents: 19960000,
        });
        return { entityId: statement.id, changes: { before: null, after: statement, property_id: w.pid } };
      },
      state: () => mortgage.statements(w.db, w.pid, loan.id).list,
      describe: () => "Undo mortgage statement change",
    };
  },
  "utility:save": (w) => ({
    write: () => {
      const { utility } = utilities.saveUtility(w.db, w.actor, w.pid, { name: "Gas", unit: "therms" });
      return { entityId: utility!.id, changes: { before: null, after: { ...utility, propertyId: w.pid } } };
    },
    state: () => utilities.setup(w.db, w.pid).utilities,
    describe: () => "Undo utility change",
  }),
  "bill:save": (w) => ({
    write: () => {
      const { bill } = utilities.saveBill(w.db, w.actor, w.pid, { name: "City utilities" });
      return { entityId: bill!.id, changes: { before: null, after: { ...bill, propertyId: w.pid } } };
    },
    state: () => utilities.setup(w.db, w.pid).bills,
    describe: () => "Undo bill change",
  }),
  "utility_data:save": (w) => {
    const utility = utilities.saveUtility(w.db, w.actor, w.pid, { name: "Gas", unit: "therms" }).utility!;
    const bill = utilities.saveBill(w.db, w.actor, w.pid, { name: "Gas bill", covers: [utility.id] }).bill!;
    return {
      write: () => {
        utilities.saveMonths(w.db, w.actor, w.pid, {
          readings: [{ utility_id: utility.id, month: "2026-04", usage: 0 }],
          amounts: [{ bill_id: bill.id, month: "2026-04", amount_cents: 1234 }],
        });
        return {
          entityId: w.pid,
          changes: {
            readings: [{ before: null, after: utilities.propertyReadings(w.db, w.pid)[0] }],
            amounts: [{ before: null, after: utilities.propertyAmounts(w.db, w.pid)[0] }],
          },
        };
      },
      state: () => [utilities.propertyReadings(w.db, w.pid), utilities.propertyAmounts(w.db, w.pid)],
      describe: () => "Undo utility changes",
    };
  },
  "occupancy:create": (w) => ({
    write: () => {
      const row = rental.upsertOccupancy(w.db, w.actor, { property_id: w.pid, ...MONTH });
      return { entityId: row.id, changes: { property_id: w.pid, ...MONTH } };
    },
    state: () => occupancy(w),
    describe: () => "Delete that month's occupancy",
  }),
  "occupancy:update": (w) => {
    const { id } = rental.upsertOccupancy(w.db, w.actor, { property_id: w.pid, ...MONTH });
    return {
      write: () => {
        rental.upsertOccupancy(w.db, w.actor, { property_id: w.pid, ...MONTH, nights_booked: 12, notes: "Wedding" });
        return { entityId: id, changes: { nights_booked: [10, 12], notes: ["", "Wedding"] } };
      },
      state: () => occupancy(w),
      describe: () => "Put back nights_booked, notes for the month",
    };
  },
  "occupancy:delete": (w) => {
    const { id } = rental.upsertOccupancy(w.db, w.actor, { property_id: w.pid, ...MONTH });
    return {
      write: () => {
        rental.deleteOccupancy(w.db, w.actor, id!);
        return {
          entityId: id,
          changes: { property_id: w.pid, ...MONTH, nights_available: null, owner_nights: 0, check_ins: 0, notes: "" },
        };
      },
      state: () => occupancy(w),
      describe: () => "Re-create occupancy for 2026-03",
    };
  },

  "recurring_dismissal:create": (w) => {
    const { id: series_id } = recurring.trackSeries(w.db, w.actor, { transaction_id: w.add().id, cadence: 1 });
    return {
      write: () => {
        const { id } = recurring.dismiss(w.db, w.actor, { series_id, month: "2026-07" });
        return { entityId: id, changes: { series_id, month: "2026-07", note: "" } };
      },
      state: () => billNotes(w),
      describe: () => "Flag it again",
    };
  },
  "recurring_dismissal:delete": (w) => {
    const { id: series_id } = recurring.trackSeries(w.db, w.actor, { transaction_id: w.add().id, cadence: 1 });
    const { id } = recurring.dismiss(w.db, w.actor, { series_id, month: "2026-07" });
    return {
      write: () => {
        recurring.undismiss(w.db, w.actor, id);
        return { entityId: id, changes: { series_id, month: "2026-07" } };
      },
      state: () => billNotes(w),
      describe: () => "Mark it as fine again",
    };
  },
  "recurring_series:create": (w) => {
    const t = w.add(-50, { vendor: "Power Co" });
    return {
      write: () => {
        const { id } = recurring.trackSeries(w.db, w.actor, { transaction_id: t.id, cadence: 1 });
        return {
          entityId: id,
          changes: { property_id: w.pid, name: "", cadence: 1, tracked: true, entry_ids: [t.id] },
        };
      },
      state: () => bills(w),
      describe: () => "Stop tracking it as a recurring transaction (its payments stay)",
    };
  },
  "recurring_series:update": (w) => {
    const { id } = recurring.trackSeries(w.db, w.actor, { transaction_id: w.add().id, cadence: 1 });
    return {
      write: () => {
        recurring.updateSeries(w.db, w.actor, id, { name: "Power bill", cadence: 3, tracked: false });
        return {
          entityId: id,
          changes: { name: ["", "Power bill"], cadence: [1, 3], tracked: [true, false] },
        };
      },
      state: () => bills(w),
      describe: () => "Put back name, cadence, tracked on the recurring transaction",
    };
  },

  "receipt_exclusion:create": (w) => ({
    write: () => {
      const x = receipts.addReceiptExclusion(w.db, w.actor, { name: "Airbnb", note: "emails them" });
      return { entityId: x.id, changes: { name: "Airbnb", note: "emails them" } };
    },
    state: () => exclusions(w),
    describe: () => "Ask for receipts for Airbnb again",
  }),
  "receipt_exclusion:delete": (w) => {
    const x = receipts.addReceiptExclusion(w.db, w.actor, { name: "Airbnb", note: "emails them" });
    return {
      write: () => {
        receipts.removeReceiptExclusion(w.db, w.actor, x.id);
        return { entityId: x.id, changes: { name: "Airbnb", note: "emails them" } };
      },
      state: () => exclusions(w),
      describe: () => "Stop asking for receipts for Airbnb again",
    };
  },

  "owner_stay:create": (w) => ({
    write: () => {
      const { stay } = stays.addOwnerStay(w.db, w.actor, { property_id: w.pid, ...STAY });
      return { entityId: stay.id, changes: { property_id: w.pid, ...STAY } };
    },
    state: () => ownerStays(w),
    describe: () => "Delete that owner stay",
  }),
  "owner_stay:delete": (w) => {
    const { stay } = stays.addOwnerStay(w.db, w.actor, { property_id: w.pid, ...STAY, note: "family" });
    return {
      write: () => {
        stays.deleteOwnerStay(w.db, w.actor, stay.id);
        return { entityId: stay.id, changes: { property_id: w.pid, ...STAY, kind: null, note: "family" } };
      },
      state: () => ownerStays(w),
      describe: () => "Re-create the owner stay 2026-04-03 → 2026-04-06",
    };
  },

  "invoice_repeat_dismissal:create": (w) => ({
    write: () => {
      const { id } = repeats.dismissRepeat(w.db, w.actor, { property_id: w.pid, phrase: "light bulbs" });
      return { entityId: id, changes: { property_id: w.pid, phrase: "light bulbs", note: "" } };
    },
    state: () => repeatPhrases(w),
    describe: () => 'Flag "light bulbs" on invoices again',
  }),
  "invoice_repeat_dismissal:delete": (w) => {
    const { id } = repeats.dismissRepeat(w.db, w.actor, { property_id: w.pid, phrase: "light bulbs", note: "monthly" });
    return {
      write: () => {
        repeats.undismissRepeat(w.db, w.actor, id);
        return { entityId: id, changes: { property_id: w.pid, phrase: "light bulbs", note: "monthly" } };
      },
      state: () => repeatPhrases(w),
      describe: () => 'Stop flagging "light bulbs" on invoices again',
    };
  },

  "possible_duplicate_dismissal:create": (w) => {
    const ids = [w.add().id, w.add().id];
    return {
      write: () => {
        scan.dismissPossibleDuplicates(w.db, w.actor, { ids });
        return { entityId: null, changes: { ids, pairs: [ids] } };
      },
      state: () => scan.possibleDuplicateGroups(w.db, { today: TODAY }),
      describe: () => "Show it as a possible duplicate again",
    };
  },
  "possible_duplicate_dismissal:delete": (w) => {
    const ids = [w.add().id, w.add().id];
    scan.dismissPossibleDuplicates(w.db, w.actor, { ids });
    return {
      write: () => {
        scan.restorePossibleDuplicates(w.db, w.actor, { ids });
        return { entityId: null, changes: { ids, removed: 1 } };
      },
      state: () => scan.possibleDuplicateGroups(w.db, { today: TODAY }),
      describe: () => "Mark it as not a duplicate again",
    };
  },

  "owner_stay_dismissal:create": (w) => ({
    write: () => {
      const { id } = occ.dismissCandidate(w.db, w.actor, { property_id: w.pid, ...STAY });
      return { entityId: id, changes: { property_id: w.pid, ...STAY } };
    },
    state: () => notStays(w),
    describe: () => "Suggest it again",
  }),
  "owner_stay_dismissal:delete": (w) => {
    const { id } = occ.dismissCandidate(w.db, w.actor, { property_id: w.pid, ...STAY });
    return {
      write: () => {
        occ.undismissCandidate(w.db, w.actor, id!);
        return { entityId: id, changes: { property_id: w.pid, ...STAY } };
      },
      state: () => notStays(w),
      describe: () => "Mark it as not a stay again",
    };
  },
  "occupancy_calendar_keep:create": (w) => {
    differingMonth(w);
    return {
      write: () => {
        const { id } = occ.keepOccupancyNumbers(w.db, w.actor, { property_id: w.pid, month: "2026-09" }, TODAY);
        return { entityId: id, changes: { property_id: w.pid, month: "2026-09", note: "" } };
      },
      state: () => kept(w),
      describe: () => "Ask about the month again",
    };
  },
  "occupancy_calendar_keep:delete": (w) => {
    differingMonth(w);
    const { id } = occ.keepOccupancyNumbers(w.db, w.actor, { property_id: w.pid, month: "2026-09" }, TODAY);
    return {
      write: () => {
        occ.unkeepOccupancyNumbers(w.db, w.actor, id);
        return { entityId: id, changes: { property_id: w.pid, month: "2026-09", note: "" } };
      },
      state: () => kept(w),
      describe: () => "Keep the saved guest nights for 2026-09 again",
    };
  },
};

describe.each(Object.keys(CASES))("%s", (pair) => {
  const run = (rewrite: boolean) => {
    const w = world();
    const c = CASES[pair]!(w);
    const earlier = c.state();
    const today = c.write();
    expect(c.state()).not.toEqual(earlier);
    const entry = w.last(pair);
    if (rewrite)
      w.db
        .update(schema.auditLog)
        .set({ entityId: today.entityId, changes: today.changes })
        .where(eq(schema.auditLog.id, entry.id))
        .run();
    else expect(entry.undo).toBe(c.describe());
    expect(undoAudit(w.db, w.actor, entry.id).did).toBe(c.describe());
    expect(c.state()).toEqual(earlier);
  };
  it("undo puts it back as it was", () => run(false));
  it("a row already in the log, in today's shape, still undoes", () => run(true));
});

/** Audited, and deliberately without an Undo. */
const NOT_UNDOABLE = [
  "api_key:create",
  "api_key:revoke",
  "attachment:create",
  "attachment:delete",
  "attachment:update",
  "audit:undo",
  "backup:export",
  "backup:restore",
  "calendar_feed:create",
  "calendar_feed:delete",
  "calendar_feed:sync",
  "calendar_feed:update",
  "calendar_history:delete",
  "calendar_history:import",
  "category:delete",
  "download:export",
  "files:export",
  "grist:import",
  "import_profile:create",
  "import_profile:delete",
  "import_profile:update",
  "invite:create",
  "invite:restore",
  "invite:revoke",
  "manager_check:acknowledge",
  "manager_check:unacknowledge",
  "manager_document:create",
  "manager_document:delete",
  "manager_document:update",
  "manager_statement:import",
  "membership:create",
  "membership:delete",
  "membership:update",
  "owner_stay:update",
  "pending_upload:create",
  "pending_upload:delete",
  "portfolio:create",
  "portfolio:update",
  "portfolio:view",
  "preparer_package:export",
  "property:create",
  "recurring_series:backfill",
  "recurring_series:delete",
  "state_tax_filing:create",
  "state_tax_filing:delete",
  "tax_year:update",
  "transaction:airbnb_import",
  "transaction:stripe_import",
  "user:change_password",
  "user:create",
  "user:delete",
  "user:login",
  "user:login_sso",
  "user:update",
  "user_settings:update",
];

describe("every audited pair", () => {
  const declared = Object.entries(AUDITS);

  it("is swept above, or listed here as not undoable", () => {
    const pairs = (undoable: boolean) =>
      declared
        .filter(([, reverse]) => !!reverse === undoable)
        .map(([pair]) => pair)
        .sort();
    expect(pairs(true)).toEqual(Object.keys(CASES).sort());
    expect(pairs(false)).toEqual([...NOT_UNDOABLE].sort());
  });

  it.each(NOT_UNDOABLE)("offers no undo for %s", (pair) => {
    const [entity, action] = pair.split(":") as [string, string];
    const w = world();
    const row = { id: 0, entity, action, entity_id: 1, changes: { name: ["a", "b"], ids: [1] } };
    expect(annotate(w.db, [row])[0]!.undo).toBeNull();
  });
});

/** Never run: the type checker proves a write can't audit a pair nobody declared. */
export function _undeclared(w: World) {
  // @ts-expect-error no such entity
  audit(w.db, w.actor, "create", "frobnicator", 1);
  // @ts-expect-error a declared entity, but not this action on it
  audit(w.db, w.actor, "frobnicate", "transaction", 1);
  const either = "transaction" as "transaction" | "category";
  // @ts-expect-error declared for entries, not for categories
  audit(w.db, w.actor, "bulk_create", either, 1);
}

describe("restorable fields", () => {
  it.each([
    ["entry", transactionPatch, ledger.RESTORABLE_ENTRY_FIELDS, ledger.ENTRY_FIELDS_NOT_RESTORED],
    ["category", cats.categoryInput, cats.RESTORABLE_CATEGORY_FIELDS, []],
    ["property", props.propertyInput, props.RESTORABLE_PROPERTY_FIELDS, []],
    ["occupancy", rental.occupancyInput, rental.RESTORABLE_OCCUPANCY_FIELDS, rental.OCCUPANCY_FIELDS_NOT_RESTORED],
    ["recurring bill", recurring.seriesPatch, recurring.RESTORABLE_SERIES_FIELDS, []],
  ] as const)("account for every writable %s field", (_name, input, restored, leftOut) => {
    expect([...restored, ...leftOut].sort()).toEqual(Object.keys(input.shape).sort());
  });
});

describe("undo", () => {
  const edited = () => {
    const w = world();
    const t = w.add();
    ledger.updateTransaction(w.db, w.actor, t.id, { vendor: "Costco" });
    return { ...w, t, entry: w.last("transaction:update") };
  };

  it("happens once, and is itself in the history", () => {
    const { db, actor, entry, last } = edited();
    undoAudit(db, actor, entry.id);
    expect(() => undoAudit(db, actor, entry.id)).toThrow(/already undone/);
    expect(last("audit:undo")).toMatchObject({ entity_id: entry.id, undo: null });
    expect(annotate(db, listAudit(db, { limit: 50 })).find((r) => r.id === entry.id)!.undone).toBe(true);
  });

  it("is refused for a login that can't write", () => {
    const { db, actor, entry, t } = edited();
    expect(() => undoAudit(db, { ...actor, canWrite: false }, entry.id)).toThrow(/read-only/);
    expect(ledger.getTransaction(db, t.id).vendor).toBe("Costco");
  });

  it("can't see another portfolio's change", () => {
    const { db, actor, entry, t } = edited();
    expect(() => inPortfolio(2, () => undoAudit(db, actor, entry.id))).toThrow(/Audit entry not found/);
    expect(ledger.getTransaction(db, t.id).vendor).toBe("Costco");
  });

  it("offers nothing for rows it can't put back", () => {
    const w = world();
    const offered = (entity: string, action: string, entity_id: number | null, changes: unknown) =>
      annotate(w.db, [{ id: 0, entity, action, entity_id, changes }])[0]!.undo;
    // from before recurring bills were stored: the bill is named by a text key
    expect(offered("recurring_dismissal", "delete", 1, { key: "power|co", month: "2026-02" })).toBeNull();
    // a category merge names no single entry
    expect(offered("transaction", "update", null, { category: ["A", "B"], transactions: [1] })).toBeNull();
    // a pair this version no longer writes
    expect(offered("widget", "polish", 1, null)).toBeNull();
  });
});

describe("undoing a subcategory rename or removal puts the saved subcategories back (#90)", () => {
  // Everything the Categories page shows for Utilities' subcategories: names, how many entries, receipt rules.
  const shown = ({ db, category }: World) =>
    cats
      .listSubcategories(db)
      .filter((s) => s.category_id === category("Utilities").id)
      .map(({ name, count, receipt_policy, receipt_min }) => ({ name, count, receipt_policy, receipt_min }));
  const rule = (w: World, name: string, receipt_policy: string, receipt_min?: number) =>
    cats.setSubcategoryReceiptRule(w.db, w.actor, { category: "Utilities", name, receipt_policy, receipt_min });
  const use = (w: World, subcategory: string, n = 1) =>
    Array.from({ length: n }, () => w.add(-10, { category: "Utilities", subcategory }).id);
  const undoLast = (w: World, pair: string) => undoAudit(w.db, w.actor, w.last(pair).id);
  const receiptNeeded = (w: World, id: number) =>
    ledger.listTransactions(w.db, {}).items.find((t) => t.id === id)!.needs_receipt;

  it("renaming onto a name only used on entries: both rules as they were", () => {
    const w = world();
    use(w, "Electric", 2);
    const power = use(w, "Power")[0]!;
    rule(w, "Electric", "never");
    const before = shown(w);
    const powerNeeded = receiptNeeded(w, power);
    cats.renameSubcategory(w.db, w.actor, { category: "Utilities", from: "Electric", to: "Power" });
    undoLast(w, "subcategory:rename");
    expect(shown(w)).toEqual(before);
    expect(receiptNeeded(w, power)).toBe(powerNeeded);
  });

  it("renaming onto another saved name with its own rule: both rules as they were", () => {
    const w = world();
    use(w, "Gas", 2);
    use(w, "Propane");
    rule(w, "Gas", "never");
    rule(w, "Propane", "threshold", 40);
    const before = shown(w);
    cats.renameSubcategory(w.db, w.actor, { category: "Utilities", from: "Gas", to: "Propane" });
    undoLast(w, "subcategory:rename");
    expect(shown(w)).toEqual(before);
  });

  it("renaming to a new name: the new name isn't left saved", () => {
    const w = world();
    use(w, "Gas", 2);
    rule(w, "Gas", "threshold", 25);
    const before = shown(w);
    cats.renameSubcategory(w.db, w.actor, { category: "Utilities", from: "Gas", to: "Natural gas" });
    undoLast(w, "subcategory:rename");
    expect(shown(w)).toEqual(before);
  });

  it("renaming to a new name that an entry has used since: it stays, with the category's rule", () => {
    const w = world();
    use(w, "Gas");
    rule(w, "Gas", "never");
    cats.renameSubcategory(w.db, w.actor, { category: "Utilities", from: "Gas", to: "Natural gas" });
    const rename = w.last("subcategory:rename").id;
    use(w, "Natural gas");
    undoAudit(w.db, w.actor, rename);
    expect(shown(w)).toEqual([
      { name: "Gas", count: 1, receipt_policy: "never", receipt_min: null },
      { name: "Natural gas", count: 1, receipt_policy: null, receipt_min: null },
    ]);
  });

  it("changing only the spelling: the rule as it was", () => {
    const w = world();
    use(w, "gas", 2);
    rule(w, "gas", "never");
    const before = shown(w);
    cats.renameSubcategory(w.db, w.actor, { category: "Utilities", from: "gas", to: "Gas" });
    undoLast(w, "subcategory:rename");
    expect(shown(w)).toEqual(before);
  });

  it("removing a subcategory with a receipt rule: it comes back with the rule", () => {
    const w = world();
    use(w, "Gas", 2);
    use(w, "Propane");
    rule(w, "Gas", "threshold", 30);
    const before = shown(w);
    cats.removeSubcategory(w.db, w.actor, { category: "Utilities", name: "Gas", move_to: "Propane" });
    undoLast(w, "subcategory:delete");
    expect(shown(w)).toEqual(before);
  });

  it("an entry from before the saved rows were recorded still undoes as it did", () => {
    const w = world();
    const ids = use(w, "Gas", 2);
    rule(w, "Gas", "never");
    cats.renameSubcategory(w.db, w.actor, { category: "Utilities", from: "Gas", to: "Propane" });
    const entry = w.last("subcategory:rename");
    w.db
      .update(schema.auditLog)
      .set({ changes: { category: "Utilities", from: "Gas", to: "Propane", transactions: ids } })
      .where(eq(schema.auditLog.id, entry.id))
      .run();
    undoAudit(w.db, w.actor, entry.id);
    // entries back on Gas, saved again without its rule; Propane keeps the moved row (the old behaviour)
    expect(shown(w)).toEqual([
      { name: "Gas", count: 2, receipt_policy: null, receipt_min: null },
      { name: "Propane", count: 0, receipt_policy: "never", receipt_min: null },
    ]);

    cats.removeSubcategory(w.db, w.actor, { category: "Utilities", name: "Gas" });
    const removal = w.last("subcategory:delete");
    w.db
      .update(schema.auditLog)
      .set({ changes: { category: "Utilities", name: "Gas", moved_to: null, transactions: ids } })
      .where(eq(schema.auditLog.id, removal.id))
      .run();
    undoAudit(w.db, w.actor, removal.id);
    expect(shown(w)[0]).toEqual({ name: "Gas", count: 2, receipt_policy: null, receipt_min: null });
  });
});

describe("undoing a property change puts its web address back (#90)", () => {
  it("with its name", () => {
    const w = world();
    const before = props.getProperty(w.db, w.pid);
    props.updateProperty(w.db, w.actor, w.pid, { name: "Beach House", slug: "beach-house" });
    undoAudit(w.db, w.actor, w.last("property:update").id);
    expect(props.getProperty(w.db, w.pid)).toEqual(before);
  });

  it("when it was the only change", () => {
    const w = world();
    const before = props.getProperty(w.db, w.pid);
    props.updateProperty(w.db, w.actor, w.pid, { slug: "beach-house" });
    const entry = w.last("property:update");
    expect(entry.undo).toBe("Put back slug on the property");
    undoAudit(w.db, w.actor, entry.id);
    expect(props.getProperty(w.db, w.pid)).toEqual(before);
  });

  it("is refused, changing nothing, once another property has taken the old address", () => {
    const w = world();
    const { slug } = props.getProperty(w.db, w.pid);
    props.updateProperty(w.db, w.actor, w.pid, { name: "Beach House", slug: "beach-house" });
    const entry = w.last("property:update");
    props.createProperty(w.db, w.actor, { name: "Other", slug });
    const after = props.getProperty(w.db, w.pid);
    expect(() => undoAudit(w.db, w.actor, entry.id)).toThrow(/Another property already uses that web address/);
    expect(props.getProperty(w.db, w.pid)).toEqual(after);
    expect(annotate(w.db, listAudit(w.db, { limit: 50 })).find((r) => r.id === entry.id)!.undone).toBe(false);
  });
});
