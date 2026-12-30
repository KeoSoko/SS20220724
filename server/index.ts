import express, { type Request, Response, NextFunction } from "express";
import path from "path";
import { registerRoutes, startDeferredPaystackWebhookReplayWorker } from "./routes";
import { setupVite, serveStatic, log } from "./vite";
import { azureStorage } from "./azure-storage";
import {
  initializeSubscriptionPlans,
  startSubscriptionBackgroundWorkers,
} from "./subscription-plans-seeder";
import { runBillingIntegrityMigration } from "./billing-integrity-migration";
import { initializeDatabase } from "./db";
import { startBackgroundExportWorker } from "./background-export-service";
import { startAccountBlobCleanupWorker } from "./account-blob-cleanup-worker";
import { startLifecycleEmailWorker } from "./lifecycle-email-scheduler";
import { createRequestBodyParser } from "./request-body-parser";
import { createApiRateLimiter } from "./api-rate-limit";

const app = express();

type StartupState = 'starting' | 'ready' | 'failed';
let startupState: StartupState = 'starting';
let startupError: string | undefined;

const BUILD_TIME = Date.now().toString();

const isProduction = process.env.NODE_ENV === 'production';

const parseEnvInt = (value: string | undefined, fallback: number): number => {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

// Production-safe defaults (overridable via env vars)
const DEFAULT_BODY_LIMIT = process.env.DEFAULT_BODY_LIMIT || '1mb';
const UPLOAD_BODY_LIMIT = process.env.UPLOAD_BODY_LIMIT || '25mb';
const REQUEST_TIMEOUT_MS = parseEnvInt(process.env.REQUEST_TIMEOUT_MS, isProduction ? 30_000 : 120_000);
const RATE_LIMIT_WINDOW_MS = parseEnvInt(process.env.RATE_LIMIT_WINDOW_MS, 15 * 60 * 1000);

const AUTH_RATE_LIMIT_MAX = parseEnvInt(process.env.RATE_LIMIT_AUTH_MAX, isProduction ? 20 : 200);
const UPLOAD_RATE_LIMIT_MAX = parseEnvInt(process.env.RATE_LIMIT_UPLOAD_MAX, isProduction ? 60 : 300);
const SEARCH_RATE_LIMIT_MAX = parseEnvInt(process.env.RATE_LIMIT_SEARCH_MAX, isProduction ? 120 : 500);
const GENERAL_RATE_LIMIT_MAX = parseEnvInt(process.env.RATE_LIMIT_GENERAL_MAX, isProduction ? 400 : 2000);

app.use((req, res, next) => {
  req.setTimeout(REQUEST_TIMEOUT_MS);
  res.setTimeout(REQUEST_TIMEOUT_MS);

  const abortController = new AbortController();
  (req as Request & { abortSignal?: AbortSignal }).abortSignal = abortController.signal;

  const timeoutHandle = setTimeout(() => {
    abortController.abort(new Error('Request timed out'));
    if (!res.headersSent) {
      res.status(408).json({
        message: 'Request timed out. Please try again.',
        timeoutMs: REQUEST_TIMEOUT_MS,
      });
    }
  }, REQUEST_TIMEOUT_MS);

  const cleanup = () => clearTimeout(timeoutHandle);
  req.on('aborted', cleanup);
  req.on('close', cleanup);
  res.on('close', cleanup);
  res.on('finish', cleanup);

  next();
});

app.use(createApiRateLimiter({
  windowMs: RATE_LIMIT_WINDOW_MS,
  auth: AUTH_RATE_LIMIT_MAX,
  upload: UPLOAD_RATE_LIMIT_MAX,
  search: SEARCH_RATE_LIMIT_MAX,
  general: GENERAL_RATE_LIMIT_MAX,
}));

// Security: CORS configuration
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', process.env.NODE_ENV === 'production' ? 'https://yourdomain.com' : '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization');
  res.header('Access-Control-Allow-Credentials', 'true');
  if (req.method === 'OPTIONS') {
    res.sendStatus(200);
  } else {
    next();
  }
});

