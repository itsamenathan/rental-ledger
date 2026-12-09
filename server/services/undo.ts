/**
 * Undo a change from the audit log. Each supported entry is reversed with the normal service functions (so the
 * reversal is itself validated and audited), then an "undo" entry is written pointing at the original so it can't
 * be undone twice.
 */
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { DB } from "../db.ts";
import { tx } from "../db.ts";
import {
  auditLog,
  occupancy,
  recurringDismissals,
  recurringSeries,
  subcategories,
  transactions,
} from "../db/schema.ts";
import { currentPortfolioId } from "../portfolio.ts";
import { audit, AppError, badRequest, notFound, requireWrite, type Actor } from "../context.ts";
import * as ledger from "./ledger.ts";
import { auditFilters, listAudit } from "./audit.ts";
import { deleteOccupancy, upsertOccupancy } from "./rental.ts";
import { deleteSeries, dismiss, undismiss, updateSeries } from "./recurring.ts";
import { dismissPossibleDuplicates, restorePossibleDuplicates } from "./duplicate-scan.ts";
import { dismissRepeat, repeatDismissalExists, undismissRepeat } from "./invoice-repeats.ts";
import { addReceiptExclusion, listReceiptExclusions, removeReceiptExclusion } from "./receipts.ts";
import { setSubcategoryReceiptRule } from "./categories.ts";
import { addOwnerStay, deleteOwnerStay } from "./owner-stays.ts";
import {
  dismissCandidate,
  keepOccupancyNumbers,
  undismissCandidate,
  unkeepOccupancyNumbers,
} from "./occupancy-calendar.ts";

type Row = typeof auditLog.$inferSelect;
type Changes = Record<string, unknown>;
type Diff = Record<string, [unknown, unknown]>;

const TX_FIELDS = [
  "date",
  "amount",
  "category_id",
  "subcategory",
  "vendor",
  "allocation",
  "description",
  "account",
  "reference",
  "needs_review",
  "review_note",
  "possible_depreciation",
  "depreciation_note",
  "property_id",
  "recurring_id",
];
const CATEGORY_FIELDS = [
  "name",
  "kind",
  "default_allocation",
  "description",
  "sort_order",
  "archived",
  "receipt_policy",
  "receipt_min",
];
const PROPERTY_FIELDS = [
  "name",
  "address",
  "city",
  "state",
  "zip",
  "property_type",
  "notes",
  "archived",
  "state_tax_location_id",
];
const OCCUPANCY_FIELDS = ["nights_available", "nights_booked", "owner_nights", "check_ins", "notes"];

/** The "before" side of a field diff, limited to fields we can write back. */
const before = (d: Diff, fields: string[]) =>
  Object.fromEntries(
    Object.entries(d)
      .filter(([k]) => fields.includes(k))
      .map(([k, [b]]) => [k, b]),
  );

interface Plan {
  /** Shown on the button's confirmation, e.g. "Put back amount -50.00 → -42.50" */
  describe: string;
  run: (db: DB, actor: Actor) => void;
}

