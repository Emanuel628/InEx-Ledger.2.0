const express = require("express");
const crypto = require("crypto");
const { requireAuth } = require("../middleware/auth.middleware.js");
const { requireCsrfProtection } = require("../middleware/csrf.middleware.js");
const {
  createExportGrantLimiter,
  createSecureExportLimiter,
} = require("../middleware/rateLimitTiers.js");
const {
  resolveBusinessIdForUser,
} = require("../api/utils/resolveBusinessIdForUser.js");
const {
  issueExportGrant,
  verifyExportGrant,
} = require("../services/exportGrantService.js");
const {
  saveRedactedPdf,
  buildRedactedStream,
  cleanupExportFile,
} = require("../services/exportStorage.js");
const { decryptTaxId } = require("../services/taxIdService.js");
const { decryptGstHstNumber } = require("../services/gstHstNumberService.js");
const { __private: pdfPrivate } = require("../services/pdfGeneratorService.js");
const {
  generatePdfExportPair,
} = require("../services/exportOrchestrationService.js");
const {
  buildNormalizedExportDataset,
} = require("../services/exportDatasetService.js");
const {
  hashValue,
  normalizeExportMode,
  summarizeInvalidationReason,
  deriveFinalizationDecision,
  createExportSnapshot,
} = require("../services/exportSnapshotService.js");
const { decrypt: decryptField } = require("../services/encryptionService.js");
const { buildCsvBundle } = require("../services/csvExportService.js");
const {
  buildQuickMethodSchedule,
} = require("../services/quickMethodService.js");
const {
  buildRegularMethodSchedule,
} = require("../services/regularMethodService.js");
const {
  getHomeOfficeWorksheet,
  buildHomeOfficeWorksheet,
} = require("../services/homeOfficeService.js");
const {
  sendExportGeneratedEmail,
  sendExportFailedEmail,
} = require("../services/exportEmailService.js");
const { pool } = require("../db.js");
const { logError, logInfo, logWarn } = require("../utils/logger.js");
const { ApiError, asyncRoute } = require("../utils/apiError.js");
const { sanitizePayload } = require("../utils/logSanitizer.js");
const {
  getSubscriptionSnapshotForBusiness,
  hasFeatureAccess,
} = require("../services/subscriptionService.js");
const {
  buildFeatureRequiresPlanResponse,
} = require("../middleware/requirePlanFeature.js");
const { FEATURE_KEYS } = require("../config/planCatalog.js");
const {
  AUDIT_ACTIONS,
  recordAuditEventForRequest,
} = require("../services/auditEventService.js");
const {
  DATE_PATTERN,
  validateDateRange,
  isValidTaxId,
  resolveSecureExportTaxId,
  buildExportMetadataRows,
  inferQuickMethodSupplyType,
  createPdfReportId,
  buildCsvFilename,
  collectExportArtifactIds,
  normalizeExportHistoryEntry,
} = require("../services/exportRequestService.js");

const exportGrantLimiter = createExportGrantLimiter();
const secureExportLimiter = createSecureExportLimiter();

const router = express.Router();
router.use(requireAuth);
router.use(requireCsrfProtection);

function runBestEffortExportSideEffect(label, task, context = {}) {
  Promise.resolve()
    .then(task)
    .catch((err) => {
      logWarn(label, {
        ...context,
        err: err?.message || String(err)
      });
    });
}

function requireEmailVerified(req, res, next) {
  if (!req.user?.email_verified) {
    return res
      .status(403)
      .json({ error: "Verify your email before requesting exports." });
  }
  next();
}

router.use(requireEmailVerified);

const SUPPORTED_EXPORT_TYPES = new Set([
  "pdf",
  "csv_basic",
  "csv_full",
  "csv_excluded",
  "csv_category_summary",
]);

async function fetchUserDisplayName(userId) {
  if (!userId) return "";
  const result = await pool.query(
    `SELECT COALESCE(display_name, full_name, email) AS name
       FROM users
      WHERE id = $1
      LIMIT 1`,
    [userId],
  );
  return String(result.rows[0]?.name || "").trim();
}

