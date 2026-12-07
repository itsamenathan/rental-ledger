/**
 * Today's date where the owner lives. The ledger's dates are calendar days with no time zone, so "today" (a bill that's
 * due, a quarter that's overdue, a month that has ended) must be the owner's day, not UTC's: in Colorado, UTC turns
 * to tomorrow at 5 pm. Node reads the zone from `TZ` (e.g. `TZ=America/Denver`; README), UTC when unset.
 */
const pad = (n: number) => String(n).padStart(2, "0");

/** YYYY-MM-DD in the server's local time zone. */
export function localToday(now = new Date()) {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** YYYY-MM in the server's local time zone. */
export const localMonth = (now = new Date()) => localToday(now).slice(0, 7);
