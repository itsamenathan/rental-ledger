/**
 * Database schema. Change tables here, then run `vp run db:generate` to create a migration in
 * server/db/migrations. Migrations are applied automatically on startup.
 */
import { sql } from "drizzle-orm";
import {
  blob,
  type AnySQLiteColumn,
  check,
  foreignKey,
  index,
  integer,
  real,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

const now = sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`;
const createdAt = () => text("created_at").notNull().default(now);

export const users = sqliteTable(
  "users",
  {
    id: integer("id").primaryKey(),
    email: text("email").notNull(),
    name: text("name").notNull().default(""),
    passwordHash: text("password_hash"),
    /** Unused since roles moved to `memberships` (kept: dropping it would rebuild the users table) */
    role: text("role", { enum: ["admin", "member", "viewer"] })
      .notNull()
      .default("member"),
    oidcSub: text("oidc_sub").unique(),
    /** Runs the server: creates portfolios, sees every login, may open any portfolio read-only (audited there) */
    isInstanceAdmin: integer("is_instance_admin", { mode: "boolean" }).notNull().default(false),
    disabled: integer("disabled", { mode: "boolean" }).notNull().default(false),
    /**
     * Deleted by the server's administrator (Server → Logins): no access, password, SSO link or sign-in, hidden from
     * the lists. The row stays so entries and change history still name who did what; the email can be used again.
     */
    deletedAt: text("deleted_at"),
    /** The person's own preferences (see services/user-settings.ts); only keys they changed are stored */
    settings: text("settings", { mode: "json" })
      .notNull()
      .default(sql`'{}'`),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("users_email_unique")
      .on(sql`lower(${t.email})`)
      .where(sql`${t.deletedAt} IS NULL`),
    check("users_role_check", sql`${t.role} IN ('admin','member','viewer')`),
  ],
);

/**
 * One person's or household's portfolio: their properties, categories, receipt rules, import profiles and audit log.
 * Logins belong to portfolios through `memberships`. See docs/plans/portfolios.md.
 */
export const portfolios = sqliteTable(
  "portfolios",
  {
    id: integer("id").primaryKey(),
    /** Web address, from the name (server/slugs.ts): /<slug>/… in the app, ?portfolio=<slug> on API calls */
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    archived: integer("archived", { mode: "boolean" }).notNull().default(false),
    /**
     * Recurring bills used to be worked out from history on every request. The one-time step that turned each
     * portfolio's detected bills into `recurring_series` rows (`backfillRecurringSeries`, after migrating) is done
     * when this is true. New portfolios start true; the migration set existing ones to false.
     */
    recurringBackfilled: integer("recurring_backfilled", { mode: "boolean" }).notNull().default(true),
    createdAt: createdAt(),
  },
  // Names needn't be unique: a server-wide unique name would let one portfolio's admin find out what others are
  // called. Slugs are unique, so only the instance admin sets them (creating a portfolio, changing a web address), and a
  // "taken" answer tells a portfolio admin nothing.
  (t) => [uniqueIndex("portfolios_slug_unique").on(t.slug)],
);

/**
 * A one-time link that lets someone join a portfolio with a role (services/invites.ts). Only a hash of the token is
 * kept; it expires, can be revoked, and works once.
 */
export const invites = sqliteTable(
  "invites",
  {
    id: integer("id").primaryKey(),
    portfolioId: integer("portfolio_id")
      .notNull()
      .references(() => portfolios.id, { onDelete: "cascade" }),
    /** sha256 of the token */
    tokenHash: text("token_hash").notNull().unique(),
    role: text("role", { enum: ["admin", "member", "viewer"] }).notNull(),
    /** Who it's for, as the admin wrote it (shown in the list; not checked) */
    note: text("note").notNull().default(""),
    createdBy: integer("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    expiresAt: text("expires_at").notNull(),
    acceptedAt: text("accepted_at"),
    acceptedBy: integer("accepted_by").references(() => users.id, { onDelete: "set null" }),
    revokedAt: text("revoked_at"),
  },
  (t) => [
    index("invites_portfolio").on(t.portfolioId),
    check("invites_role_check", sql`${t.role} IN ('admin','member','viewer')`),
  ],
);

/** Who can open a portfolio. The role here replaces users.role once memberships carry permissions (phase 2). */
export const memberships = sqliteTable(
  "memberships",
  {
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    portfolioId: integer("portfolio_id")
      .notNull()
      .references(() => portfolios.id, { onDelete: "cascade" }),
    role: text("role", { enum: ["admin", "member", "viewer"] })
      .notNull()
      .default("member"),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.portfolioId] }),
    index("memberships_portfolio").on(t.portfolioId),
    check("memberships_role_check", sql`${t.role} IN ('admin','member','viewer')`),
  ],
);

export const sessions = sqliteTable(
  "sessions",
  {
    /** sha256 of the session token */
    id: text("id").primaryKey(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
    expiresAt: text("expires_at").notNull(),
  },
  (t) => [index("sessions_user").on(t.userId)],
);

export const apiKeys = sqliteTable(
  "api_keys",
  {
    id: integer("id").primaryKey(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** A key works in one portfolio */
    portfolioId: integer("portfolio_id")
      .notNull()
      .references(() => portfolios.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    prefix: text("prefix").notNull(),
    /** sha256 of the full key */
    keyHash: text("key_hash").notNull().unique(),
    scope: text("scope", { enum: ["read", "write"] }).notNull(),
    createdAt: createdAt(),
    lastUsedAt: text("last_used_at"),
    revokedAt: text("revoked_at"),
  },
  (t) => [check("api_keys_scope_check", sql`${t.scope} IN ('read','write')`)],
);

export const properties = sqliteTable(
  "properties",
  {
    id: integer("id").primaryKey(),
    portfolioId: integer("portfolio_id")
      .notNull()
      .references(() => portfolios.id),
    name: text("name").notNull(),
    /** Web address within the portfolio, from the name (server/slugs.ts): /<portfolio>/<slug>/… */
    slug: text("slug").notNull(),
    address: text("address").notNull().default(""),
    notes: text("notes").notNull().default(""),
    archived: integer("archived", { mode: "boolean" }).notNull().default(false),
    /** City, state, ZIP and type of property for the tax worksheet; fields in services/properties.ts */
    worksheetDetails: text("worksheet_details", { mode: "json" })
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    trackUtilities: integer("track_utilities", { mode: "boolean" }).notNull().default(false),
    trackMortgage: integer("track_mortgage", { mode: "boolean" }).notNull().default(false),
    /** The state sales-tax account's Location ID for this property's quarterly return (services/state-tax.ts). */
    stateTaxLocationId: text("state_tax_location_id").notNull().default(""),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("properties_name_unique").on(t.portfolioId, sql`lower(${t.name})`),
    uniqueIndex("properties_slug_unique")
      .on(t.portfolioId, t.slug)
      .where(sql`slug <> ''`),
    /** Target of transactions' composite foreign key */
    uniqueIndex("properties_portfolio_id").on(t.id, t.portfolioId),
  ],
);

export const categories = sqliteTable(
  "categories",
  {
    id: integer("id").primaryKey(),
    portfolioId: integer("portfolio_id")
      .notNull()
      .references(() => portfolios.id),
    name: text("name").notNull(),
    kind: text("kind", { enum: ["income", "expense"] }).notNull(),
    defaultAllocation: text("default_allocation", { enum: ["direct", "indirect"] }),
    description: text("description").notNull().default(""),
    sortOrder: integer("sort_order").notNull().default(0),
    archived: integer("archived", { mode: "boolean" }).notNull().default(false),
    /**
     * When an expense in this category should have a receipt: 'always' (any amount), 'threshold' (at least
     * receiptMinCents, or the app default) or 'never'. Decided in services/receipts.ts. Validated by zod, not a
     * CHECK, so adding it didn't rebuild the table.
     */
    receiptPolicy: text("receipt_policy", { enum: ["always", "threshold", "never"] })
      .notNull()
      .default("threshold"),
    /** Threshold override for 'threshold'; null = the app default (RECEIPT_MIN_DOLLARS) */
    receiptMinCents: integer("receipt_min_cents"),
  },
  (t) => [
    uniqueIndex("categories_name_unique").on(t.portfolioId, sql`lower(${t.name})`),
    /** Target of transactions' composite foreign key */
    uniqueIndex("categories_portfolio_id").on(t.id, t.portfolioId),
    check("categories_kind_check", sql`${t.kind} IN ('income','expense')`),
    check("categories_allocation_check", sql`${t.defaultAllocation} IN ('direct','indirect')`),
  ],
);

/**
 * Saved subcategories, so they can be offered before first use. Transactions store the subcategory as text;
 * rename/remove in services/categories.ts keep both in step.
 */
export const subcategories = sqliteTable(
  "subcategories",
  {
    id: integer("id").primaryKey(),
    categoryId: integer("category_id")
      .notNull()
      .references(() => categories.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    createdAt: createdAt(),
    /** Receipt rule for entries in this subcategory; null = same as the category (services/receipts.ts) */
    receiptPolicy: text("receipt_policy", { enum: ["always", "threshold", "never"] }),
    /** Threshold for 'threshold'; null = the category's, then the app default */
    receiptMinCents: integer("receipt_min_cents"),
  },
  (t) => [uniqueIndex("subcategories_category_name").on(t.categoryId, t.name)],
);

/**
 * A recurring bill or income the person (or the first-run backfill) confirmed: one property's rent-like thing that
 * comes every `cadence` months. Entries belong to it through `transactions.recurring_id`, so renaming a vendor or
 * subcategory on an entry can't make the bill look unpaid. Its category, vendor, subcategory and allocation are those of
 * its latest entry (services/recurring.ts); only the name can be overridden here.
 */
export const recurringSeries = sqliteTable(
  "recurring_series",
  {
    id: integer("id").primaryKey(),
    portfolioId: integer("portfolio_id")
      .notNull()
      .references(() => portfolios.id),
    propertyId: integer("property_id").notNull(),
    /** "" = named after its latest entry (vendor · subcategory, else the category) */
    name: text("name").notNull().default(""),
    /** Months between payments: 1, 2, 3, 4, 6 or 12 */
    cadence: integer("cadence").notNull().default(1),
    /** false = "not tracked": not a bill, or one the person stopped tracking. Its entries stay linked. */
    tracked: integer("tracked", { mode: "boolean" }).notNull().default(true),
    createdAt: createdAt(),
    createdBy: integer("created_by").references(() => users.id),
  },
  (t) => [
    foreignKey({
      name: "recurring_series_property_fk",
      columns: [t.propertyId, t.portfolioId],
      foreignColumns: [properties.id, properties.portfolioId],
    }),
    index("recurring_series_portfolio").on(t.portfolioId),
    check("recurring_series_cadence_check", sql`${t.cadence} IN (1,2,3,4,6,12)`),
  ],
);

export const transactions = sqliteTable(
  "transactions",
  {
    id: integer("id").primaryKey(),
    /** Always the property's portfolio (composite foreign keys below); bank-import dedupe is per portfolio */
    portfolioId: integer("portfolio_id").notNull(),
    propertyId: integer("property_id").notNull(),
    /** Cash-basis date paid/received, YYYY-MM-DD */
    date: text("date").notNull(),
    /** Signed: income positive, expenses negative */
    amountCents: integer("amount_cents").notNull(),
    categoryId: integer("category_id").notNull(),
    subcategory: text("subcategory").notNull().default(""),
    vendor: text("vendor").notNull().default(""),
    allocation: text("allocation", { enum: ["direct", "indirect"] }),
    /** Flagged for the preparer to decide whether it should be depreciated rather than expensed. Totals don't change. */
    possibleDepreciation: integer("possible_depreciation", { mode: "boolean" }).notNull().default(false),
    /** Why it was flagged, for the preparer. "" = no note. */
    depreciationNote: text("depreciation_note").notNull().default(""),
    description: text("description").notNull().default(""),
    account: text("account").notNull().default(""),
    reference: text("reference").notNull().default(""),
    needsReview: integer("needs_review", { mode: "boolean" }).notNull().default(false),
    reviewNote: text("review_note").notNull().default(""),
    source: text("source").notNull().default("web"),
    externalId: text("external_id"),
    /** Random id the app generates when an entry is saved (offline outbox); a replay returns the existing row. */
    clientId: text("client_id"),
    /** The entry this one belongs with, e.g. a Stripe fee and its add-back point at their deposit. Null = none. */
    linkedTo: integer("linked_to").references((): AnySQLiteColumn => transactions.id),
    /** The recurring bill this entry is a payment of (`recurring_series`). Null = none. */
    recurringId: integer("recurring_id").references((): AnySQLiteColumn => recurringSeries.id),
    createdAt: createdAt(),
    createdBy: integer("created_by").references(() => users.id),
    updatedAt: text("updated_at").notNull().default(now),
    updatedBy: integer("updated_by").references(() => users.id),
    deletedAt: text("deleted_at"),
  },
  (t) => [
    foreignKey({
      name: "transactions_property_fk",
      columns: [t.propertyId, t.portfolioId],
      foreignColumns: [properties.id, properties.portfolioId],
    }),
    foreignKey({
      name: "transactions_category_fk",
      columns: [t.categoryId, t.portfolioId],
      foreignColumns: [categories.id, categories.portfolioId],
    }),
    uniqueIndex("transactions_external_id").on(t.portfolioId, t.externalId),
    uniqueIndex("transactions_client_id").on(t.portfolioId, t.clientId),
    check("transactions_date_check", sql`${t.date} GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'`),
    check("transactions_allocation_check", sql`${t.allocation} IN ('direct','indirect')`),
    index("tx_date")
      .on(t.date)
      .where(sql`${t.deletedAt} IS NULL`),
    index("tx_property_date").on(t.propertyId, t.date),
    index("tx_category").on(t.categoryId),
    index("tx_linked_to")
      .on(t.linkedTo)
      .where(sql`${t.linkedTo} IS NOT NULL`),
    index("tx_recurring")
      .on(t.recurringId)
      .where(sql`${t.recurringId} IS NOT NULL`),
    index("tx_review")
      .on(t.needsReview)
      .where(sql`${t.needsReview} = 1 AND ${t.deletedAt} IS NULL`),
  ],
);

