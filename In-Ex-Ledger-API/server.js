const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const routes = require('./routes/index.js');
const cookieParser = require('cookie-parser');
const transactionsRouter = require('./routes/transactions.routes.js');
const { createGlobalLimiter } = require('./middleware/rateLimitTiers.js');
const {
  getRateLimiterHealth,
  initializeRateLimiterProtection
} = require('./middleware/rateLimiter.js');
const { ensureCsrfCookie } = require('./middleware/csrf.middleware.js');
const { initDatabase, migrationStats, MigrationContentDriftError } = require('./db.js');
const { buildHealthCheckResponse } = require('./services/healthCheckService.js');
const { getReceiptStorageStatus, initializeReceiptStorage } = require('./services/receiptStorage.js');
const { validateEnvironmentOrThrow } = require('./services/envValidationService.js');
const { logInfo, logWarn, logError } = require('./utils/logger.js');

if (process.env.NODE_ENV !== 'test') {
  try {
    validateEnvironmentOrThrow();
  } catch (error) {
    console.error('Startup failed:', error.message);
    process.exit(1);
  }
}

const app = express();
app.disable('x-powered-by');
const publicDir = path.join(__dirname, 'public');
const htmlDir = path.join(publicDir, 'html');
const frontendV3Dir = path.join(publicDir, 'app-v3');
let globalLimiter = null;
const ENABLE_V2_BUSINESS = process.env.ENABLE_V2_BUSINESS === 'true';
const V2_HTML_PAGES = new Set([
  'ar-ap',
  'billable-expenses',
  'bills',
  'customers',
  'projects',
  'vendors'
]); // 'invoices' removed: now served as a V1 Pro feature
const htmlPageNames = fs.readdirSync(htmlDir)
  .filter((name) => name.toLowerCase().endsWith('.html'))
  .map((name) => path.basename(name, '.html'));
const LEGACY_HTML_REDIRECTS = new Map([
  ['/landing', '/'],
  ['/landing.html', '/'],
  ['/html/landing', '/'],
  ['/html/landing.html', '/'],
  ['/html/account-profile.html', '/settings#settings-business'],
  ['/account-profile.html', '/settings#settings-business'],
  ['/html/business-profile.html', '/settings#settings-business'],
  ['/business-profile.html', '/settings#settings-business'],
  ['/html/fiscal-settings.html', '/settings#settings-business'],
  ['/fiscal-settings.html', '/settings#settings-business'],
  ['/html/region-settings.html', '/settings#settings-preferences'],
  ['/region-settings.html', '/settings#settings-preferences'],
  ['/html/security.html', '/settings#settings-security'],
  ['/security.html', '/settings#settings-security'],
  ['/html/mfa.html', '/settings#settings-security'],
  ['/mfa.html', '/settings#settings-security'],
  ['/business-settings-cpa', '/settings'],
  ['/html/business-settings-cpa', '/settings'],
  ['/html/business-settings-cpa.html', '/settings'],
  ['/business-settings-cpa.html', '/settings'],
  ['/compliance-dashboard', '/settings'],
  ['/html/compliance-dashboard', '/settings'],
  ['/html/compliance-dashboard.html', '/settings'],
  ['/compliance-dashboard.html', '/settings']
]);
const INDEXABLE_PUBLIC_PAGES = new Set([
  "landing",
  "pricing",
  "legal",
  "privacy",
  "terms",
  "schedule-c-bookkeeping",
  "t2125-bookkeeping-canada",
  "quickbooks-alternative-for-solo-operators",
  "spreadsheet-alternative-bookkeeping",
  "cpa-ready-export",
  "redacted-export-history",
  "invoice-replies-bookkeeping",
  "estimated-tax-reminders"
]);
const V3_APP_PAGES = new Set([
  "transactions",
  "accounts",
  "categories",
  "receipts",
  "mileage",
  "exports",
  "invoices",
  "analytics",
  "messages",
  "settings",
  "billing",
  "subscription",
  "sessions",
  "change-email",
  "onboarding",
  "help",
  "upgrade",
  "trial-setup",
  "privacy",
  "terms",
  "legal",
  "pricing",
  "login",
  "register",
  "forgot-password",
  "reset-password",
  "verify-email",
  "mfa-challenge"
]);
const SAFE_HTTP_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const ORIGINLESS_API_WRITE_ALLOWLIST = new Set([
  "/api/billing/webhook",
  "/api/email/inbound",
  "/api/support-email/inbound"
]);
const REQUEST_ID_HEADER = 'X-Request-ID';
const SAFE_REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

