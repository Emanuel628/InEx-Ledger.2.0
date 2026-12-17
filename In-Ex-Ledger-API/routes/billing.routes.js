const crypto = require("crypto");
const express = require("express");
const rateLimit = require("express-rate-limit");
const { Resend } = require("resend");
const { requireAuth } = require("../middleware/auth.middleware.js");
const { requireCsrfProtection } = require("../middleware/csrf.middleware.js");
const {
  createBillingMutationLimiter,
} = require("../middleware/rateLimitTiers.js");
const {
  resolveBusinessIdForUser,
} = require("../api/utils/resolveBusinessIdForUser.js");
const {
  PLAN_FREE,
  findBillingAnchorBusinessIdForUser,
  getSubscriptionSnapshotForBusiness,
  syncStripeSubscriptionForBusiness,
  setTrialPlanSelectionForBusiness,
  setFreePlanForBusiness,
} = require("../services/subscriptionService.js");
const {
  buildStripePriceEnvMap,
  buildStripePriceLookup,
  parseStripeUnitAmount,
} = require("../services/stripePriceConfig.js");
const {
  getPreferredLanguageForUser,
  buildBillingLifecycleEmail,
} = require("../services/emailI18nService.js");
const {
  buildEmailDedupeKey,
  reserveEmailDelivery,
  markEmailDeliverySent,
  markEmailDeliveryFailed,
} = require("../services/emailDeliveryDedupeService.js");
const {
  normalizeIpAddress,
  fetchIpLocation,
} = require("../services/signInSecurityService.js");
const { pool } = require("../db.js");
const { logError, logWarn, logInfo } = require("../utils/logger.js");
const { ApiError, asyncRoute } = require("../utils/apiError.js");
const {
  getStripeSecretKey,
  stripeRequest,
  stripeGet,
  STRIPE_API_BASE,
  STRIPE_API_VERSION,
} = require("../services/stripeClient.js");
const {
  handleStripeWebhookEvent,
  verifyWebhookSignature,
} = require("../services/billingWebhookService.js");
const {
  AUDIT_ACTIONS,
  recordAuditEventForRequest,
} = require("../services/auditEventService.js");
const {
  BILLING_CURRENCIES,
  BillingValidationError,
  isEnvFlagEnabled,
  normalizeTrialEndForCheckout,
  normalizeBillingInterval,
  normalizeCurrency,
  normalizeOptionalBillingInterval,
  normalizeOptionalCurrency,
  normalizeAdditionalBusinesses,
  requireMutationAttemptId,
  normalizeInternalReturnPath,
  buildCheckoutReturnPath,
  isTrialReupgradeAttempt,
  normalizeCountryCode,
  resolveCurrencyForCountry,
} = require("../services/billingInputValidationService.js");

const router = express.Router();

const billingMutationLimiter = createBillingMutationLimiter();

const RESEND_FROM_EMAIL =
  process.env.RESEND_FROM_EMAIL ||
  process.env.EMAIL_FROM ||
  "InEx Ledger <noreply@inexledger.com>";

const { base: BASE_PRICE_ENV, addon: ADDON_PRICE_ENV } =
  buildStripePriceEnvMap();
const {
  basePriceIds: STRIPE_BASE_PRICE_IDS,
  addonPriceIds: STRIPE_ADDON_PRICE_IDS,
  metadataByPriceId: STRIPE_PRICE_METADATA_BY_ID,
} = buildStripePriceLookup();
let resendClient = null;
const portalConfigurationCache = new Map();

function buildStripeMutationIdempotencyKey(operation, scope, parts = []) {
  const digest = crypto
    .createHash("sha256")
    .update(
      [operation, scope, ...parts]
        .map((part) => String(part ?? ""))
        .join(":"),
    )
    .digest("hex")
    .slice(0, 32);
  return `billing:${operation}:${scope}:${digest}`;
}

function getResend() {
  if (!resendClient) {
    if (!process.env.RESEND_API_KEY) {
      throw new Error("RESEND_API_KEY is not configured");
    }
    resendClient = new Resend(process.env.RESEND_API_KEY);
  }
  return resendClient;
}

const billingReadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests, please try again later." },
});

const webhookLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 1000,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: () => "stripe-webhook",
});

// Stripe can retry failed deliveries for up to 72 h; keep IDs for 7 days so a
// late retry is never treated as a new event.
async function reserveWebhookEvent(eventId, leaseId) {
  const claim = await pool.query(
    `INSERT INTO stripe_webhook_events (event_id, processed_at, lease_id, lease_until)
     VALUES ($1, NOW(), $2, NOW() + INTERVAL '5 minutes')
     ON CONFLICT (event_id) DO UPDATE
       SET lease_id = EXCLUDED.lease_id, lease_until = EXCLUDED.lease_until
       WHERE stripe_webhook_events.lease_until <= NOW()`,
    [eventId, leaseId],
  );
  if (claim.rowCount) return "claimed";
  const existing = await pool.query(
    "SELECT lease_id FROM stripe_webhook_events WHERE event_id = $1", [eventId]
  );
  return existing.rows[0]?.lease_id === null ? "completed" : "busy";
}

async function finishWebhookEvent(eventId, leaseId, client) {
  const done = await client.query(
    `UPDATE stripe_webhook_events SET processed_at = NOW(), lease_id = NULL, lease_until = NULL
       WHERE event_id = $1 AND lease_id = $2`,
    [eventId, leaseId],
  );
  if (!done.rowCount) throw new Error("Webhook reservation expired");

}

async function releaseWebhookEvent(eventId, leaseId) {
  await pool.query(
    "DELETE FROM stripe_webhook_events WHERE event_id = $1 AND lease_id = $2",
    [eventId, leaseId],
  );
}