// options lets callers reproduce two historically-diverged query shapes that
// existed prior to /secure-export being unified onto this helper:
//  - includeExtendedTransactionFields: /generate's transaction SELECT also
//    fetches description_encrypted (so encrypted descriptions get decrypted
//    below), exchange_date, converted_amount, and the per-transaction
//    review_notes column. /secure-export historically omitted all four.
//  - includeReviewerJoins: /generate's transaction_review_states query joins
//    `users` to attach created_by_name/resolved_by_name and also selects
//    created_at; /secure-export historically selected a narrower column set
//    with no joins.
//  - includeBusinessId: /generate's businesses SELECT includes `id`;
//    /secure-export historically did not.
//  - tolerateMissingVehicleCosts: /generate lets a vehicle_costs query
//    failure propagate (part of the Promise.all below); /secure-export
//    historically ran that query separately, after the rest, and swallowed
//    failures (e.g. migration not yet applied) by falling back to no rows.
// Defaults reproduce /generate's (and /dataset's, and /history/:id/csv's)
// existing behavior unchanged.
async function fetchExportSourceRows(businessId, startDate, endDate, options = {}) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const version = await client.query("SELECT revision FROM ledger_revisions WHERE business_id=$1", [businessId]);
    const data = await readExportRows(client, businessId, startDate, endDate, options);
    await client.query("COMMIT");
    return { ...data, revision: version.rows[0]?.revision || "0" };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function readExportRows(client, businessId, startDate, endDate, options) {
  const {
    includeExtendedTransactionFields = true,
    includeReviewerJoins = true,
    includeBusinessId = true,
    tolerateMissingVehicleCosts = false,
  } = options;

  const taxYear =
    Number(String(endDate || "").slice(0, 4)) || new Date().getFullYear();

  const transactionColumns = includeExtendedTransactionFields
    ? `id, account_id, category_id, amount, type, description, description_encrypted, date, note,
                currency, source_amount, exchange_rate, exchange_date, converted_amount, tax_treatment,
                indirect_tax_amount, indirect_tax_recoverable, personal_use_pct,
                review_status, review_notes, payer_name, tax_form_type,
                category_mapping_reason, category_mapping_confidence,
                receipt_status, receipt_missing_reason, business_purpose, supporting_evidence,
                receipt_status_confirmed_at, receipt_status_confirmed_by`
    : `id, account_id, category_id, amount, type, description, date, note,
                currency, source_amount, exchange_rate, tax_treatment,
                indirect_tax_amount, indirect_tax_recoverable, personal_use_pct,
                review_status, payer_name, tax_form_type,
                category_mapping_reason, category_mapping_confidence,
                receipt_status, receipt_missing_reason, business_purpose, supporting_evidence,
                receipt_status_confirmed_at, receipt_status_confirmed_by`;

  const businessColumns = includeBusinessId
    ? `id, name, region, province, operating_name, business_activity_code,
                fiscal_year_start, address, tax_id, accounting_method,
                material_participation, gst_hst_registered, gst_hst_number, gst_hst_method,
                business_type`
    : `name, region, province, operating_name, business_activity_code,
                fiscal_year_start, address, tax_id, accounting_method,
                material_participation, gst_hst_registered, gst_hst_number, gst_hst_method,
                business_type`;

  const reviewStateQuery = includeReviewerJoins
    ? `SELECT trs.id, trs.transaction_id, trs.issue_code, trs.issue_severity, trs.issue_status,
                trs.review_notes, trs.resolved_at, trs.updated_at, trs.created_at,
                COALESCE(creator.display_name, creator.full_name, creator.email) AS created_by_name,
                COALESCE(resolver.display_name, resolver.full_name, resolver.email) AS resolved_by_name
           FROM transaction_review_states trs
           LEFT JOIN users creator ON creator.id = trs.created_by_user_id
           LEFT JOIN users resolver ON resolver.id = trs.resolved_by_user_id
          WHERE trs.business_id = $1`
    : `SELECT id, transaction_id, issue_code, issue_severity, issue_status, review_notes, resolved_at, updated_at
           FROM transaction_review_states
          WHERE business_id = $1`;

  const vehicleCostsQuery = `SELECT id, entry_type, entry_date, title, vendor, amount, notes, created_at
         FROM vehicle_costs
         WHERE business_id = $1 AND entry_date >= $2 AND entry_date <= $3
         ORDER BY entry_date ASC, created_at ASC`;

  const queries = {
    tx: client.query(
      `SELECT ${transactionColumns}
         FROM transactions
         WHERE business_id = $1
           AND date >= $2 AND date <= $3
           AND deleted_at IS NULL
           AND (is_void = false OR is_void IS NULL)
           AND (is_adjustment = false OR is_adjustment IS NULL)
         ORDER BY date ASC, created_at ASC`,
      [businessId, startDate, endDate],
    ),
    accounts: client.query(
      `SELECT id, name, type FROM accounts WHERE business_id = $1`,
      [businessId],
    ),
    categories: client.query(
      `SELECT id, name, kind, tax_map_us, tax_map_ca FROM categories WHERE business_id = $1`,
      [businessId],
    ),
    receipts: client.query(
      `SELECT r.id, r.transaction_id, r.filename
         FROM receipts r
         JOIN transactions t ON t.id = r.transaction_id
         WHERE r.business_id = $1 AND t.date >= $2 AND t.date <= $3 AND t.deleted_at IS NULL`,
      [businessId, startDate, endDate],
    ),
    mileage: client.query(
      `SELECT id, trip_date, purpose, destination, miles, km, odometer_start, odometer_end
         FROM mileage WHERE business_id = $1 AND trip_date >= $2 AND trip_date <= $3
         ORDER BY trip_date ASC`,
      [businessId, startDate, endDate],
    ),
    business: client.query(
      `SELECT ${businessColumns}
           FROM businesses WHERE id = $1`,
      [businessId],
    ),
    // Phase 2: vehicle claim details — join transactions to attach date + description for PDF rendering
    vehicleClaims: client.query(
      `SELECT ved.*,
              CASE WHEN ved.claim_method='actual' THEN round(coalesce(nullif(t.converted_amount,0),t.amount)*ved.business_use_pct/100,2)
                ELSE ved.calculated_deduction END AS calculated_deduction, t.date AS transaction_date, t.description AS description
         FROM vehicle_expense_details ved
         JOIN transactions t ON t.id = ved.transaction_id
         WHERE ved.business_id = $1 AND t.business_id=ved.business_id AND t.type='expense'
            AND NOT coalesce(t.is_void,false) AND ved.tax_year=extract(year FROM t.date)
           AND t.date >= $2 AND t.date <= $3
           AND t.deleted_at IS NULL`,
      [businessId, startDate, endDate],
    ),
    // Phase 2: capital assets for the tax year derived from endDate
    capitalAssets: client.query(
      `SELECT * FROM capital_assets
         WHERE business_id = $1 AND tax_year = $2 AND is_disposed = FALSE
         ORDER BY purchase_date ASC, name ASC`,
      [businessId, taxYear],
    ),
    supportArtifacts: client.query(
      `SELECT id, transaction_id, artifact_type, filename, mime_type, storage_path, review_status, notes, uploaded_at
           FROM support_artifacts
          WHERE business_id = $1
            AND transaction_id IS NOT NULL`,
      [businessId],
    ),
    reviewStates: client.query(reviewStateQuery, [businessId]),
  };

  if (!tolerateMissingVehicleCosts) {
    queries.vehicleCosts = client.query(vehicleCostsQuery, [
      businessId,
      startDate,
      endDate,
    ]);
  }

  const resolvedEntries = await Promise.all(
    Object.entries(queries).map(async ([key, queryPromise]) => [
      key,
      await queryPromise,
    ]),
  );
  const resolved = Object.fromEntries(resolvedEntries);

  const txResult = resolved.tx;
  const accountResult = resolved.accounts;
  const categoryResult = resolved.categories;
  const receiptResult = resolved.receipts;
  const mileageResult = resolved.mileage;
  const bizResult = resolved.business;
  const vehicleClaimResult = resolved.vehicleClaims;
  const capitalAssetResult = resolved.capitalAssets;
  const supportArtifactResult = resolved.supportArtifacts;
  const reviewStateResult = resolved.reviewStates;

  let vehicleCostResult = resolved.vehicleCosts;
  if (tolerateMissingVehicleCosts) {
    try {
      vehicleCostResult = await client.query(vehicleCostsQuery, [
        businessId,
        startDate,
        endDate,
      ]);
    } catch (vcErr) {
      logError("vehicle_costs query failed (migration pending?)", {
        err: vcErr.message,
      });
      vehicleCostResult = { rows: [] };
    }
  }

  const transactions = txResult.rows.map((row) => {
    let resolvedDescription = row.description;
    if (row.description_encrypted) {
      try {
        resolvedDescription = decryptField(row.description_encrypted);
      } catch (decryptErr) {
        logError(
          "Export: failed to decrypt description_encrypted for transaction",
          {
            transactionId: row.id,
            err: decryptErr.message,
          },
        );
        resolvedDescription = row.description;
      }
    }
    const { description_encrypted, ...rest } = row;
    return {
      ...rest,
      source_amount: row.source_amount ?? (Number(row.converted_amount) ? row.amount : null),
      amount: Number(row.converted_amount) || row.amount,
      description: resolvedDescription
    };
  });

  // Build compliance maps keyed by transaction_id for O(1) lookup in the PDF engine
  const vehicleClaimMap = new Map(
    vehicleClaimResult.rows.map((row) => [row.transaction_id, row]),
  );
  const capitalAssetTxMap = new Map(
    capitalAssetResult.rows
      .filter((row) => row.transaction_id)
      .map((row) => [row.transaction_id, row]),
  );
  const supportArtifactMap = new Map();
  for (const row of supportArtifactResult.rows) {
    if (!row.transaction_id) continue;
    const current = supportArtifactMap.get(row.transaction_id) || [];
    current.push(row);
    supportArtifactMap.set(row.transaction_id, current);
  }

  return {
    transactions,
    accounts: accountResult.rows,
    categories: categoryResult.rows,
    receipts: receiptResult.rows,
    mileage: mileageResult.rows,
    vehicleCosts: vehicleCostResult.rows,
    business: bizResult.rows[0] || {},
    vehicleClaimMap,
    supportArtifactMap,
    reviewStateRows: reviewStateResult.rows,
    capitalAssets: capitalAssetResult.rows,
    capitalAssetTxMap,
    taxYear,
  };
}

