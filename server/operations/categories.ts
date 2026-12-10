import { z } from "zod";
import type { DB } from "../db.ts";
import * as ledger from "../services/ledger.ts";
import * as cats from "../services/categories.ts";
import { defineOp, id, patchOf, ref } from "./define.ts";

/** A category by id, or by name (agents): a number is looked up as an id, so another portfolio's is a 404. */
const categoryId = (db: DB, c: number | string) => (typeof c === "number" ? c : ledger.resolveCategory(db, c).id);
const category = ref.describe("Category name or id");

export const addCategory = defineOp({
  name: "add_category",
  area: "categories",
  description: "Create a category. Ask the user before creating new categories.",
  input: ledger.categoryInput,
  rest: { method: "POST", path: "/categories", status: 201 },
  run: ({ db, actor }, input) => ledger.createCategory(db, actor, input),
});

export const updateCategory = defineOp({
  name: "update_category",
  area: "categories",
  description:
    "Rename a category or change its default tax treatment / archived flag / receipt rule. Ask the user first.",
  input: z.object({ category, ...patchOf(ledger.categoryInput).shape }),
  rest: { method: "PATCH", path: "/categories/:id", params: { id: "category" } },
  run: ({ db, actor }, { category, ...patch }) => ledger.updateCategory(db, actor, categoryId(db, category), patch),
});

export const deleteCategory = defineOp({
  name: "delete_category",
  area: "categories",
  description:
    "Delete a category (admin only). If it has transactions, move_to names the category that takes them over (merge). Ask the user first.",
  input: z.object({ category, ...cats.deleteCategoryInput.shape }),
  destructive: true,
  rest: {
    method: "DELETE",
    path: "/categories/:id",
    params: { id: "category" },
    doc: "{move_to?} moves its transactions first",
  },
  run: ({ db, actor }, { category, move_to }) =>
    cats.deleteCategoryMoving(db, actor, categoryId(db, category), { move_to }),
});

export const categoryTree = defineOp({
  name: "category_tree",
  area: "categories",
  mcp: false,
  readOnly: true,
  rest: { method: "GET", path: "/categories/tree", doc: "entries per category and its subcategories" },
  run: ({ db }) => cats.categoryTree(db),
});

export const listSubcategories = defineOp({
  name: "list_subcategories",
  area: "categories",
  mcp: false,
  readOnly: true,
  rest: { method: "GET", path: "/subcategories", doc: "saved + used subcategories with counts" },
  run: ({ db }) => cats.listSubcategories(db),
});

export const addSubcategory = defineOp({
  name: "add_subcategory",
  area: "categories",
  description: "Save a subcategory under a category so it's offered when adding entries.",
  input: cats.addSubcategoryInput,
  rest: { method: "POST", path: "/subcategories", status: 201, doc: "{category, name}" },
  run: ({ db, actor }, input) => cats.addSubcategory(db, actor, input),
});

export const renameSubcategory = defineOp({
  name: "rename_subcategory",
  area: "categories",
  description:
    "Rename a subcategory on every transaction in the category. Renaming onto an existing subcategory merges them. Ask the user first.",
  input: cats.renameSubcategoryInput,
  rest: {
    method: "POST",
    path: "/subcategories/rename",
    doc: '{category, from, to} updates every transaction; merges if "to" exists',
  },
  run: ({ db, actor }, input) => cats.renameSubcategory(db, actor, input),
});

export const removeSubcategory = defineOp({
  name: "remove_subcategory",
  area: "categories",
  description:
    "Remove a subcategory. Its transactions move to move_to (another subcategory) or are left with no subcategory. Ask the user first.",
  input: cats.removeSubcategoryInput,
  rest: { method: "POST", path: "/subcategories/remove", doc: "{category, name, move_to?}" },
  run: ({ db, actor }, input) => cats.removeSubcategory(db, actor, input),
});

export const setSubcategoryReceiptRule = defineOp({
  name: "set_subcategory_receipt_rule",
  area: "categories",
  description:
    "Give a subcategory its own receipt rule (always / threshold with receipt_min / never), or receipt_policy=inherit to use the category's again. Rules show in list_categories. Ask the user first.",
  input: cats.subcategoryReceiptRuleInput,
  rest: {
    method: "POST",
    path: "/subcategories/receipt-rule",
    doc: "{category, name, receipt_policy: always|threshold|never|inherit, receipt_min?}",
  },
  run: ({ db, actor }, input) => cats.setSubcategoryReceiptRule(db, actor, input),
});

// ---- properties: agents read them from get_overview; the web app manages them ----

export const listProperties = defineOp({
  name: "list_properties",
  area: "properties",
  mcp: false,
  readOnly: true,
  rest: { method: "GET", path: "/properties" },
  run: ({ db }) => ledger.listProperties(db),
});

export const createProperty = defineOp({
  name: "create_property",
  area: "properties",
  mcp: false,
  input: ledger.propertyInput,
  rest: {
    method: "POST",
    path: "/properties",
    status: 201,
    doc: "for the preparer's worksheet: city, state, zip, property_type 1-7",
  },
  run: ({ db, actor }, input) => ledger.createProperty(db, actor, input),
});

export const getProperty = defineOp({
  name: "get_property",
  area: "properties",
  mcp: false,
  readOnly: true,
  input: z.object({ id }),
  rest: { method: "GET", path: "/properties/:id" },
  run: ({ db }, { id }) => ledger.getProperty(db, id),
});

export const updateProperty = defineOp({
  name: "update_property",
  area: "properties",
  mcp: false,
  input: z.object({ id, ...patchOf(ledger.propertyInput).shape }),
  rest: { method: "PATCH", path: "/properties/:id" },
  run: ({ db, actor }, { id, ...patch }) => ledger.updateProperty(db, actor, id, patch),
});

export const categoryOperations = [
  addCategory,
  updateCategory,
  deleteCategory,
  categoryTree,
  listSubcategories,
  addSubcategory,
  renameSubcategory,
  removeSubcategory,
  setSubcategoryReceiptRule,
  listProperties,
  createProperty,
  getProperty,
  updateProperty,
];
