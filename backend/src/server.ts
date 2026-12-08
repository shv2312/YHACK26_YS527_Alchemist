import 'dotenv/config';
import express from 'express';
import cors, { CorsOptions } from 'cors';
import router from './routes';
import { PrismaClient } from '@prisma/client';
import { validateStartupConfig } from './configValidator';
import { DEFAULT_AUTH_REHYDRATION_TIMEOUT_MS, rehydrateRevokedTokensOnStartup } from './auth';
import { blockchainAdapter, initializeBlockchainAdapter, IBlockchainAdapter, MockBlockchainAdapter } from './blockchainAdapter';
import { reconcilePendingAssets, warmPermissionCursorsOnStartup } from './reconciliation';
import { withTimeout, sanitizeStartupError } from './timeout';

export const DEFAULT_BLOCKCHAIN_STARTUP_TIMEOUT_MS = 10_000;

export type StartupLifecycleStatus = 'initializing' | 'ready' | 'failed';
export type StartupFailureStage = 'blockchain' | 'database' | 'rehydration';

export interface StartupReadinessState {
  status: StartupLifecycleStatus;
  blockchainReady: boolean;
  databaseReady: boolean;
  failedStep: StartupFailureStage | null;
  startedAt: string;
  completedAt: string | null;
}

const startupReadinessState: StartupReadinessState =
  process.env.NODE_ENV === 'test'
    ? {
        status: 'ready',
        blockchainReady: true,
        databaseReady: true,
        failedStep: null,
        startedAt: new Date().toISOString(),
        completedAt: new Date().toISOString()
      }
    : {
        status: 'initializing',
        blockchainReady: false,
        databaseReady: false,
        failedStep: null,
        startedAt: new Date().toISOString(),
        completedAt: null
      };

export function getStartupReadinessState(): StartupReadinessState {
  return { ...startupReadinessState };
}

export function setStartupReadinessStateForTest(partial: Partial<StartupReadinessState>): void {
  Object.assign(startupReadinessState, partial);
}

/**
 * Enforces fail-closed startup readiness: returns HTTP 503 for all API routes and
 * startup health probes until blockchain verification and revoked-token rehydration succeed.
 */
export function createStartupReadinessMiddleware(
  getState: () => StartupReadinessState = getStartupReadinessState
): express.RequestHandler {
  return (req, res, next) => {
    const state = getState();
    if (state.status === 'ready') {
      return next();
    }

    if (req.path === '/api/health' || req.path === '/health') {
      return res.status(503).json({
        status: state.status,
        timestamp: new Date().toISOString(),
        database: state.databaseReady ? 'ok' : state.status,
        blockchain: state.blockchainReady ? 'ok' : state.status
      });
    }

    return res.status(503).json({
      error:
        state.status === 'failed'
          ? 'Service unavailable: startup verification failed'
          : 'Service initializing, please retry shortly',
      status: state.status
    });
  };
}

// Execute early startup configuration validation
if (process.env.NODE_ENV !== 'test') {
  validateStartupConfig();
}

const app = express();
const PORT = process.env.PORT || 3000;

// Configure reverse proxy trust setting safely
export function configureTrustProxy(app: express.Application, trustProxyEnv?: string): void {
  if (trustProxyEnv === undefined || trustProxyEnv === null || trustProxyEnv.trim() === '') {
    app.set('trust proxy', false);
    return;
  }

  const trimmed = trustProxyEnv.trim();
  const lower = trimmed.toLowerCase();

  // Explicit false or 0 disables proxy trust
  if (lower === 'false' || lower === '0') {
    app.set('trust proxy', false);
    return;
  }

  // Explicit true or 1 enables defensive 1-hop reverse proxy trust
  if (lower === 'true' || lower === '1') {
    app.set('trust proxy', 1);
    return;
  }

  // Bounded numeric hop count (e.g. 2, 3 hops behind multiple load balancers/CDNs)
  const num = Number(trimmed);
  if (!isNaN(num) && Number.isInteger(num)) {
    if (num > 0 && num <= 10) {
      app.set('trust proxy', num);
      return;
    } else {
      console.warn(`[SECURITY WARNING] Invalid TRUST_PROXY hop count '${num}'. Must be an integer between 1 and 10. Defaulting to false.`);
      app.set('trust proxy', false);
      return;
    }
  }

  // Custom IP address, CIDR subnet, or comma-separated list
  try {
    app.set('trust proxy', trimmed);
  } catch (err: any) {
    console.warn(`[SECURITY WARNING] Invalid TRUST_PROXY configuration '${trimmed}'. Defaulting to false.`);
    app.set('trust proxy', false);
  }
}