function setStaticAssetCacheHeaders(res, filePath) {
  const normalizedPath = String(filePath || '').toLowerCase();
  const requestQuery = res.req?.query || {};
  const isHtml = normalizedPath.endsWith('.html');
  const isVersionedStaticAsset =
    (normalizedPath.endsWith('.css') || normalizedPath.endsWith('.js') || normalizedPath.endsWith('.mjs'))
    && Object.prototype.hasOwnProperty.call(requestQuery, 'v');

  if (isVersionedStaticAsset) {
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    return;
  }

  if (!isHtml && !normalizedPath.endsWith('.css') && !normalizedPath.endsWith('.js') && !normalizedPath.endsWith('.mjs')) {
    return;
  }

  res.setHeader('Cache-Control', 'private, no-store, max-age=0, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
}

function getCanonicalPagePath(pageName) {
  return pageName === 'landing' ? '/' : `/${pageName}`;
}

/** Map deprecated /app-v3 page URLs to bare canonical paths. Assets stay under /app-v3/assets. */
function getLegacyV3RedirectPath(req) {
  const requestPath = String(req.path || '').toLowerCase().replace(/\/+$/, '') || '/';
  if (requestPath === '/app-v3') {
    return '/transactions';
  }

  if (!requestPath.startsWith('/app-v3/') || requestPath.startsWith('/app-v3/assets')) {
    return null;
  }

  const rest = requestPath.slice('/app-v3/'.length);
  if (!rest) {
    return '/transactions';
  }

  const requestedPageName = resolveRequestedPageName(`/${rest}`);
  if (requestedPageName) {
    return getCanonicalPagePath(requestedPageName);
  }

  // Unknown /app-v3/* page slug: still strip the prefix rather than 404 under the dual host.
  return `/${rest}`;
}

function resolveCanonicalAppOrigin() {
  const configured = String(process.env.APP_BASE_URL || '').trim();
  if (!configured) {
    return 'https://www.inexledger.com';
  }

  try {
    const parsed = new URL(configured);
    if (parsed.hostname === 'inexledger.com') {
      parsed.hostname = 'www.inexledger.com';
    }
    return parsed.origin;
  } catch (_) {
    return 'https://www.inexledger.com';
  }
}

function resolveRequestedPageName(requestPath) {
  const normalizedPath = String(requestPath || '')
    .toLowerCase()
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');

  if (!normalizedPath) {
    return 'landing';
  }

  const candidate = normalizedPath.startsWith('html/')
    ? normalizedPath.slice('html/'.length)
    : normalizedPath;
  const pageName = candidate.endsWith('.html')
    ? candidate.slice(0, -'.html'.length)
    : candidate;

  return htmlPageNames.includes(pageName) || V3_APP_PAGES.has(pageName) ? pageName : null;
}

function getNormalizedRequestHost(req) {
  const directHost = String(req.headers.host || '').trim();
  return directHost.split(',')[0].trim().toLowerCase();
}

function isOriginlessRequestAllowed(req) {
  if (!req.path.startsWith('/api/')) {
    return true;
  }

  if (SAFE_HTTP_METHODS.has(String(req.method || '').toUpperCase())) {
    return true;
  }

  return ORIGINLESS_API_WRITE_ALLOWLIST.has(req.path);
}

function resolveRequestId(req) {
  const incomingRequestId = String(req.get(REQUEST_ID_HEADER) || '').trim();
  if (SAFE_REQUEST_ID_PATTERN.test(incomingRequestId)) {
    return incomingRequestId;
  }

  return crypto.randomUUID();
}

function buildCorsOptions(req, callback) {
  const origin = String(req.headers.origin || '').trim();
  if (!origin) {
    if (isOriginlessRequestAllowed(req)) {
      return callback(null, { origin: false, credentials: true });
    }
    const error = new Error('Origin header required for this request.');
    error.status = 403;
    return callback(error);
  }

  if (ALLOWED_ORIGINS.indexOf(origin) !== -1) {
    return callback(null, { origin: true, credentials: true });
  }

  logWarn(`CORS: Blocked request from ${origin}`);
  const error = new Error('Not allowed by CORS');
  error.status = 403;
  return callback(error);
}

function isBlockedV2PageRequest(requestPath) {
  if (ENABLE_V2_BUSINESS) {
    return false;
  }

  const normalizedPath = String(requestPath || '')
    .toLowerCase()
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');

  if (!normalizedPath) {
    return false;
  }

  const candidate = normalizedPath.startsWith('html/')
    ? normalizedPath.slice('html/'.length)
    : normalizedPath;
  const pageName = candidate.endsWith('.html')
    ? candidate.slice(0, -'.html'.length)
    : candidate;

  return V2_HTML_PAGES.has(pageName);
}

function sendCanonicalPage(pageName, req, res) {
  const fileName = `${pageName}.html`;
  const filePath = path.join(htmlDir, fileName);
  setStaticAssetCacheHeaders(res, filePath);
  res.sendFile(filePath);
}

function sendFrontendV3App(_req, res, next) {
  const indexPath = path.join(frontendV3Dir, 'index.html');
  if (!fs.existsSync(indexPath)) {
    return next();
  }
  setStaticAssetCacheHeaders(res, indexPath);
  return res.sendFile(indexPath);
}

/* =========================================================
   CORS & SECURITY CONFIGURATION
   ========================================================= */
const ALLOWED_ORIGINS = [
  'https://inexledger.com',
  'https://www.inexledger.com',
  ...(process.env.NODE_ENV !== 'production'
    ? ['http://localhost:8080', 'http://localhost:5173', 'http://localhost:3000']
    : [])
];

logInfo('Server startup initialized');

const PORT = process.env.PORT || 8080;
const DB_RETRY_DELAY_MS = Number(process.env.DB_RETRY_DELAY_MS || 15000);
logInfo('Server port configured', { port: PORT });
logInfo('JWT secret configuration checked', { configured: !!process.env.JWT_SECRET });

let dbState = 'starting';
let dbLastError = null;
let dbInitPromise = null;

app.set('trust proxy', 1);

app.use((req, res, next) => {
  const requestId = resolveRequestId(req);
  req.id = requestId;
  req.requestId = requestId;
  res.setHeader(REQUEST_ID_HEADER, requestId);
  next();
});

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'"],
      imgSrc: ["'self'", 'data:', 'blob:'],
      connectSrc: ["'self'"],
      fontSrc: ["'self'", 'data:'],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      frameSrc: ["'none'"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"]
    }
  },
  frameguard: {
    action: 'deny'
  },
  referrerPolicy: {
    policy: 'same-origin'
  },
  hsts: process.env.NODE_ENV === "production"
    ? {
        maxAge: 31536000,
        includeSubDomains: true,
        preload: true
      }
    : false,
  permissionsPolicy: {
    features: {
      camera: ["'none'"],
      microphone: ["'none'"],
      geolocation: ["'none'"],
      payment: ["'self'"],
      usb: ["'none'"]
    }
  }
}));
app.use(cors(buildCorsOptions));