/** How to reverse an audit entry, or null if it can't be undone. */
function plan(r: Row): Plan | null {
  const c = (r.changes ?? {}) as Changes;
  const id = r.entityId;
  const ids = (c.ids ?? c.transactions) as number[] | undefined;

  switch (`${r.entity}:${r.action}`) {
    case "transaction:update": {
      if (!id) return null;
      const patch = before(c as Diff, TX_FIELDS);
      if (!Object.keys(patch).length) return null;
      return {
        describe: `Put back ${Object.keys(patch).join(", ")} on transaction #${id}`,
        // refund:true skips the sign check: we're restoring values that were valid before
        run: (db, a) => ledger.updateTransaction(db, a, id, { ...patch, refund: true }),
      };
    }
    case "transaction:create":
      return id ? { describe: `Delete transaction #${id}`, run: (db, a) => ledger.deleteTransaction(db, a, id) } : null;
    case "transaction:delete":
      return id
        ? { describe: `Restore transaction #${id}`, run: (db, a) => ledger.restoreTransaction(db, a, id) }
        : null;
    case "transaction:restore":
      return id
        ? { describe: `Delete transaction #${id} again`, run: (db, a) => ledger.deleteTransaction(db, a, id) }
        : null;
    case "transaction:bulk_create":
      return ids?.length
        ? {
            describe: `Delete the ${ids.length} transaction(s) that were added`,
            run: (db, a) => {
              const live = db
                .select({ id: transactions.id })
                .from(transactions)
                .where(and(inArray(transactions.id, ids), isNull(transactions.deletedAt)))
                .all();
              // Deleting a payout fee also deletes its add-back, which may be next on the list.
              const gone = new Set<number>();
              for (const t of live)
                if (!gone.has(t.id)) {
                  const r = ledger.deleteTransaction(db, a, t.id);
                  if (r.partner_id) gone.add(r.partner_id);
                  for (const linked of r.linked_ids ?? []) gone.add(linked);
                }
            },
          }
        : null;

    case "category:update": {
      if (!id) return null;
      const patch = before(c as Diff, CATEGORY_FIELDS);
      return Object.keys(patch).length
        ? {
            describe: `Put back ${Object.keys(patch).join(", ")} on the category`,
            run: (db, a) => ledger.updateCategory(db, a, id, patch),
          }
        : null;
    }
    case "category:create":
      return id
        ? { describe: "Delete the category (only if unused)", run: (db, a) => ledger.deleteCategory(db, a, id) }
        : null;
    case "property:update": {
      if (!id) return null;
      const patch = before(c as Diff, PROPERTY_FIELDS);
      return Object.keys(patch).length
        ? {
            describe: `Put back ${Object.keys(patch).join(", ")} on the property`,
            run: (db, a) => ledger.updateProperty(db, a, id, patch),
          }
        : null;
    }

    case "subcategory:rename":
    case "subcategory:delete": {
      const name = (r.action === "rename" ? c.from : c.name) as string | undefined;
      if (!name || !id || !Array.isArray(c.transactions)) return null;
      const txIds = c.transactions as number[];
      return {
        describe: `Set ${txIds.length} transaction(s) back to subcategory "${name}"`,
        run: (db, a) => {
          requireWrite(a);
          if (txIds.length)
            db.update(transactions)
              .set({ subcategory: name, updatedBy: a.user.id, updatedAt: sql`strftime('%Y-%m-%dT%H:%M:%fZ','now')` })
              .where(inArray(transactions.id, txIds))
              .run();
          const saved = db
            .select({ id: subcategories.id })
            .from(subcategories)
            .where(and(eq(subcategories.categoryId, id), eq(sql`lower(${subcategories.name})`, name.toLowerCase())))
            .get();
          if (!saved) db.insert(subcategories).values({ categoryId: id, name }).run();
          audit(db, a, "update", "transaction", null, { subcategory: name, transactions: txIds });
        },
      };
    }
    case "subcategory:create":
      return id && typeof c.name === "string"
        ? {
            describe: `Remove saved subcategory "${c.name}"`,
            run: (db, a) => {
              requireWrite(a);
              db.delete(subcategories)
                .where(and(eq(subcategories.categoryId, id), eq(subcategories.name, c.name as string)))
                .run();
              audit(db, a, "delete", "subcategory", id, { name: c.name });
            },
          }
        : null;

    case "occupancy:create":
      return id ? { describe: "Delete that month's occupancy", run: (db, a) => deleteOccupancy(db, a, id) } : null;
    case "occupancy:update": {
      if (!id) return null;
      const patch = before(c as Diff, OCCUPANCY_FIELDS);
      return Object.keys(patch).length
        ? {
            describe: `Put back ${Object.keys(patch).join(", ")} for the month`,
            run: (db, a) => {
              const cur = db.select().from(occupancy).where(eq(occupancy.id, id)).get();
              if (!cur) throw notFound("Occupancy month");
              upsertOccupancy(db, a, {
                property_id: cur.propertyId,
                month: cur.month,
                nights_available: cur.nightsAvailable,
                nights_booked: cur.nightsBooked,
                owner_nights: cur.ownerNights,
                check_ins: cur.checkIns,
                notes: cur.notes,
                ...patch,
              });
            },
          }
        : null;
    }
    case "occupancy:delete":
      return typeof c.month === "string"
        ? {
            describe: `Re-create occupancy for ${c.month}`,
            run: (db, a) => upsertOccupancy(db, a, { ...c, property_id: c.property_id }),
          }
        : null;

    case "recurring_dismissal:create":
      return id
        ? {
            describe: "Flag it again",
            run: (db, a) => {
              if (
                db
                  .select({ id: recurringDismissals.id })
                  .from(recurringDismissals)
                  .where(eq(recurringDismissals.id, id))
                  .get()
              )
                undismiss(db, a, id);
            },
          }
        : null;
    case "subcategory:update": {
      // a subcategory receipt rule change: {name, receipt_policy: [before, after], receipt_min: [before, after]}
      if (!id || typeof c.name !== "string" || !Array.isArray(c.receipt_policy)) return null;
      const [policy] = c.receipt_policy as [string | null, string | null];
      const [min] = (c.receipt_min ?? [null, null]) as [number | null, number | null];
      return {
        describe: `Put back the receipt rule on ${c.name}`,
        run: (db, a) =>
          setSubcategoryReceiptRule(db, a, {
            category: id,
            name: c.name,
            receipt_policy: policy ?? "inherit",
            receipt_min: min,
          }),
      };
    }
    case "receipt_exclusion:create":
      return typeof c.name === "string"
        ? {
            describe: `Ask for receipts for ${c.name} again`,
            run: (db, a) => {
              if (listReceiptExclusions(db).some((x) => x.id === id)) removeReceiptExclusion(db, a, id!);
            },
          }
        : null;
    case "receipt_exclusion:delete":
      return typeof c.name === "string"
        ? {
            describe: `Stop asking for receipts for ${c.name} again`,
            run: (db, a) => addReceiptExclusion(db, a, { name: c.name, note: c.note ?? "" }),
          }
        : null;
    case "recurring_dismissal:delete":
      // Entries from before recurring bills were stored name the bill by a text key and can't be put back.
      return typeof c.series_id === "number" && typeof c.month === "string"
        ? {
            describe: "Mark it as fine again",
            run: (db, a) => dismiss(db, a, { series_id: c.series_id, month: c.month }),
          }
        : null;
    case "recurring_series:create":
      return id
        ? {
            describe: "Stop tracking it as a recurring bill (the entries stay)",
            run: (db, a) => {
              if (db.select({ id: recurringSeries.id }).from(recurringSeries).where(eq(recurringSeries.id, id)).get())
                deleteSeries(db, a, id);
            },
          }
        : null;
    case "recurring_series:update": {
      if (!id) return null;
      const patch = before(c as Diff, ["name", "cadence", "tracked"]);
      return Object.keys(patch).length
        ? {
            describe: `Put back ${Object.keys(patch).join(", ")} on the recurring bill`,
            run: (db, a) => updateSeries(db, a, id, patch),
          }
        : null;
    }

    case "owner_stay:create":
      return id ? { describe: "Delete that owner stay", run: (db, a) => deleteOwnerStay(db, a, id) } : null;
    case "owner_stay:delete":
      return typeof c.start_date === "string" && typeof c.end_date === "string"
        ? {
            describe: `Re-create the owner stay ${c.start_date} → ${c.end_date}`,
            run: (db, a) =>
              addOwnerStay(db, a, {
                property_id: c.property_id,
                start_date: c.start_date,
                end_date: c.end_date,
                kind: c.kind ?? null,
                note: c.note ?? "",
              }),
          }
        : null;
    case "invoice_repeat_dismissal:create":
      return id && typeof c.property_id === "number" && typeof c.phrase === "string"
        ? {
            describe: `Flag "${c.phrase}" on invoices again`,
            run: (db, a) => {
              if (repeatDismissalExists(db, id)) undismissRepeat(db, a, id);
            },
          }
        : null;
    case "invoice_repeat_dismissal:delete":
      return typeof c.phrase === "string"
        ? {
            describe: `Stop flagging "${c.phrase}" on invoices again`,
            run: (db, a) => dismissRepeat(db, a, { property_id: c.property_id, phrase: c.phrase, note: c.note ?? "" }),
          }
        : null;
    case "possible_duplicate_dismissal:create":
    case "possible_duplicate_dismissal:delete": {
      if (!Array.isArray(c.ids)) return null;
      const ids = c.ids as number[];
      return r.action === "create"
        ? {
            describe: "Show it as a possible duplicate again",
            run: (db, a) => restorePossibleDuplicates(db, a, { ids }),
          }
        : { describe: "Mark it as not a duplicate again", run: (db, a) => dismissPossibleDuplicates(db, a, { ids }) };
    }
    case "owner_stay_dismissal:create":
      return id ? { describe: "Suggest it again", run: (db, a) => undismissCandidate(db, a, id) } : null;
    case "owner_stay_dismissal:delete":
      return typeof c.start_date === "string"
        ? { describe: "Mark it as not a stay again", run: (db, a) => dismissCandidate(db, a, c) }
        : null;
    case "occupancy_calendar_keep:create":
      return id ? { describe: "Ask about the month again", run: (db, a) => unkeepOccupancyNumbers(db, a, id) } : null;
    case "occupancy_calendar_keep:delete":
      return typeof c.month === "string"
        ? {
            describe: `Keep the saved guest nights for ${c.month} again`,
            run: (db, a) =>
              keepOccupancyNumbers(db, a, { property_id: c.property_id, month: c.month, note: c.note ?? "" }),
          }
        : null;
  }
  return null;
}

