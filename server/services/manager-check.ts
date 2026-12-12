/**
 * The shape of a manager month's checks and the rule for which ones need a look. Shared with the app (the Manager
 * page), so it imports nothing.
 */

/** What a check is about (server/services/manager-match.ts `Finding`). */
export type CheckKind =
  | "payouts"
  | "payout_differs"
  | "batched"
  | "unlisted"
  | "lines"
  | "invoice_total"
  | "manager_total"
  | "repeat"
  | "invoice_paid"
  | "fee"
  | "lodging_tax"
  | "file"
  | "no_statement"
  | "no_invoice";

export interface Check {
  kind: CheckKind;
  level: "ok" | "warn" | "info";
  text: string;
  /** Warnings only: identifies the check for "mark as explained" (changes if the amounts change, never with the
   * wording). */
  key?: string;
  /** A warning someone marked as explained: shown as a note, no longer counted. */
  explained?: { note: string; at: string };
  /** "income" / "lines" for the payout and invoice-line coverage checks (the page's headline already says this). */
  code?: "income" | "lines";
  /** An invoice item billed again (services/invoice-repeats.ts): its normalized phrase, for "Repeat charge". */
  phrase?: string;
}

/** A warning someone should look at: what a month's "to check" counts. Coverage checks are counted as "to add". */
export const needsLook = (c: Check) => c.level === "warn" && !c.code;

/** The error `details.code` when a month has no saved statement or invoice to review. */
export const NOTHING_SAVED = "nothing_saved";

/**
 * Where a check that needs no action is shown on the month page: under the Owner payouts list, under the invoice, or
 * nowhere because the page already says it (the headline's counts, each list's own notes, the invoice's heading).
 */
export function checkPlace(kind: CheckKind): "payouts" | "invoice" | null {
  switch (kind) {
    case "payout_differs":
    case "batched":
    case "lodging_tax":
      return "payouts";
    case "invoice_total":
    case "manager_total":
    case "fee":
    case "repeat":
      return "invoice";
    case "payouts":
    case "lines":
    case "unlisted":
    case "invoice_paid":
    case "file":
    case "no_statement":
    case "no_invoice":
      return null;
  }
}
