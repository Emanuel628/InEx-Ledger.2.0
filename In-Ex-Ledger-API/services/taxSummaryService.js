"use strict";

const { getTaxFormThresholds, TAX_FORM_THRESHOLDS_BY_YEAR } = require("../utils/taxFormThresholds.js");
const { buildFiscalYearBounds } = require("../utils/fiscalYear.js");

const FORM_TYPES = ["1099-NEC", "1099-K", "T4A", "none"];

// IRC §274(n) (US) and ITA s.67.1 (CA) limit meals & entertainment to 50%
// of the actual cost. These tax-line keys are subject to that restriction.
const FIFTY_PCT_LIMITATION_LINES = new Set(["meals", "meals_entertainment"]);

// IRC §274(a) (TCJA, 2018): entertainment expenses are 0% deductible for US
// filers. Track for documentation only — no Schedule C deduction allowed.
const ZERO_PCT_LIMITATION_LINES = new Set(["entertainment"]);
const REVIEW_ONLY_LINES = new Set([
  "home_office",
  "business_use_of_home",
  "equipment_capital_asset",
  "depreciation_section179",
  "ca_9936",
  "ca_9943"
]);

const FORM_THRESHOLDS = TAX_FORM_THRESHOLDS_BY_YEAR;

function normalizeYear(value) {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n) || n < 2000 || n > 2100) return null;
  return n;
}

function yearBounds(year, fiscalYearStart = "01-01") {
  return buildFiscalYearBounds(year, fiscalYearStart);
}

function expectedFormForPayer({ region, total, transactionCount, taxYear }) {
  const thresholds = getTaxFormThresholds(region, taxYear);
  if (String(region || "").toUpperCase() === "CA") {
    if (total >= thresholds.t4a) return "T4A";
    return null;
  }
  if (total >= thresholds.kAmount && transactionCount >= thresholds.kCount) {
    return "1099-K";
  }
  if (total >= thresholds.nec) {
    return "1099-NEC";
  }
  return null;
}

async function getPayerSummaryForYear(pool, { businessId, year, region, fiscalYearStart = "01-01" }) {
  const { start, end } = yearBounds(year, fiscalYearStart);

  const result = await pool.query(
    `SELECT
        COALESCE(NULLIF(TRIM(payer_name), ''), '(unspecified)') AS payer_name,
        tax_form_type,
        COUNT(*)::int AS transaction_count,
        COALESCE(SUM(COALESCE(NULLIF(converted_amount, 0), amount)), 0)::numeric AS total_amount,
        MIN(date) AS first_date,
        MAX(date) AS last_date
       FROM transactions
      WHERE business_id = $1
        AND type = 'income'
        AND deleted_at IS NULL
        AND (is_void = false OR is_void IS NULL)
        AND (is_adjustment = false OR is_adjustment IS NULL)
        AND date BETWEEN $2::date AND $3::date
      GROUP BY 1, 2
      ORDER BY 1 ASC, 2 NULLS LAST`,
    [businessId, start, end]
  );

  const byPayer = new Map();
  for (const row of result.rows) {
    const key = row.payer_name;
    if (!byPayer.has(key)) {
      byPayer.set(key, {
        payer_name: key,
        total_amount: 0,
        transaction_count: 0,
        first_date: row.first_date,
        last_date: row.last_date,
        forms: {}
      });
    }
    const entry = byPayer.get(key);
    const amount = Number(row.total_amount || 0);
    entry.total_amount += amount;
    entry.transaction_count += Number(row.transaction_count || 0);
    if (!entry.first_date || (row.first_date && row.first_date < entry.first_date)) entry.first_date = row.first_date;
    if (!entry.last_date || (row.last_date && row.last_date > entry.last_date)) entry.last_date = row.last_date;
    const formKey = row.tax_form_type || "none";
    entry.forms[formKey] = (entry.forms[formKey] || 0) + amount;
  }

  const payers = Array.from(byPayer.values()).map((entry) => {
    const declaredForm = Object.entries(entry.forms)
      .filter(([k]) => k !== "none")
      .sort((a, b) => b[1] - a[1])[0]?.[0] || null;
    return {
      payer_name: entry.payer_name,
      total_amount: Number(entry.total_amount.toFixed(2)),
      transaction_count: entry.transaction_count,
      first_date: entry.first_date,
      last_date: entry.last_date,
      forms: Object.fromEntries(Object.entries(entry.forms).map(([k, v]) => [k, Number(v.toFixed(2))])),
      declared_form: declaredForm,
      expected_form: expectedFormForPayer({
        region,
        total: entry.total_amount,
        transactionCount: entry.transaction_count,
        taxYear: year
      })
    };
  });

  payers.sort((a, b) => b.total_amount - a.total_amount);

  const totalIncome = payers.reduce((acc, p) => acc + p.total_amount, 0);
  const payersExpectingForm = payers.filter((p) => p.expected_form !== null);

  return {
    year,
    region,
    total_income: Number(totalIncome.toFixed(2)),
    payer_count: payers.length,
    payers_expecting_form: payersExpectingForm.length,
    payers
  };
}