export const attachments = sqliteTable(
  "attachments",
  {
    id: integer("id").primaryKey(),
    transactionId: integer("transaction_id")
      .notNull()
      .references(() => transactions.id, { onDelete: "cascade" }),
    filename: text("filename").notNull(),
    contentType: text("content_type").notNull(),
    size: integer("size").notNull(),
    sha256: text("sha256").notNull(),
    /** Identical files share one stored file, so several rows can point at the same key. */
    storageKey: text("storage_key").notNull(),
    createdAt: createdAt(),
    createdBy: integer("created_by").references(() => users.id),
  },
  (t) => [
    index("attachments_tx").on(t.transactionId),
    index("attachments_sha").on(t.sha256),
    index("attachments_key").on(t.storageKey),
  ],
);

/**
 * Receipts uploaded from the entry form before the entry is saved. Saving the entry (`upload_ids`) turns them into
 * attachments; the form discards them if it's closed without saving, and stale ones are pruned. The stored file may be
 * shared with attachments or manager documents (same sha256).
 */
export const pendingUploads = sqliteTable(
  "pending_uploads",
  {
    id: integer("id").primaryKey(),
    portfolioId: integer("portfolio_id")
      .notNull()
      .references(() => portfolios.id, { onDelete: "cascade" }),
    filename: text("filename").notNull(),
    contentType: text("content_type").notNull(),
    size: integer("size").notNull(),
    sha256: text("sha256").notNull(),
    storageKey: text("storage_key").notNull(),
    createdAt: createdAt(),
    createdBy: integer("created_by")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
  },
  (t) => [index("pending_uploads_key").on(t.storageKey), index("pending_uploads_sha").on(t.sha256)],
);

