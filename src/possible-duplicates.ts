import { useEffect, useState } from "react";
import { api, qs, type Transaction } from "./api.ts";

/** Entries that look like one about to be added (`GET /api/transactions/similar`, and the Manager review's rows). */
export interface Lookalikes {
  /** how many days either side of the date count */
  days: number;
  /** every match; `items` holds the nearest few */
  total: number;
  items: Transaction[];
}

/** Wait this long after the last keystroke before asking the server. */
const PAUSE_MS = 350;

/**
 * The possible duplicates of the entry being typed: nothing until there's a full date and an amount, and only an
 * answer for exactly what is on screen now (never a previous amount's, nor one from before a "Save & add another").
 * A failed lookup (offline, a refused property) is simply no warning. `rev` changing asks again, e.g. after a match
 * was edited or deleted.
 */
export function usePossibleDuplicates(
  q: { propertyId: number; date: string; amount: number; rev?: number } | null,
): Lookalikes | null {
  const key =
    q && q.amount && /^\d{4}-\d{2}-\d{2}$/.test(q.date)
      ? `transactions/similar${qs({ property_id: q.propertyId, date: q.date, amount: q.amount.toFixed(2) })}`
      : null;
  const rev = q?.rev ?? 0;
  const [result, setResult] = useState<{ key: string; data: Lookalikes } | null>(null);
  // With nothing to look up, forget the last answer: typing the same amount again must ask again.
  if (!key && result) setResult(null);
  useEffect(() => {
    if (!key) return;
    let live = true;
    const timer = setTimeout(() => {
      api<Lookalikes>(key)
        .then((data) => live && setResult({ key, data }))
        .catch(() => {});
    }, PAUSE_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [key, rev]);
  return result && result.key === key && result.data.total > 0 ? result.data : null;
}