// Shared by /generate and /secure-export: Quick Method remittance schedule,
// Regular Method GST/HST reconciliation, and the Home Office worksheet.
// `logLabelPrefix` preserves each route's existing (distinct) log message
// text on failure -- these computations are best-effort/non-fatal in both
// callers, so a failure here must never throw.
async function computeComplianceSchedules({
  businessId,
  business,
  region,
  categories,
  transactions,
  taxYear,
  logLabelPrefix = "",
}) {
  // Phase 2: compute Quick Method remittance schedule if applicable
  let quickMethodSchedule = null;
  if (
    region === "ca" &&
    business.gst_hst_registered === true &&
    business.gst_hst_method === "quick"
  ) {
    try {
      const quickMethodSupply = inferQuickMethodSupplyType(
        transactions,
        categories,
        business.business_activity_code || "",
      );
      const grossSalesInclTax = transactions
        .filter((t) => String(t.type || "").toLowerCase() === "income")
        .reduce((sum, t) => sum + Math.abs(Number(t.amount || 0)), 0);
      quickMethodSchedule = await buildQuickMethodSchedule({
        businessId,
        province: business.province || "ON",
        supplyType: quickMethodSupply.supplyType,
        supplyTypeSource: quickMethodSupply.source,
        taxYear,
        grossSalesInclTax,
        businessActivityCode: business.business_activity_code || "",
      });
      if (
        quickMethodSchedule &&
        quickMethodSupply.warning &&
        !quickMethodSchedule.warning
      ) {
        quickMethodSchedule.warning = quickMethodSupply.warning;
      }
    } catch (qmErr) {
      logError(
        `${logLabelPrefix}Quick Method schedule computation failed (non-fatal)`,
        { err: qmErr.message },
      );
    }
  }

  // Phase 6: compute Regular Method GST/HST reconciliation if applicable
  let regularMethodSchedule = null;
  if (
    region === "ca" &&
    business.gst_hst_registered === true &&
    business.gst_hst_method === "regular"
  ) {
    try {
      regularMethodSchedule = buildRegularMethodSchedule({
        transactions,
        taxYear,
        province: business.province || "",
      });
    } catch (rmErr) {
      logError(
        `${logLabelPrefix}Regular Method schedule computation failed (non-fatal)`,
        { err: rmErr.message },
      );
    }
  }

  // Phase 6: compute the Home Office worksheet when structured inputs exist.
  let homeOfficeWorksheet = null;
  try {
    const homeOfficeRow = await getHomeOfficeWorksheet(businessId, taxYear);
    if (homeOfficeRow) {
      homeOfficeWorksheet = buildHomeOfficeWorksheet({
        worksheet: homeOfficeRow,
        transactions,
        categories,
        region,
        taxYear,
      });
    }
  } catch (hoErr) {
    logError(
      `${logLabelPrefix}Home Office worksheet computation failed (non-fatal)`,
      { err: hoErr.message },
    );
  }

  return { quickMethodSchedule, regularMethodSchedule, homeOfficeWorksheet };
}

async function storeCompletedExport({
  snapshot,
  businessId,
  userId,
  exportType = "pdf",
  startDate,
  endDate,
  includeTaxId,
  grantJti,
  contentHash,
  filePath,
  language,
  currency,
  pageCount,
  scope,
  filename,
  notes,
  fullVersionAvailable = false,
}) {
  const exportId = crypto.randomUUID();
  const metadataRows = buildExportMetadataRows(exportId, {
    startDate,
    endDate,
    includeTaxId,
    grantJti,
    contentHash,
    filePath,
    language,
    currency,
    pageCount,
    scope,
    filename,
    notes,
    fullVersionAvailable,
  });
  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO exports (id, business_id, user_id, export_type)
       VALUES ($1, $2, $3, $4)`,
      [exportId, businessId, userId, exportType],
    );

    if (metadataRows.length) {
      const values = [];
      const placeholders = metadataRows.map((row, index) => {
        const base = index * 4;
        values.push(...row);
        return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4})`;
      });
      await client.query(
        `INSERT INTO export_metadata (id, export_id, key, value)
         VALUES ${placeholders.join(", ")}`,
        values,
      );
    }

    if (snapshot) {
      await client.query("INSERT INTO ledger_revisions(business_id) VALUES($1) ON CONFLICT DO NOTHING", [businessId]);
      const locked = await client.query("SELECT revision FROM ledger_revisions WHERE business_id=$1 FOR UPDATE", [businessId]);
      if (String(locked.rows[0].revision) !== String(snapshot.revision)) {
        throw new ApiError(409, "The ledger changed during generation. Refresh and export again.");
      }
      await createExportSnapshot({ ...snapshot, exportId, executor: client });
    }
    await client.query("COMMIT");
    return exportId;
  } catch (error) {
    await client.query("ROLLBACK");
    if (filePath) await cleanupExportFile(filePath);
    throw error;
  } finally {
    client.release();
  }
}

router.post(
  "/history",
  exportGrantLimiter,
  asyncRoute(async (req, res) => {
    const user = req.user;
    user.business_id = await resolveBusinessIdForUser(user);
    const businessId = user.business_id;
    const subscription = await getSubscriptionSnapshotForBusiness(businessId);
    if (!hasFeatureAccess(subscription, FEATURE_KEYS.PDF_EXPORTS)) {
      return res
        .status(403)
        .json(
          buildFeatureRequiresPlanResponse(
            subscription,
            FEATURE_KEYS.PDF_EXPORTS,
          ),
        );
    }
    const format = String(req.body?.format || "").toLowerCase();
    const dateRange = validateDateRange(req.body);
    const language = String(req.body?.language || "en").toLowerCase();
    const scope = "active";
    const filename = String(req.body?.filename || "").trim();
    const batchMode = req.body?.batchMode === true;

    if (!dateRange) {
      throw new ApiError(400, "Valid startDate and endDate are required.");
    }
    if (!SUPPORTED_EXPORT_TYPES.has(format)) {
      throw new ApiError(400, "Unsupported export format.");
    }

    const exportId = await storeCompletedExport({
      businessId,
      userId: user.id,
      exportType: format,
      startDate: dateRange.startDate,
      endDate: dateRange.endDate,
      includeTaxId: false,
      grantJti: null,
      contentHash: null,
      filePath: null,
      language,
      currency: null,
      pageCount: 0,
      scope,
      filename,
      notes: batchMode
        ? "Client-generated batch export history entry"
        : "Client-generated export history entry",
      fullVersionAvailable: false,
    });
    logInfo("Export history recorded", {
      userId: user.id,
      businessId,
      exportId,
      format,
      scope,
      startDate: dateRange.startDate,
      endDate: dateRange.endDate,
    });

    return res.status(201).json({ id: exportId });
  }),
);

router.get("/tax-mapping-rules", exportGrantLimiter, async (_req, res) => {
  return res.json({
    source: "backend-authoritative",
    rules: pdfPrivate.getTaxMappingRules(),
  });
});

// Lightweight dataset endpoint for the Compliance Dashboard UI.
// Returns normalized transaction rows with status flags without requiring a grant token.
router.get(
  "/dataset",
  exportGrantLimiter,
  asyncRoute(async (req, res) => {
    const businessId = await resolveBusinessIdForUser(req.user);
    const dateRange = validateDateRange({
      startDate: req.query.startDate,
      endDate: req.query.endDate,
    });
    if (!dateRange) {
      throw new ApiError(
        400,
        "startDate and endDate query parameters are required (YYYY-MM-DD).",
      );
    }
    const sourceRows = await fetchExportSourceRows(
      businessId,
      dateRange.startDate,
      dateRange.endDate,
    );
    const business = sourceRows.business || {};
    const region = String(business.region || "us").toLowerCase();
    const jurisdiction = region === "ca" ? "CA" : "US";
    const categories = sourceRows.categories.map((c) => ({
      ...c,
      taxLabel: region === "ca" ? c.tax_map_ca || "" : c.tax_map_us || "",
    }));
    const dataset = buildNormalizedExportDataset({
      transactions: sourceRows.transactions,
      accounts: sourceRows.accounts,
      categories,
      receipts: sourceRows.receipts,
      supportArtifactMap: sourceRows.supportArtifactMap,
      reviewStateRows: sourceRows.reviewStateRows,
      mileage: sourceRows.mileage,
      vehicleCosts: sourceRows.vehicleCosts,
      vehicleClaimMap: sourceRows.vehicleClaimMap,
      capitalAssetTxMap: sourceRows.capitalAssetTxMap,
      business,
      region,
      province: business.province || "",
      startDate: dateRange.startDate,
      endDate: dateRange.endDate,
    });
    const finalization = deriveFinalizationDecision({
      dataset,
      business,
      requestedMode: "workpaper",
      exportFormat: "pdf",
      jurisdiction,
      certifiedByUser: false,
      includeTaxId: false,
    });
    res.json({
      rows: dataset.rows,
      totals: dataset.totals,
      metadata: dataset.metadata,
      finalization,
    });
  }),
);

