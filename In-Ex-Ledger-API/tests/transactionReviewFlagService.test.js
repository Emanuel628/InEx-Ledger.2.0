"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { computeTransactionReviewFlags } = require("../services/transactionReviewFlagService.js");

test("vehicle mileage flag is driven by vehicle evidence signals, not an unsupported tax_treatment value", () => {
  const flags = computeTransactionReviewFlags({
    id: "tx_1",
    type: "expense",
    category_id: "cat_1",
    category_name: "Office Supplies",
    tax_treatment: "vehicle",
    receipt_count: 0,
    review_status: "ready",
    region: "US",
    tax_map_us: "office_expense"
  });

  assert.ok(!flags.includes("ML"));
});

test("Imported Expense with a valid tax map no longer emits category or mapping blockers", () => {
  const flags = computeTransactionReviewFlags({
    id: "tx_ie",
    type: "expense",
    category_id: "cat_ie",
    category_name: "Imported Expense",
    receipt_count: 0,
    review_status: "ready",
    region: "US",
    tax_map_us: "other_expense"
  });

  assert.ok(!flags.includes("NC"), "should not require category assignment after a real tax map is set");
  assert.ok(!flags.includes("UM"), "should not be flagged as unmapped when category has a real tax map");
});

test("Phone & Internet with valid tax map but no personal_use_pct emits AL not UM", () => {
  const flags = computeTransactionReviewFlags({
    id: "tx_phone",
    type: "expense",
    category_id: "cat_phone",
    category_name: "Phone & Internet",
    receipt_count: 1,
    review_status: "ready",
    region: "US",
    tax_map_us: "utilities",
    personal_use_pct: null
  });

  assert.ok(flags.includes("AL"), "should flag needs-allocation because personal_use_pct is absent");
  assert.ok(!flags.includes("UM"), "should not flag unmapped when tax map is present");
  assert.ok(!flags.includes("NC"), "should not flag uncategorized when category is real");
});

test("Canada Phone & Internet with blank stored tax map follows export fallback and stays AL, not UM", () => {
  const flags = computeTransactionReviewFlags({
    id: "tx_phone_ca",
    type: "expense",
    category_id: "cat_phone_ca",
    category_name: "Phone & Internet",
    receipt_count: 1,
    review_status: "ready",
    region: "CA",
    tax_map_ca: "",
    personal_use_pct: null
  });

  assert.ok(flags.includes("AL"), "should still require allocation support");
  assert.ok(!flags.includes("UM"), "should not report unmapped when export status resolves the category");
});

test("Canada Fuel & Gas with blank stored tax map follows export fallback and stays mileage review, not UM", () => {
  const flags = computeTransactionReviewFlags({
    id: "tx_fuel_ca",
    type: "expense",
    category_id: "cat_fuel_ca",
    category_name: "Fuel & Gas",
    receipt_count: 0,
    review_status: "ready",
    region: "CA",
    tax_map_ca: ""
  });

  assert.ok(flags.includes("ML"), "should still require mileage support");
  assert.ok(flags.includes("RS"), "should still require receipt support");
  assert.ok(!flags.includes("UM"), "should not report unmapped when export status resolves the category");
});

test("vehicle mileage flag still applies for obvious vehicle categories without receipts", () => {
  const flags = computeTransactionReviewFlags({
    id: "tx_2",
    type: "expense",
    category_id: "cat_2",
    category_name: "Vehicle Fuel",
    tax_treatment: "operating",
    receipt_count: 0,
    review_status: "ready",
    region: "US",
    tax_map_us: "vehicle_fuel"
  });

  assert.ok(flags.includes("ML"));
});

test("Imported income with a valid tax map can move on to source-support review", () => {
  const flags = computeTransactionReviewFlags({
    id: "tx_income_imported",
    type: "income",
    category_id: "cat_income_imported",
    category_name: "Imported Income",
    receipt_count: 0,
    review_status: "ready",
    region: "US",
    tax_map_us: "gross_sales"
  });

  assert.ok(!flags.includes("NC"), "should not require category assignment after a real tax map is set");
  assert.ok(flags.includes("IS"), "should still require income source support");
});

test("Categorized income without support still emits source review", () => {
  const flags = computeTransactionReviewFlags({
    id: "tx_income_categorized",
    type: "income",
    category_id: "cat_income_sales",
    category_name: "Sales Revenue",
    receipt_count: 0,
    review_status: "ready",
    region: "US",
    tax_map_us: "gross_sales"
  });

  assert.ok(flags.includes("IS"), "should still require source review once the income category is real");
});