/**
 * A small JPEG picture of a stored file that isn't an image itself (a scanned PDF's first page, made by the scanner on
 * the phone), keyed by the file's sha256 so every row sharing the file shares it. Removed with the file's last
 * reference (`dropOrphanPreviews` in `server/services/storage.ts`).
 */
export const filePreviews = sqliteTable("file_previews", {
  sha256: text("sha256").primaryKey(),
  data: blob("data", { mode: "buffer" }).notNull(),
  createdAt: createdAt(),
});

/**
 * Property-manager paperwork saved for re-checking later: owner-statement CSVs and invoices, one row per file.
 * `text` keeps the CSV / extracted invoice text, parsed when read (saved-paperwork.ts), so parser fixes apply to old
 * months after a restart.
 * Files live in the uploads folder and may share a stored file with attachments (same sha256).
 */
export const managerDocuments = sqliteTable(
  "manager_documents",
  {
    id: integer("id").primaryKey(),
    propertyId: integer("property_id")
      .notNull()
      .references(() => properties.id),
    /** Service month, YYYY-MM */
    month: text("month").notNull(),
    kind: text("kind", { enum: ["statement", "invoice"] }).notNull(),
    filename: text("filename").notNull(),
    contentType: text("content_type").notNull(),
    size: integer("size").notNull(),
    sha256: text("sha256").notNull(),
    storageKey: text("storage_key").notNull(),
    text: text("text").notNull(),
    /** Invoice number, for invoices */
    reference: text("reference").notNull().default(""),
    createdAt: createdAt(),
    createdBy: integer("created_by").references(() => users.id),
  },
  (t) => [
    index("manager_documents_month").on(t.propertyId, t.month),
    uniqueIndex("manager_documents_sha").on(t.propertyId, t.sha256),
    check("manager_documents_kind_check", sql`${t.kind} IN ('statement','invoice')`),
    check("manager_documents_month_check", sql`${t.month} GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]'`),
  ],
);