router.post(
  "/request-grant",
  exportGrantLimiter,
  asyncRoute(async (req, res) => {
    const user = req.user;
    user.business_id = await resolveBusinessIdForUser(user);
    const businessId = user.business_id;
    const exportType = (req.body?.exportType || "pdf").toLowerCase();
    const includeTaxId = Boolean(req.body?.includeTaxId);
    const dateRange = validateDateRange(req.body?.dateRange);
    const subscription = await getSubscriptionSnapshotForBusiness(businessId);

    if (!dateRange) {
      throw new ApiError(400, "Valid startDate and endDate are required.");
    }

    if (!SUPPORTED_EXPORT_TYPES.has(exportType)) {
      throw new ApiError(400, "Unsupported export type.");
    }

    if (
      exportType !== "csv_basic" &&
      !hasFeatureAccess(subscription, FEATURE_KEYS.PDF_EXPORTS)
    ) {
      return res
        .status(403)
        .json(
          buildFeatureRequiresPlanResponse(
            subscription,
            FEATURE_KEYS.PDF_EXPORTS,
          ),
        );
    }

    if (includeTaxId && exportType !== "pdf") {
      throw new ApiError(400, "Tax ID may only be requested for PDF exports.");
    }

    const metadata = {
      language: req.body?.language || "en",
      currency: req.body?.currency || "USD",
      templateVersion: req.body?.templateVersion || "v1",
    };

    const grant = await issueExportGrant({
      businessId,
      userId: user.id,
      exportType,
      includeTaxId,
      dateRange,
      metadata,
    });

    return res.status(200).json({
      grantToken: grant.token,
      expiresAt: new Date(grant.expiresAt).toISOString(),
    });
  }),
);