function requireEnvValue(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is not configured`);
  }
  return value;
}

function getConfiguredPriceId(envName, unavailableMessage) {
  if (!envName) {
    throw new BillingValidationError(unavailableMessage);
  }
  try {
    return requireEnvValue(envName);
  } catch (_) {
    throw new BillingValidationError(unavailableMessage);
  }
}

function getVerifiedClientIp(req) {
  return normalizeIpAddress(req?.ip || req?.socket?.remoteAddress || "");
}

// The business's own configured region (set once at onboarding and rarely
// changed) is a much stronger signal for what currency a customer expects to
// be billed in than the network they happen to be checking out from -- a
// Canadian business owner on a US VPN, or a US business owner traveling in
// Canada, should still see their business's own currency.
async function resolveBusinessRegionCountryCode(businessId) {
  if (!businessId) {
    return null;
  }
  const result = await pool.query(
    `SELECT region FROM businesses WHERE id = $1`,
    [businessId],
  );
  return normalizeCountryCode(result.rows[0]?.region);
}

async function resolveBillingContext(req, businessId = null) {
  const regionCountryCode = await resolveBusinessRegionCountryCode(businessId);
  if (regionCountryCode) {
    return {
      ipAddress: getVerifiedClientIp(req) || null,
      countryCode: regionCountryCode,
      currency: resolveCurrencyForCountry(regionCountryCode),
      source: "business_region",
    };
  }

  const ipAddress = getVerifiedClientIp(req);
  const location = await fetchIpLocation(ipAddress);
  const countryCode = normalizeCountryCode(location?.country);
  return {
    ipAddress: ipAddress || null,
    countryCode,
    currency: resolveCurrencyForCountry(countryCode),
    source: countryCode ? "ip_geolocation" : "default_usd",
  };
}

function resolveStripePriceSelection({
  billingInterval,
  currency,
  additionalBusinesses,
}) {
  const interval = normalizeBillingInterval(billingInterval);
  const normalizedCurrency = normalizeCurrency(currency);
  const baseEnv = BASE_PRICE_ENV[interval]?.[normalizedCurrency];
  const basePriceId = getConfiguredPriceId(
    baseEnv,
    "Pricing is not configured yet for the selected billing interval and currency.",
  );
  let addonPriceId = null;
  if (additionalBusinesses > 0) {
    const addonEnv = ADDON_PRICE_ENV[interval]?.[normalizedCurrency];
    addonPriceId = getConfiguredPriceId(
      addonEnv,
      "Additional business pricing is not configured yet for the selected billing interval and currency.",
    );
  }
  return {
    billingInterval: interval,
    currency: normalizedCurrency,
    basePriceId,
    addonPriceId,
  };
}

const FALLBACK_PRICING_TABLE = Object.freeze({
  usd: Object.freeze({
    monthly: Object.freeze({
      base: 12,
      addon: 5,
      labelKey: "subscription_billing_monthly",
    }),
    yearly: Object.freeze({
      base: 122.4,
      addon: 51,
      labelKey: "subscription_billing_yearly",
    }),
  }),
  cad: Object.freeze({
    monthly: Object.freeze({
      base: 17,
      addon: 7,
      labelKey: "subscription_billing_monthly",
    }),
    yearly: Object.freeze({
      base: 175,
      addon: 72,
      labelKey: "subscription_billing_yearly",
    }),
  }),
});

function buildFallbackPricingTable(currency) {
  const normalizedCurrency = normalizeCurrency(currency);
  const pricing = FALLBACK_PRICING_TABLE[normalizedCurrency];
  return {
    monthly: { ...pricing.monthly },
    yearly: { ...pricing.yearly },
  };
}

function expectedStripeRecurringInterval(billingInterval) {
  return normalizeBillingInterval(billingInterval) === "yearly"
    ? "year"
    : "month";
}

function assertStripePriceMatchesBillingInterval(
  price,
  billingInterval,
  label,
) {
  const expectedInterval = expectedStripeRecurringInterval(billingInterval);
  const actualInterval = String(price?.recurring?.interval || "").toLowerCase();
  if (actualInterval !== expectedInterval) {
    throw new BillingValidationError(
      `${label} Stripe Price is configured for ${actualInterval || "a non-recurring interval"}, not ${expectedInterval}.`,
    );
  }
}

async function fetchStripePrice(priceId) {
  return stripeGet(`/prices/${encodeURIComponent(priceId)}`);
}

async function buildVerifiedPricingTable(currency) {
  const normalizedCurrency = normalizeCurrency(currency);
  const monthlyBaseEnv = BASE_PRICE_ENV.monthly?.[normalizedCurrency];
  const yearlyBaseEnv = BASE_PRICE_ENV.yearly?.[normalizedCurrency];
  const monthlyAddonEnv = ADDON_PRICE_ENV.monthly?.[normalizedCurrency];
  const yearlyAddonEnv = ADDON_PRICE_ENV.yearly?.[normalizedCurrency];

  const [
    monthlyBasePrice,
    yearlyBasePrice,
    monthlyAddonPrice,
    yearlyAddonPrice,
  ] = await Promise.all([
    fetchStripePrice(requireEnvValue(monthlyBaseEnv)),
    fetchStripePrice(requireEnvValue(yearlyBaseEnv)),
    fetchStripePrice(requireEnvValue(monthlyAddonEnv)),
    fetchStripePrice(requireEnvValue(yearlyAddonEnv)),
  ]);

  assertStripePriceMatchesBillingInterval(
    monthlyBasePrice,
    "monthly",
    "Monthly base",
  );
  assertStripePriceMatchesBillingInterval(
    monthlyAddonPrice,
    "monthly",
    "Monthly additional business",
  );
  assertStripePriceMatchesBillingInterval(
    yearlyBasePrice,
    "yearly",
    "Yearly base",
  );
  assertStripePriceMatchesBillingInterval(
    yearlyAddonPrice,
    "yearly",
    "Yearly additional business",
  );

  return {
    monthly: {
      base: parseStripeUnitAmount(monthlyBasePrice),
      addon: parseStripeUnitAmount(monthlyAddonPrice),
      labelKey: "subscription_billing_monthly",
    },
    yearly: {
      base: parseStripeUnitAmount(yearlyBasePrice),
      addon: parseStripeUnitAmount(yearlyAddonPrice),
      labelKey: "subscription_billing_yearly",
    },
  };
}

async function findBusinessByStripeCustomerId(stripeCustomerId, db = pool) {
  const result = await db.query(
    `SELECT business_id
       FROM business_subscriptions
      WHERE stripe_customer_id = $1
      LIMIT 1`,
    [stripeCustomerId],
  );
  return result.rows[0]?.business_id || null;
}

function escapeStripeSearchLiteral(value) {
  return String(value || "")
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'");
}

async function findStripeCustomerByBusinessId(businessId) {
  if (!businessId) {
    return null;
  }

  const query = `metadata['business_id']:'${escapeStripeSearchLiteral(businessId)}'`;
  const payload = await stripeGet(
    `/customers/search?query=${encodeURIComponent(query)}&limit=1`,
  );
  const customers = Array.isArray(payload?.data) ? payload.data : [];
  return customers[0] || null;
}

async function persistStripeCustomerIdForBusiness(
  client,
  businessId,
  stripeCustomerId,
) {
  return client.query(
    `INSERT INTO business_subscriptions (
        id,
        business_id,
        provider,
        plan_code,
        status,
        stripe_customer_id
     )
     VALUES ($1, $2, 'stripe', $3, 'free', $4)
     ON CONFLICT (business_id) DO UPDATE
       SET stripe_customer_id = EXCLUDED.stripe_customer_id,
           updated_at = NOW()`,
    [crypto.randomUUID(), businessId, PLAN_FREE, stripeCustomerId],
  );
}

async function ensureStripeCustomer(businessId, user) {
  await getSubscriptionSnapshotForBusiness(businessId);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const lockKey = BigInt(
      "0x" +
        crypto
          .createHash("sha256")
          .update(`stripe-customer:${businessId}`)
          .digest("hex")
          .slice(0, 15),
    );
    await client.query("SELECT pg_advisory_xact_lock($1)", [String(lockKey)]);

    const existing = await client.query(
      `SELECT stripe_customer_id
         FROM business_subscriptions
        WHERE business_id = $1
        LIMIT 1`,
      [businessId],
    );

    const stripeCustomerId = existing.rows[0]?.stripe_customer_id;
    if (stripeCustomerId) {
      await client.query("COMMIT");
      return stripeCustomerId;
    }

    try {
      const existingStripeCustomer =
        await findStripeCustomerByBusinessId(businessId);
      if (existingStripeCustomer?.id) {
        await persistStripeCustomerIdForBusiness(
          client,
          businessId,
          existingStripeCustomer.id,
        );
        await client.query("COMMIT");
        return existingStripeCustomer.id;
      }
    } catch (searchErr) {
      logWarn("Stripe customer metadata search failed before create", {
        businessId,
        userId: user?.id,
        err: searchErr.message,
      });
    }

    const customer = await stripeRequest(
      "/customers",
      {
        email: user.email,
        name: user.display_name || user.full_name || user.email,
        "metadata[business_id]": businessId,
        "metadata[user_id]": user.id,
      },
      {
        idempotencyKey: buildStripeMutationIdempotencyKey(
          "customer-create",
          businessId,
          [user.id, user.email],
        ),
      },
    );

    await persistStripeCustomerIdForBusiness(client, businessId, customer.id);
    await client.query("COMMIT");
    return customer.id;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function resolveBillingBusinessScope(user) {
  const activeBusinessId = await resolveBusinessIdForUser(user);
  const billingBusinessId =
    (await findBillingAnchorBusinessIdForUser(user?.id, activeBusinessId)) ||
    activeBusinessId;
  return {
    activeBusinessId,
    billingBusinessId,
  };
}

function hasBlockingStripeSubscription(subscription) {
  if (!subscription || typeof subscription !== "object") {
    return false;
  }
  const status = String(subscription.status || "").toLowerCase();
  if (["active", "trialing", "past_due", "unpaid"].includes(status)) {
    return true;
  }
  return false;
}

async function findBlockingStripeSubscriptionForCustomer(stripeCustomerId) {
  if (!stripeCustomerId) {
    return null;
  }

  const latest = await stripeGet(
    `/subscriptions?customer=${encodeURIComponent(stripeCustomerId)}&status=all&limit=10`,
  );
  const subscriptions = Array.isArray(latest?.data) ? latest.data : [];
  return (
    subscriptions.find((item) => hasBlockingStripeSubscription(item)) || null
  );
}

async function verifyStripePriceSelection(priceSelection) {
  const intervalLabel =
    priceSelection.billingInterval === "yearly" ? "Yearly" : "Monthly";
  const checks = [
    [`${intervalLabel} base`, priceSelection.basePriceId],
    priceSelection.addonPriceId
      ? [`${intervalLabel} additional business`, priceSelection.addonPriceId]
      : null,
  ].filter(Boolean);

  const prices = await Promise.all(
    checks.map(([, priceId]) => fetchStripePrice(priceId)),
  );
  prices.forEach((price, index) => {
    assertStripePriceMatchesBillingInterval(
      price,
      priceSelection.billingInterval,
      checks[index][0],
    );
  });
}

function getStripeProductIdFromPrice(price, label) {
  const productId =
    typeof price?.product === "string" ? price.product : price?.product?.id;
  if (!productId) {
    throw new BillingValidationError(
      `${label} Stripe Price is missing a product.`,
    );
  }
  return productId;
}

// `purpose` scopes both which Stripe prices this configuration needs (so an
// unrelated misconfigured price can't 500 a flow that never uses it) and what
// the Stripe-hosted portal lets the customer touch:
//  - "general" (Manage billing): only the base Pro product, quantity locked
//    out entirely -- one account keeps exactly one subscription, so switching
//    monthly/yearly is allowed but there is nothing to select a quantity on.
//  - "addon" (Buy another business slot): only the additional-business
//    product, with quantity allowed -- this is the sole place +/- business
//    slots can be purchased.
async function buildBillingPortalConfiguration(currency, purpose = "general") {
  const normalizedCurrency = normalizeCurrency(currency);
  const cacheKey = `portal-config:${purpose}:${normalizedCurrency}`;
  const cached = portalConfigurationCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const priceSpecs =
    purpose === "addon"
      ? [
          {
            label: "Monthly additional business",
            interval: "monthly",
            priceId: getConfiguredPriceId(
              ADDON_PRICE_ENV.monthly?.[normalizedCurrency],
              "Monthly additional business pricing is not configured yet for the selected currency.",
            ),
          },
          {
            label: "Yearly additional business",
            interval: "yearly",
            priceId: getConfiguredPriceId(
              ADDON_PRICE_ENV.yearly?.[normalizedCurrency],
              "Yearly additional business pricing is not configured yet for the selected currency.",
            ),
          },
        ]
      : [
          {
            label: "Monthly base",
            interval: "monthly",
            priceId: getConfiguredPriceId(
              BASE_PRICE_ENV.monthly?.[normalizedCurrency],
              "Monthly pricing is not configured yet for the selected currency.",
            ),
          },
          {
            label: "Yearly base",
            interval: "yearly",
            priceId: getConfiguredPriceId(
              BASE_PRICE_ENV.yearly?.[normalizedCurrency],
              "Yearly pricing is not configured yet for the selected currency.",
            ),
          },
        ];

  const prices = await Promise.all(
    priceSpecs.map((spec) => fetchStripePrice(spec.priceId)),
  );
  const products = new Map();
  prices.forEach((price, index) => {
    const spec = priceSpecs[index];
    assertStripePriceMatchesBillingInterval(price, spec.interval, spec.label);
    const productId = getStripeProductIdFromPrice(price, spec.label);
    if (!products.has(productId)) {
      products.set(productId, []);
    }
    products.get(productId).push(spec.priceId);
  });

  const payload = {
    "business_profile[headline]": "Manage InEx Ledger billing",
    "features[customer_update][enabled]": true,
    "features[customer_update][allowed_updates][0]": "email",
    "features[customer_update][allowed_updates][1]": "tax_id",
    "features[invoice_history][enabled]": true,
    "features[payment_method_update][enabled]": true,
    "features[subscription_cancel][enabled]": true,
    "features[subscription_cancel][mode]": "at_period_end",
    "features[subscription_update][enabled]": true,
    "features[subscription_update][default_allowed_updates][0]": "price",
    ...(purpose === "addon"
      ? {
          "features[subscription_update][default_allowed_updates][1]":
            "quantity",
        }
      : {}),
    "features[subscription_update][proration_behavior]": "create_prorations",
  };

  Array.from(products.entries()).forEach(
    ([productId, priceIds], productIndex) => {
      payload[
        `features[subscription_update][products][${productIndex}][product]`
      ] = productId;
      priceIds.forEach((priceId, priceIndex) => {
        payload[
          `features[subscription_update][products][${productIndex}][prices][${priceIndex}]`
        ] = priceId;
      });
    },
  );

  const configuration = await stripeRequest(
    "/billing_portal/configurations",
    payload,
    {
      idempotencyKey: buildStripeMutationIdempotencyKey(
        "portal-configuration",
        normalizedCurrency,
        [purpose, ...priceSpecs.map((spec) => spec.priceId)],
      ),
    },
  );
  if (!configuration?.id) {
    throw new Error("Stripe Billing Portal configuration was not created.");
  }
  portalConfigurationCache.set(cacheKey, configuration.id);
  return configuration.id;
}

function shouldVerifyStripeSubscriptionSnapshot(subscription) {
  if (!subscription?.stripeCustomerId && !subscription?.stripeSubscriptionId) {
    return false;
  }

  const status = String(
    subscription.status || subscription.effectiveStatus || "",
  ).toLowerCase();
  return (
    !subscription.isPaid ||
    subscription.cancelAtPeriodEnd ||
    subscription.isCanceledWithRemainingAccess ||
    ["canceled", "incomplete", "incomplete_expired"].includes(status)
  );
}

async function findRecoverableStripeSubscription(subscription) {
  if (subscription?.stripeCustomerId) {
    const customerSubscription =
      await findBlockingStripeSubscriptionForCustomer(
        subscription.stripeCustomerId,
      );
    if (customerSubscription) {
      return customerSubscription;
    }
  }

  if (!subscription?.stripeSubscriptionId) {
    return null;
  }

  const stripeSubscription = await stripeGet(
    `/subscriptions/${encodeURIComponent(subscription.stripeSubscriptionId)}`,
  );
  return hasBlockingStripeSubscription(stripeSubscription)
    ? stripeSubscription
    : null;
}

async function refreshStripeBackedSubscriptionSnapshot(billingBusinessId) {
  let subscription =
    await getSubscriptionSnapshotForBusiness(billingBusinessId);

  if (!shouldVerifyStripeSubscriptionSnapshot(subscription)) {
    return subscription;
  }

  try {
    const stripeSubscription =
      await findRecoverableStripeSubscription(subscription);

    if (stripeSubscription) {
      await syncStripeSubscriptionForBusiness(
        billingBusinessId,
        stripeSubscription,
      );
      subscription =
        await getSubscriptionSnapshotForBusiness(billingBusinessId);
    }
  } catch (syncErr) {
    logWarn("Billing subscription self-heal sync skipped:", {
      businessId: billingBusinessId,
      err: syncErr.message,
    });
  }

  return subscription;
}

function buildAppUrl(path) {
  const base = (process.env.APP_BASE_URL || "").trim();
  if (!base) {
    throw new Error("APP_BASE_URL is not configured");
  }
  const parsed = new URL(base);
  const isLocalhost =
    parsed.hostname === "localhost" ||
    parsed.hostname === "127.0.0.1" ||
    parsed.hostname === "[::1]";

  if (parsed.protocol !== "https:" && !isLocalhost) {
    throw new Error("APP_BASE_URL must use HTTPS");
  }
  if (parsed.hostname === "inexledger.com") {
    parsed.hostname = "www.inexledger.com";
  }
  const normalizedBase = parsed.toString().replace(/\/+$/, "");
  return `${normalizedBase}${path.startsWith("/") ? path : `/${path}`}`;
}

function formatBillingCurrencyAmount(amountMinor, currency) {
  const normalizedCurrency = String(currency || "usd").toUpperCase();
  const value = Number(amountMinor || 0) / 100;
  if (!Number.isFinite(value)) {
    return `${normalizedCurrency} 0.00`;
  }
  const locale = normalizedCurrency === "CAD" ? "en-CA" : "en-US";
  try {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency: normalizedCurrency,
    }).format(value);
  } catch (_) {
    return `${normalizedCurrency} ${value.toFixed(2)}`;
  }
}

function formatBillingIntervalLabel(interval) {
  return String(interval || "").toLowerCase() === "yearly"
    ? "Yearly"
    : "Monthly";
}

function formatDateLabel(value) {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) {
    return "-";
  }
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

async function findBillingContactByBusinessId(businessId) {
  if (!businessId) {
    return null;
  }
  const result = await pool.query(
    `SELECT u.id AS user_id,
            u.email,
            COALESCE(u.display_name, u.full_name, u.email) AS display_name,
            b.name AS business_name
       FROM businesses b
       JOIN users u ON u.id = b.user_id
      WHERE b.id = $1
      LIMIT 1`,
    [businessId],
  );
  return result.rows[0] || null;
}

function summarizeDefaultPaymentMethod(paymentMethod) {
  if (!paymentMethod || typeof paymentMethod !== "object") {
    return null;
  }

  if (paymentMethod.type === "card" && paymentMethod.card) {
    return {
      type: "card",
      brand: paymentMethod.card.brand || "card",
      last4: paymentMethod.card.last4 || "",
      expMonth: paymentMethod.card.exp_month || null,
      expYear: paymentMethod.card.exp_year || null,
    };
  }

  if (
    paymentMethod.type === "us_bank_account" &&
    paymentMethod.us_bank_account
  ) {
    return {
      type: "us_bank_account",
      bankName: paymentMethod.us_bank_account.bank_name || "Bank account",
      last4: paymentMethod.us_bank_account.last4 || "",
    };
  }

  return {
    type: paymentMethod.type || "unknown",
  };
}

async function fetchBillingInvoicesForCustomer(stripeCustomerId, limit = 24) {
  if (!stripeCustomerId) {
    return [];
  }

  const payload = await stripeGet(
    `/invoices?customer=${encodeURIComponent(stripeCustomerId)}&limit=${Math.max(1, Math.min(limit, 24))}`,
  );

  return (payload?.data || []).map((inv) => ({
    id: inv.id,
    number: inv.number,
    amount_paid: inv.amount_paid,
    amount_due: inv.amount_due,
    currency: inv.currency,
    status: inv.status,
    period_start: inv.period_start,
    period_end: inv.period_end,
    created: inv.created,
    hosted_invoice_url: inv.hosted_invoice_url,
    invoice_pdf: inv.invoice_pdf,
  }));
}

async function fetchBillingOverviewForBusiness(billingBusinessId) {
  const subscription =
    await refreshStripeBackedSubscriptionSnapshot(billingBusinessId);
  const stripeCustomerId = subscription?.stripeCustomerId || null;
  let paymentMethod = null;
  let invoices = [];

  if (stripeCustomerId) {
    // Payment-method/invoice-history display is supplementary -- a Stripe
    // hiccup fetching it must not take down the whole overview and hide the
    // subscription status/plan that were already resolved above.
    try {
      const customer = await stripeGet(
        `/customers/${encodeURIComponent(stripeCustomerId)}?expand[]=invoice_settings.default_payment_method`,
      );
      paymentMethod = summarizeDefaultPaymentMethod(
        customer?.invoice_settings?.default_payment_method || null,
      );
      invoices = await fetchBillingInvoicesForCustomer(stripeCustomerId, 24);
    } catch (err) {
      logWarn(
        "Billing overview: payment method/invoice fetch failed, showing subscription status only",
        {
          businessId: billingBusinessId,
          err: err.message,
        },
      );
    }
  }

  return {
    subscription,
    paymentMethod,
    invoices,
    portalAvailable: Boolean(stripeCustomerId),
  };
}

async function sendBillingEmail({
  eventId,
  businessId,
  kind,
  details,
  actionUrl,
  invoiceUrl,
}) {
  try {
    const contact = await findBillingContactByBusinessId(businessId);
    if (!contact?.email) {
      return;
    }
    const lang = await getPreferredLanguageForUser(contact.user_id);
    const billingUrl = buildAppUrl("/subscription");
    const emailContent = buildBillingLifecycleEmail(lang, kind, {
      details,
      actionUrl,
      invoiceUrl,
      billingUrl,
    });
    const dedupeKey = eventId ? buildEmailDedupeKey("webhook", businessId, [eventId, kind]) : buildEmailDedupeKey(
      "billing-lifecycle",
      businessId,
      [
        kind,
        contact.email,
        emailContent.subject,
        JSON.stringify(details || []),
        actionUrl || "",
        invoiceUrl || "",
      ],
    );
    const reserved = await reserveEmailDelivery(pool, {
      dedupeKey,
      category: "billing.lifecycle",
      businessId,
      recipientEmail: contact.email,
      metadata: { kind, actionUrl: actionUrl || null, invoiceUrl: invoiceUrl || null },
    });
    if (!reserved) {
      if (eventId) {
        const previous = await pool.query("SELECT status FROM email_delivery_dedupe WHERE dedupe_key=$1", [dedupeKey]);
        if (previous.rows[0]?.status !== "sent") throw new Error("Email reservation is still pending");
      }
      logInfo("Billing lifecycle email skipped by dedupe", {
        businessId,
        kind,
      });
      return;
    }

    try {
      const result = await getResend().emails.send({
        from: RESEND_FROM_EMAIL,
        to: contact.email,
        subject: emailContent.subject,
        html: emailContent.html,
        text: emailContent.text,
      }, eventId ? { idempotencyKey: dedupeKey } : undefined);
      if (result?.error) {
        await markEmailDeliveryFailed(pool, dedupeKey, result.error);
        if (eventId) throw new Error("Billing delivery failed");
        logWarn("Billing lifecycle email provider error", {
          businessId,
          kind,
          err: result.error.message,
        });
        return;
      }
      await markEmailDeliverySent(
        pool,
        dedupeKey,
        result?.data?.id || result?.id || null,
      );
    } catch (sendErr) {
      await markEmailDeliveryFailed(pool, dedupeKey, sendErr);
      throw sendErr;
    }
    logInfo("Billing lifecycle email sent", {
      businessId,
      kind,
      to: contact.email,
    });
  } catch (err) {
    if (eventId) throw err;
    logWarn("Billing lifecycle email failed", {
      businessId,
      kind,
      err: err.message,
    });
  }
}

router.get(
  "/subscription",
  requireAuth,
  asyncRoute(async (req, res) => {
    const { billingBusinessId } = await resolveBillingBusinessScope(req.user);
    const subscription =
      await refreshStripeBackedSubscriptionSnapshot(billingBusinessId);

    res.json({ subscription });
  }),
);

router.get(
  "/pricing-context",
  billingReadLimiter,
  asyncRoute(async (req, res) => {
    const context = await resolveBillingContext(req);
    res.json({
      currency: context.currency,
      country_code: context.countryCode,
      source: context.source,
    });
  }),
);

router.get(
  "/pricing",
  billingReadLimiter,
  asyncRoute(async (req, res) => {
    const context = await resolveBillingContext(req);
    let pricing;
    let verified = true;
    try {
      pricing = await buildVerifiedPricingTable(context.currency);
    } catch (err) {
      verified = false;
      pricing = buildFallbackPricingTable(context.currency);
      logWarn(
        "GET /api/billing/pricing falling back to static pricing:",
        err.message,
      );
    }
    res.json({
      currency: context.currency,
      country_code: context.countryCode,
      source: context.source,
      verified,
      pricing,
    });
  }),
);

// ── Mock V1 (dev/staging only) ────────────────────────────────────────────────
// These two routes let developers activate V1 access without going through
// Stripe. Gate them behind ENABLE_MOCK_BILLING=true so they are unreachable
// in production.

function isMockBillingAllowed() {
  const stripeSecretKey = String(process.env.STRIPE_SECRET_KEY || "").trim();
  const mockEnabled = process.env.ENABLE_MOCK_BILLING === "true";
  const isProduction =
    String(process.env.NODE_ENV || "")
      .trim()
      .toLowerCase() === "production";
  const isLiveStripeKey = /^sk_live_/i.test(stripeSecretKey);
  return mockEnabled && !isProduction && !isLiveStripeKey;
}

function toBillingMutationApiError(err, fallbackMessage) {
  if (err instanceof BillingValidationError) {
    return new ApiError(400, err.message);
  }
  if (err?.status && err.status < 500) {
    return err;
  }
  return new ApiError(500, fallbackMessage, { expose: true });
}

router.get("/mock-v1", requireAuth, async (_req, res) => {
  if (!isMockBillingAllowed()) {
    return res.status(404).json({ error: "Not found." });
  }
  res.json({ enabled: true });
});

router.post(
  "/mock-v1",
  requireAuth,
  requireCsrfProtection,
  asyncRoute(async (req, res) => {
    if (!isMockBillingAllowed()) {
      throw new ApiError(404, "Not found.");
    }
    try {
      const businessId = await resolveBusinessIdForUser(req.user);
      await pool.query(
        `UPDATE business_subscriptions
          SET plan_code = 'v1',
              status    = 'active',
              current_period_start = NOW(),
              current_period_end   = NOW() + INTERVAL '2 years',
              cancel_at_period_end = false,
              updated_at = NOW()
        WHERE business_id = $1`,
        [businessId],
      );
      const subscription = await getSubscriptionSnapshotForBusiness(businessId);
      logInfo("Mock V1 activated for business", businessId);
      res.json({ subscription });
    } catch (err) {
      logError("POST /api/billing/mock-v1 error:", err.message);
      throw new ApiError(500, "Failed to activate mock V1.");
    }
  }),
);

router.post(
  "/checkout-session",
  requireAuth,
  requireCsrfProtection,
  billingMutationLimiter,
  asyncRoute(async (req, res) => {
    try {
      const checkoutAttemptId = String(
        req.body?.checkoutAttemptId || "",
      ).trim();

      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
          checkoutAttemptId,
        )
      ) {
        throw new BillingValidationError(
          "A valid checkout attempt ID is required.",
        );
      }

      const { billingBusinessId } = await resolveBillingBusinessScope(req.user);
      let subscription =
        await refreshStripeBackedSubscriptionSnapshot(billingBusinessId);
      // Pro checkout is plan-only: exactly one base Pro price, monthly or
      // yearly, with no additional-business line item. Extra business slots
      // are purchased separately via PATCH /additional-businesses, which
      // requires an active Pro subscription to already exist. Any client-
      // supplied additionalBusinesses value here is ignored.
      const additionalBusinesses = 0;

      if (isTrialReupgradeAttempt(subscription)) {
        await pool.query(
          `UPDATE business_subscriptions
            SET cancel_at_period_end = false,
                canceled_at = NULL,
                updated_at = NOW()
          WHERE business_id = $1
            AND status = 'trialing'`,
          [billingBusinessId],
        );
        logInfo("Normalized downgraded trial before checkout", {
          businessId: billingBusinessId,
          userId: req.user?.id,
          selectedPlanCode: subscription.selectedPlanCode,
          trialPlanSelection: subscription.trialPlanSelection,
        });
        subscription =
          await getSubscriptionSnapshotForBusiness(billingBusinessId);
      }

      const blockingStatus = getCheckoutBlockingStatus(subscription);
      if (
        subscription.stripeSubscriptionId &&
        (blockingStatus === "past_due" || blockingStatus === "unpaid")
      ) {
        throw new ApiError(
          409,
            blockingStatus === "unpaid"
              ? "This account has an unpaid Stripe subscription. Update the payment method in Subscription before starting another checkout."
              : "This account already has a past-due Stripe subscription. Resolve the existing billing issue in Subscription before starting another checkout."
        );
      }

      if (
        subscription.isPaid &&
        !subscription.cancelAtPeriodEnd &&
        !subscription.isCanceledWithRemainingAccess
      ) {
        throw new ApiError(409, "This account already has paid Pro access or an overlapping paid period. Use Subscription to manage it instead of starting another checkout.");
      }

      if (
        subscription.cancelAtPeriodEnd &&
        subscription.stripeSubscriptionId &&
        !subscription.isTrialing
      ) {
        throw new ApiError(409, "This Pro subscription is already active and scheduled to end. Use Keep Pro active instead of starting another checkout.");
      }

      const billingContext = await resolveBillingContext(
        req,
        billingBusinessId,
      );
      const requestedCurrency = String(req.body?.currency || "")
        .trim()
        .toLowerCase();
      if (
        requestedCurrency &&
        BILLING_CURRENCIES.has(requestedCurrency) &&
        requestedCurrency !== billingContext.currency
      ) {
        logWarn(
          "Ignored client-supplied billing currency in favor of verified billing context",
          {
            userId: req.user?.id,
            businessId: billingBusinessId,
            requestedCurrency,
            resolvedCurrency: billingContext.currency,
            billingSource: billingContext.source,
          },
        );
      }
      const checkoutCurrency = resolveCheckoutCurrency(
        subscription,
        billingContext,
      );
      if (checkoutCurrency !== billingContext.currency) {
        logInfo("Using existing subscription currency for checkout", {
          userId: req.user?.id,
          businessId: billingBusinessId,
          subscriptionCurrency: checkoutCurrency,
          resolvedCurrency: billingContext.currency,
          billingSource: billingContext.source,
        });
      }
      const priceSelection = resolveStripePriceSelection({
        billingInterval: req.body?.billingInterval,
        currency: checkoutCurrency,
        additionalBusinesses,
      });
      await verifyStripePriceSelection(priceSelection);

      const customerId = await ensureStripeCustomer(
        billingBusinessId,
        req.user,
      );
      const blockingSubscription =
        await findBlockingStripeSubscriptionForCustomer(customerId);
      if (blockingSubscription) {
        if (!subscription.isPaid) {
          await syncStripeSubscriptionForBusiness(
            billingBusinessId,
            blockingSubscription,
          );
        }
        throw new ApiError(409, "This account already has an active or overlapping Stripe subscription. Manage it from Subscription instead of starting another checkout.");
      }
      const requestedReturnPath = normalizeInternalReturnPath(
        req.body?.returnPath,
        "/subscription",
      );
      const sessionPayload = {
        mode: "subscription",
        customer: customerId,
        allow_promotion_codes: true,
        "line_items[0][price]": priceSelection.basePriceId,
        "line_items[0][quantity]": 1,
        success_url: buildAppUrl(
          buildCheckoutReturnPath(requestedReturnPath, "success"),
        ),
        cancel_url: buildAppUrl(
          buildCheckoutReturnPath(requestedReturnPath, "cancel"),
        ),
        "metadata[business_id]": billingBusinessId,
        "metadata[user_id]": req.user.id,
        "metadata[plan_code]": "v1",
        "metadata[billing_interval]": priceSelection.billingInterval,
        "metadata[currency]": priceSelection.currency,
        "metadata[currency_source]": billingContext.source,
        "metadata[country_code]": billingContext.countryCode || "unknown",
        "metadata[additional_businesses]": additionalBusinesses,
        "subscription_data[metadata][plan_code]": "v1",
        "subscription_data[metadata][billing_interval]":
          priceSelection.billingInterval,
        "subscription_data[metadata][currency]": priceSelection.currency,
        "subscription_data[metadata][currency_source]": billingContext.source,
        "subscription_data[metadata][country_code]":
          billingContext.countryCode || "unknown",
        "subscription_data[metadata][additional_businesses]":
          additionalBusinesses,
        "metadata[checkout_attempt_id]": checkoutAttemptId,
        "subscription_data[metadata][checkout_attempt_id]": checkoutAttemptId,
      };

      if (isEnvFlagEnabled("STRIPE_AUTOMATIC_TAX_ENABLED", true)) {
        sessionPayload["automatic_tax[enabled]"] = true;
        sessionPayload["customer_update[address]"] = "auto";
      }

      if (priceSelection.addonPriceId) {
        sessionPayload["line_items[1][price]"] = priceSelection.addonPriceId;
        sessionPayload["line_items[1][quantity]"] = additionalBusinesses;
        sessionPayload["metadata[addon_price_id]"] =
          priceSelection.addonPriceId;
        sessionPayload["subscription_data[metadata][addon_price_id]"] =
          priceSelection.addonPriceId;
      }

      if (subscription.isTrialing && subscription.trialEndsAt) {
        const trialEndUnix = normalizeTrialEndForCheckout(
          subscription.trialEndsAt,
        );
        if (trialEndUnix > Math.floor(Date.now() / 1000)) {
          sessionPayload["subscription_data[trial_end]"] = trialEndUnix;
        }
      }

      const session = await stripeRequest(
        "/checkout/sessions",
        sessionPayload,
        {
          idempotencyKey: `checkout:${billingBusinessId}:${checkoutAttemptId}`,
        },
      );

      logInfo("Billing checkout session created", {
        userId: req.user?.id,
        businessId: billingBusinessId,
        currency: priceSelection.currency,
        billingInterval: priceSelection.billingInterval,
        additionalBusinesses,
      });
      await recordAuditEventForRequest(pool, req, {
        action: AUDIT_ACTIONS.BILLING_CHECKOUT_STARTED,
        businessId: billingBusinessId,
        metadata: {
          billingInterval: priceSelection.billingInterval,
          currency: priceSelection.currency,
          additionalBusinesses,
          isTrialing: Boolean(subscription?.isTrialing),
          returnPath: requestedReturnPath,
        },
      });

      res.status(200).json({ url: session.url, id: session.id });
    } catch (err) {
      logError("POST /api/billing/checkout-session error:", err.message);
      throw toBillingMutationApiError(err, "Failed to start checkout.");
    }
  }),
);

router.post(
  "/customer-portal",
  requireAuth,
  requireCsrfProtection,
  billingMutationLimiter,
  asyncRoute(async (req, res) => {
    try {
      const { billingBusinessId } = await resolveBillingBusinessScope(req.user);
      const subscription =
        await refreshStripeBackedSubscriptionSnapshot(billingBusinessId);
      const billingContext = await resolveBillingContext(
        req,
        billingBusinessId,
      );
      const portalCurrency = resolveCheckoutCurrency(
        subscription,
        billingContext,
      );
      const configurationId =
        await buildBillingPortalConfiguration(portalCurrency);
      const customerId = await ensureStripeCustomer(
        billingBusinessId,
        req.user,
      );
      // "Manage billing" opens the portal's default home (invoices, payment
      // method, cancel) rather than deep-linking straight into a plan-change
      // flow -- someone just checking their invoice or updating a card
      // shouldn't be dropped into "change your plan" first.
      const sessionPayload = {
        customer: customerId,
        configuration: configurationId,
        return_url: buildAppUrl("/settings"),
      };

      const session = await stripeRequest(
        "/billing_portal/sessions",
        sessionPayload,
      );
      logInfo("Billing portal session created", {
        userId: req.user?.id,
        businessId: billingBusinessId,
        currency: portalCurrency,
        configurationId,
        hasStripeSubscription: Boolean(subscription?.stripeSubscriptionId),
      });
      res.status(200).json({ url: session.url });
    } catch (err) {
      logError("POST /api/billing/customer-portal error:", err.message);
      throw new ApiError(500, "Failed to open billing portal.");
    }
  }),
);

router.post(
  "/customer-portal/cancel",
  requireAuth,
  requireCsrfProtection,
  billingMutationLimiter,
  asyncRoute(async (req, res) => {
    try {
      const mutationAttemptId = requireMutationAttemptId(req.body?.mutationAttemptId);
      const { billingBusinessId } = await resolveBillingBusinessScope(req.user);
      const subscription =
        await refreshStripeBackedSubscriptionSnapshot(billingBusinessId);

      if (!subscription?.stripeSubscriptionId) {
        throw new ApiError(409, "No active Stripe subscription found.");
      }

      await stripeRequest(
        `/subscriptions/${encodeURIComponent(subscription.stripeSubscriptionId)}`,
        {
          cancel_at_period_end: true,
        },
        {
          idempotencyKey: buildStripeMutationIdempotencyKey(
            "subscription-cancel",
            billingBusinessId,
            [subscription.stripeSubscriptionId, "cancel_at_period_end:true", mutationAttemptId],
          ),
        },
      );
      const stripeSub = await stripeGet(
        `/subscriptions/${encodeURIComponent(subscription.stripeSubscriptionId)}`,
      ).catch(() => null);
      if (stripeSub && !stripeSub.error) {
        await syncStripeSubscriptionForBusiness(billingBusinessId, stripeSub);
      }
      const updated =
        await getSubscriptionSnapshotForBusiness(billingBusinessId);

      logInfo(
        "Billing cancellation scheduled from legacy cancel portal endpoint",
        {
          userId: req.user?.id,
          businessId: billingBusinessId,
          stripeSubscriptionId: subscription.stripeSubscriptionId,
        },
      );
      res.status(200).json({ subscription: updated });
    } catch (err) {
      logError("POST /api/billing/customer-portal/cancel error:", err.message);
      throw toBillingMutationApiError(err, "Failed to cancel subscription.");
    }
  }),
);

router.post(
  "/resume",
  requireAuth,
  requireCsrfProtection,
  billingMutationLimiter,
  asyncRoute(async (req, res) => {
    try {
      const mutationAttemptId = requireMutationAttemptId(req.body?.mutationAttemptId);
      const { billingBusinessId } = await resolveBillingBusinessScope(req.user);
      let subscription =
        await getSubscriptionSnapshotForBusiness(billingBusinessId);
      const requestedBillingInterval = req.body?.billingInterval
        ? normalizeBillingInterval(req.body.billingInterval)
        : null;

      if (subscription.isTrialing) {
        await setTrialPlanSelectionForBusiness(
          billingBusinessId,
          "v1",
          normalizeAdditionalBusinesses(subscription.additionalBusinesses),
        );
        subscription =
          await getSubscriptionSnapshotForBusiness(billingBusinessId);
        return res.status(200).json({ subscription });
      }

      // A plain "resume" call with nothing to change is a no-op. But this route
      // also doubles as the direct, no-portal way to switch an *active*
      // (non-canceled) subscription's billing interval -- so only bail early
      // when there's truly nothing to do, not just when it isn't canceled.
      if (!subscription.cancelAtPeriodEnd && !requestedBillingInterval) {
        return res.status(200).json({ subscription });
      }

      if (!subscription.stripeSubscriptionId) {
        if (subscription.cancelAtPeriodEnd) {
          await pool.query(
            `UPDATE business_subscriptions
              SET cancel_at_period_end = false,
                  canceled_at = NULL,
                  updated_at = NOW()
            WHERE business_id = $1`,
            [billingBusinessId],
          );
          subscription =
            await getSubscriptionSnapshotForBusiness(billingBusinessId);
        }
        // No live Stripe subscription to switch an interval on -- checkout is
        // the correct path for that case.
        return res.status(200).json({ subscription });
      }

      const stripeSubscription = await stripeGet(
        `/subscriptions/${encodeURIComponent(subscription.stripeSubscriptionId)}`,
      );
      const stripeItems = Array.isArray(stripeSubscription?.items?.data)
        ? stripeSubscription.items.data
        : [];
      const baseItem =
        stripeItems.find((item) =>
          STRIPE_BASE_PRICE_IDS.has(item?.price?.id),
        ) ||
        stripeItems.find(
          (item) => !STRIPE_ADDON_PRICE_IDS.has(item?.price?.id),
        ) ||
        null;
      const addonItem =
        stripeItems.find((item) =>
          STRIPE_ADDON_PRICE_IDS.has(item?.price?.id),
        ) || null;
      const currentTerms = resolveSubscriptionBillingTerms(
        subscription,
        stripeSubscription,
      );
      const targetBillingInterval =
        requestedBillingInterval || currentTerms.billingInterval;
      const targetCurrency =
        currentTerms.currency || subscription.currency || "usd";
      const updatePayload = {
        cancel_at_period_end: false,
        proration_behavior: "none",
      };

      if (
        requestedBillingInterval &&
        requestedBillingInterval !== currentTerms.billingInterval
      ) {
        if (!baseItem?.id) {
          throw new ApiError(409, "No active Stripe base subscription item found.");
        }
        updatePayload["items[0][id]"] = baseItem.id;
        updatePayload["items[0][price]"] = resolveBasePriceIdForTerms(
          targetBillingInterval,
          targetCurrency,
        );
        updatePayload["items[0][quantity]"] = baseItem.quantity || 1;

        if (addonItem?.id) {
          updatePayload["items[1][id]"] = addonItem.id;
          updatePayload["items[1][price]"] = resolveAddonPriceIdForTerms(
            targetBillingInterval,
            targetCurrency,
          );
          updatePayload["items[1][quantity]"] =
            addonItem.quantity ||
            normalizeAdditionalBusinesses(subscription.additionalBusinesses);
        }

        updatePayload["metadata[billing_interval]"] = targetBillingInterval;
        updatePayload["metadata[currency]"] = targetCurrency;
      }

      await stripeRequest(
        `/subscriptions/${encodeURIComponent(subscription.stripeSubscriptionId)}`,
        updatePayload,
        {
          idempotencyKey: buildStripeMutationIdempotencyKey(
            requestedBillingInterval
              ? "subscription-resume-switch"
              : "subscription-resume",
            billingBusinessId,
            [
              subscription.stripeSubscriptionId,
              targetBillingInterval,
              targetCurrency,
              updatePayload["items[0][id]"] || "",
              updatePayload["items[0][price]"] || "",
              updatePayload["items[1][id]"] || "",
              updatePayload["items[1][price]"] || "",
              mutationAttemptId,
            ],
          ),
        },
      );
      const updatedStripeSubscription = await stripeGet(
        `/subscriptions/${encodeURIComponent(subscription.stripeSubscriptionId)}`,
      );
      await syncStripeSubscriptionForBusiness(
        billingBusinessId,
        updatedStripeSubscription,
      );
      subscription =
        await getSubscriptionSnapshotForBusiness(billingBusinessId);
      res.status(200).json({ subscription });
    } catch (err) {
      logError("POST /api/billing/resume error:", err.message);
      throw toBillingMutationApiError(err, "Failed to resume subscription.");
    }
  }),
);

router.post(
  "/cancel",
  requireAuth,
  requireCsrfProtection,
  billingMutationLimiter,
  asyncRoute(async (req, res) => {
    try {
      const mutationAttemptId = requireMutationAttemptId(req.body?.mutationAttemptId);
      const { billingBusinessId } = await resolveBillingBusinessScope(req.user);
      const subscription =
        await refreshStripeBackedSubscriptionSnapshot(billingBusinessId);

      if (subscription.isTrialing && !subscription.stripeSubscriptionId) {
        // Nothing has ever been charged here -- this is someone declining the
        // trial, not canceling a paid plan, so it does not get the "your
        // subscription has been canceled" email below.
        await setTrialPlanSelectionForBusiness(billingBusinessId, "free");
        const updated =
          await getSubscriptionSnapshotForBusiness(billingBusinessId);
        return res.status(200).json({ subscription: updated });
      }

      if (!subscription.stripeSubscriptionId) {
        // No Stripe subscription — just downgrade to free immediately
        await setFreePlanForBusiness(billingBusinessId);
        const updated =
          await getSubscriptionSnapshotForBusiness(billingBusinessId);
        await sendBillingEmail({
          businessId: billingBusinessId,
          kind: "canceling",
          details: [
            { label: "Plan", value: "Basic" },
            { label: "Effective", value: "Immediate" },
          ],
          actionUrl: buildAppUrl("/subscription"),
        });
        return res.status(200).json({ subscription: updated });
      }

      // Cancel at period end via Stripe
      await stripeRequest(
        `/subscriptions/${encodeURIComponent(subscription.stripeSubscriptionId)}`,
        {
          cancel_at_period_end: true,
        },
        {
          idempotencyKey: buildStripeMutationIdempotencyKey(
            "subscription-cancel",
            billingBusinessId,
            [subscription.stripeSubscriptionId, "cancel_at_period_end:true", mutationAttemptId],
          ),
        },
      );

      // Sync the updated state from Stripe
      const stripeSub = await stripeGet(
        `/subscriptions/${encodeURIComponent(subscription.stripeSubscriptionId)}`,
      ).catch(() => null);
      if (stripeSub && !stripeSub.error) {
        await syncStripeSubscriptionForBusiness(billingBusinessId, stripeSub);
      }

      const updated =
        await getSubscriptionSnapshotForBusiness(billingBusinessId);
      logInfo("Billing cancellation scheduled", {
        userId: req.user?.id,
        businessId: billingBusinessId,
        stripeSubscriptionId: subscription.stripeSubscriptionId || null,
        cancelAtPeriodEnd: true,
      });
      res.status(200).json({ subscription: updated });
    } catch (err) {
      logError("POST /api/billing/cancel error:", err.message);
      throw toBillingMutationApiError(err, "Failed to cancel subscription.");
    }
  }),
);

function getAddonPriceIds() {
  return new Set(STRIPE_ADDON_PRICE_IDS);
}

function resolveSubscriptionBillingTerms(subscription, stripeSub) {
  const stripeItems = Array.isArray(stripeSub?.items?.data)
    ? stripeSub.items.data
    : [];
  const addonItem =
    stripeItems.find((item) => STRIPE_ADDON_PRICE_IDS.has(item?.price?.id)) ||
    null;
  const baseItem =
    stripeItems.find((item) => !STRIPE_ADDON_PRICE_IDS.has(item?.price?.id)) ||
    null;
  const subscriptionMeta =
    stripeSub?.metadata && typeof stripeSub.metadata === "object"
      ? stripeSub.metadata
      : {};
  const basePriceMeta = baseItem?.price?.id
    ? STRIPE_PRICE_METADATA_BY_ID.get(baseItem.price.id)
    : null;
  const addonPriceMeta = addonItem?.price?.id
    ? STRIPE_PRICE_METADATA_BY_ID.get(addonItem.price.id)
    : null;
  const stripePriceCurrency = normalizeOptionalCurrency(
    baseItem?.price?.currency || addonItem?.price?.currency,
  );
  const stripeRecurringInterval = normalizeOptionalBillingInterval(
    baseItem?.price?.recurring?.interval ||
      addonItem?.price?.recurring?.interval,
  );

  return {
    billingInterval:
      normalizeOptionalBillingInterval(subscription?.billingInterval) ||
      normalizeOptionalBillingInterval(subscriptionMeta.billing_interval) ||
      normalizeOptionalBillingInterval(basePriceMeta?.billingInterval) ||
      normalizeOptionalBillingInterval(addonPriceMeta?.billingInterval) ||
      stripeRecurringInterval ||
      "monthly",
    currency:
      normalizeOptionalCurrency(subscription?.currency) ||
      normalizeOptionalCurrency(subscriptionMeta.currency) ||
      normalizeOptionalCurrency(basePriceMeta?.currency) ||
      normalizeOptionalCurrency(addonPriceMeta?.currency) ||
      stripePriceCurrency ||
      "usd",
  };
}

function resolveAddonPriceIdForSubscription(subscription, stripeSub) {
  const { billingInterval, currency } = resolveSubscriptionBillingTerms(
    subscription,
    stripeSub,
  );
  const addonEnv = ADDON_PRICE_ENV[billingInterval]?.[currency];
  return getConfiguredPriceId(
    addonEnv,
    "Additional business pricing is not configured yet for your billing interval and currency.",
  );
}

function resolveBasePriceIdForTerms(billingInterval, currency) {
  const interval = normalizeBillingInterval(billingInterval);
  const normalizedCurrency = normalizeCurrency(currency);
  const baseEnv = BASE_PRICE_ENV[interval]?.[normalizedCurrency];
  return getConfiguredPriceId(
    baseEnv,
    "Pricing is not configured yet for the selected billing interval and currency.",
  );
}

function resolveAddonPriceIdForTerms(billingInterval, currency) {
  const interval = normalizeBillingInterval(billingInterval);
  const normalizedCurrency = normalizeCurrency(currency);
  const addonEnv = ADDON_PRICE_ENV[interval]?.[normalizedCurrency];
  return getConfiguredPriceId(
    addonEnv,
    "Additional business pricing is not configured yet for the selected billing interval and currency.",
  );
}

function resolveCheckoutCurrency(subscription, billingContext) {
  const subscriptionCurrency = normalizeOptionalCurrency(
    subscription?.currency,
  );
  if (subscriptionCurrency) {
    return subscriptionCurrency;
  }
  return normalizeCurrency(billingContext?.currency || "usd");
}

function getCheckoutBlockingStatus(subscription = {}) {
  return String(subscription?.effectiveStatus || subscription?.status || "")
    .trim()
    .toLowerCase();
}

// Sends an existing Stripe subscriber to a Stripe-hosted confirmation page
// for a specific addon-quantity change (adding business slots), instead of
// silently updating the subscription in the background. Only applies once a
// real Stripe subscription exists -- a trialing business with no Stripe
// subscription yet has nothing to confirm against and keeps using the
// direct PATCH /additional-businesses update below.
router.post(
  "/additional-businesses/checkout",
  requireAuth,
  requireCsrfProtection,
  billingMutationLimiter,
  asyncRoute(async (req, res) => {
    try {
      const { billingBusinessId } = await resolveBillingBusinessScope(req.user);
      let subscription =
        await getSubscriptionSnapshotForBusiness(billingBusinessId);
      let hasActiveProAccess =
        subscription.effectiveTier === "v1" &&
        (subscription.isPaid || subscription.isTrialing);

      if (
        !hasActiveProAccess ||
        (subscription.cancelAtPeriodEnd && !subscription.isTrialing) ||
        subscription.isCanceledWithRemainingAccess
      ) {
        subscription =
          await refreshStripeBackedSubscriptionSnapshot(billingBusinessId);
        hasActiveProAccess =
          subscription.effectiveTier === "v1" &&
          (subscription.isPaid || subscription.isTrialing);
      }

      if (!hasActiveProAccess) {
        throw new ApiError(403, "Additional business slots require an active Pro subscription.");
      }
      if (
        !subscription.stripeSubscriptionId ||
        !subscription.stripeCustomerId
      ) {
        throw new ApiError(409, "No active Stripe subscription found.");
      }

      const additionalBusinesses = normalizeAdditionalBusinesses(
        req.body?.additionalBusinesses,
      );
      if (additionalBusinesses <= 0) {
        throw new ApiError(400, "additionalBusinesses must be a positive whole number.");
      }

      const stripeSub = await stripeGet(
        `/subscriptions/${encodeURIComponent(subscription.stripeSubscriptionId)}`,
      );
      const items = Array.isArray(stripeSub.items?.data)
        ? stripeSub.items.data
        : [];
      const addonPriceIds = getAddonPriceIds();
      const existingAddonItem =
        items.find((item) => addonPriceIds.has(item?.price?.id)) || null;
      const terms = resolveSubscriptionBillingTerms(subscription, stripeSub);
      const configurationId = await buildBillingPortalConfiguration(
        terms.currency,
        "addon",
      );

      const sessionPayload = {
        customer: subscription.stripeCustomerId,
        configuration: configurationId,
        return_url: buildAppUrl("/settings?billing=updated"),
        "flow_data[type]": "subscription_update_confirm",
        "flow_data[subscription_update_confirm][subscription]":
          subscription.stripeSubscriptionId,
        "flow_data[after_completion][type]": "redirect",
        "flow_data[after_completion][redirect][return_url]": buildAppUrl(
          "/settings?billing=updated",
        ),
      };
      if (existingAddonItem) {
        sessionPayload["flow_data[subscription_update_confirm][items][0][id]"] =
          existingAddonItem.id;
        sessionPayload[
          "flow_data[subscription_update_confirm][items][0][quantity]"
        ] = additionalBusinesses;
      } else {
        sessionPayload[
          "flow_data[subscription_update_confirm][items][0][price]"
        ] = resolveAddonPriceIdForSubscription(subscription, stripeSub);
        sessionPayload[
          "flow_data[subscription_update_confirm][items][0][quantity]"
        ] = additionalBusinesses;
      }

      const session = await stripeRequest(
        "/billing_portal/sessions",
        sessionPayload,
      );
      logInfo("Additional-business slot checkout session created", {
        userId: req.user?.id,
        businessId: billingBusinessId,
        additionalBusinesses,
      });
      res.status(200).json({ url: session.url });
    } catch (err) {
      logError(
        "POST /api/billing/additional-businesses/checkout error:",
        err.message,
      );
      throw toBillingMutationApiError(err, "Failed to start business slot checkout.");
    }
  }),
);

router.patch(
  "/additional-businesses",
  requireAuth,
  requireCsrfProtection,
  billingMutationLimiter,
  asyncRoute(async (req, res) => {
    try {
      const { billingBusinessId } = await resolveBillingBusinessScope(req.user);
      let subscription =
        await getSubscriptionSnapshotForBusiness(billingBusinessId);
      let hasActiveProAccess =
        subscription.effectiveTier === "v1" &&
        (subscription.isPaid || subscription.isTrialing);

      if (
        !hasActiveProAccess ||
        (subscription.cancelAtPeriodEnd && !subscription.isTrialing) ||
        subscription.isCanceledWithRemainingAccess
      ) {
        subscription =
          await refreshStripeBackedSubscriptionSnapshot(billingBusinessId);
        hasActiveProAccess =
          subscription.effectiveTier === "v1" &&
          (subscription.isPaid || subscription.isTrialing);
      }

      if (!hasActiveProAccess) {
        throw new ApiError(403, "Additional business slots require an active Pro subscription.");
      }
      if (subscription.cancelAtPeriodEnd && !subscription.isTrialing) {
        throw new ApiError(409, "Cannot change business slots while cancellation is pending. Resume Pro to make changes.");
      }
      if (subscription.isCanceledWithRemainingAccess) {
        throw new ApiError(409, "Your Pro subscription has already been canceled. Start a new Pro subscription before changing business slots.");
      }
      if (subscription.isTrialing && !subscription.stripeSubscriptionId) {
        const additionalBusinesses = normalizeAdditionalBusinesses(
          req.body?.additionalBusinesses,
        );
        await pool.query(
          `UPDATE business_subscriptions
            SET metadata_json = COALESCE(metadata_json, '{}'::jsonb) || jsonb_build_object('additional_businesses', $2::integer),
                updated_at = NOW()
          WHERE business_id = $1`,
          [billingBusinessId, additionalBusinesses],
        );
        const updated =
          await getSubscriptionSnapshotForBusiness(billingBusinessId);
        logInfo("Trial business slots updated locally", {
          userId: req.user?.id,
          businessId: billingBusinessId,
          newAdditionalBusinesses: additionalBusinesses,
        });
        return res.status(200).json({ subscription: updated });
      }
      if (!subscription.stripeSubscriptionId) {
        throw new ApiError(409, "No active Stripe subscription found.");
      }

      const additionalBusinesses = normalizeAdditionalBusinesses(
        req.body?.additionalBusinesses,
      );
      const mutationAttemptId = requireMutationAttemptId(req.body?.mutationAttemptId);

      const stripeSub = await stripeGet(
        `/subscriptions/${encodeURIComponent(subscription.stripeSubscriptionId)}`,
      );
      const items = Array.isArray(stripeSub.items?.data)
        ? stripeSub.items.data
        : [];
      const addonPriceIds = getAddonPriceIds();
      const existingAddonItem =
        items.find((item) => addonPriceIds.has(item?.price?.id)) || null;

      let updatedSub;
      if (additionalBusinesses === 0 && !existingAddonItem) {
        updatedSub = stripeSub;
      } else if (additionalBusinesses === 0 && existingAddonItem) {
        updatedSub = await stripeRequest(
          `/subscriptions/${encodeURIComponent(subscription.stripeSubscriptionId)}`,
          {
            "items[0][id]": existingAddonItem.id,
            "items[0][deleted]": "true",
            proration_behavior: "create_prorations",
          },
          {
            idempotencyKey: buildStripeMutationIdempotencyKey(
              "additional-businesses-update",
              billingBusinessId,
              [
                subscription.stripeSubscriptionId,
                existingAddonItem.id,
                "delete",
                mutationAttemptId,
              ],
            ),
          },
        );
      } else if (existingAddonItem) {
        updatedSub = await stripeRequest(
          `/subscriptions/${encodeURIComponent(subscription.stripeSubscriptionId)}`,
          {
            "items[0][id]": existingAddonItem.id,
            "items[0][quantity]": additionalBusinesses,
            proration_behavior: "create_prorations",
          },
          {
            idempotencyKey: buildStripeMutationIdempotencyKey(
              "additional-businesses-update",
              billingBusinessId,
              [
                subscription.stripeSubscriptionId,
                existingAddonItem.id,
                additionalBusinesses,
                mutationAttemptId,
              ],
            ),
          },
        );
      } else {
        const addonPriceId = resolveAddonPriceIdForSubscription(
          subscription,
          stripeSub,
        );
        updatedSub = await stripeRequest(
          `/subscriptions/${encodeURIComponent(subscription.stripeSubscriptionId)}`,
          {
            "items[0][price]": addonPriceId,
            "items[0][quantity]": additionalBusinesses,
            proration_behavior: "create_prorations",
          },
          {
            idempotencyKey: buildStripeMutationIdempotencyKey(
              "additional-businesses-update",
              billingBusinessId,
              [
                subscription.stripeSubscriptionId,
                addonPriceId,
                additionalBusinesses,
                mutationAttemptId,
              ],
            ),
          },
        );
      }

      await syncStripeSubscriptionForBusiness(billingBusinessId, updatedSub);
      const updated =
        await getSubscriptionSnapshotForBusiness(billingBusinessId);
      await sendBillingEmail({
        businessId: billingBusinessId,
        kind: "plan_changed",
        details: [
          { label: "Plan", value: "Pro" },
          {
            label: "Additional businesses",
            value: String(Number(updated.additionalBusinesses) || 0),
          },
          {
            label: "Billing",
            value: formatBillingIntervalLabel(updated.billingInterval),
          },
        ],
        actionUrl: buildAppUrl("/subscription"),
      });
      logInfo("Business slots updated", {
        userId: req.user?.id,
        businessId: billingBusinessId,
        previousAdditionalBusinesses: subscription.additionalBusinesses,
        newAdditionalBusinesses: additionalBusinesses,
      });
      res.status(200).json({ subscription: updated });
    } catch (err) {
      logError("PATCH /api/billing/additional-businesses error:", err.message);
      throw toBillingMutationApiError(err, "Failed to update business slots.");
    }
  }),
);

router.get(
  "/overview",
  billingReadLimiter,
  requireAuth,
  asyncRoute(async (req, res) => {
    const { billingBusinessId } = await resolveBillingBusinessScope(req.user);
    const overview = await fetchBillingOverviewForBusiness(billingBusinessId);
    res.status(200).json(overview);
  }),
);

router.get(
  "/history",
  billingReadLimiter,
  requireAuth,
  asyncRoute(async (req, res) => {
    const { billingBusinessId } = await resolveBillingBusinessScope(req.user);
    const subRow = await pool.query(
      "SELECT stripe_customer_id FROM business_subscriptions WHERE business_id = $1 LIMIT 1",
      [billingBusinessId],
    );

    const stripeCustomerId = subRow.rows[0]?.stripe_customer_id;
    if (!stripeCustomerId) {
      return res.status(200).json({ invoices: [] });
    }

    const invoices = await fetchBillingInvoicesForCustomer(
      stripeCustomerId,
      24,
    );
    res.status(200).json({ invoices });
  }),
);

router.post("/webhook", webhookLimiter, async (req, res) => {
  // Signature verification — only 400 on invalid signature, never on internal errors
  try {
    verifyWebhookSignature(req.body, req.headers["stripe-signature"]);
  } catch (err) {
    logWarn("Stripe webhook signature rejected:", err.message);
    return res.status(400).json({ error: "Invalid webhook signature" });
  }

  let event;
  try {
    event = JSON.parse(req.body.toString("utf8"));
  } catch (err) {
    logWarn("Stripe webhook payload parse error:", err.message);
    return res.status(400).json({ error: "Invalid webhook payload" });
  }

  // Idempotency: reserve event ID before acknowledging. This ensures that if
  // the DB is temporarily unavailable, Stripe receives a non-2xx response and
  // retries the delivery instead of silently losing the event.
  if (!event?.id) return res.status(400).json({ error: "Missing event id" });
  const leaseId = crypto.randomUUID();
  let reserved;
  try {
    reserved = await reserveWebhookEvent(event.id, leaseId);
  } catch (err) {
    logError("Stripe webhook idempotency reservation failed:", {
      eventId: event.id,
      err: err.message,
    });
    return res
      .status(500)
      .json({ error: "Webhook processing temporarily unavailable" });
  }

  if (reserved === "busy") {
    return res.status(503).json({ error: "Event still processing. Retry later." });
  }
  if (reserved === "completed") {
    logInfo("Stripe webhook duplicate skipped", {
      eventId: event.id,
      eventType: event.type,
    });
    return res.status(200).json({ received: true, duplicate: true });
  }

  try {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // A second delivery cannot take over a lease while this row is locked.
      const owner = await client.query(
        "SELECT 1 FROM stripe_webhook_events WHERE event_id=$1 AND lease_id=$2 FOR UPDATE", [event.id, leaseId]
      );
      if (!owner.rowCount) throw new Error("Lost webhook reservation");
      await handleStripeWebhookEvent(event, {
        client, buildAppUrl, formatBillingCurrencyAmount, formatBillingIntervalLabel, formatDateLabel,
        findBusinessByStripeCustomerId: id => findBusinessByStripeCustomerId(id, client),
        sendBillingEmail: payload => client.query(
          `INSERT INTO billing_notices(event_id,kind,business_id,payload) VALUES($1,$2,$3,$4)
           ON CONFLICT DO NOTHING`, [event.id, payload.kind, payload.businessId, payload])
      });
      await finishWebhookEvent(event.id, leaseId, client);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    void deliverBillingNotices().catch(err => logWarn("Billing notification pending", err.message));
    return res.status(200).json({ received: true });
  } catch (err) {
    try {
      await releaseWebhookEvent(event.id, leaseId);
    } catch (releaseErr) {
      logError("Stripe webhook idempotency release failed:", {
        eventId: event.id,
        err: releaseErr.message,
      });
    }
    logError(
      "Stripe webhook processing error — event:",
      event.id,
      "type:",
      event.type,
      "error:",
      err.message,
    );
    return res.status(500).json({ error: "Webhook processing failed" });
  }
});

async function deliverBillingNotices() {
  const jobs = await pool.query(
    `UPDATE billing_notices SET next_attempt=now()+interval '5 minutes'
       WHERE (event_id,kind) IN (SELECT event_id,kind FROM billing_notices
        WHERE next_attempt<=now() ORDER BY next_attempt LIMIT 25 FOR UPDATE SKIP LOCKED)
       RETURNING event_id,kind,payload`);
  for (const job of jobs.rows) {
    try {
      await sendBillingEmail({ ...job.payload, eventId: job.event_id });
      await pool.query("DELETE FROM billing_notices WHERE event_id=$1 AND kind=$2", [job.event_id, job.kind]);
    } catch (error) {
      logWarn("Billing notice will retry", error.message);
    }
  }
}
router.deliverBillingNotices = deliverBillingNotices;
module.exports = router;