configureTrustProxy(app, process.env.TRUST_PROXY);

// Disable Express fingerprinting header
app.disable('x-powered-by');

// Defensive HTTP Security Headers Middleware
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  
  // API Content Security Policy: JSON/data API disallows script execution or framing
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");

  if (process.env.NODE_ENV === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

// Configure CORS origin policy
export function getCorsOriginValidator(): (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => void {
  const isProduction = process.env.NODE_ENV === 'production';

  if (!isProduction) {
    // Development mode: permit local dev origins
    return (origin, callback) => {
      callback(null, true);
    };
  }

  // Production mode: strictly enforce explicitly configured origins from CORS_ORIGIN
  const rawOrigins = process.env.CORS_ORIGIN || '';
  const allowedOrigins = rawOrigins
    .split(',')
    .map(o => o.trim())
    .filter(o => o.length > 0);

  if (allowedOrigins.length === 0) {
    console.warn('[SECURITY WARNING] CORS_ORIGIN is not configured in production. Rejecting all cross-origin requests (fail-closed).');
  }

  return (origin, callback) => {
    // Allow non-browser requests (e.g. server-to-server or tools with no Origin header)
    if (!origin) {
      return callback(null, true);
    }

    if (allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      // Reject origin: passing false prevents Access-Control-Allow-Origin from being set
      callback(null, false);
    }
  };
}

const corsOptions: CorsOptions = {
  origin: getCorsOriginValidator(),
  optionsSuccessStatus: 200,
  credentials: true
};

app.use(cors(corsOptions));
app.use(createStartupReadinessMiddleware());
app.use(express.json());
app.use('/api', router);

// Error handling middleware
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (err.name === 'MulterError' || err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: 'File size exceeds the 50MB limit' });
  }
  // Log error stack internally
  console.error('[Internal Error]:', err.message);
  // Return consistent structured generic error, never leaking stack trace or secrets
  res.status(500).json({ error: 'Internal server error' });
});

/**
 * Verifies blockchain provider chain identity, contract bytecode, and relayer readiness at startup
 * in real blockchain mode. Fails closed on unavailable or incompatible setups (PRE-6F-Q-04)
 * and enforces a bounded startup timeout so stalled RPCs do not hang process initialization.
 */
export async function verifyBlockchainStartup(
  adapter: Pick<IBlockchainAdapter, 'verifyNetwork'> & { verifyStartupReadiness?: () => Promise<void> } = blockchainAdapter,
  mode: string | undefined = process.env.BLOCKCHAIN_MODE,
  timeoutMs: number = DEFAULT_BLOCKCHAIN_STARTUP_TIMEOUT_MS
): Promise<void> {
  if (mode !== 'real') {
    return;
  }
  const verificationPromise =
    typeof adapter.verifyStartupReadiness === 'function'
      ? adapter.verifyStartupReadiness()
      : adapter.verifyNetwork().then(() => undefined);

  await withTimeout(verificationPromise, timeoutMs, 'Blockchain startup verification');
}

/**
 * Rehydrates persisted DEMO/CONFIRMED assets, permission grants/revocations, and registered
 * identities into the in-memory MockBlockchainAdapter chronologically on startup so state
 * survives server restarts while keeping unknown tokens and unregistered identities fail-closed.
 */