function auditTransactionId(row: { entity: string; entity_id: number | null; changes: unknown }) {
  const changes = (row.changes ?? {}) as Changes;
  let id: unknown;
  if (row.entity === "transaction") {
    id = row.entity_id ?? (Array.isArray(changes.ids) && changes.ids.length === 1 ? changes.ids[0] : null);
  } else if (row.entity === "attachment") {
    id = Array.isArray(changes.transaction_id) ? changes.transaction_id[1] : changes.transaction_id;
  } else if (row.entity === "audit" && changes.entity === "transaction") {
    id = changes.entity_id;
  }
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** For the audit log screen: what undo would do, and whether it already happened. */
export function annotate<
  T extends { id: number; action: string; entity: string; entity_id: number | null; changes: unknown },
>(db: DB, rows: T[]) {
  const undone = new Set(
    db
      .select({ target: auditLog.entityId })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.action, "undo"),
          eq(auditLog.entity, "audit"),
          eq(auditLog.portfolioId, currentPortfolioId(db)),
        ),
      )
      .all()
      .map((r) => r.target),
  );
  const targetIds = rows.map(auditTransactionId);
  const candidates = [...new Set(targetIds.filter((id) => id != null))];
  const live = new Set(
    candidates.length
      ? db
          .select({ id: transactions.id })
          .from(transactions)
          .where(and(ledger.txInPortfolio(db), isNull(transactions.deletedAt), inArray(transactions.id, candidates)))
          .all()
          .map((row) => row.id)
      : [],
  );
  return rows.map((r, i) => {
    const p = plan({ ...r, entityId: r.entity_id } as unknown as Row);
    const id = targetIds[i];
    return {
      ...r,
      undo: p ? p.describe : null,
      undone: undone.has(r.id),
      transaction_id: id != null && live.has(id) ? id : null,
    };
  });
}

