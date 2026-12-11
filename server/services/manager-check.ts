/**
 * The shape of a manager month's checks and the rule for which ones need a look. Shared with the app (the Manager
 * page), so it imports nothing.
 */

export interface Check {
  level: "ok" | "warn" | "info";
  text: string;
  /** Warnings only: identifies the check for "mark as explained" (changes if the amounts change). */
  key?: string;
  /** A warning someone marked as explained: shown as a note, no longer counted. */
  explained?: { note: string; at: string };
  /** "income" / "lines" for the payout and invoice-line coverage checks (the page's headline already says this). */
  code?: "income" | "lines";
  /** An invoice item billed again (services/invoice-repeats.ts): its normalized phrase, for "This recurs". */
  phrase?: string;
}

/** A warning someone should look at: what a month's "to check" counts. Coverage checks are counted as "to add". */
export const needsLook = (c: Check) => c.level === "warn" && !c.code;

/** The error `details.code` when a month has no saved statement or invoice to review. */
export const NOTHING_SAVED = "nothing_saved";
