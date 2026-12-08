process.env.NODE_ENV = 'test';
process.env.BLOCKCHAIN_MODE = 'mock';
process.env.FILE_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
process.env.JWT_SECRET = 'startup_test_jwt_secret_key_at_least_32_chars';

import assert from 'assert';
import crypto from 'crypto';
import { ethers } from 'ethers';
import jwt from 'jsonwebtoken';
import {
  DEFAULT_RPC_HTTP_TIMEOUT_MS,
  RealBlockchainAdapter,
  createJsonRpcProvider
} from './blockchain/RealBlockchainAdapter';
import {
  authenticateToken,
  getJwtSecret,
  rehydrateRevokedTokensOnStartup,
  requireRole
} from './auth';
import {
  StartupReadinessState,
  createStartupReadinessMiddleware,
  getStartupReadinessState,
  runStartupInitialization,
  setStartupReadinessStateForTest,
  verifyBlockchainStartup
} from './server';
import { StartupTimeoutError, sanitizeStartupError } from './timeout';

function createMockResponse() {
  const res: any = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    body: undefined as any,
    setHeader(name: string, value: string) {
      this.headers[name.toLowerCase()] = value;
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: any) {
      this.body = payload;
      return this;
    }
  };
  return res;
}

async function runTests(): Promise<void> {
  console.log('====================================================');
  console.log('TRUEVAULT STARTUP TIMEOUT & READINESS TESTS');
  console.log('====================================================');

  // 1. Explicit ethers v6 FetchRequest HTTP timeout (8-10s bound)
  const provider = createJsonRpcProvider('https://eth-sepolia.example.invalid/v2/test-key');
  const conn = (provider as any)._getConnection();
  assert.strictEqual(
    conn.timeout,
    DEFAULT_RPC_HTTP_TIMEOUT_MS,
    'Default JsonRpcProvider FetchRequest timeout must equal DEFAULT_RPC_HTTP_TIMEOUT_MS'
  );
  assert(
    DEFAULT_RPC_HTTP_TIMEOUT_MS >= 8000 && DEFAULT_RPC_HTTP_TIMEOUT_MS <= 10000,
    'DEFAULT_RPC_HTTP_TIMEOUT_MS must be bounded between 8000 and 10000 ms'
  );
  const customProvider = createJsonRpcProvider('http://127.0.0.1:8545', 8500);
  assert.strictEqual((customProvider as any)._getConnection().timeout, 8500);
  provider.destroy();
  customProvider.destroy();
  console.log('✓ 1. Ethers v6 FetchRequest bounded HTTP timeout verified (PASSED)');

  // 2. Startup error sanitization never leaks secrets or credentials
  const leakyErr = new Error(
    'Failed connecting postgres://postgres:SuperSecretDbPass!@db.example.com:5432/postgres and https://eth-sepolia.g.alchemy.com/v2/alchemySecret123 Bearer myBearerTok eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjMifQ.signaturePart123 key=0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
  );
  const sanitized = sanitizeStartupError(leakyErr);
  assert(!sanitized.includes('SuperSecretDbPass'), 'Sanitized error must redact DB password');
  assert(!sanitized.includes('alchemySecret123'), 'Sanitized error must redact RPC API key');
  assert(!sanitized.includes('myBearerTok'), 'Sanitized error must redact Bearer token');
  assert(!sanitized.includes('eyJhbGciOi'), 'Sanitized error must redact JWT');
  assert(
    !sanitized.includes('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'),
    'Sanitized error must redact 64-hex private key'
  );
  console.log('✓ 2. Startup error sanitization verified (PASSED)');

  // 3. Successful blockchain + DB startup initialization
  const stateOk: StartupReadinessState = {
    status: 'initializing',
    blockchainReady: false,
    databaseReady: false,
    failedStep: null,
    startedAt: new Date().toISOString(),
    completedAt: null
  };
  let verifyCalled = false;
  let bgTasksTriggered = false;
  const okOutcome = await runStartupInitialization({
    mode: 'real',
    stateTarget: stateOk,
    blockchainTimeoutMs: 500,
    databaseTimeoutMs: 500,
    adapter: {
      verifyNetwork: async () => 11155111,
      verifyStartupReadiness: async () => {
        verifyCalled = true;
      }
    },
    rehydrateTokensFn: async () => 3,
    onReadyBackgroundTasks: () => {
      bgTasksTriggered = true;
    }
  });
  assert.strictEqual(verifyCalled, true, 'verifyStartupReadiness must run in real mode');
  assert.strictEqual(okOutcome.ok, true);
  assert.strictEqual(stateOk.status, 'ready');
  assert.strictEqual(stateOk.blockchainReady, true);
  assert.strictEqual(stateOk.databaseReady, true);
  assert.strictEqual(stateOk.failedStep, null);
  assert.strictEqual(bgTasksTriggered, true);
  console.log('✓ 3. Successful blockchain + database initialization verified (PASSED)');

  // 4. Existing RealBlockchainAdapter role/balance readiness check failure still fails closed
  const fakeContract: any = {
    getAddress: async () => '0x47F583021Ed9146b0cE6D71E842ab5B4E77A5ad5',
    VERIFIER_ROLE: async () => '0x' + '11'.repeat(32),
    OFFICIAL_ROLE: async () => '0x' + '22'.repeat(32),
    DEFAULT_ADMIN_ROLE: async () => '0x' + '00'.repeat(32),
    hasRole: async () => false
  };
  const fakeProvider: any = {
    getNetwork: async () => ({ chainId: 11155111n }),
    getCode: async () => '0x60806040',
    getBalance: async () => 1000n
  };
  const realAdapterMissingRole = new RealBlockchainAdapter(
    'https://eth-sepolia.example.invalid',
    '0x47F583021Ed9146b0cE6D71E842ab5B4E77A5ad5',
    '0x' + 'ab'.repeat(32),
    { provider: fakeProvider }
  );
  (realAdapterMissingRole as any).contract = fakeContract;
  assert.strictEqual(
    realAdapterMissingRole.getSignerAddress(),
    new ethers.Wallet('0x' + 'ab'.repeat(32)).address,
    'Signer address must be derived from privateKey'
  );
  const roleFailState: StartupReadinessState = {
    status: 'initializing',
    blockchainReady: false,
    databaseReady: false,
    failedStep: null,
    startedAt: new Date().toISOString(),
    completedAt: null
  };
  const roleFailOutcome = await runStartupInitialization({
    mode: 'real',
    adapter: realAdapterMissingRole,
    stateTarget: roleFailState,
    rehydrateTokensFn: async () => 0,
    onReadyBackgroundTasks: () => {
      throw new Error('Background tasks must not run on failed startup');
    }
  });
  assert.strictEqual(roleFailOutcome.ok, false);
  assert.strictEqual(roleFailState.status, 'failed');
  assert.strictEqual(roleFailState.failedStep, 'blockchain');
  console.log('✓ 4. Existing role verification failure still fails closed (PASSED)');

  // 5. Blockchain RPC timeout test (verifyBlockchainStartup + runStartupInitialization)
  const rpcTimeoutState: StartupReadinessState = {
    status: 'initializing',
    blockchainReady: false,
    databaseReady: false,
    failedStep: null,
    startedAt: new Date().toISOString(),
    completedAt: null
  };
  const tRpcStart = Date.now();
  await assert.rejects(
    () =>
      verifyBlockchainStartup(
        {
          verifyNetwork: async () => 11155111,
          verifyStartupReadiness: () => new Promise<void>(() => {})
        },
        'real',
        45
      ),
    (err: any) => err instanceof StartupTimeoutError && err.message.includes('timed out')
  );
  const rpcTimeoutOutcome = await runStartupInitialization({
    mode: 'real',
    stateTarget: rpcTimeoutState,
    blockchainTimeoutMs: 45,
    adapter: {
      verifyNetwork: async () => 11155111,
      verifyStartupReadiness: () => new Promise<void>(() => {})
    },
    rehydrateTokensFn: async () => 0,
    onReadyBackgroundTasks: () => {
      throw new Error('Background tasks must not run on RPC timeout');
    }
  });
  assert(Date.now() - tRpcStart < 2000, 'RPC timeout must abort promptly');
  assert.strictEqual(rpcTimeoutOutcome.ok, false);
  assert.strictEqual(rpcTimeoutState.status, 'failed');
  assert.strictEqual(rpcTimeoutState.failedStep, 'blockchain');
  assert.strictEqual(rpcTimeoutState.blockchainReady, false);
  console.log('✓ 5. Blockchain RPC timeout fails closed promptly (PASSED)');

  // 6. Database rehydration timeout + Prisma disconnect cleanup + fail-closed state
  let disconnectCalled = false;
  let rejectLateQuery: ((err: Error) => void) | null = null;
  const dbTimeoutState: StartupReadinessState = {
    status: 'initializing',
    blockchainReady: false,
    databaseReady: false,
    failedStep: null,
    startedAt: new Date().toISOString(),
    completedAt: null
  };
  await assert.rejects(
    () =>
      rehydrateRevokedTokensOnStartup({
        timeoutMs: 40,
        dbFactory: () => ({
          auditEvent: {
            findMany: () =>
              new Promise<any[]>((_resolve, reject) => {
                rejectLateQuery = reject;
              })
          },
          $disconnect: async () => {
            disconnectCalled = true;
          }
        })
      }),
    (err: any) => err instanceof StartupTimeoutError && err.message.includes('timed out')
  );
  assert.strictEqual(disconnectCalled, true, 'Timeout must call $disconnect on owned database client');
  // Simulate late rejection after timeout to confirm no unhandled promise crash occurs
  if (rejectLateQuery) {
    (rejectLateQuery as (err: Error) => void)(new Error('Late DB disconnect error'));
  }

  let dbDisconnectDuringInit = false;
  const dbFailOutcome = await runStartupInitialization({
    mode: 'real',
    stateTarget: dbTimeoutState,
    blockchainTimeoutMs: 200,
    databaseTimeoutMs: 40,
    adapter: {
      verifyNetwork: async () => 11155111,
      verifyStartupReadiness: async () => {}
    },
    rehydrateTokensFn: (ms) =>
      rehydrateRevokedTokensOnStartup({
        timeoutMs: ms,
        dbFactory: () => ({
          auditEvent: { findMany: () => new Promise<any[]>(() => {}) },
          $disconnect: async () => {
            dbDisconnectDuringInit = true;
          }
        })
      }),
    onReadyBackgroundTasks: () => {
      throw new Error('Background tasks must not run on DB timeout');
    }
  });
  assert.strictEqual(dbDisconnectDuringInit, true);
  assert.strictEqual(dbFailOutcome.ok, false);
  assert.strictEqual(dbTimeoutState.status, 'failed');
  assert.strictEqual(dbTimeoutState.blockchainReady, true);
  assert.strictEqual(dbTimeoutState.databaseReady, false);
  assert.strictEqual(dbTimeoutState.failedStep, 'database');
  console.log('✓ 6. Database rehydration timeout + cleanup + fail-closed verified (PASSED)');

  // 7. Startup readiness middleware blocks protected routes & returns 503 for /api/health until ready
  let gatedState: StartupReadinessState = {
    status: 'initializing',
    blockchainReady: false,
    databaseReady: false,
    failedStep: null,
    startedAt: new Date().toISOString(),
    completedAt: null
  };
  const gateMiddleware = createStartupReadinessMiddleware(() => gatedState);

  for (const status of ['initializing', 'failed'] as const) {
    gatedState = { ...gatedState, status };
    let nextCalledProtected = false;
    const resProtected = createMockResponse();
    gateMiddleware({ path: '/api/assets' } as any, resProtected, () => {
      nextCalledProtected = true;
    });
    assert.strictEqual(nextCalledProtected, false, `Protected route must NOT pass while ${status}`);
    assert.strictEqual(resProtected.statusCode, 503);
    assert.strictEqual(resProtected.body.status, status);

    let nextCalledHealth = false;
    const resHealth = createMockResponse();
    gateMiddleware({ path: '/api/health' } as any, resHealth, () => {
      nextCalledHealth = true;
    });
    assert.strictEqual(nextCalledHealth, false, `/api/health must short-circuit with 503 while ${status}`);
    assert.strictEqual(resHealth.statusCode, 503);
    assert.strictEqual(resHealth.body.status, status);
  }

  gatedState = { ...gatedState, status: 'ready', blockchainReady: true, databaseReady: true };
  let nextCalledWhenReady = false;
  gateMiddleware({ path: '/api/assets' } as any, createMockResponse(), () => {
    nextCalledWhenReady = true;
  });
  assert.strictEqual(nextCalledWhenReady, true, 'Protected route must proceed once status is ready');
  console.log('✓ 7. Readiness middleware 503 gate & ready transition verified (PASSED)');

  // 8. Global app readiness helper + existing auth / revoked-token / RBAC preservation
  const originalGlobalState = getStartupReadinessState();
  try {
    setStartupReadinessStateForTest({ status: 'initializing', blockchainReady: false, databaseReady: false });
    const appGate = createStartupReadinessMiddleware();
    const blockedRes = createMockResponse();
    let appGatePassed = false;
    appGate({ path: '/api/assets' } as any, blockedRes, () => {
      appGatePassed = true;
    });
    assert.strictEqual(appGatePassed, false);
    assert.strictEqual(blockedRes.statusCode, 503);

    // Rehydrate one revoked jti via mock DB and verify authenticateToken still rejects it when ready
    const revokedJti = crypto.randomUUID();
    const activeJti = crypto.randomUUID();
    const futureExp = Math.floor(Date.now() / 1000) + 3600;
    const restored = await rehydrateRevokedTokensOnStartup({
      db: {
        auditEvent: {
          findMany: async () => [{ details: JSON.stringify({ jti: revokedJti, exp: futureExp }) }]
        }
      }
    });
    assert.strictEqual(restored, 1);

    setStartupReadinessStateForTest({ status: 'ready', blockchainReady: true, databaseReady: true, failedStep: null });
    const revokedToken = jwt.sign(
      { id: 'u1', username: 'owner1', role: 'OWNER', jti: revokedJti },
      getJwtSecret(),
      { expiresIn: '1h' }
    );
    const activeToken = jwt.sign(
      { id: 'u1', username: 'owner1', role: 'OWNER', jti: activeJti },
      getJwtSecret(),
      { expiresIn: '1h' }
    );

    const noAuthRes = createMockResponse();
    authenticateToken({ headers: {} } as any, noAuthRes, () => {
      throw new Error('Missing auth token should fail');
    });
    assert.strictEqual(noAuthRes.statusCode, 401);

    const badJwtRes = createMockResponse();
    authenticateToken({ headers: { authorization: 'Bearer invalid.jwt.value' } } as any, badJwtRes, () => {
      throw new Error('Invalid JWT should fail');
    });
    assert.strictEqual(badJwtRes.statusCode, 403);

    const revokedRes = createMockResponse();
    authenticateToken({ headers: { authorization: `Bearer ${revokedToken}` } } as any, revokedRes, () => {
      throw new Error('Revoked JWT should fail');
    });
    assert.strictEqual(revokedRes.statusCode, 401);

    const validReq: any = { headers: { authorization: `Bearer ${activeToken}` } };
    const validRes = createMockResponse();
    let authedNext = false;
    authenticateToken(validReq, validRes, () => {
      authedNext = true;
    });
    assert.strictEqual(authedNext, true);
    assert.strictEqual(validReq.user.role, 'OWNER');

    let ownerAllowed = false;
    requireRole(['OWNER', 'ADMIN'])(validReq, createMockResponse(), () => {
      ownerAllowed = true;
    });
    assert.strictEqual(ownerAllowed, true);

    const adminOnlyRes = createMockResponse();
    requireRole(['ADMIN'])(validReq, adminOnlyRes, () => {
      throw new Error('OWNER must not pass ADMIN role guard');
    });
    assert.strictEqual(adminOnlyRes.statusCode, 403);
    console.log('✓ 8. Auth, revoked-token rehydration, and RBAC preservation verified (PASSED)');
  } finally {
    setStartupReadinessStateForTest(originalGlobalState);
  }

  console.log('====================================================');
  console.log('ALL STARTUP TIMEOUT & READINESS TESTS PASSED!');
  console.log('====================================================');
}

runTests().catch((err) => {
  console.error('STARTUP TEST FAILED:', err);
  process.exit(1);
});