export function undoAudit(db: DB, actor: Actor, auditId: number) {
  requireWrite(actor);
  const row = db
    .select()
    .from(auditLog)
    .where(and(eq(auditLog.id, auditId), eq(auditLog.portfolioId, currentPortfolioId(db))))
    .get();
  if (!row) throw notFound("Audit entry");
  const already = db
    .select({ id: auditLog.id })
    .from(auditLog)
    .where(and(eq(auditLog.action, "undo"), eq(auditLog.entity, "audit"), eq(auditLog.entityId, auditId)))
    .get();
  if (already) throw badRequest("That change was already undone");
  const p = plan(row);
  if (!p) throw badRequest(`"${row.action} ${row.entity}" can't be undone automatically`);
  try {
    tx(db, () => {
      p.run(db, actor);
      audit(db, actor, "undo", "audit", auditId, { action: row.action, entity: row.entity, entity_id: row.entityId });
    });
  } catch (e) {
    if (e instanceof AppError) throw badRequest(`Couldn't undo: ${e.message}`);
    throw e;
  }
  return { ok: true, undone: auditId, did: p.describe };
}

export const auditListInput = z.object({
  ...auditFilters,
  entity: z.string().optional(),
  entity_id: z.coerce.number().int().optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(100),
  offset: z.coerce.number().int().min(0).default(0),
  hide_logins: z.preprocess((v) => (v === "true" ? true : v === "false" ? false : v), z.boolean()).optional(),
});

/** The audit log, each entry with what undo would do (the web app's History page). */
export function auditList(db: DB, raw: unknown) {
  return annotate(db, listAudit(db, auditListInput.parse(raw)));
}

export const recentChangesInput = z.object({
  ...auditFilters,
  limit: z.number().int().max(200).default(30),
  transaction_id: z.number().int().optional().describe("Only changes to this entry"),
});

/** Recent changes for agents: who (email, key name) instead of ids, and what undo would do. */
export function recentChanges(db: DB, raw: unknown) {
  const { transaction_id, ...filters } = recentChangesInput.parse(raw);
  return annotate(
    db,
    listAudit(db, { ...filters, entity: transaction_id ? "transaction" : undefined, entity_id: transaction_id }),
  ).map(({ user_id: _u, api_key_id: _k, user_email, api_key_name, ...r }) => ({
    ...r,
    user: user_email,
    api_key: api_key_name,
  }));
}
