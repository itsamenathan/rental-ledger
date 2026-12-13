export function sum(values: (number | null)[]) {
  const present = values.filter((x) => x !== null);
  return present.length ? present.reduce((a, b) => a + b, 0) : null;
}

/** A linked payment that isn't the amount typed for the bill. */
export function mismatch(amount: number | null, linked: number | null) {
  return linked !== null && linked !== amount;
}

/**
 * Suggested payments, best first: the amount typed for the bill (exact), then a subcategory named like the bill or
 * one of the utilities on it, then the date closest to the middle of the month.
 */
export function rankBills<T extends { date: string; amount_cents: number; subcategory: string | null }>(
  rows: T[],
  month: string,
  names: string[],
  amount?: number | null,
) {
  const middle = Date.parse(month + "-15");
  const wanted = names.map((x) => x.toLowerCase());
  const score = (x: T) =>
    Number(amount != null && x.amount_cents === amount) * 2 +
    Number(!!x.subcategory && wanted.includes(x.subcategory.toLowerCase()));
  return rows.sort(
    (a, b) => score(b) - score(a) || Math.abs(Date.parse(a.date) - middle) - Math.abs(Date.parse(b.date) - middle),
  );
}

/** Linking a payment to a blank amount fills it in once; a typed amount stays. */
export function linkedAmount(
  amount: number | null,
  previousId: number | null,
  payment: { id: number; amount_cents: number } | null,
) {
  return payment && payment.id !== previousId && amount === null ? payment.amount_cents : amount;
}

/** Two bills that both cover a utility in one month would count its cost twice. */
export function billConflict(
  bills: { id: number; name: string; covers: number[] }[],
  utilities: { id: number; name: string }[],
  billed: Set<number>,
) {
  const on = bills.filter((b) => billed.has(b.id));
  for (const [i, a] of on.entries())
    for (const b of on.slice(i + 1)) {
      const shared = a.covers.find((id) => b.covers.includes(id));
      if (shared !== undefined)
        return `"${a.name}" and "${b.name}" both cover ${utilities.find((x) => x.id === shared)?.name ?? "a utility"}`;
    }
  return null;
}