app.use(createRequestBodyParser(DEFAULT_BODY_LIMIT, UPLOAD_BODY_LIMIT));
// Configure MIME types for static files
app.use((req, res, next) => {
  // Set correct MIME types for JavaScript files
  if (req.path.endsWith('.js')) {
    res.setHeader('Content-Type', 'application/javascript');
  } else if (req.path.endsWith('.mjs')) {
    res.setHeader('Content-Type', 'application/javascript');
  } else if (req.path.endsWith('.css')) {
    res.setHeader('Content-Type', 'text/css');
  } else if (req.path.endsWith('.json')) {
    res.setHeader('Content-Type', 'application/json');
  } else if (req.path.endsWith('.html')) {
    res.setHeader('Content-Type', 'text/html');
  } else if (req.path.endsWith('.png')) {
    res.setHeader('Content-Type', 'image/png');
  } else if (req.path.endsWith('.jpg') || req.path.endsWith('.jpeg')) {
    res.setHeader('Content-Type', 'image/jpeg');
  } else if (req.path.endsWith('.gif')) {
    res.setHeader('Content-Type', 'image/gif');
  } else if (req.path.endsWith('.svg')) {
    res.setHeader('Content-Type', 'image/svg+xml');
  }
  next();
});

// Serve assetlinks.json for Android PWA verification (MUST be before express.static!)
app.get('/.well-known/assetlinks.json', (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.sendFile(path.resolve(process.cwd(), 'public/.well-known/assetlinks.json'));
});

// Serve static files from attached_assets directory
app.use('/attached_assets', express.static('attached_assets'));

// Profile photos retain their existing URLs. Receipts are served by an authenticated API route.
app.use('/uploads/profiles', express.static('uploads/profiles'));
app.use('/uploads/receipts', (_req, res) => {
  res.set('Cache-Control', 'private, no-store').sendStatus(404);
});

// Serve sw.js and clear-cache.html BEFORE static middleware to ensure no-cache headers
app.get('/sw.js', (req, res) => {
  res.setHeader('Content-Type', 'application/javascript');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.sendFile(path.resolve(process.cwd(), 'public/sw.js'));
});

app.get('/clear-cache.html', (req, res) => {
  res.setHeader('Content-Type', 'text/html');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.sendFile(path.resolve(process.cwd(), 'public/clear-cache.html'));
});

// Serve static files from public directory (logos, icons, etc.)
app.use(express.static('public'));

// Explicitly serve manifest.json from public directory
app.get('/manifest.json', (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.sendFile(path.resolve(process.cwd(), 'public/manifest.json'));
});

app.use('/favicon.ico', express.static('public/favicon.ico'));

app.use((req, res, next) => {
  const start = Date.now();
  const path = req.path;
  let capturedJsonResponse: Record<string, any> | undefined = undefined;

  const originalResJson = res.json;
  res.json = function (bodyJson, ...args) {
    capturedJsonResponse = bodyJson;
    return originalResJson.apply(res, [bodyJson, ...args]);
  };

  res.on("finish", () => {
    const duration = Date.now() - start;
    if (path.startsWith("/api")) {
      let logLine = `${req.method} ${path} ${res.statusCode} in ${duration}ms`;
      // Receipt refresh bodies contain private signed access links.
      const normalizedPath = path.toLowerCase().replace(/\/+$/, "");
      if (capturedJsonResponse && !normalizedPath.endsWith("/refresh-image-url")) {
        logLine += ` :: ${JSON.stringify(capturedJsonResponse)}`;
      }

      if (logLine.length > 80) {
        logLine = logLine.slice(0, 79) + "…";
      }

      log(logLine);
    }
  });

  next();
});

// Replit probes `/` while the container is still starting. Keep that liveness
// probe responsive while preventing real traffic from reaching services that
// have not finished their required initialization yet.
app.use((req, res, next) => {
  if (startupState === 'ready') {
    return next();
  }

  const isHealthProbe = req.path === '/' || req.path === '/api/health';
  if (isHealthProbe && (req.method === 'GET' || req.method === 'HEAD')) {
    if (startupState === 'failed') {
      return res.status(500).json({ status: 'failed', error: startupError });
    }

    res.setHeader('Retry-After', '2');
    return res.status(200).json({ status: 'starting' });
  }

  res.setHeader('Retry-After', '2');
  return res.status(503).json({
    status: startupState,
    message: 'Application initialization is still in progress',
  });
});