/** "Explained" notes on manager-statement checks, so a known difference stops being reported as a to-do. */
export const managerAcknowledgements = sqliteTable(
  "manager_acknowledgements",
  {
    id: integer("id").primaryKey(),
    propertyId: integer("property_id")
      .notNull()
      .references(() => properties.id),
    month: text("month").notNull(),
    /** Check.key from services/manager-statement.ts */
    checkKey: text("check_key").notNull(),
    note: text("note").notNull().default(""),
    createdAt: createdAt(),
    createdBy: integer("created_by").references(() => users.id),
  },
  (t) => [uniqueIndex("manager_acknowledgements_unique").on(t.propertyId, t.month, t.checkKey)],
);

/**
 * Invoice phrases the user said legitimately recur ("light bulbs"), per property, so the cross-month repeat check in
 * services/invoice-repeats.ts stops flagging them. `phrase` is the normalized text (normalizePhrase).
 */
export const invoiceRepeatDismissals = sqliteTable(
  "invoice_repeat_dismissals",
  {
    id: integer("id").primaryKey(),
    propertyId: integer("property_id")
      .notNull()
      .references(() => properties.id),
    phrase: text("phrase").notNull(),
    note: text("note").notNull().default(""),
    createdAt: createdAt(),
    createdBy: integer("created_by").references(() => users.id),
  },
  (t) => [uniqueIndex("invoice_repeat_dismissals_unique").on(t.propertyId, t.phrase)],
);

