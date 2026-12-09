import { z } from "zod";
import { badRequest } from "../context.ts";
import * as files from "../services/attachments.ts";
import * as uploads from "../services/uploads.ts";
import * as library from "../services/files.ts";
import * as receipts from "../services/receipts.ts";
import { Download, defineOp, flag, id, ref, storedFile, uploadedFiles, zipDownload } from "./define.ts";

const attachmentId = id.describe("Attachment id (links[].attachment_id from list_files)");
const noFiles = () => badRequest('Send multipart/form-data with one or more "file" fields');

export const attachReceipt = defineOp({
  name: "attach_receipt",
  area: "files",
  description:
    "Attach a receipt/invoice file (base64) to a transaction. Allowed: jpeg, png, webp, heic, gif, pdf, txt, csv.",
  input: z.object({
    transaction_id: z.number().int(),
    filename: z.string(),
    content_type: z.string(),
    content_base64: z.string(),
  }),
  run: ({ db, actor }, { transaction_id, filename, content_type, content_base64 }) =>
    files.addAttachment(db, actor, transaction_id, {
      filename,
      contentType: content_type,
      data: Buffer.from(content_base64, "base64"),
    }),
});

export const uploadAttachments = defineOp({
  name: "upload_attachments",
  area: "files",
  mcp: false,
  input: z.object({ id, file: uploadedFiles }),
  rest: {
    method: "POST",
    path: "/transactions/:id/attachments",
    body: "multipart",
    status: 201,
    doc: 'multipart/form-data, one or more "file" fields',
  },
  run: async ({ db, actor }, { id, file }) => {
    if (!file.length) throw noFiles();
    const out = [];
    for (const f of file)
      out.push(
        await files.addAttachment(db, actor, id, { ...f, contentType: f.contentType || "application/octet-stream" }),
      );
    return out;
  },
});

export const listAttachments = defineOp({
  name: "list_attachments",
  area: "files",
  mcp: false,
  readOnly: true,
  input: z.object({ id }),
  rest: { method: "GET", path: "/transactions/:id/attachments", doc: "an entry's files" },
  run: ({ db }, { id }) => files.listAttachments(db, id),
});

export const stageUpload = defineOp({
  name: "stage_upload",
  area: "files",
  mcp: false,
  input: z.object({ file: uploadedFiles, preview: uploadedFiles }),
  rest: {
    method: "POST",
    path: "/uploads",
    body: "multipart",
    status: 201,
    doc: 'a receipt for an entry not saved yet ("file", optional JPEG "preview"); the save\'s upload_ids attaches it',
  },
  run: ({ db, actor }, { file, preview }) => {
    const f = file[0];
    if (!f) throw badRequest('Send multipart/form-data with a "file" field');
    return uploads.stageUpload(db, actor, {
      ...f,
      contentType: f.contentType || "application/octet-stream",
      preview: preview[0]?.data,
    });
  },
});

export const discardUploads = defineOp({
  name: "discard_uploads",
  area: "files",
  mcp: false,
  input: z.object({ ids: uploads.uploadIds }),
  rest: { method: "POST", path: "/uploads/discard", doc: "{ids} uploads of a form that wasn't saved" },
  run: ({ db, actor }, { ids }) => uploads.discardUploads(db, actor, ids),
});

export const discardUpload = defineOp({
  name: "discard_upload",
  area: "files",
  mcp: false,
  input: z.object({ id }),
  rest: { method: "DELETE", path: "/uploads/:id" },
  run: ({ db, actor }, { id }) => uploads.discardUploads(db, actor, [id]),
});

export const listFiles = defineOp({
  name: "list_files",
  area: "files",
  description:
    "List stored files (receipts on entries and saved manager statements/invoices) for a month or year, each with the entries it is attached to, plus expenses that should have a receipt and have no file (category receipt rules and never-ask names). One item per stored file even when attached to several entries.",
  input: library.fileQuery,
  property: "scope",
  readOnly: true,
  rest: { method: "GET", path: "/files", doc: "?month=|year=&q=&source=all|receipts|manager" },
  run: ({ db }, q) => library.listFiles(db, q),
});

export const filesZip = defineOp({
  name: "files_zip",
  area: "files",
  mcp: false,
  readOnly: true,
  input: library.fileQuery,
  property: "scope",
  rest: { method: "GET", path: "/files.zip", doc: "the same files in one zip" },
  run: ({ db, actor }, q) => zipDownload(library.filesZip(db, actor, q)),
});

