import { Hono } from "hono";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { getDb } from "../db.ts";
import { AppError, type Actor } from "../context.ts";
import { operations } from "../operations/index.ts";
import { execute, mcpInputSchema, traced } from "../operations/run.ts";
import type { Env } from "./middleware.ts";
import { trace } from "@opentelemetry/api";
import { recordSpanError } from "../telemetry.ts";

export const INSTRUCTIONS = `
Rental property bookkeeping. Data model:
- transactions: date (YYYY-MM-DD, cash basis = date paid), signed amount in dollars (income > 0, expenses < 0),
  category (see list_categories), optional subcategory, vendor/payee, allocation ("direct" | "indirect"), description,
  account, reference (bank memo, used for de-duplication), needs_review flag + review_note.
- Direct expenses relate only to guests/rental activity (cleaning, commissions, management fees, supplies).
  Indirect expenses benefit the whole property (mortgage, insurance, property tax, whole-home repairs). Each
  expense category has a default allocation; follow it unless the user says otherwise.
- tax report (get_tax_report): the tax preparer's rental worksheet for one property and year, with Direct and
  Indirect columns at full amounts (the preparer does the tax math). A category goes on the worksheet line it's
  named after, others are listed under "Other". Mortgage payment categories (named "Mortgage", "Mortgage payments"
  or "Mortgage interest") are replaced by the Form 1098 interest,
  and the property tax and insurance paid from escrow are added to their lines (set_tax_year_inputs; don't also add
  entries for bills escrow paid).
- occupancy: per-month nights booked, owner (personal) nights, check-ins; gives the days rented and days of personal use for taxes. It is
  the record: nothing writes to it on its own.
- owner stays: personal-use stays by date (owner, family, below-market; end_date = checkout day, not counted). For
  a month with any stay night, owner_nights comes from the stays (owner_nights_source "stays") and a typed
  owner_nights is ignored; other months keep the typed number.
- booking calendar: availability imported from Airbnb/VRBO iCal feeds (reservations and blocked dates), plus past
  stays from an imported reservations export and from saved manager statements (feeds forget old stays). It misses
  direct/off-platform bookings, and an owner stay shows only as a block, so don't treat it as the occupancy record.
  list_owner_stay_candidates suggests blocks that may be owner stays and compare_occupancy_calendar compares guest
  nights; ask the user before add_owner_stay / apply_calendar_to_occupancy.
- state sales tax: a quarterly return per property (due the 20th after the quarter ends), filed with only the gross =
  owner payouts of non-Airbnb, non-cancelled stays by check-out date, from saved manager statements. The app never
  computes tax. get_state_tax shows each quarter; mark_state_tax_paid records the payment (creates the Taxes expense)
  and link_state_tax_expense uses an expense already in the ledger instead. Ask the user for the amount paid.
- properties: each rental is separate. Transactions, occupancy, booking calendars, tax-year inputs and manager
  paperwork all belong to one property; categories, receipt rules and import profiles are shared by the properties
  of the portfolio. This API key only ever sees its own portfolio (get_overview names it); "all" means all of its
  properties. Someone with several portfolios has a separate key for each.
Picking a property:
- get_overview lists the properties. Pass \`property\` (name or id) to every tool that takes one. It may be left
  out only while there is a single active property; with several, a missing property is an error, never a guess.
- Read tools that total things up (search_transactions, get_summary, month_summary, year_totals, category_by_month,
  get_recurring, get_todo, list_files, list_occupancy) also accept property="all" to add up every property. The
  tax report, calendar, occupancy edits, tax-year inputs and manager paperwork are always per property.
Guidance for agents:
- Before adding a single entry, call find_possible_duplicates (same property and amount within 3 days) and show
  any matches to the user. list_possible_duplicates shows saved entries that already look like each other (the To do
  page's list): show them, delete one only when the user says it's a repeat, dismiss_possible_duplicates when it isn't.
  Before importing, call bulk_add_transactions with dry_run=true and inspect
  duplicates/errors.
- For a bank/card/provider CSV, use inspect_csv (suggests a column mapping, or a saved profile) then
  preview_csv_import, which flags rows already in the ledger (duplicate) or probably there (possible: same amount
  within a few days). Show possible matches to the user before adding them.
- A Stripe payments export (columns id, Fee, Transfer…) is not a bank file: use preview_stripe_fees and
  import_stripe_fees. Deposits stay as they are; each payout gets its fee as an expense plus the same amount added
  back to income, so income is what guests paid. Airbnb's earnings export (columns Type, Paid out,
  Service fee…) works the same way: preview_airbnb_fees and import_airbnb_fees.
- When unsure of a category or allocation, still record the transaction but set needs_review=true with a
  review_note explaining the doubt. Never guess silently.
- Recurring bills are stored series that entries belong to (get_recurring; an entry's recurring_id). New entries join
  the bill they match. When the user says a flagged gap is fine, record that with dismiss_recurring; when a bill has
  ended, update_recurring tracked=false. Confirm a suggestion with track_recurring.
- A manager-month review warns when an invoice item was already billed on an earlier invoice (checks with a
  \`phrase\`). If the user says it legitimately recurs (light bulbs), record it with dismiss_invoice_repeat; if the
  manager explained a one-off, use explain_manager_check instead.
- Prefer updating an existing transaction over deleting and re-creating it. All writes are audit-logged.
`.trim();