(async () => {
  // Error logging endpoints for monitoring
  app.post('/api/log-error', (req: Request, res: Response) => {
    try {
      const errorData = req.body;
      const timestamp = new Date().toISOString();
      
      // Log to console with structured format
      console.error(`[CLIENT ERROR] ${timestamp}`, {
        message: errorData.message,
        url: errorData.url,
        userId: errorData.userId,
        username: errorData.username,
        component: errorData.component,
        type: errorData.type,
        userAgent: errorData.userAgent
      });
      
      // In production, you would send this to a logging service like:
      // - Sentry
      // - LogRocket
      // - DataDog
      // - CloudWatch
      
      res.status(200).json({ received: true });
    } catch (error) {
      console.error('Failed to log client error:', error);
      res.status(500).json({ error: 'Failed to log error' });
    }
  });

  app.post('/api/log-performance', (req: Request, res: Response) => {
    try {
      const performanceData = req.body;
      const timestamp = new Date().toISOString();
      
      console.log(`[PERFORMANCE] ${timestamp}`, {
        metric: performanceData.metric,
        value: performanceData.value,
        url: performanceData.url,
        userId: performanceData.userId,
        context: performanceData.context
      });
      
      res.status(200).json({ received: true });
    } catch (error) {
      console.error('Failed to log performance data:', error);
      res.status(500).json({ error: 'Failed to log performance' });
    }
  });

  // Build version endpoint — used by PWA to detect new deployments and auto-update
  // Must be registered before registerRoutes to avoid the /api/* catch-all
  app.get('/api/version', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.json({ version: BUILD_TIME });
  });

  // Register API routes
  const server = await registerRoutes(app);

  // Setup static file serving and client routes
  if (app.get("env") === "development") {
    await setupVite(app, server);
  } else {
    serveStatic(app);
  }

  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    const status = err.status || err.statusCode || 500;
    const message = err.message || "Internal Server Error";

    // Log server errors for monitoring
    console.error(`[SERVER ERROR] ${new Date().toISOString()}`, {
      status,
      message,
      stack: err.stack,
      url: _req.url,
      method: _req.method,
      userAgent: _req.get('User-Agent')
    });

    res.status(status).json({ message });
    throw err;
  });

  const port = parseInt(process.env.PORT || '5000', 10);
  server.listen({
    port,
    host: "0.0.0.0",
    reusePort: true,
  }, () => {
    log(`serving on port ${port}`);
  });

  try {
    // Azure is optional: degraded storage must not prevent the application from
    // starting, matching the existing production behavior.
    try {
      await azureStorage.initialize();
      log("Azure Storage initialized successfully", "azure");
    } catch (error) {
      log(`Warning: Azure Storage initialization failed: ${error}`, "azure");
    }

    // Required database work must own the pool before recurring jobs start.
    const databaseReady = await initializeDatabase();
    if (!databaseReady) {
      throw new Error("Database connection failed after startup retries");
    }

    // These database-backed initialization steps remain required. Application
    // traffic stays gated until both complete successfully.
    await initializeSubscriptionPlans();
    await runBillingIntegrityMigration();
    startupState = 'ready';
    log("Application initialization completed", "startup");

    // Workers are optional after readiness. A synchronous startup failure in
    // one worker is contained and cannot take the application back down.
    const workers: Array<[string, () => void]> = [
      ['subscription background workers', startSubscriptionBackgroundWorkers],
      ['deferred Paystack webhook replay', startDeferredPaystackWebhookReplayWorker],
      ['background export worker', startBackgroundExportWorker],
      ['account blob cleanup worker', startAccountBlobCleanupWorker],
      ['lifecycle email worker', startLifecycleEmailWorker],
    ];
    for (const [name, start] of workers) {
      try {
        start();
      } catch (error) {
        log(`Unable to start ${name}: ${error}`, "startup");
      }
    }
  } catch (error) {
    startupState = 'failed';
    startupError = error instanceof Error ? error.message : String(error);
    console.error('[STARTUP ERROR] Required initialization failed', error);
  }
})();
