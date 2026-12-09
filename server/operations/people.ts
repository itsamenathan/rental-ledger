import { z } from "zod";
import { ACTIVITY_PERIODS } from "../activity-period.ts";
import { badRequest, requireInstanceAdmin } from "../context.ts";
import * as auth from "../services/auth.ts";
import * as portfolios from "../services/portfolios.ts";
import * as invites from "../services/invites.ts";
import { auditFilterOptions, listServerAudit, serverActivity } from "../services/audit.ts";
import { auditList, auditListInput, recentChanges, recentChangesInput, undoAudit } from "../services/undo.ts";
import { createBackup, restoreBackup } from "../services/backup.ts";
import { portfolioExport } from "../services/portfolio-export.ts";
import { defineOp, id, zipDownload } from "./define.ts";

// ---- history ----

export const recentChangesOp = defineOp({
  name: "recent_changes",
  area: "history",
  description:
    "Audit log of recent changes (who, via web/api/mcp, what changed). Entries with an `undo` description can be reversed with undo_change.",
  input: recentChangesInput,
  readOnly: true,
  run: ({ db }, input) => recentChanges(db, input),
});

export const listAudit = defineOp({
  name: "list_audit",
  area: "history",
  mcp: false,
  readOnly: true,
  input: auditListInput,
  rest: {
    method: "GET",
    path: "/audit",
    doc: '?entity=transaction&entity_id= each entry has "undo" (what undo does) and "undone"',
  },
  run: ({ db }, input) => auditList(db, input),
});

export const auditFilters = defineOp({
  name: "audit_filters",
  area: "history",
  mcp: false,
  readOnly: true,
  rest: { method: "GET", path: "/audit/filters", doc: "who and which actions the log can be filtered by" },
  run: ({ db }) => auditFilterOptions(db),
});

export const undoChange = defineOp({
  name: "undo_change",
  area: "history",
  description:
    "Reverse one audit-log entry by id (from recent_changes): puts back edited fields, restores deleted transactions, removes added ones, etc. Ask the user first.",
  input: z.object({ audit_id: z.number().int() }),
  rest: { method: "POST", path: "/audit/:id/undo", params: { id: "audit_id" }, doc: "reverse one change" },
  run: ({ db, actor }, { audit_id }) => undoAudit(db, actor, audit_id),
});

// ---- this portfolio: its name, members, invite links and API keys ----

export const listApiKeys = defineOp({
  name: "list_api_keys",
  area: "people",
  mcp: false,
  readOnly: true,
  rest: { method: "GET", path: "/api-keys", doc: "your keys for this portfolio" },
  run: ({ db, actor }) => auth.listApiKeys(db, actor),
});

export const createApiKey = defineOp({
  name: "create_api_key",
  area: "people",
  mcp: false,
  input: auth.apiKeyInput,
  rest: { method: "POST", path: "/api-keys", status: 201, doc: "{name, scope: read|write} (from a browser session)" },
  run: ({ db, actor }, input) => auth.createApiKey(db, actor, input),
});

export const revokeApiKey = defineOp({
  name: "revoke_api_key",
  area: "people",
  mcp: false,
  input: z.object({ id }),
  rest: { method: "DELETE", path: "/api-keys/:id" },
  run: ({ db, actor }, { id }) => {
    auth.revokeApiKey(db, actor, id);
    return { ok: true };
  },
});

export const getPortfolio = defineOp({
  name: "get_portfolio",
  area: "people",
  mcp: false,
  readOnly: true,
  rest: { method: "GET", path: "/portfolio" },
  run: ({ db }) => portfolios.currentPortfolio(db),
});

export const leavePortfolio = defineOp({
  name: "leave_portfolio",
  area: "people",
  mcp: false,
  rest: { method: "DELETE", path: "/portfolio/membership", doc: "leave this portfolio yourself" },
  run: ({ db, actor }) => portfolios.leaveCurrentPortfolio(db, actor),
});

export const renamePortfolio = defineOp({
  name: "rename_portfolio",
  area: "people",
  mcp: false,
  browserOnly: true,
  input: z.object({ name: z.string().optional(), slug: z.string().optional() }),
  rest: { method: "PATCH", path: "/portfolio", doc: "{name?, slug?}" },
  run: ({ db, actor }, input) => portfolios.renameCurrentPortfolio(db, actor, input),
});

export const listMembers = defineOp({
  name: "list_members",
  area: "people",
  mcp: false,
  readOnly: true,
  rest: { method: "GET", path: "/users", doc: "members of this portfolio" },
  run: ({ db, actor }) => portfolios.listMembers(db, actor),
});