const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });
const fail = (e: unknown) => {
  let msg = e instanceof z.ZodError ? z.prettifyError(e) : e instanceof Error ? e.message : String(e);
  // a bulk change names every entry that can't take it
  const failures = (e as { details?: { failures?: { id: number; error: string }[] } } | null)?.details?.failures;
  if (Array.isArray(failures)) msg += "\n" + failures.map((f) => `#${f.id}: ${f.error}`).join("\n");
  return { content: [{ type: "text" as const, text: `Error: ${msg}` }], isError: true };
};
const wrap =
  <A>(fn: (args: A) => unknown) =>
  async (args: A) => {
    try {
      return ok(await fn(args));
    } catch (e) {
      recordSpanError(e); // the tool's `op` span, opened by the route
      return fail(e);
    }
  };

export function buildMcpServer(actor: Actor) {
  const server = new McpServer({ name: "rental-ledger", version: "1.0.0" }, { instructions: INSTRUCTIONS });
  const db = getDb();
  for (const op of operations) {
    if (op.mcp === false) continue;
    const view = (op.mcpView ?? ((r: unknown) => r)) as (r: unknown) => unknown;
    server.registerTool(
      op.name,
      {
        description: op.description,
        inputSchema: mcpInputSchema(op),
        annotations: op.readOnly
          ? { readOnlyHint: true, openWorldHint: false }
          : op.destructive
            ? { destructiveHint: true }
            : undefined,
      },
      wrap(async (args: unknown) => view(await execute(op, { db, actor }, args))),
    );
  }
  return server;
}

export const mcpRoutes = new Hono<Env>();

mcpRoutes.all("/", async (c) => {
  const actor = c.get("actor");
  if (!actor || !actor.apiKeyId) {
    c.header("WWW-Authenticate", 'Bearer realm="rental-ledger"');
    throw new AppError(401, "MCP requires an API key: Authorization: Bearer rk_...");
  }
  const server = buildMcpServer({ ...actor, via: "mcp" });
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  // A tool call gets its operation's span here rather than in the tool's callback: the SDK refuses input that doesn't
  // match the tool's schema before calling it, and that refusal belongs in the trace too.
  const op = await calledOperation(c.req.raw);
  if (!op) return transport.handleRequest(c.req.raw);
  return traced(op, async () => {
    const res = await transport.handleRequest(c.req.raw);
    const why = await toolError(res);
    if (why) trace.getActiveSpan()?.setAttribute("app.error", why.slice(0, 1000));
    return res;
  });
});

/** The operation a JSON-RPC `tools/call` names, if the request is one (a batch or another method isn't). */
async function calledOperation(req: Request) {
  try {
    const msg = (await req.clone().json()) as { method?: unknown; params?: { name?: unknown } };
    if (msg?.method !== "tools/call") return undefined;
    return operations.find((o) => o.mcp !== false && o.name === msg.params?.name);
  } catch {
    return undefined;
  }
}

/** A tool result's error text (the SDK's input refusal or the tool's own), else null. */
async function toolError(res: Response) {
  try {
    const body = (await res.clone().json()) as { result?: { isError?: boolean; content?: { text?: string }[] } };
    return body.result?.isError ? (body.result.content?.[0]?.text ?? "error") : null;
  } catch {
    return null;
  }
}