export const occupancy = sqliteTable(
  "occupancy",
  {
    id: integer("id").primaryKey(),
    propertyId: integer("property_id")
      .notNull()
      .references(() => properties.id),
    /** YYYY-MM */
    month: text("month").notNull(),
    nightsAvailable: integer("nights_available"),
    nightsBooked: integer("nights_booked").notNull().default(0),
    ownerNights: integer("owner_nights").notNull().default(0),
    checkIns: integer("check_ins").notNull().default(0),
    notes: text("notes").notNull().default(""),
  },
  (t) => [
    uniqueIndex("occupancy_property_month").on(t.propertyId, t.month),
    check("occupancy_month_check", sql`${t.month} GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]'`),
  ],
);

/**
 * Personal-use stays (owner, family, below-market rent), by date. end_date is the checkout day (exclusive), like
 * calendar_events: Mar 3 → Mar 6 is 3 nights. Stays of one property never overlap (enforced in
 * services/owner-stays.ts). For any month a stay has a night in, owner_nights is derived from the stays and the
 * stored occupancy.owner_nights is ignored (kept, so it comes back when the stays are removed).
 */
export const ownerStays = sqliteTable(
  "owner_stays",
  {
    id: integer("id").primaryKey(),
    propertyId: integer("property_id")
      .notNull()
      .references(() => properties.id),
    startDate: text("start_date").notNull(),
    endDate: text("end_date").notNull(),
    /** owner | family | below_market; all count as personal days. null = not said */
    kind: text("kind", { enum: ["owner", "family", "below_market"] }),
    note: text("note").notNull().default(""),
    createdAt: createdAt(),
    createdBy: integer("created_by").references(() => users.id),
    updatedAt: text("updated_at").notNull().default(now),
  },
  (t) => [
    index("owner_stays_property_dates").on(t.propertyId, t.startDate),
    check("owner_stays_dates_check", sql`${t.endDate} > ${t.startDate}`),
    check("owner_stays_kind_check", sql`${t.kind} IS NULL OR ${t.kind} IN ('owner','family','below_market')`),
  ],
);

/** Blocked calendar ranges the user said were not an owner stay ("Not a stay"), so they aren't suggested again. */
export const ownerStayDismissals = sqliteTable(
  "owner_stay_dismissals",
  {
    id: integer("id").primaryKey(),
    propertyId: integer("property_id")
      .notNull()
      .references(() => properties.id),
    startDate: text("start_date").notNull(),
    endDate: text("end_date").notNull(),
    createdAt: createdAt(),
    createdBy: integer("created_by").references(() => users.id),
  },
  (t) => [uniqueIndex("owner_stay_dismissals_unique").on(t.propertyId, t.startDate, t.endDate)],
);

/**
 * "Mark as explained" on a month whose calendar guest nights differ from the saved occupancy. Remembers both sides' numbers:
 * the month is asked about again as soon as the calendar or the saved row changes.
 */
