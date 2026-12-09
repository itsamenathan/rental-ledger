/**
 * The API guide (/llms.txt, /api/docs). Its tool and endpoint lists are generated from the operations
 * (server/operations), so a new operation shows up here by itself; the prose around them is written by hand.
 */
import { AREAS, type AreaId } from "./operations/define.ts";
import { operations } from "./operations/index.ts";

const byArea = () =>
  (Object.keys(AREAS) as AreaId[]).map((area) => ({
    area,
    ...AREAS[area],
    ops: operations.filter((op) => op.area === area),
  }));

/** One line per area: its MCP tools. */
function toolList() {
  return byArea()
    .map(({ title, ops, ...a }) => {
      const tools = ops.filter((op) => op.mcp !== false).map((op) => op.name);
      if (!tools.length) return null;
      const note = "tools" in a ? ` ${a.tools}` : "";
      return `- **${title}:** ${tools.join(", ")}.${note}`;
    })
    .filter(Boolean)
    .join("\n");
}

/** Each area's routes, one per line: method, path and what to send. */
function endpointList() {
  return byArea()
    .map(({ title, ops }) => {
      const lines = ops.flatMap((op) =>
        op.rest.map((b) => {
          const doc = [b.doc, op.browserOnly ? "(browser session only)" : ""].filter(Boolean).join(" ");
          return `    ${b.method.padEnd(7)}${b.path.padEnd(36)}${doc}`.trimEnd();
        }),
      );
      return lines.length ? `### ${title}\n\n${lines.join("\n")}` : null;
    })
    .filter(Boolean)
    .join("\n\n");
}

export const API_GUIDE = `# Rental Ledger API

Bookkeeping for short-term rental properties: income, expenses (direct vs indirect), occupancy, receipts,
and year-end tax reports.

## Authentication

Create an API key in the web app under **Settings → API keys**. Send it as a Bearer token:

    Authorization: Bearer rk_xxxxxxxx_...

Keys are per user and are either \`read\` or \`write\`. Every change is recorded in the audit log with the
user, key name, and channel (web / api / mcp).

## MCP (recommended for AI agents)

Streamable HTTP MCP endpoint: \`POST /mcp\` with the same Bearer key. Example client config:

    {
      "mcpServers": {
        "rental": {
          "type": "http",
          "url": "https://YOUR-HOST/mcp",
          "headers": { "Authorization": "Bearer rk_..." }
        }
      }
    }

Tools, by area (each tool's own description has the details):

${toolList()}

## Data model

- **amount** is signed dollars: income positive, expenses negative. Creating an expense with a positive
  amount is rejected unless \`refund: true\` (money returned to you on an expense category).
- **category** — name or id. Each category has a \`kind\` (income/expense) and a default **allocation**.
- **allocation** — \`direct\` (only for the rental activity: cleaning, commissions, management fees, guest
  supplies) or \`indirect\` (whole property: mortgage, insurance, property tax, utilities shared with personal
  use). The tax report shows both at full amounts; the tax preparer splits indirect ones.
- **possible_depreciation** / **depreciation_note** — flags an expense for the preparer to decide whether it should be
  depreciated instead of expensed (\`depreciation_note\` says why). The amount stays in the totals; the tax report
  lists flagged entries under "Possibly depreciable". Nothing is calculated; the app doesn't pick a class or method.
- **vendor** — payee for expenses, payer for income (Airbnb, VRBO, …). Used for 1099-K reconciliation.
- **reference / external_id** — source identifiers used for duplicate detection.
- **client_id** — optional idempotency key for a single create: retrying with the same client_id returns the entry
  already saved instead of adding another (the app's offline outbox uses it).
- **needs_review / review_note** — flag anything uncertain for a human.
- **receipts** — an expense "needs a receipt" by its subcategory's rule if it has one, else its category's
  \`receipt_policy\` (\`always\`, \`threshold\`: at least \`receipt_min\` dollars, default $75, or \`never\`, e.g.
  mortgage), unless its vendor is on the never-ask list (list_receipt_exclusions). To do, Files, the tax report and
  \`needs_receipt=true\` share this rule.
- **property** — name or id. See "Picking a property" below.

## Picking a property

Each rental property is its own set of books: transactions, occupancy, booking calendars, tax-year inputs and
manager paperwork belong to one property. Users, API keys, categories, receipt rules and import profiles are shared.

- \`GET /api/properties\` (or \`/api/overview\`) lists them. Pass \`property_id=<id>\` (or \`property=<name>\`) in the
  query string, or \`property\` / \`property_id\` in a JSON body.
- While there is only one active property it may be left out. With several, leaving it out is a 400 error rather
  than a guess.
- Reads that total things up (transactions, files, occupancy, calendar feeds, reports/summary, reports/month,
  reports/years, reports/categories, todo, recurring) also take \`property=all\` to add up every property. The tax
  report, tax package, calendar, tax years and manager paperwork are always for one property.
- In the web app the portfolio and property are in the URL: \`/<portfolio>/<property>/transactions\` (readable slugs, e.g. \`/alexs-portfolio/harbor-view/transactions\`), and \`/<portfolio>/all/\` for the totals view.

## REST endpoints (JSON)

Paths are under \`/api\`. Query parameters and JSON body fields have the names the MCP tools' inputs have (and
\`property_id\` for \`property\`).

${endpointList()}

Errors return \`{"error": "message"}\` with an HTTP status.

## Example: add an expense

    curl -X POST https://YOUR-HOST/api/transactions \\
      -H "Authorization: Bearer rk_..." -H "Content-Type: application/json" \\
      -d '{"date":"2026-11-10","amount":-142.50,"category":"Supplies","vendor":"Costco","description":"Paper towels, coffee"}'
`;
