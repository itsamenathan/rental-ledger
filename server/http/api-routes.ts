import { ACTIVITY_PERIODS } from "../activity-period.ts";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { getDb } from "../db.ts";
import { AppError, badRequest, requireInstanceAdmin } from "../context.ts";
import * as auth from "../services/auth.ts";
import * as ledger from "../services/ledger.ts";
import * as rental from "../services/rental.ts";
import * as calendar from "../services/calendar.ts";
import * as ownerStays from "../services/owner-stays.ts";
import * as occCal from "../services/occupancy-calendar.ts";
import * as reports from "../services/reports.ts";
import * as duplicateScan from "../services/duplicate-scan.ts";
import * as recurring from "../services/recurring.ts";
import * as cats from "../services/categories.ts";
import * as receipts from "../services/receipts.ts";
import { todoSummary } from "../services/todo.ts";
import { createBackup, restoreBackup } from "../services/backup.ts";
import { preparerPackage, preparerWorksheet } from "../services/preparer.ts";
import { worksheetSvg } from "../services/worksheet-pdf.ts";
import { portfolioExport } from "../services/portfolio-export.ts";
import { annotate, undoAudit } from "../services/undo.ts";
import * as files from "../services/attachments.ts";
import * as uploads from "../services/uploads.ts";
import * as library from "../services/files.ts";
import * as manager from "../services/manager-statement.ts";
import * as docs from "../services/manager-documents.ts";
import * as repeats from "../services/invoice-repeats.ts";
import * as stateTax from "../services/state-tax.ts";
import { transactionsCsv } from "../services/csv.ts";
import * as csvImport from "../services/csv-import.ts";
import * as airbnbImport from "../services/airbnb-import.ts";
import * as stripeImport from "../services/stripe-import.ts";
import { auditFilterOptions, auditFilters, listAudit, listServerAudit, serverActivity } from "../services/audit.ts";
import * as portfolios from "../services/portfolios.ts";
import * as invites from "../services/invites.ts";
import { actorOf, requireAuth, type Env } from "./middleware.ts";

export const api = new Hono<Env>();
api.use("*", requireAuth);

const id = (c: Context) => {
  const n = Number(c.req.param("id"));
  if (!Number.isInteger(n) || n <= 0) throw badRequest("Invalid id");
  return n;
};
const body = async (c: Context) => {
  try {
    return await c.req.json();
  } catch {
    throw badRequest("Expected a JSON body");
  }
};
/**
 * Content-Disposition for a download. Header values must be Latin-1, so the plain `filename` gets an ASCII stand-in
 * and the real name goes in `filename*` (RFC 6266), which every current browser prefers.
 */
const disposition = (type: "inline" | "attachment", filename: string) => {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
};
const queryYear = (c: Context) => {
  const y = Number(c.req.query("year") ?? new Date().getFullYear());
  if (!Number.isInteger(y) || y < 2000 || y > 2100) throw badRequest("Invalid year");
  return y;
};
/** ?property_id= or ?property= (id or name) for one property; services resolve it (missing = the only one). */
const queryProperty = (c: Context) => {
  const p = c.req.query("property_id") ?? c.req.query("property");
  return p ? (/^\d+$/.test(p) ? Number(p) : ledger.resolvePropertyId(getDb(), p)) : undefined;
};
/** Like queryProperty, for reads that can also add up every property: undefined = ?property=all. */
const queryScope = (c: Context) =>
  ledger.resolvePropertyScope(getDb(), c.req.query("property_id") ?? c.req.query("property"));

// ---------------- overview ----------------

api.get("/overview", (c) => {
  const db = getDb();
  return c.json({
    properties: ledger.listProperties(db),
    categories: ledger.listCategories(db),
    years: reports.availableYears(db),
    /** default dollar threshold for categories with receipt_policy 'threshold' and no receipt_min */
    receipt_min: receipts.RECEIPT_MIN_DOLLARS,
  });
});

// ---------------- properties ----------------

api.get("/properties", (c) => c.json(ledger.listProperties(getDb())));
api.post("/properties", async (c) => c.json(ledger.createProperty(getDb(), actorOf(c), await body(c)), 201));
api.get("/properties/:id", (c) => c.json(ledger.getProperty(getDb(), id(c))));
api.patch("/properties/:id", async (c) => c.json(ledger.updateProperty(getDb(), actorOf(c), id(c), await body(c))));

// ---------------- categories ----------------