export const occupancyCalendarKeeps = sqliteTable(
  "occupancy_calendar_keeps",
  {
    id: integer("id").primaryKey(),
    propertyId: integer("property_id")
      .notNull()
      .references(() => properties.id),
    month: text("month").notNull(),
    calendarNights: integer("calendar_nights").notNull(),
    calendarCheckIns: integer("calendar_check_ins").notNull(),
    /** null when nothing was saved for the month */
    storedNights: integer("stored_nights"),
    storedCheckIns: integer("stored_check_ins"),
    note: text("note").notNull().default(""),
    createdAt: createdAt(),
    createdBy: integer("created_by").references(() => users.id),
  },
  (t) => [uniqueIndex("occupancy_calendar_keeps_unique").on(t.propertyId, t.month)],
);

export const taxYears = sqliteTable(
  "tax_years",
  {
    propertyId: integer("property_id")
      .notNull()
      .references(() => properties.id),
    year: integer("year").notNull(),
    /** From Form 1098 */
    mortgageInterestCents: integer("mortgage_interest_cents"),
    /** unused: the day counts now only come from occupancy. Kept so values saved earlier aren't lost */
    rentalDaysOverride: integer("rental_days_override"),
    personalDaysOverride: integer("personal_days_override"),
    /** Paid out of mortgage escrow, from the lender's year-end statement; added to the worksheet's own lines */
    escrowPropertyTaxCents: integer("escrow_property_tax_cents"),
    escrowInsuranceCents: integer("escrow_insurance_cents"),
    notes: text("notes").notNull().default(""),
  },
  (t) => [primaryKey({ columns: [t.propertyId, t.year] })],
);

export const auditLog = sqliteTable(
  "audit_log",
  {
    id: integer("id").primaryKey(),
    at: text("at").notNull().default(now),
    /** null for entries about a login rather than a portfolio (users, sessions, preferences) */
    portfolioId: integer("portfolio_id").references(() => portfolios.id, { onDelete: "cascade" }),
    userId: integer("user_id").references(() => users.id, { onDelete: "set null" }),
    apiKeyId: integer("api_key_id").references(() => apiKeys.id, { onDelete: "set null" }),
    /** web | api | mcp | cli */
    via: text("via").notNull(),
    action: text("action").notNull(),
    entity: text("entity").notNull(),
    entityId: integer("entity_id"),
    /** JSON */
    changes: text("changes", { mode: "json" }),
  },
  (t) => [index("audit_entity").on(t.entity, t.entityId), index("audit_portfolio_at").on(t.portfolioId, t.at)],
);

/**
 * "Nothing was due this month" for one month of a recurring bill (`month` = YYYY-MM). Before recurring bills were
 * stored, a row also said "stop tracking" (month = '') and named its series by a text key; `series_key` and
 * those rows are only read once, by `backfillRecurringSeries`, which fills `series_id`.
 */
export const recurringDismissals = sqliteTable(
  "recurring_dismissals",
  {
    id: integer("id").primaryKey(),
    portfolioId: integer("portfolio_id")
      .notNull()
      .references(() => portfolios.id),
    seriesId: integer("series_id").references(() => recurringSeries.id, { onDelete: "cascade" }),
    /** Legacy "property:category:vendor:subcategory"; unused once `series_id` is set */
    seriesKey: text("series_key"),
    month: text("month").notNull().default(""),
    note: text("note").notNull().default(""),
    createdAt: createdAt(),
    createdBy: integer("created_by").references(() => users.id),
  },
  (t) => [uniqueIndex("recurring_dismissals_series_month").on(t.seriesId, t.month)],
);

/**
 * Pairs of entries someone said are not duplicates of each other ("Not a duplicate" on the To do page). One row per
 * pair that matched the possible-duplicate rule when dismissed, lower id first. A pair stops mattering by itself when
 * an edit means it no longer matches; a dismissal never changes the entries.
 */
