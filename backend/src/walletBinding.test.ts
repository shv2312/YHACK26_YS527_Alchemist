process.env.NODE_ENV = 'test';
process.env.BLOCKCHAIN_MODE = 'mock';
process.env.FILE_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
process.env.JWT_SECRET = 'wallet_binding_test_jwt_secret_at_least_32_chars';

import assert from 'assert';
import crypto from 'crypto';
import bcrypt from 'bcrypt';
import { ethers } from 'ethers';
import { EXPECTED_CHAIN_ID, ZERO_ADDRESS } from './blockchain/RealBlockchainAdapter';
import {
  WALLET_BIND_ACTION,
  WALLET_CHALLENGE_TTL_MS,
  WalletBindingDbDelegate,
  WalletBindingError,
  createWalletBindChallenge,
  resolveRequestDomain,
  validateAndChecksumWallet,
  verifyAndConsumeWalletBind
} from './walletBinding';

interface MockUser {
  id: string;
  walletAddress: string | null;
}

interface MockChallengeRow {
  id: string;
  userId: string;
  nonce: string;
  createdAt: Date;
}

interface MockState {
  users: Map<string, MockUser>;
  assetCounts: Map<string, number>;
  challenges: Map<string, MockChallengeRow>;
  audits: Array<{ action: string; details: any }>;
  forceConsumeZero?: boolean;
  simulateP2002?: boolean;
}

function createMockDb(state: MockState): WalletBindingDbDelegate {
  const matchWallet = (actual: string | null, filter: any): boolean => {
    if (!filter) return true;
    if (typeof filter === 'string') return actual === filter;
    if (typeof filter.equals === 'string') {
      if (!actual) return false;
      return filter.mode === 'insensitive'
        ? actual.toLowerCase() === filter.equals.toLowerCase()
        : actual === filter.equals;
    }
    return true;
  };

  const makeDelegate = (): WalletBindingDbDelegate => ({
    user: {
      findUnique: async ({ where }: any) => {
        const u = state.users.get(where.id);
        return u ? { ...u } : null;
      },
      findFirst: async ({ where }: any) => {
        for (const u of state.users.values()) {
          if (where?.id?.not && u.id === where.id.not) continue;
          if (!matchWallet(u.walletAddress, where?.walletAddress)) continue;
          return { ...u };
        }
        return null;
      },
      update: async ({ where, data }: any) => {
        if (state.simulateP2002) {
          const err: any = new Error('Unique constraint failed');
          err.code = 'P2002';
          throw err;
        }
        const existing = state.users.get(where.id);
        if (!existing) throw new Error('User not found');
        const updated = { ...existing, ...data };
        state.users.set(where.id, updated);
        return { ...updated };
      }
    },
    asset: {
      count: async ({ where }: any) => state.assetCounts.get(where.ownerId) ?? 0
    },
    walletChallenge: {
      create: async ({ data }: any) => {
        const id = data.id || crypto.randomUUID();
        const row: MockChallengeRow = {
          id,
          userId: data.userId,
          nonce: data.nonce,
          createdAt: data.createdAt ?? new Date()
        };
        state.challenges.set(id, row);
        return { ...row };
      },
      findUnique: async ({ where }: any) => {
        const row = state.challenges.get(where.id);
        return row ? { ...row } : null;
      },
      deleteMany: async ({ where }: any) => {
        if (state.forceConsumeZero) {
          return { count: 0 };
        }
        let count = 0;
        for (const [id, row] of Array.from(state.challenges.entries())) {
          if (where.id && row.id !== where.id) continue;
          if (where.userId && row.userId !== where.userId) continue;
          if (where.nonce && row.nonce !== where.nonce) continue;
          state.challenges.delete(id);
          count++;
        }
        return { count };
      }
    },
    $transaction: async <T>(fn: (tx: WalletBindingDbDelegate) => Promise<T>): Promise<T> => {
      // Shallow rollback snapshot to mirror DB transaction semantics in tests.
      const usersSnap = new Map(Array.from(state.users.entries(), ([k, v]) => [k, { ...v }]));
      const challengesSnap = new Map(Array.from(state.challenges.entries(), ([k, v]) => [k, { ...v }]));
      try {
        return await fn(makeDelegate());
      } catch (err) {
        state.users = usersSnap;
        state.challenges = challengesSnap;
        throw err;
      }
    }
  });

  return makeDelegate();
}

