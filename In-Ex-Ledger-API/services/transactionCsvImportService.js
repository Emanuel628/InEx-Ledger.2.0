"use strict";

// Pure/near-pure helpers for POST /api/transactions/import/csv: parsing raw
// CSV text, detecting which columns hold date/amount/description across
// common bank-export formats, and deciding which rows are importable. Kept
// side-effect-free where possible (parsing/detection) or DB-access-injected
// (countImportableCsvRows) so they're directly testable without a database.

const { assertDateUnlocked } = require("./accountingLockService.js");
const { findDuplicateCandidates } = require("./transactionImportService.js");

/**
 * Parses raw CSV text into an array of row objects keyed by normalized header names.
 * Supports quoted commas, escaped quotes, and embedded newlines inside quoted fields.
 */
function parseCsv(text) {
  const source = String(text || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (!source.trim()) {
    return [];
  }

  const invalid = message => { throw new (require("../utils/apiError").ApiError)(400, message); };
  const rows = [];
  let row = [];
  let cell = "";
  let inQuote = false;

  for (let i = 0; i < source.length; i++) {
    const ch = source[i];

    if (ch === '"') {
      if (inQuote && source[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else {
        if (!inQuote && cell.trim()) invalid("Unexpected quote in CSV record " + (rows.length + 1));
        if (inQuote) {
          let next = i + 1;
          while (source[next] === " " || source[next] === "\t") next++;
          if (next < source.length && source[next] !== "," && source[next] !== "\n")
            invalid("Unexpected text after closing quote in record " + (rows.length + 1));
        }
        inQuote = !inQuote;
      }
      continue;
    }

    if (ch === "," && !inQuote) {
      row.push(cell.trim());
      cell = "";
      continue;
    }

    if (ch === "\n" && !inQuote) {
      row.push(cell.trim());
      cell = "";
      if (row.some((value) => String(value || "").trim())) {
        rows.push(row);
      }
      row = [];
      continue;
    }

    cell += ch;
  }

  row.push(cell.trim());
  if (row.some((value) => String(value || "").trim())) {
    rows.push(row);
  }

  if (inQuote) invalid("Unclosed quote in CSV record " + rows.length);
  if (rows.length < 2) {
    return [];
  }

  const headers = rows[0].map((header) => String(header || "").toLowerCase().replace(/[^a-z0-9_$]/g, "_"));
  if (new Set(headers).size !== headers.length) invalid("Duplicate CSV column names.");
  return rows.slice(1).map((cells, index) => {
    if (cells.length !== headers.length) invalid("Wrong column count in CSV record " + (index + 2));
    const mapped = {};
    headers.forEach((header, index) => {
      mapped[header] = cells[index] ?? "";
    });
    return mapped;
  });
}

const DATE_PATTERNS = [
  /^(\d{4})-(\d{2})-(\d{2})$/,          // YYYY-MM-DD
  /^(\d{2})\/(\d{2})\/(\d{4})$/,         // MM/DD/YYYY
  /^(\d{2})-(\d{2})-(\d{4})$/,           // MM-DD-YYYY
  /^(\d{2})\/(\d{2})\/(\d{2})$/,         // MM/DD/YY
];

function normalizeDate(raw) {
  const text = parseDateParts(raw);
  if (!text) return null;
  const date = new Date(text + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === text ? text : null;
}

function parseDateParts(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;

  const [m1] = DATE_PATTERNS;
  if (m1.test(s)) return s; // already YYYY-MM-DD

  // MM/DD/YYYY
  const mm = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (mm) return `${mm[3]}-${mm[1].padStart(2, "0")}-${mm[2].padStart(2, "0")}`;

  // MM-DD-YYYY
  const md = s.match(/^(\d{1,2})-(\d{1,2})-(\d{4})$/);
  if (md) return `${md[3]}-${md[1].padStart(2, "0")}-${md[2].padStart(2, "0")}`;

  // MM/DD/YY
  const ms = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2})$/);
  if (ms) {
    const yr = Number(ms[3]) >= 50 ? `19${ms[3]}` : `20${ms[3]}`;
    return `${yr}-${ms[1].padStart(2, "0")}-${ms[2].padStart(2, "0")}`;
  }

  return null;
}

/**
 * Tries to detect date/amount/description columns from CSV headers.
 * Supports common Canadian bank export formats (BMO, TD, RBC, Scotiabank, CIBC, etc.)
 */
function detectColumns(headers) {
  const h = headers.map((x) => x.toLowerCase());
  const find = (...candidates) => candidates.find((c) => h.includes(c)) || null;

  const dateCol = find(
    "date", "transaction_date", "trans__date", "posted_date", "posting_date",
    "post_date", "date_", "date_posted", "trans_date", "value_date",
    "effective_date", "settlement_date", "completed_date", "started_date"
  );
  const descCol = find(
    "description", "transaction_description", "transaction_description_1",
    "description_1", "description_2",
    "payee", "merchant", "memo", "details", "narrative",
    "trans__description", "particulars", "beneficiary", "name"
  );
  const merchantCol = find(
    "merchant_name", "merchant", "payee", "beneficiary", "counterparty", "vendor", "name"
  );
  const categoryCol = find(
    "category", "category_guess", "plaid_category", "personal_finance_category", "type_description"
  );
  const amountCol = find(
    "amount", "transaction_amount", "net_amount", "debit_credit", "cad_", "usd_"
  );
  const withdrawalCol = find(
    "withdrawal", "debit", "withdrawals", "cheques_and_other_deductions",
    "withdrawals_debits", "withdrawals__dr_", "amount_debit", "debit_amount", "money_out"
  );
  const depositCol = find(
    "deposit", "credit", "deposits", "deposits_and_other_credits",
    "deposits_credits", "deposits__cr_", "amount_credit", "credit_amount", "money_in"
  );

  return { dateCol, descCol, merchantCol, categoryCol, amountCol, withdrawalCol, depositCol };
}

function derivePseudoMerchant(description) {
  if (!description) return "";
  const cleaned = String(description)
    .toLowerCase()
    .replace(/\b(usd|cad|payment|debit|credit|purchase|pos|online|withdrawal|transfer)\b/g, " ")
    .replace(/[#*]+\d+|\d{3,}/g, " ")
    .replace(/[^a-z\s]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.split(" ").filter(Boolean).slice(0, 3).join(" ");
}

function collectCsvTextFields(row, fields) {
  const seen = new Set();
  const values = [];
  for (const field of fields) {
    if (!field || seen.has(field)) continue;
    seen.add(field);
    const value = String(row[field] || "").trim();
    if (value) values.push(value);
  }
  return values;
}

// Accept North American grouping only. Never parse a numeric prefix.
function parseBankAmount(value) {
  let text = String(value ?? "").trim();
  const debit = /(?:-|DR)$/i.test(text) || /^\(.*\)$/.test(text);
  const credit = /CR$/i.test(text);
  if (debit || credit) {
    text = text.replace(/^\((.*)\)$/, "$1").replace(/(?:-|DR|CR)$/i, "").trim();
    if (/[+-]/.test(text)) return NaN;
  }
  if (!/^(?:[+-]?\$?|\$[+-])(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?$/.test(text)) return NaN;
  const number = Number(text.replace(/[$,]/g, ""));
  return debit ? -number : number;
}

function extractRowData(row, cols) {
  let amount = null;
  let type = null;

  if (cols.amountCol && row[cols.amountCol] !== undefined && row[cols.amountCol] !== "") {
    const n = parseBankAmount(row[cols.amountCol]);
    if (Number.isFinite(n)) {
      amount = Math.abs(n);
      type = n < 0 ? "expense" : "income";
    }
  } else {
    const withdrawal = String(row[cols.withdrawalCol] ?? "").trim();
    const deposit = String(row[cols.depositCol] ?? "").trim();
    const wAmt = withdrawal ? parseBankAmount(withdrawal) : 0;
    const dAmt = deposit ? parseBankAmount(deposit) : 0;
    if (wAmt === 0 && dAmt > 0) {
      amount = dAmt;
      type = "income";
    } else if (dAmt === 0 && wAmt > 0) {
      amount = wAmt;
      type = "expense";
    }
  }

  const description = collectCsvTextFields(row, [
    cols.descCol,
    "transaction_description_1",
    "transaction_description_2",
    "description_1",
    "description_2",
    "details",
    "memo",
    "narrative",
    "particulars"
  ]).join(" ").trim().slice(0, 500);
  const merchantName = (String(
    row[cols.merchantCol] ||
    row["merchant_name"] ||
    row["merchant"] ||
    row["payee"] ||
    row["beneficiary"] ||
    ""
  ).trim() || derivePseudoMerchant(description)).slice(0, 200);
  const categoryGuess = String(
    row[cols.categoryCol] ||
    row["category_guess"] ||
    row["category"] ||
    row["personal_finance_category"] ||
    ""
  ).trim().slice(0, 120);

  const date = normalizeDate(row[cols.dateCol]);

  return { amount, type, description, merchantName, categoryGuess, date };
}

const IMPORT_ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Validate optional start_date / end_date on the CSV import body.
 * Returns either { error: "..." } or { startDate, endDate } with each
 * field a YYYY-MM-DD string or null.
 */
function parseImportDateRange(body = {}) {
  const start = String(body.start_date || "").trim();
  const end = String(body.end_date || "").trim();
  if (start && (!IMPORT_ISO_DATE_RE.test(start) || !normalizeDate(start))) {
    return { error: "start_date must be YYYY-MM-DD." };
  }
  if (end && (!IMPORT_ISO_DATE_RE.test(end) || !normalizeDate(end))) {
    return { error: "end_date must be YYYY-MM-DD." };
  }
  if (start && end && start > end) {
    return { error: "start_date must be on or before end_date." };
  }
  return { startDate: start || null, endDate: end || null };
}

function resolveCsvImportReviewStatus(detectedCategory) {
  const reason = String(detectedCategory?.reason || "").trim().toLowerCase();
  const confidence = String(detectedCategory?.confidence || "").trim().toLowerCase();
  const categoryName = String(detectedCategory?.categoryName || "").trim();
  const reviewReasons = new Set([
    "fallback_imported",
    "refund_reversal_review",
    "review_only_pattern",
    "ambiguous_retailer",
    "card_issuer_payment",
    "p2p_review_pattern",
    "tax_liability_review",
    "government_tax_review"
  ]);

  if (/^imported (income|expense)$/i.test(categoryName)) return "needs_review";
  if (reviewReasons.has(reason)) return "needs_review";
  if (reason === "category_guess_exact" && detectedCategory?.hasTaxMap === false) {
    return "needs_review";
  }
  if (["mapping_rule", "category_guess_exact", "merchant_history", "description_history"].includes(reason)) {
    return "matched";
  }
  if (reason === "canonical_rule" && ["high", "medium"].includes(confidence)) {
    return "matched";
  }
  return "needs_review";
}

async function countImportableCsvRows(rows, cols, options = {}) {
  const {
    client,
    businessId,
    accountId,
    filterStartDate = null,
    filterEndDate = null,
    skipDuplicates = true,
    lockState = null,
    findDuplicateCandidatesFn = findDuplicateCandidates,
    assertDateUnlockedFn = assertDateUnlocked
  } = options;

  const consumed = new Set();
  let importableRows = 0;

  for (const [index, row] of rows.entries()) {
    const preview = extractRowData(row, cols);
    if (!preview.date || !preview.amount || !preview.type || preview.amount <= 0 || !preview.description) {
      continue;
    }
    if (filterStartDate && preview.date < filterStartDate) {
      continue;
    }
    if (filterEndDate && preview.date > filterEndDate) {
      continue;
    }

    try {
      if (lockState) {
        assertDateUnlockedFn(lockState, preview.date);
      }
    } catch (_) {
      continue;
    }

    if (skipDuplicates) {
      const candidates = await findDuplicateCandidatesFn(client, {
        businessId,
        accountId,
        date: preview.date,
        amount: preview.amount,
        type: preview.type,
        description: preview.description,
        merchantName: preview.merchantName,
        categoryGuess: preview.categoryGuess,
        dateWindowDays: 0,
        exact: true
      });

      // A stored payment can match only one line of a statement. Preserve
      // repeated purchases and replay the identical decisions at write time.
      const match = candidates?.find(candidate => !consumed.has(candidate.id));
      if (match) {
        consumed.add(match.id);
        options.duplicateRows?.add(index);
        continue;
      }
    }
    importableRows += 1;
  }

  return importableRows;
}

module.exports = {
  parseCsv,
  normalizeDate,
  detectColumns,
  derivePseudoMerchant,
  collectCsvTextFields,
  extractRowData,
  parseImportDateRange,
  resolveCsvImportReviewStatus,
  countImportableCsvRows
};