export const downloadAttachment = defineOp({
  name: "download_attachment",
  area: "files",
  mcp: false,
  readOnly: true,
  input: z.object({ id, download: flag }),
  rest: { method: "GET", path: "/attachments/:id", doc: "the file; ?download saves it instead of showing it" },
  run: async ({ db }, { id, download }) => {
    const { meta, data } = await files.readAttachment(db, id);
    return storedFile(meta, new Uint8Array(data), /^(image\/|application\/pdf)/.test(meta.content_type) && !download);
  },
});

export const attachmentPreview = defineOp({
  name: "attachment_preview",
  area: "files",
  mcp: false,
  readOnly: true,
  input: z.object({ id }),
  rest: { method: "GET", path: "/attachments/:id/preview", doc: "a JPEG picture of a scanned PDF's first page" },
  run: ({ db }, { id }) =>
    new Download(new Uint8Array(files.readAttachmentPreview(db, id)), {
      "Content-Type": "image/jpeg",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cache-Control": "private, max-age=3600",
    }),
});

export const updateAttachment = defineOp({
  name: "update_attachment",
  area: "files",
  description:
    "Rename an attachment and/or move it to another transaction. If the target already has the same file, the moved copy is dropped.",
  input: z.object({
    id: attachmentId,
    filename: z.string().optional(),
    transaction_id: z.number().int().optional().describe("Move to this transaction"),
  }),
  rest: { method: "PATCH", path: "/attachments/:id", doc: "{filename?, transaction_id?} rename or move" },
  run: ({ db, actor }, { id, ...patch }) => files.updateAttachment(db, actor, id, patch),
});

export const linkAttachment = defineOp({
  name: "link_attachment",
  area: "files",
  description:
    "Attach an existing file to another transaction as well (e.g. one receipt covering two entries). The file is shared, not copied. Remove a link with unlink_attachment.",
  input: z.object({ id: attachmentId, transaction_id: z.number().int() }),
  rest: { method: "POST", path: "/attachments/:id/link", status: 201, doc: "{transaction_id} share the file" },
  run: ({ db, actor }, { id, transaction_id }) => files.linkAttachment(db, actor, id, { transaction_id }),
});

export const unlinkAttachment = defineOp({
  name: "unlink_attachment",
  area: "files",
  description:
    "Take a file off one transaction (by attachment id). The file is deleted only when nothing else uses it: no other transaction and no saved manager document.",
  input: z.object({ id: attachmentId }),
  destructive: true,
  rest: { method: "DELETE", path: "/attachments/:id" },
  run: async ({ db, actor }, { id }) => {
    await files.deleteAttachment(db, actor, id);
    return { ok: true };
  },
});

export const listReceiptExclusions = defineOp({
  name: "list_receipt_exclusions",
  area: "files",
  description:
    "Vendors that never need a receipt in any category (e.g. Airbnb, Stripe), with how many expenses each matches. Subcategories have their own rules (set_subcategory_receipt_rule).",
  readOnly: true,
  rest: { method: "GET", path: "/receipt-exclusions", doc: "vendors that never need a receipt" },
  run: ({ db }) => receipts.listReceiptExclusions(db),
});

export const addReceiptExclusion = defineOp({
  name: "add_receipt_exclusion",
  area: "files",
  description:
    "Stop asking for receipts from a vendor (matched case-insensitively against the vendor field, in any category). For a subcategory use set_subcategory_receipt_rule. Ask the user first.",
  input: receipts.receiptExclusionInput,
  rest: { method: "POST", path: "/receipt-exclusions", status: 201, doc: "{name, note?}" },
  run: ({ db, actor }, input) => receipts.addReceiptExclusion(db, actor, input),
});

export const removeReceiptExclusion = defineOp({
  name: "remove_receipt_exclusion",
  area: "files",
  description: "Ask for receipts from a vendor on the never-ask list again. Ask the user first.",
  input: z.object({ name: ref.describe("Name or id") }),
  rest: { method: "DELETE", path: "/receipt-exclusions/:id", params: { id: "name" } },
  run: ({ db, actor }, { name }) => receipts.removeReceiptExclusion(db, actor, name),
});

export const fileOperations = [
  attachReceipt,
  listAttachments,
  uploadAttachments,
  stageUpload,
  discardUploads,
  discardUpload,
  listFiles,
  filesZip,
  downloadAttachment,
  attachmentPreview,
  updateAttachment,
  linkAttachment,
  unlinkAttachment,
  listReceiptExclusions,
  addReceiptExclusion,
  removeReceiptExclusion,
];
