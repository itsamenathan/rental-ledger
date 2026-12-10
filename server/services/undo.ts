/**
 * Undo a change from the audit log. How to reverse each kind of entry is declared by the module that writes it
 * (`reversal.ts`, collected in `audit-registry.ts`); this runs the reversal, then writes an "undo" entry pointing at the
 * original so it can't be undone twice.
 */
import { and, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import type { DB } from "../db.ts";
import { tx } from "../db.ts";
import { auditLog, transactions } from "../db/schema.ts";
import { currentPortfolioId } from "../portfolio.ts";
import { audit, AppError, badRequest, notFound, requireWrite, type Actor } from "../context.ts";
import { txInPortfolio } from "./ledger.ts";
import { auditFilters, listAudit } from "./audit.ts";
import { AUDITS } from "./audit-registry.ts";
import type { Audits, Reversal } from "./reversal.ts";

type Changes = Record<string, unknown>;

/** How to reverse an audit entry, as the module that wrote it says, or null if it can't be undone. */
function plan(r: { entity: string; action: string; entityId: number | null; changes: unknown }): Reversal | null {
  const reverse = (AUDITS as Audits)[`${r.entity}:${r.action}`];
  return reverse?.({ entityId: r.entityId, changes: (r.changes ?? {}) as Changes }) ?? null;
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
          .where(and(txInPortfolio(db), isNull(transactions.deletedAt), inArray(transactions.id, candidates)))
          .all()
          .map((row) => row.id)
      : [],
  );
  return rows.map((r, i) => {
    const p = plan({ ...r, entityId: r.entity_id });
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
