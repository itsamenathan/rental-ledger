/**
 * A fixed category list for tests of ledger logic (receipts, recurring bills, manager paperwork, imports…), so they
 * don't change when the starter categories in seed.ts do: `seedDefaults(db, TEST_CATEGORIES)`.
 */
export const TEST_CATEGORIES = [
  { name: "Rental Income", kind: "income", default_allocation: null },
  { name: "Cleaning", kind: "expense", default_allocation: "direct" },
  { name: "Maintenance", kind: "expense", default_allocation: "direct" },
  { name: "Supplies", kind: "expense", default_allocation: "direct" },
  { name: "Furnishings", kind: "expense", default_allocation: "direct" },
  { name: "Management Fee", kind: "expense", default_allocation: "direct" },
  { name: "Platform Fees", kind: "expense", default_allocation: "direct" },
  { name: "Utilities", kind: "expense", default_allocation: "direct" },
  { name: "Services", kind: "expense", default_allocation: "direct" },
  { name: "Taxes", kind: "expense", default_allocation: "direct" },
  { name: "Insurance", kind: "expense", default_allocation: "indirect" },
  { name: "Mortgage", kind: "expense", default_allocation: "indirect" },
  { name: "Property Tax", kind: "expense", default_allocation: "indirect" },
  { name: "Professional Fees", kind: "expense", default_allocation: "direct" },
  { name: "Advertising", kind: "expense", default_allocation: "direct" },
  { name: "Travel", kind: "expense", default_allocation: "direct" },
] as const;