router.post("/generate", exportGrantLimiter, asyncRoute(async (req, res) => {
  const token = req.body?.grantToken;
  if (!token) {
    throw new ApiError(400, "grantToken is required.");
  }

  let grantPayload;
  const sanitizedBody = sanitizePayload(req.body);
  try {
    grantPayload = await verifyExportGrant(token);
  } catch (err) {
    throw new ApiError(401, err.message || "Invalid grant token.");
  }

  if (
    !SUPPORTED_EXPORT_TYPES.has(
      String(grantPayload.exportType || "").toLowerCase(),
    )
  ) {
    throw new ApiError(400, "Unsupported export type.");
  }

  if (grantPayload.includeTaxId && !req.body?.taxId_jwe) {
    throw new ApiError(400, "taxId_jwe is required when includeTaxId is true.");
  }

  const user = req.user;
  user.business_id = await resolveBusinessIdForUser(user);
  const businessId = user.business_id;

  if (
    grantPayload.businessId !== businessId ||
    grantPayload.userId !== user.id
  ) {
    throw new ApiError(403, "Grant token does not match requester.");
  }

  try {
    const grantStartDate = grantPayload.dateRange?.startDate;
    const grantEndDate = grantPayload.dateRange?.endDate;
    if (
      !DATE_PATTERN.test(grantStartDate) ||
      !DATE_PATTERN.test(grantEndDate)
    ) {
      throw new ApiError(400, "Grant token contains invalid date range.");
    }

    const exportType = String(grantPayload.exportType || "pdf").toLowerCase();
    const exportLang = grantPayload.metadata?.language || "en";
    const currency = grantPayload.metadata?.currency || "USD";
    const includeTaxId = grantPayload.includeTaxId;
    const requestedMode = normalizeExportMode(
      req.body?.exportMode,
      exportType === "pdf" ? "workpaper" : "draft",
    );

    const sourceRows = await fetchExportSourceRows(
      businessId,
      grantStartDate,
      grantEndDate,
    );
    const business = sourceRows.business || {};
    const region = String(business.region || "us").toLowerCase();
    const jurisdiction = region === "ca" ? "CA" : "US";
    const categories = sourceRows.categories.map((c) => ({
      ...c,
      taxLabel: region === "ca" ? c.tax_map_ca || "" : c.tax_map_us || "",
    }));

    const certifiedByUser = Boolean(req.body?.certifiedByUser);
    if (includeTaxId && !certifiedByUser) {
      throw new ApiError(400, "certifiedByUser must be acknowledged to include Tax ID in the export.");
    }

    const dataset = buildNormalizedExportDataset({
      transactions: sourceRows.transactions,
      accounts: sourceRows.accounts,
      categories,
      receipts: sourceRows.receipts,
      supportArtifactMap: sourceRows.supportArtifactMap,
      reviewStateRows: sourceRows.reviewStateRows,
      mileage: sourceRows.mileage,
      vehicleCosts: sourceRows.vehicleCosts,
      vehicleClaimMap: sourceRows.vehicleClaimMap,
      capitalAssetTxMap: sourceRows.capitalAssetTxMap,
      business,
      region,
      province: business.province || "",
      startDate: grantStartDate,
      endDate: grantEndDate,
      currency,
    });
    const finalization = deriveFinalizationDecision({
      dataset,
      business,
      requestedMode,
      exportFormat: exportType === "pdf" ? "pdf" : "csv",
      jurisdiction,
      certifiedByUser,
      includeTaxId,
    });
    if (
      requestedMode === "finalized" &&
      !finalization.eligibleForFinalization
    ) {
      throw new ApiError(409, "This export is not eligible for finalized CPA package status yet.", {
        responseFields: { finalization }
      });
    }
    const datasetHash = hashValue({
      dataset,
      finalization,
      exportContext: {
        businessId,
        exportType,
        jurisdiction,
        startDate: grantStartDate,
        endDate: grantEndDate,
        language: exportLang,
        currency,
      },
    });

    const taxId = resolveSecureExportTaxId(req.body, includeTaxId);

    const generatedAt = new Date().toISOString();
    const reportId = createPdfReportId(generatedAt);
    const actorDisplayName = await fetchUserDisplayName(user.id);

    const { quickMethodSchedule, regularMethodSchedule, homeOfficeWorksheet } =
      await computeComplianceSchedules({
        businessId,
        business,
        region,
        categories,
        transactions: sourceRows.transactions,
        taxYear: sourceRows.taxYear,
      });

    const sharedOptions = {
      transactions: sourceRows.transactions,
      accounts: sourceRows.accounts,
      categories,
      receipts: sourceRows.receipts,
      supportArtifactMap: sourceRows.supportArtifactMap,
      mileage: sourceRows.mileage,
      vehicleCosts: sourceRows.vehicleCosts,
      startDate: grantStartDate,
      endDate: grantEndDate,
      exportLang,
      currency,
      businessName: business.name || "",
      legalName: business.name || "",
      operatingName: business.operating_name || "",
      entityType: business.business_type || "",
      naics: business.business_activity_code || "",
      fiscalYearStart: business.fiscal_year_start || "",
      address: business.address || "",
      storedTaxId: decryptTaxId(business.tax_id) || "",
      accountingMethod: business.accounting_method || "",
      materialParticipation: business.material_participation,
      gstHstRegistered: business.gst_hst_registered === true,
      gstHstNumber: decryptGstHstNumber(business.gst_hst_number) || "",
      gstHstMethod: business.gst_hst_method || "",
      generatedAt,
      reportId,
      region,
      province: business.province || "",
      // Phase 2 compliance data
      vehicleClaimMap: sourceRows.vehicleClaimMap,
      supportArtifactMap: sourceRows.supportArtifactMap,
      reviewStateRows: sourceRows.reviewStateRows,
      capitalAssets: sourceRows.capitalAssets,
      capitalAssetTxMap: sourceRows.capitalAssetTxMap,
      quickMethodSchedule,
      regularMethodSchedule,
      homeOfficeWorksheet,
      packageAttribution: {
        generatedByName: actorDisplayName,
        generatedAt,
        certifiedByName: certifiedByUser ? actorDisplayName : "",
        certifiedAt: certifiedByUser ? generatedAt : "",
      },
    };

    if (exportType !== "pdf") {
      if (includeTaxId) {
        throw new ApiError(400, "Tax ID may not be requested for CSV exports.");
      }

      const csvBuffer = buildCsvBundle(dataset, {
        exportType,
        includeBusiness: exportType !== "csv_basic",
      });
      const contentHash = crypto
        .createHash("sha256")
        .update(csvBuffer)
        .digest("hex");
      const filename = buildCsvFilename(
        exportType,
        grantStartDate,
        grantEndDate,
      );
      const exportId = await storeCompletedExport({
        businessId,
        userId: user.id,
        exportType,
        startDate: grantStartDate,
        endDate: grantEndDate,
        includeTaxId: false,
        grantJti: grantPayload.jti,
        contentHash,
        filePath: null,
        language: exportLang,
        currency,
        pageCount: 0,
        scope: "active",
        filename,
        notes: "CSV generated via grant",
        fullVersionAvailable: false,
        snapshot: {
          revision: sourceRows.revision,
          businessId,
          userId: user.id,
          exportMode: finalization.resolvedMode,
          exportFormat: "csv",
          jurisdiction,
          startDate: grantStartDate,
          endDate: grantEndDate,
          datasetHash,
          certifiedByUser,
          includedTransactionIds: dataset.rows.map((row) => row.id),
          includedArtifactIds: collectExportArtifactIds(sourceRows),
        },
      });
      logInfo("CSV export generated via grant", {
        userId: user.id,
        businessId,
        startDate: grantStartDate,
        endDate: grantEndDate,
        exportType,
      });
      runBestEffortExportSideEffect("Export audit event failed", () => recordAuditEventForRequest(pool, req, {
        action: AUDIT_ACTIONS.EXPORT_GENERATED,
        businessId,
        metadata: {
          exportType,
          exportMode: finalization.resolvedMode,
          startDate: grantStartDate,
          endDate: grantEndDate,
          language: exportLang,
          currency,
          includeTaxId: false,
          route: "grant_generate",
        },
      }), { userId: user.id, businessId, exportType, route: "grant_generate" });
      runBestEffortExportSideEffect("Export generated email failed", () => sendExportGeneratedEmail({
        businessId,
        userId: user.id,
        exportType,
        startDate: grantStartDate,
        endDate: grantEndDate,
        exportId,
      }), { userId: user.id, businessId, exportType, route: "grant_generate" });
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${filename}"`,
      );
      res.setHeader("Cache-Control", "private, no-store, max-age=0");
      return res.send(csvBuffer);
    }

    const {
      fullBuffer: fullPdfBuffer,
      redactedBuffer,
      pageCount: pdfPageCount,
    } = generatePdfExportPair({ sharedOptions, taxId });

    const jobId = crypto.randomUUID();
    const filename = `inex-ledger-export-${grantStartDate}_to_${grantEndDate}.pdf`;
    const { filePath, hash } = await saveRedactedPdf(jobId, redactedBuffer);
    const exportId = await storeCompletedExport({
      businessId,
      userId: user.id,
      exportType: "pdf",
      startDate: grantStartDate,
      endDate: grantEndDate,
      includeTaxId,
      grantJti: grantPayload.jti,
      contentHash: hash,
      filePath,
      language: exportLang,
      currency,
      pageCount: pdfPageCount,
      notes: "Generated via grant",
      fullVersionAvailable: false,
      snapshot: {
        revision: sourceRows.revision,
        businessId,
        userId: user.id,
        exportMode: finalization.resolvedMode,
        exportFormat: "pdf",
        jurisdiction,
        startDate: grantStartDate,
        endDate: grantEndDate,
        datasetHash,
        certifiedByUser,
        includedTransactionIds: dataset.rows.map((row) => row.id),
        includedArtifactIds: collectExportArtifactIds(sourceRows),
      },
    });
    logInfo("Secure export PDF generated via grant", {
      userId: user.id,
      businessId,
      startDate: grantStartDate,
      endDate: grantEndDate,
      includeTaxId,
      exportLang,
    });
    runBestEffortExportSideEffect("Export audit event failed", () => recordAuditEventForRequest(pool, req, {
      action: AUDIT_ACTIONS.EXPORT_GENERATED,
      businessId,
      metadata: {
        exportType: "pdf",
        exportMode: finalization.resolvedMode,
        startDate: grantStartDate,
        endDate: grantEndDate,
        language: exportLang,
        currency,
        includeTaxId,
        route: "grant_generate",
      },
    }), { userId: user.id, businessId, exportType: "pdf", route: "grant_generate" });
    runBestEffortExportSideEffect("Export generated email failed", () => sendExportGeneratedEmail({
      businessId,
      userId: user.id,
      exportType: "pdf",
      startDate: grantStartDate,
      endDate: grantEndDate,
      exportId,
    }), { userId: user.id, businessId, exportType: "pdf", route: "grant_generate" });

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    return res.send(fullPdfBuffer);
  } catch (err) {
    if (err?.status) {
      throw new ApiError(err.status, err.message, {
        responseFields: {
          ...(err.responseFields || {}),
          ...(Array.isArray(err.missingFields) ? { missingFields: err.missingFields } : {}),
          ...(Array.isArray(err.missingFieldKeys) ? { missingFieldKeys: err.missingFieldKeys } : {})
        }
      });
    }
    runBestEffortExportSideEffect("Export failed email failed", () => sendExportFailedEmail({
      businessId,
      userId: user?.id,
      exportType: grantPayload?.exportType || "pdf",
      startDate: grantPayload?.dateRange?.startDate || null,
      endDate: grantPayload?.dateRange?.endDate || null,
      reason: err.message,
      // The grant token is single-use and minted once per user-initiated
      // export attempt, so its jti is a real per-attempt identity here --
      // the same failed attempt (e.g. a duplicate side-effect invocation)
      // reuses it, while a later distinct attempt gets a new grant/jti.
      exportAttemptId: grantPayload?.jti || null,
    }), { userId: user?.id, businessId, exportType: grantPayload?.exportType || "pdf", route: "grant_generate" });
    logError("Export generation error", {
      body: sanitizedBody,
      err: err.message,
    });
    throw new ApiError(500, "Failed to generate export.");
  }
}));