export const possibleDuplicateDismissals = sqliteTable(
  "possible_duplicate_dismissals",
  {
    id: integer("id").primaryKey(),
    portfolioId: integer("portfolio_id")
      .notNull()
      .references(() => portfolios.id),
    lowId: integer("low_id")
      .notNull()
      .references(() => transactions.id, { onDelete: "cascade" }),
    highId: integer("high_id")
      .notNull()
      .references(() => transactions.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
    createdBy: integer("created_by").references(() => users.id),
  },
  (t) => [uniqueIndex("possible_duplicate_dismissals_pair").on(t.lowId, t.highId)],
);

/**
 * Vendors that never need a receipt (e.g. Airbnb, Stripe), whatever the category or subcategory. Matched
 * case-insensitively against a transaction's vendor. Subcategories have their own rule on `subcategories`.
 */
export const receiptExclusions = sqliteTable(
  "receipt_exclusions",
  {
    id: integer("id").primaryKey(),
    portfolioId: integer("portfolio_id")
      .notNull()
      .references(() => portfolios.id),
    name: text("name").notNull(),
    note: text("note").notNull().default(""),
    createdAt: createdAt(),
    createdBy: integer("created_by").references(() => users.id),
  },
  (t) => [uniqueIndex("receipt_exclusions_name").on(t.portfolioId, sql`lower(${t.name})`)],
);

/**
 * Saved CSV column mappings, one per bank/card/provider export layout. `headers` is the file's header row (JSON
 * array) so a new upload with the same columns picks its profile automatically; `mapping` is the JSON ImportMapping
 * from services/csv-import.ts, with columns referenced by header name.
 */
export const importProfiles = sqliteTable(
  "import_profiles",
  {
    id: integer("id").primaryKey(),
    portfolioId: integer("portfolio_id")
      .notNull()
      .references(() => portfolios.id),
    name: text("name").notNull(),
    headers: text("headers").notNull().default("[]"),
    mapping: text("mapping").notNull(),
    createdAt: createdAt(),
    updatedAt: text("updated_at").notNull().default(now),
  },
  (t) => [uniqueIndex("import_profiles_name").on(t.portfolioId, sql`lower(${t.name})`)],
);

/**
 * Booking calendars to import (Airbnb/VRBO iCal export links). url is null for a feed filled by uploading an
 * .ics file. The url carries a secret token, so it is never logged or shown to read-only users.
 */
export const calendarFeeds = sqliteTable("calendar_feeds", {
  id: integer("id").primaryKey(),
  propertyId: integer("property_id")
    .notNull()
    .references(() => properties.id),
  name: text("name").notNull(),
  url: text("url"),
  lastSyncedAt: text("last_synced_at"),
  lastError: text("last_error"),
  createdAt: createdAt(),
});

/**
 * Booking calendar events: reservations and blocked dates.
 * - source 'feed': imported from a calendar feed (feed_id set). Every sync upserts them by uid; missing ones that
 *   haven't ended are deleted (cancelled), past ones are kept.
 * - source 'history': past stays imported from a reservations export (Airbnb "Export to CSV"), feed_id null and
 *   uid = the confirmation code. Syncs never touch them; they are removed only per property.
 * Dates are YYYY-MM-DD; end_date is the checkout day (exclusive).
 */
export const calendarEvents = sqliteTable(
  "calendar_events",
  {
    id: integer("id").primaryKey(),
    propertyId: integer("property_id")
      .notNull()
      .references(() => properties.id),
    feedId: integer("feed_id").references(() => calendarFeeds.id, { onDelete: "cascade" }),
    source: text("source", { enum: ["feed", "history"] })
      .notNull()
      .default("feed"),
    uid: text("uid").notNull(),
    kind: text("kind", { enum: ["reserved", "blocked"] }).notNull(),
    startDate: text("start_date").notNull(),
    endDate: text("end_date").notNull(),
    summary: text("summary").notNull().default(""),
    createdAt: createdAt(),
    updatedAt: text("updated_at").notNull().default(now),
  },
  (t) => [
    uniqueIndex("calendar_events_feed_uid").on(t.feedId, t.uid),
    uniqueIndex("calendar_events_history_uid")
      .on(t.propertyId, t.uid)
      .where(sql`${t.feedId} IS NULL`),
    index("calendar_events_property_dates").on(t.propertyId, t.startDate),
    check("calendar_events_kind_check", sql`${t.kind} IN ('reserved','blocked')`),
    check("calendar_events_source_check", sql`${t.source} IN ('feed','history')`),
    check("calendar_events_source_feed_check", sql`(${t.source} = 'feed') = (${t.feedId} IS NOT NULL)`),
    check("calendar_events_dates_check", sql`${t.endDate} > ${t.startDate}`),
  ],
);

/**
 * Quarterly state sales-tax returns that were paid, one row per property and quarter (services/state-tax.ts). There
 * is no stored status: a row means paid; no row means open (overdue once the due date, derived from year + quarter,
 * has passed). The gross is computed from saved manager statements; gross_filed_cents is what was actually filed.
 * transaction_id links the ledger expense (Taxes, no subcategory, direct) that records the payment.
 */
export const stateTaxFilings = sqliteTable(
  "state_tax_filings",
  {
    id: integer("id").primaryKey(),
    propertyId: integer("property_id")
      .notNull()
      .references(() => properties.id),
    year: integer("year").notNull(),
    quarter: integer("quarter").notNull(),
    grossFiledCents: integer("gross_filed_cents"),
    amountPaidCents: integer("amount_paid_cents").notNull(),
    /** YYYY-MM-DD */
    paidDate: text("paid_date").notNull(),
    confirmation: text("confirmation").notNull().default(""),
    transactionId: integer("transaction_id").references(() => transactions.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    createdBy: integer("created_by").references(() => users.id),
    updatedAt: text("updated_at").notNull().default(now),
    updatedBy: integer("updated_by").references(() => users.id),
  },
  (t) => [
    uniqueIndex("state_tax_filings_quarter").on(t.propertyId, t.year, t.quarter),
    uniqueIndex("state_tax_filings_tx")
      .on(t.transactionId)
      .where(sql`${t.transactionId} IS NOT NULL`),
    check("state_tax_filings_quarter_check", sql`${t.quarter} BETWEEN 1 AND 4`),
  ],
);

/** Something a property uses and measures each month (electric in kWh). */
export const utilities = sqliteTable(
  "utilities",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    propertyId: integer("property_id")
      .notNull()
      .references(() => properties.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    unit: text("unit").notNull(),
    position: integer("position").notNull(),
    archived: integer("archived", { mode: "boolean" }).notNull().default(false),
  },
  (t) => [uniqueIndex("utility_name").on(t.propertyId, sql`lower(${t.name})`)],
);
/** One month's usage of a utility. */
export const utilityReadings = sqliteTable(
  "utility_readings",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    utilityId: integer("utility_id")
      .notNull()
      .references(() => utilities.id, { onDelete: "cascade" }),
    month: text("month").notNull(),
    usage: real("usage").notNull(),
  },
  (t) => [uniqueIndex("utility_reading_month").on(t.utilityId, t.month)],
);
/** What a provider charges for one or more utilities (`covers` holds their ids); none for internet or trash. */
export const bills = sqliteTable(
  "bills",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    propertyId: integer("property_id")
      .notNull()
      .references(() => properties.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    covers: text("covers", { mode: "json" }).$type<number[]>().notNull().default([]),
    position: integer("position").notNull(),
    archived: integer("archived", { mode: "boolean" }).notNull().default(false),
  },
  (t) => [uniqueIndex("bill_name").on(t.propertyId, sql`lower(${t.name})`)],
);
/** One month's amount on a bill, in positive cents, optionally linked to the transaction that paid it. */
export const billAmounts = sqliteTable(
  "bill_amounts",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    billId: integer("bill_id")
      .notNull()
      .references(() => bills.id, { onDelete: "cascade" }),
    month: text("month").notNull(),
    amountCents: integer("amount_cents"),
    transactionId: integer("transaction_id").references(() => transactions.id, { onDelete: "set null" }),
  },
  (t) => [uniqueIndex("bill_amount_month").on(t.billId, t.month), index("bill_amount_transaction").on(t.transactionId)],
);