api.get("/categories", (c) => c.json(ledger.listCategories(getDb())));
api.post("/categories", async (c) => c.json(ledger.createCategory(getDb(), actorOf(c), await body(c)), 201));
api.patch("/categories/:id", async (c) => c.json(ledger.updateCategory(getDb(), actorOf(c), id(c), await body(c))));
api.delete("/categories/:id", async (c) => {
  // optional body {move_to: category} moves its transactions there first (merge)
  const raw = (await c.req.text()) ? await body(c) : {};
  return c.json(cats.deleteCategoryMoving(getDb(), actorOf(c), id(c), raw));
});
api.get("/categories/tree", (c) => c.json(cats.categoryTree(getDb())));
api.get("/subcategories", (c) => c.json(cats.listSubcategories(getDb())));
api.post("/subcategories", async (c) => c.json(cats.addSubcategory(getDb(), actorOf(c), await body(c)), 201));
api.post("/subcategories/rename", async (c) => c.json(cats.renameSubcategory(getDb(), actorOf(c), await body(c))));
api.post("/subcategories/remove", async (c) => c.json(cats.removeSubcategory(getDb(), actorOf(c), await body(c))));
api.post("/subcategories/receipt-rule", async (c) =>
  c.json(cats.setSubcategoryReceiptRule(getDb(), actorOf(c), await body(c))),
);

// ---------------- receipt rules: vendors that never need a receipt ----------------

api.get("/receipt-exclusions", (c) => c.json(receipts.listReceiptExclusions(getDb())));
api.post("/receipt-exclusions", async (c) =>
  c.json(receipts.addReceiptExclusion(getDb(), actorOf(c), await body(c)), 201),
);
api.delete("/receipt-exclusions/:id", (c) => c.json(receipts.removeReceiptExclusion(getDb(), actorOf(c), id(c))));

// ---------------- file library ----------------

const fileFilters = (c: Context) => ({ ...c.req.query(), property_id: queryScope(c) });
api.get("/files", (c) => c.json(library.listFiles(getDb(), fileFilters(c))));
api.get("/files.zip", (c) => {
  const z = library.filesZip(getDb(), actorOf(c), fileFilters(c));
  return c.body(z.stream, 200, {
    "Content-Type": "application/zip",
    "Content-Disposition": disposition("attachment", z.filename),
    "Cache-Control": "no-store",
  });
});

// ---------------- transactions ----------------

api.get("/transactions", (c) =>
  c.json(ledger.listTransactions(getDb(), { ...c.req.query(), property_id: queryScope(c) })),
);
api.post("/transactions", async (c) => {
  const b = await body(c);
  const db = getDb();
  if (Array.isArray(b)) return c.json(ledger.bulkCreate(db, actorOf(c), { transactions: b }), 201);
  return c.json(ledger.createTransaction(db, actorOf(c), b), 201);
});
api.post("/transactions/bulk", async (c) => c.json(ledger.bulkCreate(getDb(), actorOf(c), await body(c))));
api.post("/transactions/bulk-update", async (c) => c.json(ledger.bulkUpdate(getDb(), actorOf(c), await body(c))));
api.post("/transactions/bulk-delete", async (c) => {
  const { ids } = z.object({ ids: z.array(z.number().int()).min(1).max(5000) }).parse(await body(c));
  return c.json(ledger.bulkDelete(getDb(), actorOf(c), ids));
});
// Before `/:id`, which would take "similar" for an id. The entry form asks this while an entry is being typed.
api.get("/transactions/similar", (c) => c.json(ledger.similarTransactions(getDb(), c.req.query())));
api.get("/transactions/:id", (c) => {
  const db = getDb();
  const t = ledger.getTransaction(db, id(c));
  const links = ledger.linksFor(db, [t]).get(t.id) ?? [];
  return c.json({ ...t, links, attachments: files.listAttachments(db, t.id) });
});
api.patch("/transactions/:id", async (c) =>
  c.json(ledger.updateTransaction(getDb(), actorOf(c), id(c), await body(c))),
);
api.delete("/transactions/:id", (c) =>
  c.json(ledger.deleteTransaction(getDb(), actorOf(c), id(c), c.req.query("expected_updated_at"))),
);
api.post("/transactions/:id/restore", (c) => c.json(ledger.restoreTransaction(getDb(), actorOf(c), id(c))));