router.get(
  "/history",
  exportGrantLimiter,
  asyncRoute(async (req, res) => {
    const user = req.user;
    user.business_id = await resolveBusinessIdForUser(user);
    const businessId = user.business_id;
    const subscription = await getSubscriptionSnapshotForBusiness(businessId);
    if (!hasFeatureAccess(subscription, FEATURE_KEYS.PDF_EXPORTS)) {
      return res
        .status(403)
        .json(
          buildFeatureRequiresPlanResponse(
            subscription,
            FEATURE_KEYS.PDF_EXPORTS,
          ),
        );
    }
    const result = await pool.query(
      `SELECT e.id,
              e.created_at,
              e.export_type,
              m.start_date,
              m.end_date,
              m.include_tax_id,
              m.content_hash,
              m.language,
              COALESCE(m.currency, CASE WHEN b.region = 'CA' THEN 'CAD' ELSE 'USD' END) AS currency,
              m.page_count,
              m.scope,
              m.filename,
              m.full_version_available,
              s.export_mode,
              s.status AS snapshot_status,
              s.invalidated_at,
              s.invalidation_reason
         FROM exports e
         JOIN businesses b ON b.id = e.business_id
         LEFT JOIN LATERAL (
           SELECT MAX(CASE WHEN key = 'start_date' THEN value END) AS start_date,
                  MAX(CASE WHEN key = 'end_date' THEN value END) AS end_date,
                  MAX(CASE WHEN key = 'include_tax_id' THEN value END) AS include_tax_id,
                  MAX(CASE WHEN key = 'content_hash' THEN value END) AS content_hash,
                  MAX(CASE WHEN key = 'language' THEN value END) AS language,
                  MAX(CASE WHEN key = 'currency' THEN value END) AS currency,
                  MAX(CASE WHEN key = 'page_count' THEN value END) AS page_count,
                  MAX(CASE WHEN key = 'scope' THEN value END) AS scope,
                  MAX(CASE WHEN key = 'filename' THEN value END) AS filename,
                  MAX(CASE WHEN key = 'full_version_available' THEN value END) AS full_version_available
             FROM export_metadata
            WHERE export_id = e.id
         ) m ON TRUE
         LEFT JOIN LATERAL (
           SELECT export_mode, status, invalidated_at, invalidation_reason
             FROM export_snapshots
            WHERE export_id = e.id
            ORDER BY created_at DESC
            LIMIT 1
         ) s ON TRUE
        WHERE e.business_id = $1
        ORDER BY e.created_at DESC
        LIMIT 50`,
      [businessId],
    );
    const history = result.rows.map(normalizeExportHistoryEntry);
    return res.json(history);
  }),
);

router.get(
  "/history/:id/diagnostics",
  exportGrantLimiter,
  asyncRoute(async (req, res) => {
    const user = req.user;
    user.business_id = await resolveBusinessIdForUser(user);
    const businessId = user.business_id;
    const subscription = await getSubscriptionSnapshotForBusiness(businessId);
    if (!hasFeatureAccess(subscription, FEATURE_KEYS.PDF_EXPORTS)) {
      return res
        .status(403)
        .json(
          buildFeatureRequiresPlanResponse(
            subscription,
            FEATURE_KEYS.PDF_EXPORTS,
          ),
        );
    }

    const { id } = req.params;
    const { rows } = await pool.query(
      `SELECT e.id,
              e.created_at,
              e.export_type,
              m.start_date,
              m.end_date,
              m.filename,
              m.language,
              COALESCE(m.currency, CASE WHEN b.region = 'CA' THEN 'CAD' ELSE 'USD' END) AS currency,
              m.page_count,
              s.id AS snapshot_id,
              s.export_mode,
              s.export_format,
              s.jurisdiction,
              s.start_date AS snapshot_start_date,
              s.end_date AS snapshot_end_date,
              s.status AS snapshot_status,
              s.invalidated_at,
              s.invalidation_reason,
              s.created_at AS snapshot_created_at,
              s.certified_at,
              s.dataset_schema_version,
              s.rule_version,
              COALESCE(generator.display_name, generator.full_name, generator.email) AS generated_by_name,
              COALESCE(certifier.display_name, certifier.full_name, certifier.email) AS certified_by_name,
              COALESCE(si.transaction_count, 0) AS transaction_count,
              COALESCE(si.artifact_count, 0) AS artifact_count
         FROM exports e
         JOIN businesses b ON b.id = e.business_id
         LEFT JOIN LATERAL (
           SELECT MAX(CASE WHEN key = 'start_date' THEN value END) AS start_date,
                  MAX(CASE WHEN key = 'end_date' THEN value END) AS end_date,
                  MAX(CASE WHEN key = 'filename' THEN value END) AS filename,
                  MAX(CASE WHEN key = 'language' THEN value END) AS language,
                  MAX(CASE WHEN key = 'currency' THEN value END) AS currency,
                  MAX(CASE WHEN key = 'page_count' THEN value END) AS page_count
             FROM export_metadata
            WHERE export_id = e.id
         ) m ON TRUE
         LEFT JOIN LATERAL (
           SELECT id, export_mode, export_format, jurisdiction, start_date, end_date, status,
                  invalidated_at, invalidation_reason, created_at, dataset_schema_version, rule_version,
                  generated_by_user_id, certified_at, certified_by_user_id
             FROM export_snapshots
            WHERE export_id = e.id
            ORDER BY created_at DESC
            LIMIT 1
         ) s ON TRUE
         LEFT JOIN users generator ON generator.id = s.generated_by_user_id
         LEFT JOIN users certifier ON certifier.id = s.certified_by_user_id
         LEFT JOIN LATERAL (
           SELECT COUNT(*) FILTER (WHERE item_type = 'transaction') AS transaction_count,
                  COUNT(*) FILTER (WHERE item_type = 'artifact') AS artifact_count
             FROM export_snapshot_items
            WHERE snapshot_id = s.id
         ) si ON TRUE
        WHERE e.id = $1
          AND e.business_id = $2
        LIMIT 1`,
      [id, businessId],
    );

    if (!rows.length) {
      throw new ApiError(404, "Export not found.");
    }

    const row = rows[0];
    const invalidation = summarizeInvalidationReason(
      row.invalidation_reason || "",
    );
    return res.json({
      exportId: row.id,
      filename: row.filename || null,
      exportType: row.export_type || "pdf",
      exportMode: row.export_mode || "workpaper",
      status: row.snapshot_status || "unknown",
      generatedAt: row.created_at || row.snapshot_created_at || null,
      invalidatedAt: row.invalidated_at || null,
      dateRange: {
        startDate: row.start_date || row.snapshot_start_date || null,
        endDate: row.end_date || row.snapshot_end_date || null,
      },
      jurisdiction: row.jurisdiction || null,
      language: row.language || "en",
      currency: row.currency || "USD",
      pageCount: Number(row.page_count) || 0,
      snapshot: {
        id: row.snapshot_id || null,
        datasetSchemaVersion: row.dataset_schema_version || null,
        ruleVersion: row.rule_version || null,
        generatedBy: row.generated_by_name || null,
        certifiedBy: row.certified_by_name || null,
        certifiedAt: row.certified_at || null,
        itemCounts: {
          transactions: Number(row.transaction_count) || 0,
          artifacts: Number(row.artifact_count) || 0,
        },
      },
      invalidation: {
        code: invalidation.code,
        label: invalidation.label,
        reason: invalidation.reason,
        nextStep: invalidation.nextStep,
      },
    });
  }),
);

router.get("/history/:id/redacted", exportGrantLimiter, async (req, res) => {
  try {
    const user = req.user;
    user.business_id = await resolveBusinessIdForUser(user);
    const businessId = user.business_id;
    const subscription = await getSubscriptionSnapshotForBusiness(businessId);
    if (!hasFeatureAccess(subscription, FEATURE_KEYS.PDF_EXPORTS)) {
      return res
        .status(403)
        .json(
          buildFeatureRequiresPlanResponse(
            subscription,
            FEATURE_KEYS.PDF_EXPORTS,
          ),
        );
    }
    const { id } = req.params;
    const { rows } = await pool.query(
      `SELECT m.file_path
         FROM exports e
         LEFT JOIN LATERAL (
           SELECT MAX(CASE WHEN key = 'file_path' THEN value END) AS file_path
             FROM export_metadata
            WHERE export_id = e.id
         ) m ON TRUE
        WHERE e.id = $1
          AND e.business_id = $2
        LIMIT 1`,
      [id, businessId],
    );

    if (!rows.length || !rows[0].file_path) {
      return res.status(404).json({ error: "Export not found." });
    }

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Cache-Control", "private, max-age=0, no-store");
    logInfo("Redacted export downloaded", {
      userId: user.id,
      businessId,
      exportId: id,
    });
    buildRedactedStream(res, rows[0].file_path);
  } catch (err) {
    if (
      err.message === "Redacted export not found." ||
      err.message === "Invalid export path"
    ) {
      return res
        .status(404)
        .json({
          error:
            "Export file is no longer available. Please regenerate the export.",
        });
    }
    logError("Redacted download error", { err: err.message });
    return res.status(500).json({ error: "Cannot download redacted export." });
  }
});

