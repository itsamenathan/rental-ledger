/**
 * What the month review says about each check (manager-match.ts finds them). Rewording here is safe: "explained" marks
 * follow a check's id, never its text. Two kinds come worded: "billed again" (`repeat`, invoice-repeats.ts, whose id is
 * its own) and warnings from reading a file (`file`, whose id is its text, so rewording one there asks again).
 */
import { cents } from "../context.ts";
import type { ComparedFee, Finding, IncomeRowView } from "./manager-match.ts";
import { channelLabel, shortDate, usd } from "./manager-parse.ts";

/** "$200.00 less" / "$50.00 more": the deposit against the statement. */
export function differenceAmount(i: IncomeRowView) {
  const d = cents(i.difference!);
  return `${usd(Math.abs(d))} ${d < 0 ? "less" : "more"}`;
}

/** The management fee's share of a shortfall, at the reservation's own fee rate: what a fee on the full amount overcharged. */
export function feeOnShortfall(i: IncomeRowView) {
  const payout = cents(i.payout);
  const fee = Math.abs(cents(i.management_fee));
  const d = cents(i.difference!);
  return d < 0 && fee && payout > 0 ? Math.round((fee * -d) / payout) : 0;
}

function differenceText(i: IncomeRowView) {
  const fee = feeOnShortfall(i);
  const shortfall = cents(i.difference!) < 0;
  return (
    `Reservation #${i.reservation_id} (check-in ${shortDate(i.check_in)}) has an owner payout of ${usd(cents(i.payout))} on the statement but ${usd(cents(i.payout) + cents(i.difference!))} was deposited (${shortDate(i.transaction_date!)}), ${differenceAmount(i)}. ` +
    `Ask your manager about the ${usd(Math.abs(cents(i.difference!)))} (a refund, resolution or adjustment)` +
    (fee
      ? `; the management fee (${usd(Math.abs(cents(i.management_fee)))}) may have been charged on the full amount, about ${usd(fee)} of it on the missing ${usd(-cents(i.difference!))}`
      : shortfall
        ? "; the management fee may have been charged on the full amount"
        : "")
  );
}

const FEE_LABEL: Record<ComparedFee, string> = {
  management_fee: "Management fee",
  cleaning_fee: "Cleaning",
  insurance_waiver: "Insurance waiver",
  commission: "VRBO commission",
};

const s = (n: number) => (n === 1 ? "" : "s");

export function checkText(f: Finding): string {
  switch (f.kind) {
    case "payouts":
      return f.missing
        ? `${f.matched} of ${f.total} deposits recorded; ${f.missing} Airbnb deposit${s(f.missing)} missing`
        : `${f.matched} of ${f.total} deposits recorded; none missing`;
    case "payout_differs":
      return differenceText(f.stay);
    case "batched": {
      const n = f.stays.length;
      return `${n === 1 ? "A" : n} ${channelLabel(f.stays)} owner payout${s(n)} (${usd(f.stays.reduce((sum, i) => sum + cents(i.payout), 0))}) couldn't be tied to a deposit. These are paid through Stripe, which often combines several reservations (and money for future ones) into one payout, so nothing is offered to add`;
    }
    case "unlisted": {
      const n = f.deposits.length;
      return `${n === 1 ? "A deposit" : `${n} deposits`} recorded in ${f.month} (${usd(f.deposits.reduce((sum, u) => sum + cents(u.amount), 0))}) ${n === 1 ? "isn't" : "aren't"} explained by any saved statement: likely a reservation on a statement you haven't added yet, or a Stripe payout for VRBO and booked-direct reservations`;
    }
    case "lines":
      return f.missing
        ? `${f.total - f.missing} of ${f.total} invoice lines are recorded; ${f.missing} to add (${usd(f.missingCents)})`
        : `All ${f.total} invoice lines (${usd(f.invoiceCents)}) are recorded`;
    case "invoice_total":
      return `${f.invoice ? `Invoice ${f.invoice}` : "Invoice"} lines add up to its total (${usd(f.cents)})`;
    case "manager_total": {
      const charges = f.pending ? "would total" : "total";
      if (f.level !== "ok")
        return `${f.subcategory} charges in ${f.month} ${charges} ${usd(f.cents)} but the invoice${f.invoices > 1 ? "s total" : " is"} ${usd(f.invoiceCents)}; transactions for this manager aren't on the invoice (or the reverse)`;
      if (!f.linesAddUp)
        return `${f.subcategory} charges in ${f.month} ${f.pending ? "will total" : "total"} ${usd(f.invoiceCents)}, the invoice amount`;
      return `${f.invoices > 1 ? "Each invoice's lines add up to its total" : "Invoice lines add up to its total"}, and your ${f.subcategory} transactions ${f.pending ? "will match" : "match"} it (${usd(f.invoiceCents)})`;
    }
    case "repeat":
    case "file":
      return f.text;
    case "invoice_paid":
      return `Invoice ${f.invoice} was paid ${shortDate(f.paid)} ${f.paid.slice(0, 4)}; its lines are dated ${shortDate(f.dated)} (end of the service month), like your earlier months`;
    case "fee": {
      const label = FEE_LABEL[f.fee];
      if (f.invoiceCents === f.statementCents) return `${label} matches: ${usd(f.invoiceCents)} on both`;
      if (f.fee === "cleaning_fee")
        return `Cleaning: you were billed ${usd(f.invoiceCents)}; guests paid ${usd(f.statementCents)} in cleaning fees across ${f.stays} reservation${s(f.stays)}`;
      return `${label} differs: invoice ${usd(f.invoiceCents)} vs statement ${usd(f.statementCents)}${f.invoiceCents || f.fee === "management_fee" ? "" : " (not billed on this invoice; it may come on a later one)"}`;
    }
    case "lodging_tax":
      return `Owner payouts include ${usd(f.cents)} of sales tax collected from guests on VRBO and booked-direct reservations`;
    case "no_statement":
      return `No owner statement saved for ${f.month} yet`;
    case "no_invoice":
      return `No invoice saved for ${f.month} yet`;
  }
}