api.get("/transactions/:id/attachments", (c) => c.json(files.listAttachments(getDb(), id(c))));
api.post("/transactions/:id/attachments", async (c) => {
  const form = await c.req.formData();
  const uploaded = form.getAll("file").filter((f): f is File => f instanceof File);
  if (!uploaded.length) throw badRequest('Send multipart/form-data with one or more "file" fields');
  const out = [];
  for (const f of uploaded) {
    out.push(
      await files.addAttachment(getDb(), actorOf(c), id(c), {
        filename: f.name,
        contentType: f.type || "application/octet-stream",
        data: new Uint8Array(await f.arrayBuffer()),
      }),
    );
  }
  return c.json(out, 201);
});
// Receipts uploaded from the entry form before the entry is saved; the save's `upload_ids` attaches them.
api.post("/uploads", async (c) => {
  const form = await c.req.formData();
  const f = form.get("file");
  if (!(f instanceof File)) throw badRequest('Send multipart/form-data with a "file" field');
  const preview = form.get("preview");
  const staged = await uploads.stageUpload(getDb(), actorOf(c), {
    filename: f.name,
    contentType: f.type || "application/octet-stream",
    data: new Uint8Array(await f.arrayBuffer()),
    preview: preview instanceof File ? new Uint8Array(await preview.arrayBuffer()) : undefined,
  });
  return c.json(staged, 201);
});
api.post("/uploads/discard", async (c) =>
  c.json(await uploads.discardUploads(getDb(), actorOf(c), (await body(c))?.ids)),
);
api.delete("/uploads/:id", async (c) => c.json(await uploads.discardUploads(getDb(), actorOf(c), [id(c)])));
api.get("/attachments/:id", async (c) => {
  const { meta, data } = await files.readAttachment(getDb(), id(c));
  const inline = /^(image\/|application\/pdf)/.test(meta.content_type) && c.req.query("download") == null;
  return c.body(new Uint8Array(data), 200, {
    "Content-Type": meta.content_type,
    "Content-Disposition": disposition(inline ? "inline" : "attachment", meta.filename),
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
    "Cache-Control": "private, max-age=3600",
  });
});
api.get("/attachments/:id/preview", (c) =>
  c.body(new Uint8Array(files.readAttachmentPreview(getDb(), id(c))), 200, {
    "Content-Type": "image/jpeg",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Cache-Control": "private, max-age=3600",
  }),
);
api.patch("/attachments/:id", async (c) =>
  c.json(await files.updateAttachment(getDb(), actorOf(c), id(c), await body(c))),
);
api.post("/attachments/:id/link", async (c) =>
  c.json(files.linkAttachment(getDb(), actorOf(c), id(c), await body(c)), 201),
);
api.delete("/attachments/:id", async (c) => {
  await files.deleteAttachment(getDb(), actorOf(c), id(c));
  return c.json({ ok: true });
});

api.get("/suggestions", (c) => c.json(ledger.suggestions(getDb())));

// ---------------- CSV import (any bank / card / provider export) ----------------

api.post("/import/inspect", async (c) => c.json(csvImport.inspectCsv(getDb(), await body(c))));
api.post("/import/preview", async (c) => c.json(csvImport.previewImport(getDb(), await body(c))));
api.post("/import/commit", async (c) => c.json(csvImport.commitImport(getDb(), actorOf(c), await body(c))));
/** Stripe payments export: card fees per payout as an expense plus the same amount added back to income. */
api.post("/import/stripe/preview", async (c) => c.json(stripeImport.previewStripe(getDb(), await body(c))));
api.post("/import/stripe/commit", async (c) => c.json(stripeImport.commitStripe(getDb(), actorOf(c), await body(c))));
/** Airbnb earnings export: host service fees per payout, the same way. */
api.post("/import/airbnb/preview", async (c) => c.json(airbnbImport.previewAirbnb(getDb(), await body(c))));
api.post("/import/airbnb/commit", async (c) => c.json(airbnbImport.commitAirbnb(getDb(), actorOf(c), await body(c))));
api.get("/import/profiles", (c) => c.json(csvImport.listProfiles(getDb())));
api.post("/import/profiles", async (c) => c.json(csvImport.saveProfile(getDb(), actorOf(c), await body(c))));
api.delete("/import/profiles/:id", (c) => c.json(csvImport.deleteProfile(getDb(), actorOf(c), id(c))));

// ---------------- manager statements + invoices ----------------

