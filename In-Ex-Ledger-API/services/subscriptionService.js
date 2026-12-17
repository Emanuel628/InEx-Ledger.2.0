const crypto = require("crypto");
const { pool } = require("../db.js");
const { buildStripePriceLookup } = require("./stripePriceConfig.js");
const { PLAN_CODES, planHasFeature, getPlanLimit, getPlanDefinition } = require("../config/planCatalog.js");

const DEFAULT_TRIAL_DAYS = Number(process.env.DEFAULT_TRIAL_DAYS || 30);
const BILLING_PAST_DUE_GRACE_DAYS = Number(process.env.BILLING_PAST_DUE_GRACE_DAYS || 7);

// Historical persisted plan_code values. Keep these names for subscription rows
// and tests that assert the legacy storage contract; UI-facing names live in
// config/planCatalog.js.
const PLAN_FREE = PLAN_CODES.BASIC;
const PLAN_V1 = PLAN_CODES.PRO;
const PLAN_BUSINESS = PLAN_CODES.BUSINESS;

function getPlanDisplayName(tier) {
  return getPlanDefinition(tier).name;
}


function addDays(date, days) {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
}

function buildTrialEndsAt(startedAt, days = DEFAULT_TRIAL_DAYS) {
  const end = addDays(new Date(startedAt), days);
  end.setHours(23, 59, 59, 999);
  return end;
}