export const createUser = defineOp({
  name: "create_user",
  area: "people",
  mcp: false,
  browserOnly: true,
  input: auth.userCreateInput,
  rest: {
    method: "POST",
    path: "/users",
    status: 201,
    doc: "a new login with a password, in this portfolio (the server's administrator)",
  },
  run: ({ db, actor }, input) => auth.createUser(db, actor, input),
});

export const updateMember = defineOp({
  name: "update_member",
  area: "people",
  mcp: false,
  browserOnly: true,
  input: z.object({ id, ...portfolios.roleInput.partial().shape, ...portfolios.loginUpdateInput.shape }),
  rest: {
    method: "PATCH",
    path: "/users/:id",
    doc: "{role} in this portfolio (its admins); name, password, disabled change the login (server admin)",
  },
  run: ({ db, actor }, { id, ...patch }) => portfolios.updateMember(db, actor, id, patch),
});

export const removeMember = defineOp({
  name: "remove_member",
  area: "people",
  mcp: false,
  browserOnly: true,
  input: z.object({ id }),
  rest: { method: "DELETE", path: "/users/:id" },
  run: ({ db, actor }, { id }) => portfolios.removeMember(db, actor, id),
});

export const restoreMember = defineOp({
  name: "restore_member",
  area: "people",
  mcp: false,
  browserOnly: true,
  input: z.object({ id }),
  rest: { method: "POST", path: "/users/:id/restore", doc: "undo a removal: the role and API keys it had" },
  run: ({ db, actor }, { id }) => portfolios.restoreMember(db, actor, id),
});

export const listInvites = defineOp({
  name: "list_invites",
  area: "people",
  mcp: false,
  readOnly: true,
  rest: { method: "GET", path: "/invites" },
  run: ({ db, actor }) => invites.listInvites(db, actor),
});

export const createInvite = defineOp({
  name: "create_invite",
  area: "people",
  mcp: false,
  browserOnly: true,
  input: invites.inviteInput,
  rest: { method: "POST", path: "/invites", status: 201, doc: "{role, note?} an invite link" },
  run: ({ db, actor }, input) => invites.createInvite(db, actor, input),
});

export const revokeInvite = defineOp({
  name: "revoke_invite",
  area: "people",
  mcp: false,
  browserOnly: true,
  input: z.object({ id }),
  rest: { method: "DELETE", path: "/invites/:id" },
  run: ({ db, actor }, { id }) => invites.revokeInvite(db, actor, id),
});

export const restoreInvite = defineOp({
  name: "restore_invite",
  area: "people",
  mcp: false,
  browserOnly: true,
  input: z.object({ id }),
  rest: { method: "POST", path: "/invites/:id/restore" },
  run: ({ db, actor }, { id }) => invites.restoreInvite(db, actor, id),
});

export const exportPortfolio = defineOp({
  name: "export_portfolio",
  area: "people",
  mcp: false,
  readOnly: true,
  rest: {
    method: "GET",
    path: "/export/portfolio.zip",
    doc: "everything in this portfolio as one zip (a full backup is the server administrator's)",
  },
  run: ({ db, actor }) => zipDownload(portfolioExport(db, actor)),
});

// ---- the whole server (its administrator) ----

export const listAllPortfolios = defineOp({
  name: "list_all_portfolios",
  area: "server",
  mcp: false,
  readOnly: true,
  rest: { method: "GET", path: "/admin/portfolios" },
  run: ({ db, actor }) => portfolios.listAllPortfolios(db, actor),
});

export const createPortfolio = defineOp({
  name: "create_portfolio",
  area: "server",
  mcp: false,
  browserOnly: true,
  input: portfolios.createPortfolioInput,
  rest: { method: "POST", path: "/admin/portfolios", status: 201, doc: "{name, copy_from?, join?}" },
  run: ({ db, actor }, input) => portfolios.createPortfolio(db, actor, input),
});

export const updatePortfolio = defineOp({
  name: "update_portfolio",
  area: "server",
  mcp: false,
  browserOnly: true,
  input: z.object({ id, ...portfolios.updatePortfolioInput.shape }),
  rest: { method: "PATCH", path: "/admin/portfolios/:id", doc: "{name?, slug?, archived?}" },
  run: ({ db, actor }, { id, ...patch }) => portfolios.updatePortfolio(db, actor, id, patch),
});

export const inviteToPortfolio = defineOp({
  name: "invite_to_portfolio",
  area: "server",
  mcp: false,
  browserOnly: true,
  input: z.object({ id, ...invites.inviteInput.shape }),
  rest: {
    method: "POST",
    path: "/admin/portfolios/:id/invites",
    status: 201,
    doc: "an invite link to any portfolio: how a new one gets its first admin",
  },
  run: ({ db, actor }, { id, ...input }) => invites.createInviteFor(db, actor, id, input),
});

