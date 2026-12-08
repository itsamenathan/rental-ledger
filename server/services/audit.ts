import { z } from "zod";
import { activityWindow, DEFAULT_ACTIVITY_PERIOD, type ActivityPeriod } from "../activity-period.ts";
import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, notInArray, or, sql, type SQL } from "drizzle-orm";
import { AppError, requireInstanceAdmin, type Actor } from "../context.ts";
import type { DB } from "../db.ts";
import { apiKeys, auditLog, memberships, users } from "../db/schema.ts";
import { currentPortfolioId } from "../portfolio.ts";

export const auditFilters = {
  from: z.iso.datetime().optional(),
  before: z.iso.datetime().optional(),
  by: z.union([z.literal("system"), z.coerce.number().int().positive()]).optional(),
  action: z.string().min(1).max(100).optional(),
};

export interface AuditQuery extends z.infer<z.ZodObject<typeof auditFilters>> {
  entity?: string;
  entity_id?: number;
  limit: number;
  offset?: number;
  /** leave out sign-ins/outs */
  hide_logins?: boolean;
}

/**
 * The current portfolio's entries, plus entries about a login (sign-ins, password changes, preferences, the login
 * being made or changed) of people who belong to it: decided by whom the entry is about, never by who made it, so the
 * server's administrator changing someone in another portfolio doesn't show here. Another portfolio's entries never
 * show.
 */
function visibleInPortfolio(db: DB) {
  const pid = currentPortfolioId(db);
  const members = db.select({ id: memberships.userId }).from(memberships).where(eq(memberships.portfolioId, pid));
  return or(
    eq(auditLog.portfolioId, pid),
    and(
      isNull(auditLog.portfolioId),
      inArray(auditLog.entity, ["user", "user_settings"]),
      inArray(auditLog.entityId, members),
    ),
  );
}

/** Filter choices come from the entire visible history, including people who have since left. */
export function auditFilterOptions(db: DB) {
  const visible = visibleInPortfolio(db);
  const people = db
    .selectDistinct({ id: auditLog.userId, email: users.email, deleted: users.deletedAt })
    .from(auditLog)
    .leftJoin(users, eq(users.id, auditLog.userId))
    .where(visible)
    .orderBy(users.email)
    .all()
    .map(({ id, email, deleted }) => ({ id, email, deleted: deleted != null }));
  const actions = db
    .selectDistinct({ action: auditLog.action })
    .from(auditLog)
    .where(visible)
    .orderBy(auditLog.action)
    .all();
  return { people, actions: actions.map(({ action }) => action) };
}

/** Recent changes in this portfolio, newest first, with the user and API key that made them. */
export function listAudit(db: DB, q: AuditQuery) {
  return query(db, q, visibleInPortfolio(db));
}

/**
 * The server's own activity (Settings → Server activity, its administrator): backups and restores, logins being made
 * or changed, sign-ins, and portfolios being created, archived or looked into. A portfolio's own entries stay in its own log.
 */
export function listServerAudit(db: DB, actor: Actor, q: AuditQuery, period?: ActivityPeriod) {
  requireInstanceAdmin(actor);
  const window = period ? activityWindow(period, new Date()) : null;
  return query(
    db,
    q,
    and(
      or(isNull(auditLog.portfolioId), eq(auditLog.entity, "portfolio")),
      window ? and(gte(auditLog.at, window.start), lt(auditLog.at, window.end)) : undefined,
    ),
  );
}

function query(db: DB, q: AuditQuery, visible: SQL | undefined) {
  return db
    .select({
      id: auditLog.id,
      at: auditLog.at,
      via: auditLog.via,
      action: auditLog.action,
      entity: auditLog.entity,
      entity_id: auditLog.entityId,
      changes: auditLog.changes,
      user_id: auditLog.userId,
      user_email: users.email,
      api_key_id: auditLog.apiKeyId,
      api_key_name: apiKeys.name,
    })
    .from(auditLog)
    .leftJoin(users, eq(users.id, auditLog.userId))
    .leftJoin(apiKeys, eq(apiKeys.id, auditLog.apiKeyId))
    .where(
      and(
        visible,
        q.from ? gte(auditLog.at, new Date(q.from).toISOString()) : undefined,
        q.before ? lt(auditLog.at, new Date(q.before).toISOString()) : undefined,
        q.by === "system" ? isNull(auditLog.userId) : q.by ? eq(auditLog.userId, q.by) : undefined,
        q.action ? eq(auditLog.action, q.action) : undefined,
        q.entity ? eq(auditLog.entity, q.entity) : undefined,
        q.entity_id ? eq(auditLog.entityId, q.entity_id) : undefined,
        q.hide_logins ? notInArray(auditLog.action, ["login", "logout"]) : undefined,
      ),
    )
    .orderBy(desc(auditLog.id))
    .limit(q.limit)
    .offset(q.offset ?? 0)
    .all();
}

