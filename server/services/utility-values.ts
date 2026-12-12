export function sum(values: (number | null)[]) {
  const present = values.filter((x) => x !== null);
  return present.length ? present.reduce((a, b) => a + b, 0) : null;
}
export function metrics(
  usage: number | null,
  bill_cents: number | null,
  previous: number | null,
  linked: number | null,
) {
  return {
    rate: usage !== null && usage > 0 && bill_cents !== null ? bill_cents / 100 / usage : null,
    change: usage !== null && previous !== null ? Number((usage - previous).toFixed(10)) : null,
    mismatch: linked !== null && linked !== bill_cents,
  };
}
export function rankBills<T extends { date: string; bill_cents: number; subcategory: string | null }>(
  rows: T[],
  month: string,
  name: string,
  bill?: number | null,
) {
  const middle = Date.parse(month + "-15");
  const score = (x: T) =>
    Number(x.bill_cents === bill) * 2 + Number(x.subcategory?.toLowerCase() === name.toLowerCase());
  return rows.sort(
    (a, b) => score(b) - score(a) || Math.abs(Date.parse(a.date) - middle) - Math.abs(Date.parse(b.date) - middle),
  );
}

export function linkedBill(
  bill: number | null,
  previousId: number | null,
  payment: { id: number; bill_cents: number } | null,
) {
  return payment && payment.id !== previousId && bill === null ? payment.bill_cents : bill;
}