async function runTests(): Promise<void> {
  console.log('====================================================');
  console.log('TRUEVAULT BCRYPT 6 & WALLET BINDING SECURITY TESTS');
  console.log('====================================================');

  // 1. Bcrypt 6 compatibility with legacy 5.x/bcryptjs $2b$10$ and $2a$10$ hashes
  const samplePassword = 'TrueVault!Admin#2026';
  const generatedHash = await bcrypt.hash(samplePassword, 10);
  assert(generatedHash.startsWith('$2b$10$'), 'bcrypt@6 hash must retain $2b$10$ prefix');
  assert.strictEqual(await bcrypt.compare(samplePassword, generatedHash), true);
  assert.strictEqual(await bcrypt.compare('WrongPassword123', generatedHash), false);
  assert.strictEqual(bcrypt.compareSync(samplePassword, generatedHash), true);
  // Pre-existing bcrypt 5.x ($2b$10$) & bcryptjs ($2a$10$) reference hashes for 'demo_password_123'
  const legacy2bHash = '$2b$10$N9qo8uLOickgx2ZMRZoMyeFSU9WSdTle45IOV/c2t1p9RGTFvOUy2';
  const legacy2aHash = '$2a$10$N9qo8uLOickgx2ZMRZoMyeFSU9WSdTle45IOV/c2t1p9RGTFvOUy2';
  assert.strictEqual(await bcrypt.compare('demo_password_123', legacy2bHash), true);
  assert.strictEqual(await bcrypt.compare('demo_password_123', legacy2aHash), true);
  assert.strictEqual(await bcrypt.compare('incorrect', legacy2bHash), false);
  console.log('✓ 1. bcrypt@6.0.0 compatibility with $2b$10$ and $2a$10$ hashes verified (PASSED)');

  // 2. Wallet validation & domain resolution
  const signer = ethers.Wallet.createRandom();
  const otherSigner = ethers.Wallet.createRandom();
  assert.strictEqual(validateAndChecksumWallet(signer.address.toLowerCase()), signer.address);
  assert.throws(
    () => validateAndChecksumWallet(ZERO_ADDRESS),
    (err: any) => err instanceof WalletBindingError && err.statusCode === 400
  );
  assert.throws(
    () => validateAndChecksumWallet('0xnot-an-address'),
    (err: any) => err instanceof WalletBindingError && err.statusCode === 400
  );
  assert.strictEqual(
    resolveRequestDomain({ origin: 'https://truevault.netlify.app/roles', host: 'api.onrender.com' }),
    'truevault.netlify.app'
  );
  console.log('✓ 2. Zero-address rejection, EIP-55 checksumming, and domain normalization verified (PASSED)');

  // 3. Happy path: challenge creation + cryptographic signature verification + atomic consumption + audit log
  const baseNow = 1_780_000_000_000;
  const state: MockState = {
    users: new Map([
      ['user-1', { id: 'user-1', walletAddress: null }],
      ['user-2', { id: 'user-2', walletAddress: null }]
    ]),
    assetCounts: new Map([['user-1', 0]]),
    challenges: new Map(),
    audits: []
  };
  const db = createMockDb(state);
  const auditLogger = async (action: string, details?: any) => {
    state.audits.push({ action, details });
  };

  const challenge = await createWalletBindChallenge({
    userId: 'user-1',
    walletAddress: signer.address.toLowerCase(),
    domain: 'truevault.netlify.app',
    db,
    auditLogger,
    nowMs: baseNow
  });
  assert.strictEqual(challenge.action, WALLET_BIND_ACTION);
  assert.strictEqual(challenge.chainId, EXPECTED_CHAIN_ID);
  assert.strictEqual(challenge.walletAddress, signer.address);
  assert.strictEqual(state.challenges.size, 1);

  const validSig = await signer.signMessage(challenge.message);
  const bindResult = await verifyAndConsumeWalletBind({
    userId: 'user-1',
    challengeId: challenge.challengeId,
    walletAddress: signer.address,
    signature: validSig,
    domain: 'truevault.netlify.app',
    db,
    bcAdapter: { isVerified: async () => true },
    auditLogger,
    nowMs: baseNow + 10_000
  });
  assert.strictEqual(bindResult.walletAddress, signer.address);
  assert.strictEqual(bindResult.previousWallet, null);
  assert.strictEqual(bindResult.onChainVerified, true);
  assert.strictEqual(state.users.get('user-1')?.walletAddress, signer.address);
  assert.strictEqual(state.challenges.size, 0, 'Challenge must be deleted upon consumption');
  assert(state.audits.some((a) => a.action === 'WALLET_BIND_CHALLENGE_CREATED'));
  assert(state.audits.some((a) => a.action === 'WALLET_BOUND' && a.details.walletAddress === signer.address));
  console.log('✓ 3. Valid cryptographic wallet binding & audit trail verified (PASSED)');

  // 4. Replay attack prevention (sequential replay + concurrent deleteMany count:0 race)
  await assert.rejects(
    verifyAndConsumeWalletBind({
      userId: 'user-1',
      challengeId: challenge.challengeId,
      walletAddress: signer.address,
      signature: validSig,
      domain: 'truevault.netlify.app',
      db,
      auditLogger,
      nowMs: baseNow + 15_000
    }),
    (err: any) => err instanceof WalletBindingError && err.statusCode === 404
  );

  // Concurrent race simulation: deleteMany returns count: 0
  state.users.set('user-1', { id: 'user-1', walletAddress: null });
  const raceChallenge = await createWalletBindChallenge({
    userId: 'user-1',
    walletAddress: signer.address,
    domain: 'truevault.netlify.app',
    db,
    nowMs: baseNow
  });
  const raceSig = await signer.signMessage(raceChallenge.message);
  state.forceConsumeZero = true;
  await assert.rejects(
    verifyAndConsumeWalletBind({
      userId: 'user-1',
      challengeId: raceChallenge.challengeId,
      walletAddress: signer.address,
      signature: raceSig,
      domain: 'truevault.netlify.app',
      db,
      auditLogger,
      nowMs: baseNow + 1_000
    }),
    (err: any) => err instanceof WalletBindingError && err.statusCode === 409
  );
  assert.strictEqual(state.users.get('user-1')?.walletAddress, null, 'Failed atomic consume must not update wallet');
  state.forceConsumeZero = false;
  state.challenges.clear();
  console.log('✓ 4. Replay attack & atomic consumption race prevention verified (PASSED)');

  // 5. Expiration enforcement
  const expChallenge = await createWalletBindChallenge({
    userId: 'user-1',
    walletAddress: signer.address,
    domain: 'truevault.netlify.app',
    db,
    nowMs: baseNow
  });
  const expRow = state.challenges.get(expChallenge.challengeId)!;
  expRow.createdAt = new Date(baseNow);
  const expSig = await signer.signMessage(expChallenge.message);
  await assert.rejects(
    verifyAndConsumeWalletBind({
      userId: 'user-1',
      challengeId: expChallenge.challengeId,
      walletAddress: signer.address,
      signature: expSig,
      domain: 'truevault.netlify.app',
      db,
      auditLogger,
      nowMs: baseNow + WALLET_CHALLENGE_TTL_MS + 1
    }),
    (err: any) => err instanceof WalletBindingError && err.statusCode === 410
  );
  assert.strictEqual(state.challenges.size, 0, 'Expired challenge must be purged');
  console.log('✓ 5. Challenge expiration enforcement verified (PASSED)');

  // 6. Invalid signature, wrong signer, wrong user, and domain mismatch
  const secChallenge = await createWalletBindChallenge({
    userId: 'user-1',
    walletAddress: signer.address,
    domain: 'truevault.netlify.app',
    db,
    nowMs: baseNow
  });
  // 6a. Malformed signature
  await assert.rejects(
    verifyAndConsumeWalletBind({
      userId: 'user-1',
      challengeId: secChallenge.challengeId,
      walletAddress: signer.address,
      signature: '0x1234',
      domain: 'truevault.netlify.app',
      db,
      auditLogger,
      nowMs: baseNow + 1_000
    }),
    (err: any) => err instanceof WalletBindingError && err.statusCode === 400
  );
  // 6b. Wrong signer
  const wrongSignerSig = await otherSigner.signMessage(secChallenge.message);
  await assert.rejects(
    verifyAndConsumeWalletBind({
      userId: 'user-1',
      challengeId: secChallenge.challengeId,
      walletAddress: signer.address,
      signature: wrongSignerSig,
      domain: 'truevault.netlify.app',
      db,
      auditLogger,
      nowMs: baseNow + 1_000
    }),
    (err: any) => err instanceof WalletBindingError && err.statusCode === 401
  );
  // 6c. Domain mismatch
  const goodSigSec = await signer.signMessage(secChallenge.message);
  await assert.rejects(
    verifyAndConsumeWalletBind({
      userId: 'user-1',
      challengeId: secChallenge.challengeId,
      walletAddress: signer.address,
      signature: goodSigSec,
      domain: 'evil.example.com',
      db,
      auditLogger,
      nowMs: baseNow + 1_000
    }),
    (err: any) => err instanceof WalletBindingError && err.statusCode === 400
  );
  // 6d. Cross-user hijacking attempt
  await assert.rejects(
    verifyAndConsumeWalletBind({
      userId: 'user-2',
      challengeId: secChallenge.challengeId,
      walletAddress: signer.address,
      signature: goodSigSec,
      domain: 'truevault.netlify.app',
      db,
      auditLogger,
      nowMs: baseNow + 1_000
    }),
    (err: any) => err instanceof WalletBindingError && err.statusCode === 404
  );
  assert.strictEqual(state.users.get('user-1')?.walletAddress, null);
  state.challenges.clear();
  console.log('✓ 6. Invalid signature, wrong signer, domain mismatch & cross-user rejection verified (PASSED)');

  // 7. Duplicate wallet prevention (case-insensitive + P2002 fallback)
  state.users.set('user-1', { id: 'user-1', walletAddress: signer.address });
  await assert.rejects(
    createWalletBindChallenge({
      userId: 'user-2',
      walletAddress: signer.address.toLowerCase(),
      domain: 'truevault.netlify.app',
      db,
      nowMs: baseNow
    }),
    (err: any) => err instanceof WalletBindingError && err.statusCode === 409
  );
  // P2002 race mapping on update
  state.users.set('user-1', { id: 'user-1', walletAddress: null });
  const p2002Challenge = await createWalletBindChallenge({
    userId: 'user-1',
    walletAddress: signer.address,
    domain: 'truevault.netlify.app',
    db,
    nowMs: baseNow
  });
  const p2002Sig = await signer.signMessage(p2002Challenge.message);
  state.simulateP2002 = true;
  await assert.rejects(
    verifyAndConsumeWalletBind({
      userId: 'user-1',
      challengeId: p2002Challenge.challengeId,
      walletAddress: signer.address,
      signature: p2002Sig,
      domain: 'truevault.netlify.app',
      db,
      nowMs: baseNow + 1_000
    }),
    (err: any) => err instanceof WalletBindingError && err.statusCode === 409
  );
  state.simulateP2002 = false;
  state.challenges.clear();
  console.log('✓ 7. Duplicate wallet & P2002 unique-constraint conflict rejection verified (PASSED)');

  // 8. Existing asset ownership guard
  state.users.set('user-1', { id: 'user-1', walletAddress: signer.address });
  state.assetCounts.set('user-1', 2);
  await assert.rejects(
    createWalletBindChallenge({
      userId: 'user-1',
      walletAddress: otherSigner.address,
      domain: 'truevault.netlify.app',
      db,
      nowMs: baseNow
    }),
    (err: any) => err instanceof WalletBindingError && err.statusCode === 409
  );
  // Re-confirming the SAME wallet while assets exist is still permitted
  const sameChallenge = await createWalletBindChallenge({
    userId: 'user-1',
    walletAddress: signer.address,
    domain: 'truevault.netlify.app',
    db,
    nowMs: baseNow
  });
  const sameSig = await signer.signMessage(sameChallenge.message);
  const sameRes = await verifyAndConsumeWalletBind({
    userId: 'user-1',
    challengeId: sameChallenge.challengeId,
    walletAddress: signer.address,
    signature: sameSig,
    domain: 'truevault.netlify.app',
    db,
    nowMs: baseNow + 1_000
  });
  assert.strictEqual(sameRes.walletAddress, signer.address);
  console.log('✓ 8. Existing asset ownership rebind guard verified (PASSED)');

  console.log('ALL BCRYPT 6 & WALLET BINDING TESTS PASSED!');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
