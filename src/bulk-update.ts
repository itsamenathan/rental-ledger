import { api } from "./api.ts";
import type { useToast } from "./hooks.ts";

/** An entry as it was before a bulk change, from the server (`bulkUpdate` in ledger.ts): every field change history
 * can put back, `refund: true` and `expected_updated_at`. */
export type BulkBefore = { id: number } & Record<string, unknown>;

/** The same change to several entries; returns what they were, for Undo. */
export async function bulkUpdate(ids: number[], patch: Record<string, unknown>): Promise<BulkBefore[]> {
  const r = await api<{ before: BulkBefore[] }>("transactions/bulk-update", { method: "POST", json: { ids, patch } });
  return r.before;
}

/** A toast's Undo for a bulk change: puts every entry back as it was, in one go (refused if one changed since). */
export function undoAction(before: BulkBefore[], toast: ReturnType<typeof useToast>, onChanged: () => void) {
  return {
    label: "Undo",
    run: () =>
      void api("transactions/bulk-update", {
        method: "POST",
        json: { changes: before.map(({ id, ...patch }) => ({ id, patch })) },
      }).then(onChanged, (e: Error) => toast({ text: e.message, kind: "error" })),
  };
}