// GET /exports/history/:id/csv — Re-download a past CSV export.
// CSV files aren't persisted to disk (unlike the redacted PDF snapshot), so
// this rebuilds the CSV on demand from the export's original date range and
// type using current data, rather than a stored file.
router.get("/history/:id/csv", exportGrantLimiter, async (req, res) => {
  try {
    const user = req.user;
    user.business_id = await resolveBusinessIdForUser(user);
    const businessId = user.business_id;
    const { id } = req.params;

    const { rows } = await pool.query(
      `SELECT e.export_type,
              MAX(CASE WHEN m.key = 'start_date' THEN m.value END) AS start_date,
              MAX(CASE WHEN m.key = 'end_date' THEN m.value END) AS end_date,
              MAX(CASE WHEN m.key = 'language' THEN m.value END) AS language,
              MAX(CASE WHEN m.key = 'currency' THEN m.value END) AS currency,
              MAX(CASE WHEN m.key = 'filename' THEN m.value END) AS filename
         FROM exports e
         LEFT JOIN export_metadata m ON m.export_id = e.id
        WHERE e.id = $1
          AND e.business_id = $2
        GROUP BY e.export_type`,
      [id, businessId],
    );

    if (!rows.length) {
      return res.status(404).json({ error: "Export not found." });
    }

    const row = rows[0];
    const exportType = String(row.export_type || "").toLowerCase();
    if (!SUPPORTED_EXPORT_TYPES.has(exportType) || exportType === "pdf") {
      return res
        .status(400)
        .json({ error: "This export is not a CSV export." });
    }
    if (
      !DATE_PATTERN.test(row.start_date) ||
      !DATE_PATTERN.test(row.end_date)
    ) {
      return res
        .status(404)
        .json({ error: "Export date range is no longer available." });
    }

    const sourceRows = await fetchExportSourceRows(
      businessId,
      row.start_date,
      row.end_date,
    );
    const business = sourceRows.business || {};
    const region = String(business.region || "us").toLowerCase();
    const categories = sourceRows.categories.map((c) => ({
      ...c,
      taxLabel: region === "ca" ? c.tax_map_ca || "" : c.tax_map_us || "",
    }));

    const dataset = buildNormalizedExportDataset({
      transactions: sourceRows.transactions,
      accounts: sourceRows.accounts,
      categories,
      receipts: sourceRows.receipts,
      supportArtifactMap: sourceRows.supportArtifactMap,
      reviewStateRows: sourceRows.reviewStateRows,
      mileage: sourceRows.mileage,
      vehicleCosts: sourceRows.vehicleCosts,
      vehicleClaimMap: sourceRows.vehicleClaimMap,
      capitalAssetTxMap: sourceRows.capitalAssetTxMap,
      business,
      region,
      province: business.province || "",
      startDate: row.start_date,
      endDate: row.end_date,
      currency: row.currency || "USD",
    });

    const csvBuffer = buildCsvBundle(dataset, {
      exportType,
      includeBusiness: exportType !== "csv_basic",
    });
    const filename =
      row.filename ||
      buildCsvFilename(exportType, row.start_date, row.end_date);

    logInfo("CSV export re-downloaded", {
      userId: user.id,
      businessId,
      exportId: id,
    });

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    return res.send(csvBuffer);
  } catch (err) {
    logError("CSV re-download error", { err: err.message });
    return res.status(500).json({ error: "Cannot download CSV export." });
  }
});

