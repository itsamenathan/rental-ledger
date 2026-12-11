/**
 * What a module that audits a write says about undoing it. Each such module exports its `entity:action` pairs (a
 * `…Audits` object): a handler that reads the row's `changes`, or null for "not undoable". `audit-registry.ts` collects them
 * and `audit()` only takes a pair declared there, so a new write has to say which it is.
 *
 * A handler reads rows already in people's logs as well as new ones: if a payload changes, keep reading the old shape.
 * Reverse through the service functions, so the reversal is validated, permission-checked and audited like any change.
 */
import type { Actor } from "../context.ts";
import type { DB } from "../db.ts";

export interface Reversal {
  /** Shown on the button's confirmation, e.g. "Put back amount, vendor on transaction #12" */
  describe: string;
  run: (db: DB, actor: Actor) => void;
}

export interface AuditedRow {
  /** the entity's id, not the audit row's */
  entityId: number | null;
  changes: Record<string, unknown>;
}

/** How to reverse one audit row, or null if this row can't be. */
export type Reverse = (row: AuditedRow) => Reversal | null;

export type Audits = Record<`${string}:${string}`, Reverse | null>;

/**
 * The reversal of a field edit (`context.diff`): write back the earlier value of each field we can, or null if the row
 * changed none of them. `where` finishes "Put back amount, vendor …".
 */
/** Field names as the screen says them, for "Put back …". */
const FIELD_WORDS: Record<string, string> = { vendor: "payee" };

export function putBack(
  changes: Record<string, unknown>,
  fields: readonly string[],
  where: string,
  write: (db: DB, actor: Actor, patch: Record<string, unknown>) => void,
): Reversal | null {
  const patch = Object.fromEntries(
    Object.entries(changes as Record<string, [unknown, unknown]>)
      .filter(([k]) => fields.includes(k))
      .map(([k, [before]]) => [k, before]),
  );
  const names = Object.keys(patch).map((k) => FIELD_WORDS[k] ?? k);
  return names.length
    ? { describe: `Put back ${names.join(", ")} ${where}`, run: (db, actor) => write(db, actor, patch) }
    : null;
}

/** The undo entry itself, written by `undo.ts`. */
export const undoAudits = { "audit:undo": null } satisfies Audits;