/* =========================================================
   MIDDLEWARE STACK
   ========================================================= */
app.use(cookieParser());
app.use(ensureCsrfCookie);

app.use((req, res, next) => {
  if ((req.method === 'GET' || req.method === 'HEAD') && !req.path.startsWith('/api/')) {
    const requestHost = getNormalizedRequestHost(req);
    if (requestHost === 'inexledger.com') {
      return res.redirect(301, `${resolveCanonicalAppOrigin()}${req.originalUrl || req.url || '/'}`);
    }
  }
  next();
});

app.use((req, res, next) => {
  if ((req.method === 'GET' || req.method === 'HEAD') && !req.path.startsWith('/api/')) {
    const legacyV3RedirectPath = getLegacyV3RedirectPath(req);
    if (legacyV3RedirectPath) {
      const queryIndex = String(req.originalUrl || '').indexOf('?');
      const query = queryIndex >= 0 ? String(req.originalUrl).slice(queryIndex) : '';
      return res.redirect(301, `${legacyV3RedirectPath}${query}`);
    }

    if (req.path === '/app-v3' || req.path.startsWith('/app-v3/')) {
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    }

    const pageName = resolveRequestedPageName(req.path);
    if (pageName && !INDEXABLE_PUBLIC_PAGES.has(pageName)) {
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    }
  }
  next();
});

for (const [legacyPath, nextPath] of LEGACY_HTML_REDIRECTS.entries()) {
  app.get(legacyPath, (req, res) => {
    res.redirect(302, nextPath);
  });
}

app.use((req, res, next) => {
  if (isBlockedV2PageRequest(req.path)) {
    return res.redirect(302, '/settings?feature=v2-business');
  }
  next();
});

for (const pageName of V3_APP_PAGES) {
  const canonicalPath = getCanonicalPagePath(pageName);
  app.get(canonicalPath, sendFrontendV3App);
  app.get(`/html/${pageName}`, (req, res) => {
    res.redirect(301, canonicalPath);
  });
  app.get(`/html/${pageName}.html`, (req, res) => {
    res.redirect(301, canonicalPath);
  });
  app.get(`/${pageName}.html`, (req, res) => {
    res.redirect(301, canonicalPath);
  });
}