type ActivityKind = "added" | "edited" | "reviewed" | "imported" | "deleted" | "restored" | "attached" | "unlinked";

function activityName(name: string | null) {
  const parts = (name ?? "").trim().split(/\s+/);
  const first = parts[0];
  if (!first || first.includes("@")) return "Unnamed login";
  return parts.length > 1 ? `${first} ${Array.from(parts.at(-1)!)[0]!.toLocaleUpperCase()}.` : first;
}

/** Only return counts and abbreviated actor names. Never pass audit rows or their payloads to this feed. */
export function serverActivity(db: DB, actor: Actor, now = new Date(), selected = DEFAULT_ACTIVITY_PERIOD) {
  requireInstanceAdmin(actor);
  if (actor.apiKeyId != null) throw new AppError(403, "Open Server activity from a browser session");

  const window = activityWindow(selected, now);
  const a = auditLog;
  const day = sql<string>`substr(${a.at}, 1, 10)`;
  const kind = sql<ActivityKind>`case
    when ${a.entity} = 'attachment' and ${a.action} = 'create' then 'attached'
    when ${a.entity} = 'attachment' then 'unlinked'
    when ${a.action} = 'bulk_create' then 'imported'
    when ${a.action} = 'create' then 'added'
    when ${a.action} = 'delete' then 'deleted'
    when ${a.action} = 'restore' then 'restored'
    when json_extract(${a.changes}, '$.needs_review[0]') = 1
      and json_extract(${a.changes}, '$.needs_review[1]') = 0 then 'reviewed'
    else 'edited'
  end`;
  // Bulk imports audit a batch once. Provider-specific audit rows describe the same import and are omitted.
  const quantity = sql<number>`case when ${a.action} = 'bulk_create'
    then coalesce(json_array_length(${a.changes}, '$.ids'), 0) else 1 end`;
  const scope = and(
    isNotNull(a.portfolioId),
    or(
      and(eq(a.entity, "transaction"), inArray(a.action, ["create", "update", "delete", "restore", "bulk_create"])),
      and(eq(a.entity, "attachment"), inArray(a.action, ["create", "delete"])),
    ),
  );

  const period = (start: string, end: string) => and(scope, gte(a.at, start), lt(a.at, end));
  const current = period(window.start, window.end);

  const groups = db
    .select({
      day,
      kind,
      name: users.name,
      count: sql<number>`sum(${quantity})`,
    })
    .from(a)
    .leftJoin(users, eq(users.id, a.userId))
    .where(current)
    .groupBy(day, kind, a.userId)
    .having(sql`sum(${quantity}) > 0`)
    .orderBy(desc(day), sql`max(${a.id}) desc`)
    .all();

  const totals = (range: SQL | undefined) =>
    db
      .select({
        active_logins: sql<number>`count(distinct ${a.userId})`,
        active_portfolios: sql<number>`count(distinct ${a.portfolioId})`,
        changes: sql<number>`coalesce(sum(${quantity}), 0)`,
      })
      .from(a)
      .where(and(range, sql`${quantity} > 0`))
      .get()!;

  const bucket = sql<number>`case ${sql.join(
    window.bins.map((bin, i) => sql`when ${a.at} < ${bin.end} then ${i}`),
    sql` `,
  )} end`;
  const series = db
    .select({
      bucket,
      changes: sql<number>`sum(${quantity})`,
      active_logins: sql<number>`count(distinct ${a.userId})`,
    })
    .from(a)
    .where(and(current, sql`${quantity} > 0`))
    .groupBy(bucket)
    .all();
  const byBucket = new Map(series.map((point) => [point.bucket, point]));
  const byKind = new Map<ActivityKind, number>();
  for (const group of groups) byKind.set(group.kind, (byKind.get(group.kind) ?? 0) + group.count);

  return {
    ...totals(current),
    previous: totals(period(window.previousStart, window.previousEnd)),
    today: window.today,
    yesterday: window.yesterday,
    chart: window.bins.map(({ start, end }, i) => ({
      start,
      end,
      changes: byBucket.get(i)?.changes ?? 0,
      active_logins: byBucket.get(i)?.active_logins ?? 0,
    })),
    by_type: [...byKind].map(([kind, count]) => ({ kind, count })).sort((a, b) => b.count - a.count),
    recent: groups.map((g) => ({
      day: g.day,
      kind: g.kind,
      count: g.count,
      actor: g.name == null ? "System" : activityName(g.name),
    })),
  };
}