const monthParam = (c: Context) => {
  const m = c.req.param("month") ?? "";
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(m)) throw badRequest("Use YYYY-MM");
  return m;
};
/** Year overview: per month, the saved documents and what still needs doing. */
api.get("/manager/months", (c) =>
  c.json(manager.managerYear(getDb(), { year: queryYear(c), property: queryProperty(c) })),
);
/** Review a month from its saved documents (?subcategory= overrides the manager name). */
api.get("/manager/months/:month", (c) =>
  c.json(
    manager.previewManagerMonth(getDb(), {
      month: monthParam(c),
      property_id: queryProperty(c),
      subcategory: c.req.query("subcategory") || undefined,
    }),
  ),
);
api.post("/manager/months/:month/apply", async (c) =>
  c.json(docs.applySavedMonth(getDb(), actorOf(c), { ...(await body(c)), month: monthParam(c) })),
);
/** Mark a month's warning as explained ({key, note}), or undo that. */
api.post("/manager/months/:month/explained", async (c) =>
  c.json(
    manager.acknowledgeCheck(getDb(), actorOf(c), {
      ...(await body(c)),
      month: monthParam(c),
      property_id: queryProperty(c),
    }),
  ),
);
api.delete("/manager/months/:month/explained", async (c) =>
  c.json(
    manager.unacknowledgeCheck(getDb(), actorOf(c), {
      ...(await body(c)),
      month: monthParam(c),
      property_id: queryProperty(c),
    }),
  ),
);
/** "This recurs": invoice phrases that are never flagged as billed again ({phrase, note}). */
api.get("/manager/repeat-dismissals", (c) =>
  c.json(repeats.listRepeatDismissals(getDb(), { property: queryProperty(c) })),
);
api.post("/manager/repeat-dismissals", async (c) =>
  c.json(repeats.dismissRepeat(getDb(), actorOf(c), { ...(await body(c)), property_id: queryProperty(c) }), 201),
);
api.delete("/manager/repeat-dismissals/:id", (c) => c.json(repeats.undismissRepeat(getDb(), actorOf(c), id(c))));
/** Upload statements / invoices (multipart, any number of "file" fields). Kind and month are detected. */
api.post("/manager/documents", async (c) => {
  const form = await c.req.formData();
  const uploaded = form.getAll("file").filter((f): f is File => f instanceof File);
  if (!uploaded.length) throw badRequest('Send multipart/form-data with one or more "file" fields');
  const files = await Promise.all(
    uploaded.map(async (f) => ({ filename: f.name, contentType: f.type, data: new Uint8Array(await f.arrayBuffer()) })),
  );
  const month = form.get("month");
  return c.json(
    await docs.saveDocuments(getDb(), actorOf(c), files, {
      property: queryProperty(c),
      replace: form.get("replace") === "true",
      month: typeof month === "string" && month ? month : undefined,
    }),
  );
});
api.get("/manager/documents/:id/file", async (c) => {
  const { meta, data } = await docs.readDocument(getDb(), id(c));
  const inline = meta.content_type === "application/pdf" && c.req.query("download") == null;
  return c.body(new Uint8Array(data), 200, {
    "Content-Type": meta.content_type,
    "Content-Disposition": disposition(inline ? "inline" : "attachment", meta.filename),
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
    "Cache-Control": "private, max-age=3600",
  });
});
api.patch("/manager/documents/:id", async (c) =>
  c.json(docs.updateDocument(getDb(), actorOf(c), id(c), await body(c))),
);
api.delete("/manager/documents/:id", async (c) => c.json(await docs.deleteDocument(getDb(), actorOf(c), id(c))));

// ---------------- occupancy & tax inputs ----------------

api.get("/occupancy", (c) =>
  c.json(
    rental.listOccupancy(getDb(), {
      year: c.req.query("year") ? queryYear(c) : undefined,
      property_id: queryScope(c),
    }),
  ),
);
api.put("/occupancy", async (c) => {
  const b = await body(c);
  const db = getDb();
  if (Array.isArray(b)) return c.json(b.map((row) => rental.upsertOccupancy(db, actorOf(c), row)));
  return c.json(rental.upsertOccupancy(db, actorOf(c), b));
});
api.delete("/occupancy/:id", (c) => {
  rental.deleteOccupancy(getDb(), actorOf(c), id(c));
  return c.json({ ok: true });
});