export const loans = sqliteTable("loans", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  property_id: integer("property_id")
    .notNull()
    .references(() => properties.id, { onDelete: "cascade" }),
  nickname: text("nickname").notNull(),
  lender: text("lender"),
  original_cents: integer("original_cents").notNull(),
  rate: real("rate").notNull(),
  term_months: integer("term_months").notNull(),
  first_payment: text("first_payment").notNull(),
  payment_cents: integer("payment_cents").notNull(),
  closed: integer("closed", { mode: "boolean" }).notNull().default(false),
});
export const mortgageStatements = sqliteTable(
  "mortgage_statements",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    loan_id: integer("loan_id")
      .notNull()
      .references(() => loans.id, { onDelete: "cascade" }),
    month: text("month").notNull(),
    date: text("date").notNull(),
    total_cents: integer("total_cents").notNull(),
    principal_cents: integer("principal_cents").notNull(),
    interest_cents: integer("interest_cents").notNull(),
    escrow_cents: integer("escrow_cents"),
    balance_cents: integer("balance_cents").notNull(),
    escrow_balance_cents: integer("escrow_balance_cents"),
    rate: real("rate"),
    extra_cents: integer("extra_cents"),
    fees_cents: integer("fees_cents"),
    transaction_id: integer("transaction_id").references(() => transactions.id, { onDelete: "set null" }),
  },
  (t) => [uniqueIndex("loan_month").on(t.loan_id, t.month), uniqueIndex("mortgage_payment").on(t.transaction_id)],
);
