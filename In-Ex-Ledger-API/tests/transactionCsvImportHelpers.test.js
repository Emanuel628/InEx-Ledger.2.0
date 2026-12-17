"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const ROUTE_PATH = require.resolve("../routes/transactions.routes.js");
const CATEGORY_RESOLVER_PATH = require.resolve("../services/transactionCategoryResolver.js");
const {
  parseCsv,
  detectColumns,
  extractRowData,
  parseImportDateRange,
  resolveCsvImportReviewStatus
} = require("../services/transactionCsvImportService.js");

function loadTransactionRouteModule() {
  return loadTransactionRouteModuleWithDb();
}

function loadTransactionRouteModuleWithDb(dbImpl = null) {
  const originalLoad = Module._load.bind(Module);

  Module._load = function(requestName, parent, isMain) {
    if (requestName === "../middleware/auth.middleware.js" || /auth\.middleware\.js$/.test(requestName)) {
      return { requireAuth(_req, _res, next) { next(); } };
    }
    if (requestName === "../middleware/csrf.middleware.js" || /csrf\.middleware\.js$/.test(requestName)) {
      return { requireCsrfProtection(_req, _res, next) { next(); } };
    }
    if (requestName === "../middleware/rateLimitTiers.js" || /rateLimitTiers\.js$/.test(requestName)) {
      return { createTransactionLimiter() { return (_req, _res, next) => next(); } };
    }
    if (requestName === "../api/utils/resolveBusinessIdForUser.js" || /resolveBusinessIdForUser\.js$/.test(requestName)) {
      return {
        resolveBusinessIdForUser: async () => "biz-test",
        getBusinessScopeForUser: async () => ({ businessIds: ["biz-test"] })
      };
    }
    if (requestName === "../services/encryptionService.js" || /encryptionService\.js$/.test(requestName)) {
      return {
        encrypt: (value) => value,
        decrypt: (value) => value
      };
    }
    if (requestName === "../services/accountingLockService.js" || /accountingLockService\.js$/.test(requestName)) {
      return {
        AccountingPeriodLockedError: class AccountingPeriodLockedError extends Error {},
        assertDateUnlocked() {},
        loadAccountingLockState: async () => null
      };
    }
    if (requestName === "../services/transactionAuditService.js" || /transactionAuditService\.js$/.test(requestName)) {
      return {
        archiveTransaction: async () => null
      };
    }
    if (requestName === "../utils/logger.js" || /logger\.js$/.test(requestName)) {
      return {
        logError() {},
        logWarn() {},
        logInfo() {}
      };
    }
    if (requestName === "../services/subscriptionService.js" || /subscriptionService\.js$/.test(requestName)) {
      return {
        getSubscriptionSnapshotForBusiness: async () => ({ plan: "test" }),
        hasFeatureAccess: () => true
      };
    }
    if (requestName === "../db.js" || /db\.js$/.test(requestName)) {
      return {
        pool: dbImpl || {
          async query() {
            return { rows: [], rowCount: 0 };
          }
        }
      };
    }
    return originalLoad(requestName, parent, isMain);
  };

  delete require.cache[ROUTE_PATH];
  delete require.cache[CATEGORY_RESOLVER_PATH];

  try {
    return require("../routes/transactions.routes.js");
  } finally {
    delete require.cache[CATEGORY_RESOLVER_PATH];
    Module._load = originalLoad;
  }
}

test("parseCsv preserves embedded newlines inside quoted fields", () => {
  const rows = parseCsv(
    'Date,Description,Amount\n' +
    '"2026-04-01","Vendor line 1\nVendor line 2","-45.67"\n'
  );

  assert.equal(rows.length, 1);
  assert.equal(rows[0].date, "2026-04-01");
  assert.equal(rows[0].description, "Vendor line 1\nVendor line 2");
  assert.equal(rows[0].amount, "-45.67");
});

test("parseImportDateRange returns nulls when both fields are empty", () => {
  assert.deepEqual(parseImportDateRange({}), { startDate: null, endDate: null });
  assert.deepEqual(parseImportDateRange({ start_date: "", end_date: "" }), { startDate: null, endDate: null });
});