/** Calendar vs saved guest nights for each month of ?year= (one property). */
api.get("/occupancy/calendar", (c) =>
  c.json(occCal.compareOccupancyCalendar(getDb(), { property_id: queryProperty(c), year: queryYear(c) })),
);
/** Copy the calendar's guest nights/check-ins into saved occupancy: {months: [YYYY-MM], confirm_lower?, property_id}. */
api.post("/occupancy/calendar/apply", async (c) =>
  c.json(occCal.applyCalendarToOccupancy(getDb(), actorOf(c), await body(c))),
);
/** "Keep mine": the saved guest nights of {month, property_id, note?} are right; stop asking until a number changes. */
api.post("/occupancy/calendar/keep", async (c) =>
  c.json(occCal.keepOccupancyNumbers(getDb(), actorOf(c), await body(c)), 201),
);
api.delete("/occupancy/calendar/keep/:id", (c) => c.json(occCal.unkeepOccupancyNumbers(getDb(), actorOf(c), id(c))));

// ---------------- owner stays ----------------

api.get("/owner-stays", (c) =>
  c.json(
    ownerStays.listOwnerStays(getDb(), {
      year: c.req.query("year") ? queryYear(c) : undefined,
      property_id: queryScope(c),
    }),
  ),
);
api.post("/owner-stays", async (c) => c.json(ownerStays.addOwnerStay(getDb(), actorOf(c), await body(c)), 201));
/** Blocked calendar ranges that may be owner stays, for ?year= (one property). */
api.get("/owner-stays/candidates", (c) =>
  c.json(occCal.ownerStayCandidates(getDb(), { property_id: queryProperty(c), year: queryYear(c) })),
);
/** "Not a stay": {start_date, end_date, property_id}. */
api.post("/owner-stays/dismissals", async (c) =>
  c.json(occCal.dismissCandidate(getDb(), actorOf(c), await body(c)), 201),
);
api.delete("/owner-stays/dismissals/:id", (c) => c.json(occCal.undismissCandidate(getDb(), actorOf(c), id(c))));
api.get("/owner-stays/:id", (c) => c.json(ownerStays.getOwnerStay(getDb(), id(c))));
api.patch("/owner-stays/:id", async (c) =>
  c.json(ownerStays.updateOwnerStay(getDb(), actorOf(c), id(c), await body(c))),
);
api.delete("/owner-stays/:id", (c) => c.json(ownerStays.deleteOwnerStay(getDb(), actorOf(c), id(c))));

// ---------------- booking calendar ----------------

api.get("/calendar", (c) =>
  c.json(
    calendar.getCalendar(getDb(), actorOf(c), {
      from_month: c.req.query("from") ?? new Date().toISOString().slice(0, 7),
      to_month: c.req.query("to"),
      property_id: queryProperty(c),
    }),
  ),
);
api.get("/calendar/feeds", (c) => c.json(calendar.listFeeds(getDb(), actorOf(c), { property_id: queryScope(c) })));
api.post("/calendar/feeds", async (c) => c.json(calendar.createFeed(getDb(), actorOf(c), await body(c)), 201));
api.patch("/calendar/feeds/:id", async (c) => c.json(calendar.updateFeed(getDb(), actorOf(c), id(c), await body(c))));
api.delete("/calendar/feeds/:id", (c) => {
  calendar.deleteFeed(getDb(), actorOf(c), id(c));
  return c.json({ ok: true });
});
/** Download one linked feed now. */
api.post("/calendar/feeds/:id/refresh", async (c) => c.json(await calendar.refreshFeed(getDb(), actorOf(c), id(c))));
/** Import an .ics file into a feed: the body is the file's text. */
api.post("/calendar/feeds/:id/import", async (c) =>
  c.json(calendar.syncFeedText(getDb(), actorOf(c), id(c), await c.req.text())),
);
/** Past stays imported from a reservations export, and how many saved manager statements add. */
api.get("/calendar/history", (c) => c.json(calendar.getHistory(getDb(), { property_id: queryProperty(c) })));
/** Import a reservations export: {csv, listing?, dry_run?, property_id}. */
api.post("/calendar/history", async (c) =>
  c.json(calendar.importReservationHistory(getDb(), actorOf(c), await body(c))),
);
api.delete("/calendar/history", (c) =>
  c.json(calendar.clearHistory(getDb(), actorOf(c), { property_id: queryProperty(c) })),
);
/** Refresh every linked feed; {stale_minutes} skips feeds synced more recently. */
api.post("/calendar/refresh", async (c) => {
  const raw = (await c.req.text()) ? await body(c) : {};
  const o = z.object({ stale_minutes: z.number().int().min(0).optional() }).parse(raw);
  return c.json(await calendar.refreshFeeds(getDb(), actorOf(c), { ...o, property_id: queryScope(c) }));
});