export const listLogins = defineOp({
  name: "list_logins",
  area: "server",
  mcp: false,
  readOnly: true,
  rest: { method: "GET", path: "/admin/users" },
  run: ({ db, actor }) => portfolios.listLogins(db, actor),
});

export const createLogin = defineOp({
  name: "create_login",
  area: "server",
  mcp: false,
  browserOnly: true,
  input: portfolios.createLoginInput,
  rest: {
    method: "POST",
    path: "/admin/users",
    status: 201,
    doc: "a new login with a password, joining the portfolio named by portfolio_id",
  },
  run: ({ db, actor }, input) => portfolios.createLogin(db, actor, input),
});

const period = z.enum(ACTIVITY_PERIODS).optional();

export const serverActivityOp = defineOp({
  name: "server_activity",
  area: "server",
  mcp: false,
  readOnly: true,
  input: z.object({ period }),
  rest: { method: "GET", path: "/admin/activity", headers: { "Cache-Control": "no-store" } },
  run: ({ db, actor }, { period }) => serverActivity(db, actor, new Date(), period),
});

export const serverAudit = defineOp({
  name: "server_audit",
  area: "server",
  mcp: false,
  readOnly: true,
  input: auditListInput.extend({ period }),
  rest: {
    method: "GET",
    path: "/admin/audit",
    doc: "the server's own activity: backups, logins, portfolios (not what's in any portfolio)",
  },
  run: ({ db, actor }, { period, ...q }) =>
    listServerAudit(db, actor, q, period).map((r) => ({ ...r, undo: null, undone: false })),
});

export const updateLogin = defineOp({
  name: "update_login",
  area: "server",
  mcp: false,
  browserOnly: true,
  input: z.object({ id, ...portfolios.loginUpdateInput.shape }),
  rest: { method: "PATCH", path: "/admin/users/:id", doc: "{name?, password?, disabled?, instance_admin?}" },
  run: ({ db, actor }, { id, ...patch }) => portfolios.updateLogin(db, actor, id, patch),
});

export const setLoginRole = defineOp({
  name: "set_login_role",
  area: "server",
  mcp: false,
  browserOnly: true,
  input: z.object({ id, ...portfolios.loginRoleInput.shape }),
  rest: {
    method: "PATCH",
    path: "/admin/users/:id/membership",
    doc: "{portfolio_id, role} the login's role in one of its portfolios",
  },
  run: ({ db, actor }, { id, ...input }) => portfolios.setLoginRole(db, actor, id, input),
});

export const deleteLogin = defineOp({
  name: "delete_login",
  area: "server",
  mcp: false,
  browserOnly: true,
  input: z.object({ id }),
  rest: {
    method: "DELETE",
    path: "/admin/users/:id",
    doc: "it loses every portfolio and every way in; history keeps its name. Can't be undone",
  },
  run: ({ db, actor }, { id }) => portfolios.deleteLogin(db, actor, id),
});

export const backup = defineOp({
  name: "backup",
  area: "server",
  mcp: false,
  readOnly: true,
  rest: { method: "GET", path: "/backup", doc: "database snapshot + stored files as a zip" },
  run: ({ db, actor }) => zipDownload(createBackup(db, actor)),
});

export const restore = defineOp({
  name: "restore",
  area: "server",
  mcp: false,
  input: z.object({ data: z.instanceof(Buffer), filename: z.string().optional() }),
  rest: {
    method: "POST",
    path: "/backup/restore",
    body: "bytes",
    // before reading a large body
    before: requireInstanceAdmin,
    doc: "replace all data with a backup .zip sent as the request body (X-Filename: its name)",
  },
  run: ({ db, actor }, { data, filename }) => {
    if (!data.length) throw badRequest("Send the backup .zip as the request body");
    return restoreBackup(db, actor, data, sourceName(filename));
  },
});

const sourceName = (h: string | undefined) => {
  try {
    return h ? decodeURIComponent(h).slice(0, 200) : "upload";
  } catch {
    return "upload";
  }
};

export const peopleOperations = [
  recentChangesOp,
  listAudit,
  auditFilters,
  undoChange,
  listApiKeys,
  createApiKey,
  revokeApiKey,
  getPortfolio,
  leavePortfolio,
  renamePortfolio,
  listMembers,
  createUser,
  updateMember,
  removeMember,
  restoreMember,
  listInvites,
  createInvite,
  revokeInvite,
  restoreInvite,
  exportPortfolio,
  listAllPortfolios,
  createPortfolio,
  updatePortfolio,
  inviteToPortfolio,
  listLogins,
  createLogin,
  serverActivityOp,
  serverAudit,
  updateLogin,
  setLoginRole,
  deleteLogin,
  backup,
  restore,
];