test("parseImportDateRange accepts valid YYYY-MM-DD values", () => {
  assert.deepEqual(
    parseImportDateRange({ start_date: "2026-01-01", end_date: "2026-12-31" }),
    { startDate: "2026-01-01", endDate: "2026-12-31" }
  );
  assert.deepEqual(
    parseImportDateRange({ start_date: "2026-06-15" }),
    { startDate: "2026-06-15", endDate: null }
  );
  assert.deepEqual(
    parseImportDateRange({ end_date: "2026-06-15" }),
    { startDate: null, endDate: "2026-06-15" }
  );
});

test("parseImportDateRange rejects malformed start_date", () => {
  const out = parseImportDateRange({ start_date: "2026/01/01" });
  assert.match(out.error || "", /start_date/);
});

test("parseImportDateRange rejects malformed end_date", () => {
  const out = parseImportDateRange({ end_date: "Jan 1 2026" });
  assert.match(out.error || "", /end_date/);
});

test("parseImportDateRange rejects when start_date is after end_date", () => {
  const out = parseImportDateRange({ start_date: "2026-12-31", end_date: "2026-01-01" });
  assert.match(out.error || "", /on or before/);
});

test("detectColumns and extractRowData preserve merchant and provider hint fields for mapping", () => {
  const headers = ["Date", "Merchant_Name", "Description", "Personal_Finance_Category", "Amount"];
  const cols = detectColumns(headers);
  const row = {
    date: "2026-05-01",
    merchant_name: "OpenAI",
    description: "ACH DEBIT",
    personal_finance_category: "INTERNET_SOFTWARE",
    amount: "-42.50"
  };

  const parsed = extractRowData(row, cols);

  assert.equal(parsed.type, "expense");
  assert.equal(parsed.amount, 42.5);
  assert.equal(parsed.merchantName, "OpenAI");
  assert.equal(parsed.categoryGuess, "INTERNET_SOFTWARE");
});

test("extractRowData combines split bank description fields before categorization", () => {
  const headers = ["Date", "Description_1", "Description_2", "Amount"];
  const cols = detectColumns(headers);
  const row = {
    date: "2026-05-01",
    description_1: "POS PURCHASE",
    description_2: "MICROSOFT 365 ANNUAL SUBSCRIPTION",
    amount: "-129.00"
  };

  const parsed = extractRowData(row, cols);

  assert.equal(parsed.description, "POS PURCHASE MICROSOFT 365 ANNUAL SUBSCRIPTION");
  assert.equal(parsed.merchantName, "microsoft annual subscription");
});

test("resolveCsvImportReviewStatus auto-matches confident CSV category assignments", () => {
  assert.equal(resolveCsvImportReviewStatus({
    categoryName: "Office Supplies",
    reason: "category_guess_exact",
    confidence: "high",
    hasTaxMap: true
  }), "matched");
  assert.equal(resolveCsvImportReviewStatus({
    categoryName: "Software & Subscriptions",
    reason: "canonical_rule",
    confidence: "medium"
  }), "matched");
});

test("resolveCsvImportReviewStatus keeps ambiguous CSV rows in manual review", () => {
  assert.equal(resolveCsvImportReviewStatus({
    categoryName: "Imported Expense",
    reason: "fallback_imported",
    confidence: "low"
  }), "needs_review");
  assert.equal(resolveCsvImportReviewStatus({
    categoryName: "Custom Import Category",
    reason: "category_guess_exact",
    confidence: "high",
    hasTaxMap: false
  }), "needs_review");
});

test("resolveCanonicalCategoryTemplate uses seeded tax maps for known US categories", () => {
  const { resolveCanonicalCategoryTemplate } = require("../services/transactionCategorizationService.js");
  const template = resolveCanonicalCategoryTemplate("Office Supplies", "expense", "US");

  assert.equal(template.tax_map_us, "office_expense");
  assert.equal(template.tax_map_ca, null);
  assert.equal(template.color, "blue");
});

test("resolveCanonicalCategoryTemplate uses seeded tax maps for known Canada categories", () => {
  const { resolveCanonicalCategoryTemplate } = require("../services/transactionCategorizationService.js");
  const template = resolveCanonicalCategoryTemplate("Motor Vehicle", "expense", "CA");

  assert.equal(template.tax_map_us, null);
  assert.equal(template.tax_map_ca, "motor_vehicle");
  assert.equal(template.color, "amber");
});