api.get("/tax-years/:year", (c) => {
  const db = getDb();
  return c.json(rental.getTaxYear(db, ledger.resolvePropertyId(db, queryProperty(c)), Number(c.req.param("year"))));
});
api.put("/tax-years/:year", async (c) =>
  c.json(rental.setTaxYear(getDb(), actorOf(c), { ...(await body(c)), year: Number(c.req.param("year")) })),
);

// ---------------- quarterly state sales tax ----------------

const quarterParams = (c: Context) => ({ year: Number(c.req.param("year")), quarter: Number(c.req.param("quarter")) });
/** The year's four quarters for one property: gross from saved manager statements, due date, status, payment. */
api.get("/state-tax", (c) =>
  c.json(stateTax.stateTaxYear(getDb(), { property: queryProperty(c), year: queryYear(c) })),
);
api.get("/state-tax/:year/:quarter", (c) =>
  c.json(stateTax.stateTaxQuarter(getDb(), { property: queryProperty(c), ...quarterParams(c) })),
);
/** Mark paid: {paid_date, amount_paid, gross_filed?, confirmation?, upload_ids?, transaction_id?, property_id}. */
api.post("/state-tax/:year/:quarter/paid", async (c) =>
  c.json(stateTax.markStateTaxPaid(getDb(), actorOf(c), { ...(await body(c)), ...quarterParams(c) })),
);
/** Link an existing Taxes expense as the payment: {transaction_id, confirmation?, gross_filed?, property_id}. */
api.post("/state-tax/:year/:quarter/link", async (c) => {
  const b = await body(c);
  if (b?.transaction_id == null) throw badRequest("transaction_id is required");
  return c.json(stateTax.markStateTaxPaid(getDb(), actorOf(c), { ...b, ...quarterParams(c) }));
});
/** Clear "paid". The linked expense stays in the ledger unless ?trash_expense=true. */
api.delete("/state-tax/:year/:quarter/paid", (c) =>
  c.json(
    stateTax.clearStateTaxPaid(getDb(), actorOf(c), {
      property: queryProperty(c),
      ...quarterParams(c),
      trash_expense: c.req.query("trash_expense") === "true",
    }),
  ),
);
api.put("/state-tax/location", async (c) => c.json(stateTax.setLocationId(getDb(), actorOf(c), await body(c))));

// ---------------- reports & exports ----------------

api.get("/reports/summary", (c) => c.json(reports.summary(getDb(), queryYear(c), queryScope(c))));
api.get("/reports/month", (c) =>
  c.json(reports.monthDetail(getDb(), recurring.assertMonth(c.req.query("month")), queryScope(c))),
);
api.get("/reports/years", (c) => c.json(reports.yearTotals(getDb(), queryScope(c))));
api.get("/reports/categories", (c) => c.json(reports.categoryMonths(getDb(), queryYear(c), queryScope(c))));
api.get("/todo", (c) => c.json(todoSummary(getDb(), { propertyId: queryScope(c) })));
api.get("/possible-duplicates", (c) =>
  c.json(
    duplicateScan.listPossibleDuplicates(getDb(), {
      propertyId: queryScope(c),
      limit: duplicateScan.listQuery.parse(c.req.query()).limit,
    }),
  ),
);
api.post("/possible-duplicates/dismiss", async (c) =>
  c.json(duplicateScan.dismissPossibleDuplicates(getDb(), actorOf(c), await body(c))),
);
api.post("/possible-duplicates/restore", async (c) =>
  c.json(duplicateScan.restorePossibleDuplicates(getDb(), actorOf(c), await body(c))),
);
api.get("/recurring", (c) => c.json(recurring.recurring(getDb(), { propertyId: queryScope(c) })));
api.post("/recurring/series", async (c) => c.json(recurring.trackSeries(getDb(), actorOf(c), await body(c)), 201));
api.patch("/recurring/series/:id", async (c) =>
  c.json(recurring.updateSeries(getDb(), actorOf(c), id(c), await body(c))),
);
api.delete("/recurring/series/:id", (c) => c.json(recurring.deleteSeries(getDb(), actorOf(c), id(c))));
api.post("/recurring/dismissals", async (c) => c.json(recurring.dismiss(getDb(), actorOf(c), await body(c)), 201));
api.delete("/recurring/dismissals/:id", (c) => c.json(recurring.undismiss(getDb(), actorOf(c), id(c))));
api.get("/reports/tax", (c) => c.json(reports.taxReport(getDb(), queryYear(c), queryProperty(c))));