function normalizeDate(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

async function isTrialEligibleForBusiness(db, businessId) {
  const result = await db.query(
    `SELECT COALESCE(u.trial_eligible, TRUE) AS trial_eligible
       FROM businesses b
       JOIN users u ON u.id = b.user_id
      WHERE b.id = $1
      LIMIT 1`,
    [businessId]
  );

  return result.rows[0]?.trial_eligible !== false;
}

function resolvePastDueStartedAt(row) {
  const metadata = row?.metadata_json && typeof row.metadata_json === "object" ? row.metadata_json : {};
  return normalizeDate(metadata.past_due_started_at);
}

async function ensureBusinessSubscription(businessId, executor = pool) {
  const existing = await executor.query(
    `SELECT id, business_id, provider, plan_code, status, stripe_customer_id,
            stripe_subscription_id, stripe_price_id, trial_started_at, trial_ends_at,
            current_period_start, current_period_end, cancel_at_period_end, canceled_at,
            metadata_json
       FROM business_subscriptions
      WHERE business_id = $1
      LIMIT 1`,
    [businessId]
  );

  if (existing.rowCount) {
    return existing.rows[0];
  }

  const now = new Date();
  const trialEligible = await isTrialEligibleForBusiness(executor, businessId);
  const trialEndsAt = buildTrialEndsAt(now, DEFAULT_TRIAL_DAYS);
  const inserted = await executor.query(
    `INSERT INTO business_subscriptions (
        id,
        business_id,
        provider,
        plan_code,
        status,
        trial_started_at,
        trial_ends_at,
        current_period_start,
        current_period_end
     )
     VALUES ($1, $2, 'stripe', $3, $4, $5, $6, $7, $8)
     ON CONFLICT (business_id) DO NOTHING
     RETURNING *`,
    trialEligible
      ? [crypto.randomUUID(), businessId, PLAN_V1, "trialing", now, trialEndsAt, now, trialEndsAt]
      : [crypto.randomUUID(), businessId, PLAN_FREE, "free", null, null, null, null]
  );

  if (inserted.rowCount) {
    return inserted.rows[0];
  }

  // A concurrent request inserted the row between our SELECT and INSERT.
  // Fetch and return the row that won the race.
  const fallback = await executor.query(
    `SELECT id, business_id, provider, plan_code, status, stripe_customer_id,
            stripe_subscription_id, stripe_price_id, trial_started_at, trial_ends_at,
            current_period_start, current_period_end, cancel_at_period_end, canceled_at,
            metadata_json
       FROM business_subscriptions
      WHERE business_id = $1
      LIMIT 1`,
    [businessId]
  );
  if (!fallback.rowCount) {
    throw new Error(`ensureBusinessSubscription: no subscription row found for business ${businessId} after conflict`);
  }
  return fallback.rows[0];
}

function deriveEffectiveState(row) {
  const now = Date.now();
  const trialEndsAt = normalizeDate(row?.trial_ends_at);
  const trialStartedAt = normalizeDate(row?.trial_started_at);
  const metadata = row?.metadata_json && typeof row.metadata_json === "object" ? row.metadata_json : {};
  const trialPlanSelection = metadata.trial_plan_selection === PLAN_FREE ? PLAN_FREE : PLAN_V1;
  const resolvedTrialEndsAt = trialEndsAt || (trialStartedAt ? addDays(trialStartedAt, DEFAULT_TRIAL_DAYS) : null);
  const currentPeriodEnd = normalizeDate(row?.current_period_end);
  const hasTrialPlanSelection = row?.status === "trialing" && resolvedTrialEndsAt;
  const pastDueStartedAt = resolvePastDueStartedAt(row);
  const pastDueGraceEndsAt = pastDueStartedAt ? addDays(pastDueStartedAt, BILLING_PAST_DUE_GRACE_DAYS) : null;
  const isTrialing = Boolean(
    row?.status === "trialing" && resolvedTrialEndsAt && resolvedTrialEndsAt.getTime() > now
  );
  const isActivePaid =
    Boolean(row?.status === "active" &&
    row?.plan_code === PLAN_V1 &&
    currentPeriodEnd &&
    currentPeriodEnd.getTime() > now);
  const isPastDueGracePeriod =
    Boolean(row?.status === "past_due" &&
    row?.plan_code === PLAN_V1 &&
    pastDueGraceEndsAt &&
    pastDueGraceEndsAt.getTime() > now);
  const isGracePeriod =
    Boolean(row?.cancel_at_period_end &&
    row?.plan_code === PLAN_V1 &&
    currentPeriodEnd &&
    currentPeriodEnd.getTime() > now);
  // Stripe fires customer.subscription.updated (status → "canceled") when a
  // subscription is cancelled immediately mid-period, before current_period_end.
  // Neither isActivePaid (requires "active") nor isGracePeriod (requires
  // cancel_at_period_end) matches this state, so without this check the user
  // would lose access immediately even though they paid through period end.
  const isCanceledWithRemainingAccess =
    Boolean(row?.status === "canceled" &&
    row?.plan_code === PLAN_V1 &&
    currentPeriodEnd &&
    currentPeriodEnd.getTime() > now);

  let effectiveTier = PLAN_FREE;
  let effectiveStatus = row?.status || "inactive";

  if (isTrialing) {
    effectiveTier = PLAN_V1;
    effectiveStatus = "trialing";
  } else if (isActivePaid || isGracePeriod || isPastDueGracePeriod || isCanceledWithRemainingAccess) {
    effectiveTier = PLAN_V1;
    effectiveStatus = row.status;
  } else if (row?.status === "unpaid" && row?.plan_code === PLAN_V1) {
    effectiveTier = PLAN_FREE;
    effectiveStatus = "unpaid";
  } else if (row?.status === "trialing" && resolvedTrialEndsAt && resolvedTrialEndsAt.getTime() <= now) {
    effectiveTier = PLAN_FREE;
    effectiveStatus = "free";
  } else if (row?.plan_code === PLAN_V1 && row?.status === "canceled") {
    effectiveTier = PLAN_FREE;
    effectiveStatus = "free";
  } else if (row?.plan_code === PLAN_FREE) {
    effectiveTier = PLAN_FREE;
    effectiveStatus = row?.status || "free";
  }

  const rawAdditionalBusinesses = Number(metadata.additional_businesses);
  const additionalBusinesses =
    Number.isSafeInteger(rawAdditionalBusinesses) && rawAdditionalBusinesses > 0
      ? rawAdditionalBusinesses
      : 0;
  const maxBusinessesAllowed =
    effectiveTier === PLAN_V1 || effectiveTier === PLAN_BUSINESS
      ? 1 + additionalBusinesses
      : 1;

  return {
    id: row?.id || null,
    businessId: row?.business_id || null,
    provider: row?.provider || "stripe",
    planCode: row?.plan_code || PLAN_FREE,
    selectedPlanCode: hasTrialPlanSelection ? trialPlanSelection : (row?.plan_code || PLAN_FREE),
    planName: getPlanDisplayName(row?.plan_code || PLAN_FREE),
    status: row?.status || "inactive",
    effectiveTier,
    effectiveTierName: getPlanDisplayName(effectiveTier),
    effectiveStatus,
    additionalBusinesses,
    maxBusinessesAllowed,
    isTrialing,
    trialPlanSelection,
    isTrialDowngradedToFree: Boolean(isTrialing && trialPlanSelection === PLAN_FREE),
    isPaid: Boolean(isActivePaid || isGracePeriod || isPastDueGracePeriod || isCanceledWithRemainingAccess),
    isCanceledWithRemainingAccess,
    cancelAtPeriodEnd: Boolean(row?.cancel_at_period_end),
    stripeCustomerId: row?.stripe_customer_id || null,
    stripeSubscriptionId: row?.stripe_subscription_id || null,
    stripePriceId: row?.stripe_price_id || null,
    trialStartedAt: row?.trial_started_at || null,
    trialEndsAt: resolvedTrialEndsAt || null,
    currentPeriodStart: row?.current_period_start || null,
    currentPeriodEnd: row?.current_period_end || null,
    billingInterval: metadata.billing_interval || null,
    currency: metadata.currency || null
  };
}

async function getSubscriptionSnapshotForBusiness(businessId, executor = pool) {
  const row = await ensureBusinessSubscription(businessId, executor);
  return deriveEffectiveState(row);
}

async function findBillingAnchorBusinessIdForUser(userId, preferredBusinessId = null, executor = pool) {
  if (!userId) {
    return null;
  }

  const result = await executor.query(
    `SELECT b.id
       FROM businesses b
       LEFT JOIN business_subscriptions bs
         ON bs.business_id = b.id
      WHERE b.user_id = $1
      ORDER BY
        CASE
          WHEN b.id = $2 AND bs.stripe_subscription_id IS NOT NULL THEN 0
          WHEN bs.stripe_subscription_id IS NOT NULL THEN 1
          WHEN b.id = $2 AND bs.stripe_customer_id IS NOT NULL THEN 2
          WHEN bs.stripe_customer_id IS NOT NULL THEN 3
          WHEN b.id = $2 THEN 4
          ELSE 5
        END,
        b.created_at ASC,
        b.id ASC
      LIMIT 1`,
    [userId, preferredBusinessId]
  );

  return result.rows[0]?.id || null;
}

async function getSubscriptionSnapshotForUser(user) {
  const businessId = await findBillingAnchorBusinessIdForUser(
    user?.id,
    user?.business_id || user?.active_business_id || null
  );
  if (!businessId) {
    return null;
  }
  return getSubscriptionSnapshotForBusiness(businessId);
}

async function updateStripeCustomerForBusiness(businessId, stripeCustomerId, executor = pool) {
  await executor.query(
    `UPDATE business_subscriptions
        SET stripe_customer_id = $2,
            updated_at = NOW()
      WHERE business_id = $1`,
    [businessId, stripeCustomerId]
  );
}

async function syncStripeSubscriptionForBusiness(businessId, subscription, executor = pool) {
  const { basePriceIds, addonPriceIds, metadataByPriceId } = buildStripePriceLookup();
  const items = Array.isArray(subscription?.items?.data) ? subscription.items.data : [];
  const baseItem = items.find((item) => basePriceIds.has(item?.price?.id)) || null;
  const addonItem = items.find((item) => addonPriceIds.has(item?.price?.id)) || null;
  const stripeMetadata = subscription?.metadata || {};
  const basePriceMeta = baseItem?.price?.id ? metadataByPriceId.get(baseItem.price.id) : null;
  const addonPriceMeta = addonItem?.price?.id ? metadataByPriceId.get(addonItem.price.id) : null;
  const addonQuantityValue = Number(addonItem?.quantity);
  const addonQuantity = Number.isSafeInteger(addonQuantityValue) ? addonQuantityValue : null;
  const metadataQuantityValue = Number(stripeMetadata.additional_businesses);
  const metadataQuantity = Number.isSafeInteger(metadataQuantityValue) ? metadataQuantityValue : null;
  const additionalBusinesses = addonQuantity ?? metadataQuantity ?? 0;
  const billingInterval =
    stripeMetadata.billing_interval || basePriceMeta?.billingInterval || addonPriceMeta?.billingInterval || null;
  const currency =
    stripeMetadata.currency || basePriceMeta?.currency || addonPriceMeta?.currency || null;
  const addonPriceId = addonItem?.price?.id || stripeMetadata.addon_price_id || null;
  const trialEndsAt = subscription?.trial_end ? new Date(subscription.trial_end * 1000) : null;
  const currentPeriodStart = subscription?.current_period_start
    ? new Date(subscription.current_period_start * 1000)
    : null;
  const currentPeriodEnd = subscription?.current_period_end
    ? new Date(subscription.current_period_end * 1000)
    : null;
  const canceledAt = subscription?.canceled_at ? new Date(subscription.canceled_at * 1000) : null;
  const currentSnapshot = await ensureBusinessSubscription(businessId, executor);
  const currentMetadata =
    currentSnapshot?.metadata_json && typeof currentSnapshot.metadata_json === "object"
      ? currentSnapshot.metadata_json
      : {};
  const nextStatus = subscription?.status || "active";
  const pastDueStartedAt =
    nextStatus === "past_due"
      ? currentSnapshot?.status === "past_due" && currentMetadata.past_due_started_at
        ? currentMetadata.past_due_started_at
        : new Date().toISOString()
      : null;

  await executor.query(
    `UPDATE business_subscriptions
        SET plan_code = $2,
            status = $3,
            stripe_customer_id = $4,
            stripe_subscription_id = $5,
            stripe_price_id = $6,
            trial_started_at = COALESCE(trial_started_at, NOW()),
            trial_ends_at = $7,
            current_period_start = $8,
            current_period_end = $9,
            cancel_at_period_end = $10,
            canceled_at = $11,
            metadata_json = $12::jsonb,
            updated_at = NOW()
      WHERE business_id = $1`,
    [
      businessId,
      PLAN_V1,
      nextStatus,
      subscription?.customer || null,
      subscription?.id || null,
      baseItem?.price?.id || null,
      trialEndsAt,
      currentPeriodStart,
      currentPeriodEnd,
      Boolean(subscription?.cancel_at_period_end),
      canceledAt,
      JSON.stringify({
        raw_status: subscription?.status || null,
        billing_interval: billingInterval,
        currency,
        additional_businesses: additionalBusinesses,
        addon_price_id: addonPriceId,
        addon_subscription_item_id: addonItem?.id || null,
        base_subscription_item_id: baseItem?.id || null,
        past_due_started_at: pastDueStartedAt
      })
    ]
  );
}

async function setTrialPlanSelectionForBusiness(businessId, planCode, additionalBusinesses) {
  const currentSnapshot = await ensureBusinessSubscription(businessId);
  const currentMetadata =
    currentSnapshot?.metadata_json && typeof currentSnapshot.metadata_json === "object"
      ? currentSnapshot.metadata_json
      : {};
  const nextMetadata = { ...currentMetadata };

  if (planCode === PLAN_FREE) {
    nextMetadata.trial_plan_selection = PLAN_FREE;
  } else {
    delete nextMetadata.trial_plan_selection;
  }

  if (Number.isSafeInteger(additionalBusinesses) && additionalBusinesses >= 0) {
    nextMetadata.additional_businesses = additionalBusinesses;
  }

  await pool.query(
    `UPDATE business_subscriptions
        SET plan_code = $2,
            status = 'trialing',
            cancel_at_period_end = false,
            canceled_at = NULL,
            metadata_json = $3::jsonb,
            updated_at = NOW()
      WHERE business_id = $1`,
    [businessId, PLAN_V1, JSON.stringify(nextMetadata)]
  );
}

async function setFreePlanForBusiness(businessId, executor = pool) {
  await ensureBusinessSubscription(businessId, executor);
  await executor.query(
    `UPDATE business_subscriptions
        SET plan_code = $2,
            status = 'free',
            stripe_subscription_id = NULL,
            stripe_price_id = NULL,
            current_period_start = NULL,
            current_period_end = NULL,
            cancel_at_period_end = false,
            canceled_at = NOW(),
            metadata_json = '{}'::jsonb,
            updated_at = NOW()
      WHERE business_id = $1`,
    [businessId, PLAN_FREE]
  );
}

function hasFeatureAccess(subscription, feature) {
  const tier = subscription?.effectiveTier || PLAN_FREE;
  return planHasFeature(tier, feature);
}

function getFeatureLimit(subscription, limitKey) {
  const tier = subscription?.effectiveTier || PLAN_FREE;
  return getPlanLimit(tier, limitKey);
}

module.exports = {
  PLAN_FREE,
  PLAN_V1,
  PLAN_BUSINESS,
  ensureBusinessSubscription,
  deriveEffectiveState,
  findBillingAnchorBusinessIdForUser,
  getSubscriptionSnapshotForBusiness,
  getSubscriptionSnapshotForUser,
  updateStripeCustomerForBusiness,
  syncStripeSubscriptionForBusiness,
  setTrialPlanSelectionForBusiness,
  setFreePlanForBusiness,
  hasFeatureAccess,
  getFeatureLimit,
  getPlanDisplayName
};