async function getTaxLineSummaryForYear(pool, { businessId, year, region, fiscalYearStart = "01-01" }) {
  const { start, end } = yearBounds(year, fiscalYearStart);
  const taxColumn = region === "CA" ? "c.tax_map_ca" : "c.tax_map_us";

  const result = await pool.query(
    `SELECT
        c.id AS category_id,
        c.name AS category_name,
        c.kind AS category_kind,
        ${taxColumn} AS tax_line,
        COUNT(t.id)::int AS transaction_count,
        COALESCE(
          SUM(
            COALESCE(NULLIF(t.converted_amount, 0), t.amount) * (
              1 - (
                CASE
                  WHEN c.kind = 'expense' THEN COALESCE(t.personal_use_pct, 0)
                  ELSE 0
                END
              ) / 100.0
            )
          ),
          0
        )::numeric AS total_amount,
        COUNT(DISTINCT t.id) FILTER (WHERE r.transaction_id IS NOT NULL)::int AS receipt_count
       FROM categories c
       LEFT JOIN transactions t ON t.category_id = c.id AND t.type = c.kind
                              AND t.business_id = c.business_id
                              AND t.deleted_at IS NULL
                              AND (t.is_void = false OR t.is_void IS NULL)
                              AND (t.is_adjustment = false OR t.is_adjustment IS NULL)
                              AND t.date BETWEEN $2::date AND $3::date
       LEFT JOIN (SELECT DISTINCT transaction_id FROM receipts WHERE business_id = $1) r ON r.transaction_id = t.id
      WHERE c.business_id = $1
      GROUP BY c.id, c.name, c.kind, ${taxColumn}
      ORDER BY ${taxColumn} NULLS LAST, c.kind, c.name`,
    [businessId, start, end]
  );

  const lines = new Map();
  let unmappedTotal = 0;
  let unmappedCount = 0;
  const unmappedCategories = [];

  for (const row of result.rows) {
    const amount = Number(row.total_amount || 0);
    const tx = Number(row.transaction_count || 0);
    const receipts = Number(row.receipt_count || 0);
    if (!row.tax_line) {
      if (tx > 0) {
        unmappedTotal += amount;
        unmappedCount += tx;
      }
      unmappedCategories.push({
        category_id: row.category_id,
        category_name: row.category_name,
        category_kind: row.category_kind,
        transaction_count: tx,
        total_amount: Number(amount.toFixed(2))
      });
      continue;
    }
    if (!lines.has(row.tax_line)) {
      lines.set(row.tax_line, {
        tax_line: row.tax_line,
        total_amount: 0,
        transaction_count: 0,
        receipt_count: 0,
        categories: []
      });
    }
    const entry = lines.get(row.tax_line);
    entry.total_amount += amount;
    entry.transaction_count += tx;
    entry.receipt_count += receipts;
    entry.categories.push({
      category_id: row.category_id,
      category_name: row.category_name,
      category_kind: row.category_kind,
      transaction_count: tx,
      total_amount: Number(amount.toFixed(2))
    });
  }

  const mapped = Array.from(lines.values())
    .map((line) => {
      const total = Number(line.total_amount.toFixed(2));
      let limitationPct = null;
      if (FIFTY_PCT_LIMITATION_LINES.has(line.tax_line)) limitationPct = 50;
      else if (ZERO_PCT_LIMITATION_LINES.has(line.tax_line)) limitationPct = 0;
      const isReviewOnly = REVIEW_ONLY_LINES.has(line.tax_line);
      return {
        ...line,
        total_amount: total,
        limitation_pct: limitationPct,
        review_only: isReviewOnly,
        deductible_amount: limitationPct !== null
          ? Number((total * (limitationPct / 100)).toFixed(2))
          : isReviewOnly
            ? 0
          : total
      };
    })
    .sort((a, b) => b.total_amount - a.total_amount);

  return {
    year,
    region,
    mapped_lines: mapped,
    unmapped: {
      total_amount: Number(unmappedTotal.toFixed(2)),
      transaction_count: unmappedCount,
      categories: unmappedCategories
    }
  };
}

async function getUnmappedCategories(pool, { businessId, region }) {
  const taxColumn = region === "CA" ? "tax_map_ca" : "tax_map_us";
  const result = await pool.query(
    `SELECT id, name, kind, color
       FROM categories
      WHERE business_id = $1
        AND (${taxColumn} IS NULL OR TRIM(${taxColumn}) = '')
      ORDER BY kind, name`,
    [businessId]
  );
  return result.rows;
}

module.exports = {
  getPayerSummaryForYear,
  getTaxLineSummaryForYear,
  getUnmappedCategories,
  expectedFormForPayer,
  FORM_TYPES,
  FORM_THRESHOLDS,
  FIFTY_PCT_LIMITATION_LINES,
  ZERO_PCT_LIMITATION_LINES,
  REVIEW_ONLY_LINES,
  __private: { normalizeYear, yearBounds }
};
