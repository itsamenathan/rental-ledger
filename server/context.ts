import type { DB } from "./db.ts";
import { auditLog } from "./db/schema.ts";
import { currentPortfolioIdOrNull } from "./portfolio.ts";
import type { AuditPair } from "./services/audit-registry.ts";
import { log } from "./telemetry.ts";

export type Role = "admin" | "member" | "viewer";
export type Via = "web" | "api" | "mcp" | "cli";

export interface User {
  id: number;
  email: string;
  name: string;
  role: Role;
  /** Runs the server (backups, every login); not a way into other portfolios */
  instance_admin?: boolean;
}

/** Who is performing an operation. Every write records this in the audit log. */
export interface Actor {
  user: User;
  apiKeyId: number | null;
  /** read-only API keys and viewer accounts cannot write */
  canWrite: boolean;
  via: Via;
}

export class AppError extends Error {
  status: number;
  details?: unknown;
  constructor(status: number, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export const notFound = (what: string) => new AppError(404, `${what} not found`);
export const badRequest = (msg: string, details?: unknown) => new AppError(400, msg, details);

export function requireWrite(actor: Actor) {
  if (!actor.canWrite) throw new AppError(403, "This account or API key is read-only");
}
export function requireAdmin(actor: Actor) {
  if (actor.user.role !== "admin") throw new AppError(403, "Admin only");
}
/** A portfolio admin's change: an admin's read-only API key can look but not change anything. */
export function requireAdminWrite(actor: Actor) {
  requireAdmin(actor);
  requireWrite(actor);
}
/** Whole-server operations (backups hold every portfolio). The CLI passes no actor. */
export function requireInstanceAdmin(actor: Actor) {
  if (!actor.user.instance_admin) throw new AppError(403, "Only the server's administrator can do this");
}
/**
 * A whole-server change. A read-only API key can't make it; a browser session can, whatever its role in the portfolio
 * the page is open in (the administrator may be only looking into someone else's portfolio).
 */
export function requireInstanceAdminWrite(actor: Actor) {
  requireInstanceAdmin(actor);
  if (actor.apiKeyId && !actor.canWrite) throw new AppError(403, "This API key is read-only");
}

/** Audit entities about a login or the whole server rather than one portfolio. */
const LOGIN_ENTITIES = new Set(["user", "user_settings", "backup"]);

/** The arguments for each declared pair, so action and entity are checked together. */
type PairArgs<P> = P extends `${infer E}:${infer A}`
  ? [action: A, entity: E, entityId: number | null, changes?: unknown]
  : never;

/**
 * Record a write. The pair must be declared by a `…Audits` object (`services/reversal.ts`), which also says whether
 * and how it can be undone.
 */
/** Write an audit entry; returns its id. */
export function audit(db: DB, actor: Actor | null, ...write: PairArgs<AuditPair>): number {
  const [action, entity, entityId, changes] = write;
  log.info(
    { audit: { action, entity, entity_id: entityId }, user_id: actor?.user.id, via: actor?.via ?? "cli" },
    `${action} ${entity}`,
  );
  return db
    .insert(auditLog)
    .values({
      portfolioId: LOGIN_ENTITIES.has(entity) ? null : currentPortfolioIdOrNull(db),
      userId: actor?.user.id ?? null,
      apiKeyId: actor?.apiKeyId ?? null,
      via: actor?.via ?? "cli",
      action,
      entity,
      entityId,
      changes: changes === undefined ? null : changes,
    })
    .returning({ id: auditLog.id })
    .get().id;
}

/** Field-level diff for audit entries. */
export function diff(before: Record<string, unknown>, after: Record<string, unknown>) {
  const out: Record<string, [unknown, unknown]> = {};
  for (const k of Object.keys(after)) {
    if (before[k] !== after[k]) out[k] = [before[k], after[k]];
  }
  return out;
}

export const cents = (dollars: number) => Math.round(dollars * 100);
export const dollars = (c: number | null | undefined) => (c == null ? null : c / 100);