api.get("/reports/tax.csv", (c) => {
  const r = reports.taxReport(getDb(), queryYear(c), queryProperty(c));
  return csvResponse(c, reports.taxReportCsv(r), `tax-report-${r.year}.csv`);
});

// The filled worksheet alone: shown in the browser, or saved with ?download=1.
api.get("/reports/tax-worksheet.pdf", async (c) => {
  const w = await preparerWorksheet(getDb(), queryYear(c), queryProperty(c));
  return c.body(new Uint8Array(w.data), 200, {
    "Content-Type": "application/pdf",
    "Content-Disposition": disposition(c.req.query("download") ? "attachment" : "inline", w.filename),
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  });
});

// A picture of its first page, for the Tax page.
api.get("/reports/tax-worksheet.svg", async (c) =>
  c.body(await worksheetSvg(reports.taxReport(getDb(), queryYear(c), queryProperty(c))), 200, {
    "Content-Type": "image/svg+xml; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    "Cache-Control": "no-store",
  }),
);

// Everything for the tax preparer for one year: the filled worksheet, summary, tax CSV, transactions CSV, receipts.
api.get("/reports/tax-package.zip", async (c) => {
  const p = await preparerPackage(getDb(), actorOf(c), queryYear(c), queryProperty(c));
  return c.body(p.stream, 200, {
    "Content-Type": "application/zip",
    "Content-Disposition": disposition("attachment", p.filename),
    "Cache-Control": "no-store",
  });
});

/** Everything in this portfolio as one zip, for its own people (a full backup is the server administrator's). */
api.get("/export/portfolio.zip", (c) => {
  const z = portfolioExport(getDb(), actorOf(c));
  return c.body(z.stream, 200, {
    "Content-Type": "application/zip",
    "Content-Disposition": disposition("attachment", z.filename),
    "Cache-Control": "no-store",
  });
});

api.get("/export/transactions.csv", (c) => {
  const { limit: _l, offset: _o, ...q } = c.req.query();
  const items = ledger.listAllTransactions(getDb(), { ...q, property_id: queryScope(c) });
  return csvResponse(
    c,
    transactionsCsv(items),
    `transactions${c.req.query("year") ? "-" + c.req.query("year") : ""}.csv`,
  );
});

// Full backup (admin): database snapshot + receipts as a zip.
api.get("/backup", (c) => {
  const b = createBackup(getDb(), actorOf(c));
  return c.body(b.stream, 200, {
    "Content-Type": "application/zip",
    "Content-Disposition": disposition("attachment", b.filename),
    "Cache-Control": "no-store",
  });
});

// Restore (admin): replace all data with a backup zip sent as the raw request body.
api.post("/backup/restore", async (c) => {
  const actor = actorOf(c);
  requireInstanceAdmin(actor); // before reading a large body
  const data = Buffer.from(await c.req.arrayBuffer());
  if (!data.length) throw badRequest("Send the backup .zip as the request body");
  return c.json(await restoreBackup(getDb(), actor, data, sourceName(c.req.header("x-filename"))));
});

const sourceName = (h: string | undefined) => {
  try {
    return h ? decodeURIComponent(h).slice(0, 200) : "upload";
  } catch {
    return "upload";
  }
};

function csvResponse(c: Context, csv: string, filename: string) {
  return c.body(csv, 200, {
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": disposition("attachment", filename),
  });
}

// ---------------- audit ----------------

const auditQuery = z.object({
  ...auditFilters,
  entity: z.string().optional(),
  entity_id: z.coerce.number().int().optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(100),
  offset: z.coerce.number().int().min(0).default(0),
  hide_logins: z.preprocess((v) => v === "true", z.boolean()).optional(),
});
api.get("/audit", (c) => {
  const db = getDb();
  return c.json(annotate(db, listAudit(db, auditQuery.parse(c.req.query()))));
});
api.get("/audit/filters", (c) => c.json(auditFilterOptions(getDb())));
api.post("/audit/:id/undo", (c) => c.json(undoAudit(getDb(), actorOf(c), id(c))));

// ---------------- API keys & users ----------------

api.get("/api-keys", (c) => c.json(auth.listApiKeys(getDb(), actorOf(c))));
api.post("/api-keys", async (c) =>
  c.json(auth.createApiKey(getDb(), actorOf(c), auth.apiKeyInput.parse(await body(c))), 201),
);
api.delete("/api-keys/:id", (c) => {
  auth.revokeApiKey(getDb(), actorOf(c), id(c));
  return c.json({ ok: true });
});

// ---------------- this portfolio: its name, members and invite links ----------------