test("resolveCanonicalCategoryTemplate falls back to other income and expense maps when no seeded match exists", () => {
  const { resolveCanonicalCategoryTemplate } = require("../services/transactionCategorizationService.js");

  assert.deepEqual(resolveCanonicalCategoryTemplate("Imported Income", "income", "US"), {
    color: "slate",
    tax_map_us: "other_income",
    tax_map_ca: null
  });

  assert.deepEqual(resolveCanonicalCategoryTemplate("Imported Expense", "expense", "CA"), {
    color: "slate",
    tax_map_us: null,
    tax_map_ca: "other_expense"
  });
});

test("getCategoryCacheEntryId supports both legacy id strings and cached category objects", () => {
  const { getCategoryCacheEntryId } = loadTransactionRouteModule().__private;

  assert.equal(getCategoryCacheEntryId("cat-1"), "cat-1");
  assert.equal(getCategoryCacheEntryId({ id: "cat-2", tax_map_us: "" }), "cat-2");
  assert.equal(getCategoryCacheEntryId(null), null);
});

test("ensureCategoryTemplateFields repairs blank tax-map strings instead of only nulls", async () => {
  const calls = [];
  const fakeDb = {
    async query(sql, params) {
      calls.push({ sql, params });
      return { rows: [], rowCount: 1 };
    }
  };
  const { ensureCategoryTemplateFields } = loadTransactionRouteModule().__private;

  await ensureCategoryTemplateFields(fakeDb, "biz-test", "cat-1", {
    color: "slate",
    tax_map_us: "utilities",
    tax_map_ca: null
  });

  assert.equal(calls.length, 1);
  assert.match(calls[0].sql, /NULLIF\(BTRIM\(tax_map_us\), ''\)/);
  assert.deepEqual(calls[0].params, ["cat-1", "biz-test", "slate", "utilities", null]);
});

test("resolveCategoryId backfills missing canonical tax maps on existing categories", async () => {
  const calls = [];
  const fakeDb = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (/SELECT region FROM businesses/i.test(sql)) {
        return { rowCount: 1, rows: [{ region: "US" }] };
      }
      if (/SELECT id, kind FROM categories WHERE business_id = \$1 AND lower\(name\) = lower\(\$2\) LIMIT 1/i.test(sql)) {
        return { rowCount: 1, rows: [{ id: "cat-existing", kind: "expense" }] };
      }
      if (/UPDATE categories/i.test(sql)) {
        return { rowCount: 1, rows: [] };
      }
      throw new Error(`Unexpected query: ${sql}`);
    }
  };
  const { resolveCategoryId } = loadTransactionRouteModuleWithDb(fakeDb).__private;

  const categoryId = await resolveCategoryId("biz-test", "Phone & Internet", "expense");

  assert.equal(categoryId, "cat-existing");
  const updateCall = calls.find((entry) => /UPDATE categories/i.test(entry.sql));
  assert.ok(updateCall);
  assert.deepEqual(updateCall.params, ["cat-existing", "biz-test", "slate", "utilities", null]);
});

test("resolveCategoryId inserts canonical tax maps when auto-creating a category by name", async () => {
  const calls = [];
  const fakeDb = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (/SELECT region FROM businesses/i.test(sql)) {
        return { rowCount: 1, rows: [{ region: "US" }] };
      }
      if (/SELECT id, kind FROM categories WHERE business_id = \$1 AND lower\(name\) = lower\(\$2\) LIMIT 1/i.test(sql)) {
        return { rowCount: 0, rows: [] };
      }
      if (/INSERT INTO categories \(id, business_id, name, kind, color, tax_map_us, tax_map_ca, created_at\)/i.test(sql)) {
        return { rowCount: 1, rows: [{ id: "cat-new" }] };
      }
      throw new Error(`Unexpected query: ${sql}`);
    }
  };
  const { resolveCategoryId } = loadTransactionRouteModuleWithDb(fakeDb).__private;

  const categoryId = await resolveCategoryId("biz-test", "Advertising & Marketing", "expense");

  assert.equal(categoryId, "cat-new");
  const insertCall = calls.find((entry) => /INSERT INTO categories/i.test(entry.sql));
  assert.ok(insertCall);
  assert.equal(insertCall.params[2], "Advertising & Marketing");
  assert.equal(insertCall.params[3], "expense");
  assert.equal(insertCall.params[4], "blue");
  assert.equal(insertCall.params[5], "advertising");
  assert.equal(insertCall.params[6], null);
});