// POST /exports/secure-export — single-step secure PDF export for the Secure Export Modal.
// Accepts an encrypted tax ID (JWE) and date range, generates a PDF, and returns it directly.
// Sensitive fields (ssn, sin, taxId_jwe) are redacted from all log output.
router.post("/secure-export", secureExportLimiter, asyncRoute(async (req, res) => {
  const sanitizedBody = sanitizePayload(req.body);
  // Minted once per request so it identifies this one generation attempt --
  // used as the export-email dedupe identity on the failure path below,
  // where nothing gets persisted (so there's no exportId to key on instead).
  const exportAttemptId = crypto.randomUUID();
  // Declared here (not inside the try below) so the catch block's own
  // failure-reporting can actually read them -- they used to be declared
  // with `const` inside the try, which made `user`/`businessId` undefined
  // bindings in the catch block and threw a ReferenceError on every
  // unexpected failure, before the "export failed" email or even the 500
  // response could be sent.
  let user;
  let businessId;
  try {
    user = req.user;
    user.business_id = await resolveBusinessIdForUser(user);
    businessId = user.business_id;

    const dateRange = validateDateRange(req.body?.dateRange);
    if (!dateRange) {
      throw new ApiError(400, "Valid startDate and endDate are required.");
    }

    const subscription = await getSubscriptionSnapshotForBusiness(businessId);
    if (!hasFeatureAccess(subscription, FEATURE_KEYS.PDF_EXPORTS)) {
      throw new ApiError(403, "This feature requires a plan upgrade.", {
        responseFields: buildFeatureRequiresPlanResponse(
          subscription,
          FEATURE_KEYS.PDF_EXPORTS,
        )
      });
    }

    const includeTaxId = Boolean(req.body?.includeTaxId);
    if (includeTaxId && !req.body?.taxId_jwe) {
      throw new ApiError(400, "taxId_jwe is required when includeTaxId is true.");
    }

    const exportLang = req.body?.language || "en";
    const currency = req.body?.currency || "USD";
    const requestedMode = normalizeExportMode(
      req.body?.exportMode,
      "workpaper",
    );
    const certifiedByUser = Boolean(req.body?.certifiedByUser);
    if (includeTaxId && !certifiedByUser) {
      throw new ApiError(400, "certifiedByUser must be acknowledged to include Tax ID in the export.");
    }

    const sourceRows = await fetchExportSourceRows(businessId, dateRange.startDate, dateRange.endDate);
    const taxYear = sourceRows.taxYear;
    const business = sourceRows.business || {};
    const region = String(business.region || "us").toLowerCase();
    const jurisdiction = region === "ca" ? "CA" : "US";
    const categories = sourceRows.categories.map((c) => ({
      ...c,
      taxLabel: region === "ca" ? c.tax_map_ca || "" : c.tax_map_us || "",
    }));
    const dataset = buildNormalizedExportDataset({
      transactions: sourceRows.transactions,
      accounts: sourceRows.accounts,
      categories,
      receipts: sourceRows.receipts,
      supportArtifactMap: sourceRows.supportArtifactMap,
      reviewStateRows: sourceRows.reviewStateRows,
      mileage: sourceRows.mileage,
      vehicleCosts: sourceRows.vehicleCosts,
      vehicleClaimMap: sourceRows.vehicleClaimMap,
      capitalAssetTxMap: sourceRows.capitalAssetTxMap,
      business,
      region,
      province: business.province || "",
      startDate: dateRange.startDate,
      endDate: dateRange.endDate,
      currency,
    });
    const finalization = deriveFinalizationDecision({
      dataset,
      business,
      requestedMode,
      exportFormat: "pdf",
      jurisdiction,
      certifiedByUser,
      includeTaxId,
    });
    if (
      requestedMode === "finalized" &&
      !finalization.eligibleForFinalization
    ) {
      throw new ApiError(409, "This export is not eligible for finalized CPA package status yet.", {
        responseFields: { finalization }
      });
    }
    const datasetHash = hashValue({
      dataset,
      finalization,
      exportContext: {
        businessId,
        exportType: "pdf",
        jurisdiction,
        startDate: dateRange.startDate,
        endDate: dateRange.endDate,
        language: exportLang,
        currency,
      },
    });

    const taxId = resolveSecureExportTaxId(req.body, includeTaxId);

    const generatedAt = new Date().toISOString();
    const reportId = createPdfReportId(generatedAt);

    const { quickMethodSchedule, regularMethodSchedule, homeOfficeWorksheet } =
      await computeComplianceSchedules({
        businessId,
        business,
        region,
        categories,
        transactions: sourceRows.transactions,
        taxYear,
        logLabelPrefix: "Secure export ",
      });

    const sharedOptions = {
      transactions: sourceRows.transactions,
      accounts: sourceRows.accounts,
      categories,
      receipts: sourceRows.receipts,
      supportArtifactMap: sourceRows.supportArtifactMap,
      mileage: sourceRows.mileage,
      vehicleCosts: sourceRows.vehicleCosts,
      startDate: dateRange.startDate,
      endDate: dateRange.endDate,
      exportLang,
      currency,
      businessName: business.name || "",
      legalName: business.name || "",
      operatingName: business.operating_name || "",
      entityType: business.business_type || "",
      naics: business.business_activity_code || "",
      fiscalYearStart: business.fiscal_year_start || "",
      address: business.address || "",
      storedTaxId: decryptTaxId(business.tax_id) || "",
      accountingMethod: business.accounting_method || "",
      materialParticipation: business.material_participation,
      gstHstRegistered: business.gst_hst_registered === true,
      gstHstNumber: decryptGstHstNumber(business.gst_hst_number) || "",
      gstHstMethod: business.gst_hst_method || "",
      generatedAt,
      reportId,
      region,
      province: business.province || "",
      reviewStateRows: sourceRows.reviewStateRows,
      vehicleClaimMap: sourceRows.vehicleClaimMap,
      capitalAssets: sourceRows.capitalAssets,
      capitalAssetTxMap: sourceRows.capitalAssetTxMap,
      quickMethodSchedule,
      regularMethodSchedule,
      homeOfficeWorksheet,
    };

    const {
      fullBuffer: fullPdfBuffer,
      redactedBuffer,
      pageCount: pdfPageCount,
    } = generatePdfExportPair({ sharedOptions, taxId });

    const jobId = crypto.randomUUID();
    const filename = `inex-ledger-export-${dateRange.startDate}_to_${dateRange.endDate}.pdf`;
    const { filePath, hash } = await saveRedactedPdf(jobId, redactedBuffer);
    const exportId = await storeCompletedExport({
      businessId,
      userId: user.id,
      exportType: "pdf",
      startDate: dateRange.startDate,
      endDate: dateRange.endDate,
      includeTaxId,
      grantJti: null,
      contentHash: hash,
      filePath,
      language: exportLang,
      currency,
      pageCount: pdfPageCount,
      notes: "Generated via secure export",
      fullVersionAvailable: false,
      snapshot: {
        revision: sourceRows.revision,
        businessId,
        userId: user.id,
        exportMode: finalization.resolvedMode,
        exportFormat: "pdf",
        jurisdiction,
        startDate: dateRange.startDate,
        endDate: dateRange.endDate,
        datasetHash,
        certifiedByUser,
        includedTransactionIds: dataset.rows.map((row) => row.id),
        includedArtifactIds: collectExportArtifactIds(sourceRows),
      },
    });
    logInfo("Secure export PDF generated", {
      userId: user.id,
      businessId,
      startDate: dateRange.startDate,
      endDate: dateRange.endDate,
      includeTaxId,
      exportLang,
    });
    runBestEffortExportSideEffect("Export audit event failed", () => recordAuditEventForRequest(pool, req, {
      action: AUDIT_ACTIONS.EXPORT_GENERATED,
      businessId,
      metadata: {
        exportType: "pdf",
        exportMode: finalization.resolvedMode,
        startDate: dateRange.startDate,
        endDate: dateRange.endDate,
        language: exportLang,
        currency,
        includeTaxId,
        route: "secure_export",
      },
    }), { userId: user.id, businessId, exportType: "pdf", route: "secure_export" });
    runBestEffortExportSideEffect("Export generated email failed", () => sendExportGeneratedEmail({
      businessId,
      userId: user.id,
      exportType: "pdf",
      startDate: dateRange.startDate,
      endDate: dateRange.endDate,
      exportId,
    }), { userId: user.id, businessId, exportType: "pdf", route: "secure_export" });

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    return res.send(fullPdfBuffer);
  } catch (err) {
    if (err?.status) {
      throw new ApiError(err.status, err.message, {
        responseFields: {
          ...(err.responseFields || {}),
          ...(Array.isArray(err.missingFields) ? { missingFields: err.missingFields } : {}),
          ...(Array.isArray(err.missingFieldKeys) ? { missingFieldKeys: err.missingFieldKeys } : {})
        }
      });
    }
    runBestEffortExportSideEffect("Export failed email failed", () => sendExportFailedEmail({
      businessId,
      userId: user?.id,
      exportType: "pdf",
      startDate: req.body?.dateRange?.startDate || null,
      endDate: req.body?.dateRange?.endDate || null,
      reason: err.message,
      exportAttemptId,
    }), { userId: user?.id, businessId, exportType: "pdf", route: "secure_export" });
    logError("Secure export error", { body: sanitizedBody, err: err.message });
    throw new ApiError(500, "Failed to generate secure export.");
  }
}));

router.delete("/history/:id", exportGrantLimiter, asyncRoute(async (req, res) => {
  try {
    const user = req.user;
    user.business_id = await resolveBusinessIdForUser(user);
    const businessId = user.business_id;

    const { rows } = await pool.query(
      `SELECT m.file_path
         FROM exports e
         LEFT JOIN LATERAL (
           SELECT MAX(CASE WHEN key = 'file_path' THEN value END) AS file_path
             FROM export_metadata
            WHERE export_id = e.id
         ) m ON TRUE
        WHERE e.id = $1
          AND e.business_id = $2
        LIMIT 1`,
      [req.params.id, businessId],
    );

    if (!rows.length) {
      throw new ApiError(404, "Export not found.");
    }

    const filePath = rows[0].file_path || null;

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM export_metadata WHERE export_id = $1", [
        req.params.id,
      ]);
      await client.query(
        "DELETE FROM exports WHERE id = $1 AND business_id = $2",
        [req.params.id, businessId],
      );
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }

    const fileCleanup = await cleanupExportFile(filePath);
    if (fileCleanup.status === "failed") {
      logWarn("Export file cleanup failed after history delete", {
        userId: user.id,
        businessId,
        exportId: req.params.id,
        reason: fileCleanup.reason || "unknown"
      });
    }

    logInfo("Export deleted", {
      userId: user.id,
      businessId,
      exportId: req.params.id,
      fileCleanupStatus: fileCleanup.status,
    });

    return res.json({
      message: "Export deleted.",
      file_cleanup: fileCleanup.status,
    });
  } catch (err) {
    if (err?.status && err.status < 500) {
      throw err;
    }
    logError("Export delete error", { err: err.message });
    throw new ApiError(500, "Failed to delete export.");
  }
}));

module.exports = router;