app.get('/settings-mobile', (req, res) => {
  res.redirect(301, '/settings');
});
app.get('/html/settings-mobile', (req, res) => {
  res.redirect(301, '/settings');
});
app.get('/html/settings-mobile.html', (req, res) => {
  res.redirect(301, '/settings');
});
app.get('/settings-mobile.html', (req, res) => {
  res.redirect(301, '/settings');
});

for (const pageName of htmlPageNames) {
  if (!ENABLE_V2_BUSINESS && V2_HTML_PAGES.has(pageName)) {
    continue;
  }
  const canonicalPath = getCanonicalPagePath(pageName);

  if (V3_APP_PAGES.has(pageName)) {
    continue;
  }

  app.get(canonicalPath, (req, res) => {
    sendCanonicalPage(pageName, req, res);
  });
  app.get(`/html/${pageName}`, (req, res) => {
    res.redirect(301, canonicalPath);
  });
  app.get(`/html/${pageName}.html`, (req, res) => {
    res.redirect(301, canonicalPath);
  });
  app.get(`/${pageName}.html`, (req, res) => {
    res.redirect(301, canonicalPath);
  });
}
app.use('/api/billing/webhook', express.raw({ type: 'application/json' }));
app.use('/api/email/inbound', express.raw({ type: '*/*', limit: '256kb' }));
app.use('/api/support-email/inbound', express.raw({ type: '*/*', limit: '256kb' }));
app.use('/html', express.static(htmlDir, {
  index: false,
  setHeaders: setStaticAssetCacheHeaders
}));
app.use(express.static(publicDir, {
  index: false,
  setHeaders: setStaticAssetCacheHeaders
}));
// /app-v3 page hosts are redirected in middleware above; static still serves /app-v3/assets.
app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: false, limit: '100kb' }));
app.use('/api', (req, res, next) => {
  const rateLimiting = getRateLimiterHealth();
  if (rateLimiting.required && !rateLimiting.available) {
    return res.status(503).json({
      error: 'Service temporarily unavailable due to rate limiting requirements.'
    });
  }
  if (dbState === 'failed') {
    return res.status(503).json({
      error: 'Service unavailable due to a database initialization error. Please contact support.',
      database: { state: dbState }
    });
  }
  if (dbState !== 'ready') {
    return res.status(503).json({
      error: 'Service starting up. Please try again shortly.',
      database: { state: dbState }
    });
  }
  if (!globalLimiter) {
    globalLimiter = createGlobalLimiter();
  }
  return globalLimiter(req, res, next);
});

/* =========================================================
    SYSTEM ROUTES (HEALTH & STATIC)
    ========================================================= */

// Railway Deployment Healthcheck
app.get('/health', (req, res) => {
  const rateLimiting = getRateLimiterHealth();
  const receiptStorage = getReceiptStorageStatus();
  const health = buildHealthCheckResponse({
    dbState,
    rateLimiting,
    receiptStorage
  });
  res.status(health.statusCode).json(health.body);
});

app.get('/favicon.ico', (req, res) => {
  res.redirect(301, '/brand/inex-mark-color.svg?v=20260726a');
});

app.get('/favicon.svg', (req, res) => {
  res.redirect(301, '/brand/inex-mark-color.svg?v=20260726a');
});

app.get('/', sendFrontendV3App);

app.get('/index.html', (req, res) => {
  res.redirect(301, '/');
});

/* =========================================================
    API ROUTES
    ========================================================= */

// Transaction management
app.use('/api/transactions', transactionsRouter);
logInfo('MOUNTED: /api/transactions');

// Core auth and index routes
app.use('/api', routes);
logInfo('MOUNTED: /api (Core Routes)');

/* =========================================================
    404 & ERROR HANDLERS (must come after all routes)
    ========================================================= */