export async function rehydrateMockAssetsOnStartup(
  deps: {
    db?: {
      asset: { findMany: (args: any) => Promise<any[]> };
      auditEvent?: { findMany: (args: any) => Promise<any[]> };
      $disconnect?: () => Promise<void>;
    };
    adapter?: MockBlockchainAdapter;
    mode?: string;
  } = {}
): Promise<void> {
  const mode = (deps.mode ?? process.env.BLOCKCHAIN_MODE ?? '').trim();
  if (mode !== 'mock') {
    return;
  }
  const adapter = deps.adapter ?? initializeBlockchainAdapter();
  if (!(adapter instanceof MockBlockchainAdapter)) {
    return;
  }
  const ownPrisma = !deps.db;
  const db = deps.db ?? new PrismaClient();
  try {
    const demoAssets = await db.asset.findMany({
      where: { status: { in: ['DEMO', 'CONFIRMED'] } },
      include: { owner: { select: { walletAddress: true } } }
    });
    const knownAssetIds = new Set<string>();
    for (const asset of demoAssets) {
      if (asset.fileHash && asset.nftTokenId) {
        adapter.seedMintedToken(
          asset.id,
          asset.owner?.walletAddress || '',
          asset.fileHash,
          asset.nftTokenId
        );
        knownAssetIds.add(asset.id);
      }
    }

    if (db.auditEvent?.findMany) {
      const replayEvents = await db.auditEvent.findMany({
        where: {
          action: { in: ['PERMISSION_GRANTED', 'PERMISSION_REVOKED', 'IDENTITY_REGISTERED'] }
        },
        orderBy: { timestamp: 'asc' }
      });

      for (const ev of replayEvents) {
        let parsed: any = null;
        if (typeof ev.details === 'string' && ev.details.trim().length > 0) {
          try {
            parsed = JSON.parse(ev.details);
          } catch {
            parsed = null;
          }
        }

        const resolvedAssetId =
          (typeof ev.assetId === 'string' && ev.assetId.trim()) ||
          (typeof parsed?.assetId === 'string' && parsed.assetId.trim()) ||
          null;

        if (ev.action === 'IDENTITY_REGISTERED' && typeof parsed?.walletAddress === 'string') {
          adapter.seedRegisteredIdentity(parsed.walletAddress);
        } else if (
          ev.action === 'PERMISSION_GRANTED' &&
          resolvedAssetId &&
          knownAssetIds.has(resolvedAssetId) &&
          typeof parsed?.granteeWallet === 'string'
        ) {
          adapter.seedGrantedPermission(resolvedAssetId, parsed.granteeWallet);
          if (parsed?.method === 'EIP712_PERMIT' && parsed?.nonce !== undefined && parsed?.nonce !== null) {
            try {
              adapter.seedTokenNonce(resolvedAssetId, BigInt(String(parsed.nonce)) + 1n);
            } catch {}
          }
        } else if (
          ev.action === 'PERMISSION_REVOKED' &&
          resolvedAssetId &&
          knownAssetIds.has(resolvedAssetId) &&
          typeof parsed?.revokedWallet === 'string'
        ) {
          adapter.seedRevokedPermission(resolvedAssetId, parsed.revokedWallet);
          if (parsed?.method === 'EIP712_PERMIT' && parsed?.nonce !== undefined && parsed?.nonce !== null) {
            try {
              adapter.seedTokenNonce(resolvedAssetId, BigInt(String(parsed.nonce)) + 1n);
            } catch {}
          }
        }
      }
    }
  } finally {
    if (ownPrisma && typeof db.$disconnect === 'function') {
      await db.$disconnect();
    }
  }
}

const HOST = '0.0.0.0';

export interface StartupInitializationDeps {
  mode?: string;
  adapter?: Pick<IBlockchainAdapter, 'verifyNetwork'> & { verifyStartupReadiness?: () => Promise<void> };
  blockchainTimeoutMs?: number;
  databaseTimeoutMs?: number;
  verifyBlockchainFn?: () => Promise<void>;
  rehydrateTokensFn?: (timeoutMs: number) => Promise<number>;
  rehydrateMockAssetsFn?: () => Promise<void>;
  onReadyBackgroundTasks?: () => void;
  stateTarget?: StartupReadinessState;
}

export interface StartupInitializationOutcome {
  ok: boolean;
  state: StartupReadinessState;
  errorMessage?: string;
}

function triggerPostStartupBackgroundTasks(): void {
  reconcilePendingAssets().catch(err => {
    console.warn('[Startup Reconciliation] Background reconciliation error:', sanitizeStartupError(err));
  });
  warmPermissionCursorsOnStartup().catch(err => {
    console.warn('[Permission Cursor Warmup] Background warmup error:', sanitizeStartupError(err));
  });
}

/**
 * Executes staged, bounded blockchain and database startup verification.
 * Transitions readiness state from 'initializing' to 'ready' only when all critical
 * security and network checks succeed; otherwise transitions to 'failed' (fail-closed).
 */