const browserOnly = (c: Context<Env>) => {
  const actor = actorOf(c);
  if (actor.apiKeyId) throw new AppError(403, "Manage people from a browser session");
  return actor;
};

api.get("/portfolio", (c) => c.json(portfolios.currentPortfolio(getDb())));
/** Leave this portfolio yourself. */
api.delete("/portfolio/membership", (c) => c.json(portfolios.leaveCurrentPortfolio(getDb(), actorOf(c))));
api.patch("/portfolio", async (c) => c.json(portfolios.renameCurrentPortfolio(getDb(), browserOnly(c), await body(c))));

/** Members of this portfolio (its admins). */
api.get("/users", (c) => c.json(portfolios.listMembers(getDb(), actorOf(c))));
/** A new login with a password, in this portfolio (the server's administrator; portfolio admins send invites). */
api.post("/users", async (c) =>
  c.json(await auth.createUser(getDb(), browserOnly(c), auth.userCreateInput.parse(await body(c))), 201),
);
/** `role` is this portfolio's membership (its admins); name, password and disabled change the login (server admin). */
api.patch("/users/:id", async (c) =>
  c.json(await portfolios.updateMember(getDb(), browserOnly(c), id(c), await body(c))),
);
api.delete("/users/:id", (c) => c.json(portfolios.removeMember(getDb(), browserOnly(c), id(c))));
/** Undo a removal (the toast's Undo): the role and API keys it had. */
api.post("/users/:id/restore", (c) => c.json(portfolios.restoreMember(getDb(), browserOnly(c), id(c))));

api.get("/invites", (c) => c.json(invites.listInvites(getDb(), actorOf(c))));
api.post("/invites", async (c) => c.json(invites.createInvite(getDb(), browserOnly(c), await body(c)), 201));
api.delete("/invites/:id", (c) => c.json(invites.revokeInvite(getDb(), browserOnly(c), id(c))));
api.post("/invites/:id/restore", (c) => c.json(invites.restoreInvite(getDb(), browserOnly(c), id(c))));

// ---------------- the whole server (its administrator) ----------------

api.get("/admin/portfolios", (c) => c.json(portfolios.listAllPortfolios(getDb(), actorOf(c))));
api.post("/admin/portfolios", async (c) =>
  c.json(portfolios.createPortfolio(getDb(), browserOnly(c), await body(c)), 201),
);
api.patch("/admin/portfolios/:id", async (c) =>
  c.json(portfolios.updatePortfolio(getDb(), browserOnly(c), id(c), await body(c))),
);
/** An invite link to any portfolio: how a new one gets its first admin. */
api.post("/admin/portfolios/:id/invites", async (c) =>
  c.json(invites.createInviteFor(getDb(), browserOnly(c), id(c), await body(c)), 201),
);
api.get("/admin/users", (c) => c.json(portfolios.listLogins(getDb(), actorOf(c))));
/** A new login with a password, joining the portfolio named by `portfolio_id`. */
api.post("/admin/users", async (c) =>
  c.json(await portfolios.createLogin(getDb(), browserOnly(c), await body(c)), 201),
);
const activityPeriod = z.enum(ACTIVITY_PERIODS).optional();
api.get("/admin/activity", (c) =>
  c.json(serverActivity(getDb(), actorOf(c), new Date(), activityPeriod.parse(c.req.query("period"))), 200, {
    "Cache-Control": "no-store",
  }),
);
/** The server's own activity: backups, logins, portfolios (not what's in any portfolio). */
api.get("/admin/audit", (c) =>
  c.json(
    listServerAudit(
      getDb(),
      actorOf(c),
      auditQuery.parse(c.req.query()),
      activityPeriod.parse(c.req.query("period")),
    ).map((r) => ({
      ...r,
      undo: null,
      undone: false,
    })),
  ),
);
api.patch("/admin/users/:id", async (c) =>
  c.json(await portfolios.updateLogin(getDb(), browserOnly(c), id(c), await body(c))),
);
/** The login's role in one of its portfolios (`portfolio_id`), whatever the administrator's own role there. */
api.patch("/admin/users/:id/membership", async (c) =>
  c.json(portfolios.setLoginRole(getDb(), browserOnly(c), id(c), await body(c))),
);
/** Delete a login: it loses every portfolio and every way in; history keeps its name. Can't be undone. */
api.delete("/admin/users/:id", async (c) => c.json(await portfolios.deleteLogin(getDb(), browserOnly(c), id(c))));