app.use((req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'Not found' });
  }

  return res.status(404).send(`
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Page not found | InEx Ledger</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <link rel="stylesheet" href="/css/app.css?v=20260725d" />
</head>
<body>
  <main class="auth-page">
    <section class="auth-card">
      <p class="eyebrow">404</p>
      <h1>Page not found</h1>
      <p>The page you’re looking for doesn’t exist or may have moved.</p>
      <div class="auth-actions">
        <a class="button button-primary" href="/">Go home</a>
        <a class="button button-secondary" href="/login">Sign in</a>
      </div>
    </section>
  </main>
</body>
</html>
  `);
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  logError('Unhandled error', {
    requestId: req.requestId,
    status,
    method: req.method,
    path: req.path,
    message: err.message,
    ...(err.code && { code: err.code }),
    ...(err.constraint && { constraint: err.constraint }),
    ...(req.user?.id && { userId: req.user.id }),
    ...(err.routeParams && { params: err.routeParams }),
    ...(process.env.NODE_ENV !== 'production' && { stack: err.stack })
  });
  const message = status < 500 || err.expose ? err.message : 'Internal server error';
  const responseFields =
    status < 500 && err.responseFields && typeof err.responseFields === 'object'
      ? err.responseFields
      : {};
  res.status(status).json({
    error: message,
    ...responseFields,
    ...(status >= 500 && req.requestId ? { requestId: req.requestId } : {})
  });
});

/* =========================================================
    SERVER INITIALIZATION
    ========================================================= */

let server;

async function initializeDatabaseWithRetry() {
  if (dbInitPromise) return dbInitPromise;

  dbInitPromise = (async () => {
    while (true) {
      try {
        await initDatabase();
        dbState = 'ready';
        dbLastError = null;
        logInfo('Database initialization completed.');
        return;
      } catch (err) {
        const message = err?.message || String(err);
        // Content-drift errors are programmer mistakes that will never self-heal
        // — retrying endlessly is pointless and noisy.
        if (err instanceof MigrationContentDriftError) {
          dbState = 'failed';
          dbLastError = message;
          logError('Database initialization failed with a non-retryable error. Manual intervention required.', { message });
          throw err;
        }
        dbState = 'retrying';
        dbLastError = message;
        logError('Database initialization failed. Retrying after delay.', { message, retryDelayMs: DB_RETRY_DELAY_MS });
        await new Promise((resolve) => setTimeout(resolve, DB_RETRY_DELAY_MS));
      }
    }
  })();

  return dbInitPromise;
}

async function startServer() {
  initializeRateLimiterProtection();
  initializeReceiptStorage();

  await initializeDatabaseWithRetry();

  // Existing template row locks and unique occurrence keys serialize replicas.
  const { processDueRecurringTransactions } = require("./services/recurringTransactionsService.js");
  const { getSubscriptionSnapshotForBusiness, hasFeatureAccess } = require("./services/subscriptionService.js");
  const { FEATURE_KEYS } = require("./config/planCatalog.js");
  async function scheduleDueEntries() {
    try {
      const { rows } = await require("./db.js").pool.query(
        `SELECT DISTINCT business_id FROM recurring_transactions
          WHERE active AND schedule_confirmed AND deleted_at IS NULL AND next_run_date <= CURRENT_DATE
            AND (end_date IS NULL OR next_run_date <= end_date)`
      );
      for (const { business_id } of rows) {
        try {
          const plan = await getSubscriptionSnapshotForBusiness(business_id);
          if (hasFeatureAccess(plan, FEATURE_KEYS.RECURRING_TRANSACTIONS)) {
            await processDueRecurringTransactions(business_id);
          }
        } catch (error) {
          logError("Recurring posting failed", { business_id, message: error.message });
        }
      }
    } catch (error) {
      logError("Recurring schedule lookup failed", { message: error.message });
    } finally {
      setTimeout(scheduleDueEntries, 15 * 60 * 1000).unref();
    }
  }
  void scheduleDueEntries();
  async function maintainLedger() {
    try {
      await require("./services/ledgerMaintenance").drain();
      await require("./routes/billing.routes").deliverBillingNotices();
    } catch (error) {
      logError("Ledger maintenance will retry", { message: error.message });
    } finally {
      setTimeout(maintainLedger, 60000).unref();
    }
  }
  void maintainLedger();

  server = app.listen(PORT, () => {
    logInfo(`API running on port ${PORT}`);
  });
}

function shutdown(signal) {
  logWarn(`${signal} received, shutting down gracefully.`);
  if (server) {
    server.close(() => {
      logInfo('HTTP server closed.');
      process.exit(0);
    });
    return;
  }
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

if (require.main === module) {
  startServer().catch((err) => {
    dbState = 'failed';
    dbLastError = err?.message || String(err);
    logError('Startup failed before HTTP server was opened.', { message: dbLastError });
    process.exit(1);
  });
}

module.exports = {
  app,
  startServer,
  resolveCanonicalAppOrigin,
  resolveRequestedPageName,
  getCanonicalPagePath,
  buildCorsOptions,
  isOriginlessRequestAllowed,
  __test: {
    getDbState: () => dbState,
    getDbLastError: () => dbLastError
  }
};