export async function runStartupInitialization(
  deps: StartupInitializationDeps = {}
): Promise<StartupInitializationOutcome> {
  const target = deps.stateTarget ?? startupReadinessState;
  const mode = (deps.mode ?? process.env.BLOCKCHAIN_MODE ?? '').trim() || 'unset';
  const blockchainTimeoutMs = deps.blockchainTimeoutMs ?? DEFAULT_BLOCKCHAIN_STARTUP_TIMEOUT_MS;
  const databaseTimeoutMs = deps.databaseTimeoutMs ?? DEFAULT_AUTH_REHYDRATION_TIMEOUT_MS;

  target.status = 'initializing';
  target.blockchainReady = false;
  target.databaseReady = false;
  target.failedStep = null;
  target.startedAt = new Date().toISOString();
  target.completedAt = null;

  console.log(`[Startup][Stage 1/3] Verifying blockchain readiness (mode=${mode}, timeout=${blockchainTimeoutMs}ms)...`);
  try {
    if (deps.verifyBlockchainFn) {
      await withTimeout(deps.verifyBlockchainFn(), blockchainTimeoutMs, 'Blockchain startup verification');
    } else {
      await verifyBlockchainStartup(deps.adapter, mode, blockchainTimeoutMs);
    }
    target.blockchainReady = true;
    console.log(`[Startup][Stage 1/3] Blockchain verification succeeded (mode=${mode}).`);
  } catch (err: any) {
    target.status = 'failed';
    target.failedStep = 'blockchain';
    target.completedAt = new Date().toISOString();
    const safeMsg = sanitizeStartupError(err);
    console.error(`[Startup ERROR][blockchain] ${safeMsg}`);
    return { ok: false, state: { ...target }, errorMessage: safeMsg };
  }

  console.log(`[Startup][Stage 2/3] Rehydrating revoked tokens from database (timeout=${databaseTimeoutMs}ms)...`);
  try {
    const restoredCount = deps.rehydrateTokensFn
      ? await withTimeout(deps.rehydrateTokensFn(databaseTimeoutMs), databaseTimeoutMs, 'Database revoked-token rehydration')
      : await rehydrateRevokedTokensOnStartup({ timeoutMs: databaseTimeoutMs });
    target.databaseReady = true;
    console.log(`[Startup][Stage 2/3] Revoked token rehydration succeeded (restored=${restoredCount}).`);
  } catch (err: any) {
    target.status = 'failed';
    target.failedStep = 'database';
    target.completedAt = new Date().toISOString();
    const safeMsg = sanitizeStartupError(err);
    console.error(`[Startup ERROR][database] Revoked token rehydration failed: ${safeMsg}`);
    return { ok: false, state: { ...target }, errorMessage: safeMsg };
  }

  if (mode === 'mock') {
    console.log(`[Startup][Stage 3/3] Rehydrating mock blockchain state from database (timeout=${databaseTimeoutMs}ms)...`);
    try {
      const mockPromise = deps.rehydrateMockAssetsFn
        ? deps.rehydrateMockAssetsFn()
        : rehydrateMockAssetsOnStartup({ mode });
      await withTimeout(mockPromise, databaseTimeoutMs, 'Mock asset rehydration');
      console.log('[Startup][Stage 3/3] Mock asset rehydration succeeded.');
    } catch (err: any) {
      target.status = 'failed';
      target.failedStep = 'rehydration';
      target.completedAt = new Date().toISOString();
      const safeMsg = sanitizeStartupError(err);
      console.error(`[Startup ERROR][rehydration] Mock asset rehydration failed: ${safeMsg}`);
      return { ok: false, state: { ...target }, errorMessage: safeMsg };
    }
  } else {
    console.log(`[Startup][Stage 3/3] Mock asset rehydration skipped (mode=${mode}).`);
  }

  target.status = 'ready';
  target.completedAt = new Date().toISOString();
  console.log('[Startup] All blockchain and database startup checks succeeded; API is READY.');

  if (deps.onReadyBackgroundTasks) {
    deps.onReadyBackgroundTasks();
  } else {
    triggerPostStartupBackgroundTasks();
  }

  return { ok: true, state: { ...target } };
}

if (process.env.NODE_ENV !== 'test') {
  console.log(`[Startup] Binding HTTP listener on http://${HOST}:${PORT} (readiness gate returns 503 until startup checks pass)...`);
  const server = app.listen(Number(PORT), HOST, () => {
    console.log(`TrueVault Backend listening on http://${HOST}:${PORT}`);
  });

  runStartupInitialization().then((outcome) => {
    if (!outcome.ok) {
      console.error(
        `FATAL: Startup verification failed at stage "${outcome.state.failedStep}": ${outcome.errorMessage || 'Unknown error'}`
      );
      const forceExitTimer = setTimeout(() => {
        process.exit(1);
      }, 1000);
      if (typeof forceExitTimer.unref === 'function') {
        forceExitTimer.unref();
      }
      server.close(() => {
        clearTimeout(forceExitTimer);
        process.exit(1);
      });
    }
  });
}

export { validateStartupConfig };
export default app;
