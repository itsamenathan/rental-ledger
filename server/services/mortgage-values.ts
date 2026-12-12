// Round each month's interest once, just as on a monthly statement.
export function project(balance: number, rate: number, payment: number, month: string) {
  let months = 0,
    interest_cents = 0;
  while (balance > 0) {
    const interest = Math.round((balance * rate) / 1200);
    if (payment <= interest) return null;
    if (interest === 0) {
      months += Math.ceil(balance / payment);
      break;
    }
    // Skip successive months with identical rounded interest on very small payments.
    const principal = payment - interest;
    const threshold = Math.ceil(((interest - 0.5) * 1200) / rate);
    const count = Math.max(1, Math.floor((balance - threshold) / principal) + 1);
    balance -= principal * count;
    interest_cents += interest * count;
    months += count;
  }
  const end = Number(month.slice(0, 4)) * 12 + Number(month.slice(5)) - 1 + months;
  return { months, interest_cents, payoff_month: Math.floor(end / 12) + "-" + String((end % 12) + 1).padStart(2, "0") };
}
export function rankPayments<T extends { date: string; amount_cents: number }>(rows: T[], date: string, total: number) {
  const distance = (r: T) => Math.abs(Date.parse(r.date) - Date.parse(date));
  return [...rows].sort(
    (a, b) => Number(b.amount_cents === total) - Number(a.amount_cents === total) || distance(a) - distance(b),
  );
}
