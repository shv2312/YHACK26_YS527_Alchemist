import crypto from 'crypto';
import { PrismaClient } from '@prisma/client';
import { ethers } from 'ethers';
import { EXPECTED_CHAIN_ID, ZERO_ADDRESS, ETH_ADDRESS_REGEX } from './blockchain/RealBlockchainAdapter';

export const WALLET_CHALLENGE_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const WALLET_BIND_ACTION = 'BIND_WALLET';
export const WALLET_SIGNATURE_REGEX = /^0x[a-fA-F0-9]{130}$/;

export class WalletBindingError extends Error {
  public readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'WalletBindingError';
    this.statusCode = statusCode;
  }
}

export interface WalletChallengeEnvelope {
  v: 1;
  action: typeof WALLET_BIND_ACTION;
  userId: string;
  walletAddress: string;
  domain: string;
  chainId: number;
  nonce: string;
  issuedAt: string;
  expiresAt: number;
}

export interface WalletBindingDbDelegate {
  user: {
    findUnique: (args: any) => Promise<any>;
    findFirst: (args: any) => Promise<any>;
    update: (args: any) => Promise<any>;
  };
  asset: {
    count: (args: any) => Promise<number>;
  };
  walletChallenge: {
    create: (args: any) => Promise<any>;
    findUnique: (args: any) => Promise<any>;
    deleteMany: (args: any) => Promise<{ count: number }>;
  };
  $transaction?: <T>(fn: (tx: WalletBindingDbDelegate) => Promise<T>) => Promise<T>;
}

const defaultPrisma = new PrismaClient();

export function validateAndChecksumWallet(rawWallet: unknown, fieldLabel: string = 'walletAddress'): string {
  if (typeof rawWallet !== 'string' || !rawWallet.trim()) {
    throw new WalletBindingError(400, `${fieldLabel} is required.`);
  }
  const trimmed = rawWallet.trim();
  if (!ETH_ADDRESS_REGEX.test(trimmed)) {
    throw new WalletBindingError(
      400,
      `Invalid ${fieldLabel}: expected 0x followed by 40 hexadecimal characters.`
    );
  }
  let checksummed: string;
  try {
    checksummed = ethers.getAddress(trimmed);
  } catch {
    throw new WalletBindingError(400, `Invalid ${fieldLabel}: failed Ethereum EIP-55 checksum validation.`);
  }
  if (checksummed === ZERO_ADDRESS) {
    throw new WalletBindingError(400, `${fieldLabel} cannot be the zero address (${ZERO_ADDRESS}).`);
  }
  return checksummed;
}

export function resolveRequestDomain(headers?: Record<string, string | string[] | undefined>): string {
  const originHeader = Array.isArray(headers?.origin) ? headers?.origin[0] : headers?.origin;
  if (typeof originHeader === 'string' && originHeader.trim()) {
    try {
      const parsed = new URL(originHeader.trim());
      if (parsed.host) {
        return parsed.host.toLowerCase();
      }
    } catch {
      // Fall back to Host header below.
    }
  }
  const hostHeader = Array.isArray(headers?.host) ? headers?.host[0] : headers?.host;
  if (typeof hostHeader === 'string' && hostHeader.trim()) {
    const sanitized = hostHeader.trim().toLowerCase().replace(/[\r\n\s]/g, '');
    if (sanitized.length > 0 && sanitized.length <= 253) {
      return sanitized;
    }
  }
  return 'truevault.app';
}

export function formatWalletBindMessage(payload: WalletChallengeEnvelope): string {
  return [
    'TrueVault Wallet Binding Confirmation',
    '',
    `Action: ${payload.action}`,
    `Domain: ${payload.domain}`,
    `Chain ID: ${payload.chainId}`,
    `Account ID: ${payload.userId}`,
    `Wallet Address: ${payload.walletAddress}`,
    `Nonce: ${payload.nonce}`,
    `Issued At: ${payload.issuedAt}`,
    `Expires At: ${new Date(payload.expiresAt).toISOString()}`
  ].join('\n');
}

export function parseWalletChallengeEnvelope(rawNonceField: unknown): WalletChallengeEnvelope | null {
  if (typeof rawNonceField !== 'string' || !rawNonceField.trim()) {
    return null;
  }
  try {
    const parsed = JSON.parse(rawNonceField);
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.v !== 1 || parsed.action !== WALLET_BIND_ACTION) return null;
    if (typeof parsed.userId !== 'string' || !parsed.userId.trim()) return null;
    if (typeof parsed.walletAddress !== 'string' || !ETH_ADDRESS_REGEX.test(parsed.walletAddress)) return null;
    if (parsed.walletAddress === ZERO_ADDRESS) return null;
    if (typeof parsed.domain !== 'string' || !parsed.domain.trim()) return null;
    if (parsed.chainId !== EXPECTED_CHAIN_ID) return null;
    if (typeof parsed.nonce !== 'string' || !/^[a-f0-9]{64}$/.test(parsed.nonce)) return null;
    if (typeof parsed.issuedAt !== 'string' || !parsed.issuedAt.trim()) return null;
    if (typeof parsed.expiresAt !== 'number' || !Number.isFinite(parsed.expiresAt)) return null;
    return parsed as WalletChallengeEnvelope;
  } catch {
    return null;
  }
}

async function runTransaction<T>(
  db: WalletBindingDbDelegate,
  fn: (tx: WalletBindingDbDelegate) => Promise<T>
): Promise<T> {
  if (typeof db.$transaction === 'function') {
    return db.$transaction(fn);
  }
  return fn(db);
}

/**
 * Generates a single-use, domain/chain/user/wallet-bound challenge stored in WalletChallenge.
 */
export async function createWalletBindChallenge(params: {
  userId: string;
  walletAddress: string;
  domain: string;
  action?: string;
  db?: WalletBindingDbDelegate;
  auditLogger?: (action: string, details?: any) => Promise<any>;
  nowMs?: number;
}): Promise<{
  challengeId: string;
  walletAddress: string;
  action: typeof WALLET_BIND_ACTION;
  chainId: number;
  domain: string;
  message: string;
  expiresAt: string;
}> {
  const { userId, walletAddress, domain, action, auditLogger } = params;
  const db = params.db ?? (defaultPrisma as unknown as WalletBindingDbDelegate);
  const nowMs = params.nowMs ?? Date.now();

  if (action !== undefined && action !== WALLET_BIND_ACTION) {
    throw new WalletBindingError(400, `Unsupported wallet challenge action: ${action}`);
  }

  const checksummedWallet = validateAndChecksumWallet(walletAddress);
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { id: true, walletAddress: true }
  });
  if (!user) {
    throw new WalletBindingError(404, 'Authenticated user account not found.');
  }

  // Fail fast if another account already holds this wallet address.
  const duplicateOwner = await db.user.findFirst({
    where: {
      id: { not: userId },
      walletAddress: { equals: checksummedWallet, mode: 'insensitive' }
    },
    select: { id: true }
  });
  if (duplicateOwner) {
    throw new WalletBindingError(409, 'This wallet address is already bound to another TrueVault account.');
  }

  const ownedAssetCount = await db.asset.count({
    where: {
      ownerId: userId,
      status: { in: ['CONFIRMED', 'PENDING', 'DEMO'] }
    }
  });
  if (
    ownedAssetCount > 0 &&
    typeof user.walletAddress === 'string' &&
    user.walletAddress.trim().length > 0 &&
    user.walletAddress.trim().toLowerCase() !== checksummedWallet.toLowerCase()
  ) {
    throw new WalletBindingError(
      409,
      'Cannot bind a new wallet while existing verified or pending assets belong to your current wallet address.'
    );
  }

  const envelope: WalletChallengeEnvelope = {
    v: 1,
    action: WALLET_BIND_ACTION,
    userId,
    walletAddress: checksummedWallet,
    domain: domain.trim().toLowerCase(),
    chainId: EXPECTED_CHAIN_ID,
    nonce: crypto.randomBytes(32).toString('hex'),
    issuedAt: new Date(nowMs).toISOString(),
    expiresAt: nowMs + WALLET_CHALLENGE_TTL_MS
  };

  // Clear older unused challenges for this user before issuing a fresh single-use challenge.
  await db.walletChallenge.deleteMany({ where: { userId } });
  const created = await db.walletChallenge.create({
    data: {
      userId,
      nonce: JSON.stringify(envelope),
      createdAt: new Date(nowMs)
    }
  });

  if (auditLogger) {
    await auditLogger('WALLET_BIND_CHALLENGE_CREATED', {
      userId,
      walletAddress: checksummedWallet,
      challengeId: created.id,
      chainId: EXPECTED_CHAIN_ID,
      domain: envelope.domain
    });
  }

  return {
    challengeId: created.id,
    walletAddress: checksummedWallet,
    action: WALLET_BIND_ACTION,
    chainId: EXPECTED_CHAIN_ID,
    domain: envelope.domain,
    message: formatWalletBindMessage(envelope),
    expiresAt: new Date(envelope.expiresAt).toISOString()
  };
}

/**
 * Verifies cryptographic wallet signature against a single-use challenge, enforces expiration,
 * domain/chain/user/wallet binding, asset ownership safety, duplicate prevention, and consumes atomically.
 */
export async function verifyAndConsumeWalletBind(params: {
  userId: string;
  challengeId: string;
  walletAddress: string;
  signature: string;
  domain: string;
  db?: WalletBindingDbDelegate;
  bcAdapter?: { isVerified: (wallet: string) => Promise<boolean> };
  auditLogger?: (action: string, details?: any) => Promise<any>;
  nowMs?: number;
}): Promise<{
  walletAddress: string;
  previousWallet: string | null;
  onChainVerified: boolean | null;
}> {
  const { userId, challengeId, walletAddress, signature, domain, bcAdapter, auditLogger } = params;
  const db = params.db ?? (defaultPrisma as unknown as WalletBindingDbDelegate);
  const nowMs = params.nowMs ?? Date.now();

  if (typeof challengeId !== 'string' || !challengeId.trim()) {
    throw new WalletBindingError(400, 'challengeId is required.');
  }
  const cleanChallengeId = challengeId.trim();
  const checksummedWallet = validateAndChecksumWallet(walletAddress);

  if (typeof signature !== 'string' || !WALLET_SIGNATURE_REGEX.test(signature.trim())) {
    if (auditLogger) {
      await auditLogger('WALLET_BIND_REJECTED', {
        userId,
        walletAddress: checksummedWallet,
        reason: 'Malformed signature'
      });
    }
    throw new WalletBindingError(400, 'Invalid cryptographic wallet signature format.');
  }
  const cleanSignature = signature.trim();

  const row = await db.walletChallenge.findUnique({
    where: { id: cleanChallengeId }
  });
  if (!row || row.userId !== userId) {
    if (auditLogger) {
      await auditLogger('WALLET_BIND_REJECTED', {
        userId,
        walletAddress: checksummedWallet,
        challengeId: cleanChallengeId,
        reason: 'Challenge not found or account mismatch'
      });
    }
    throw new WalletBindingError(404, 'Wallet challenge not found, expired, or already consumed.');
  }

  const envelope = parseWalletChallengeEnvelope(row.nonce);
  if (!envelope) {
    throw new WalletBindingError(400, 'Stored wallet challenge payload is invalid.');
  }

  if (
    envelope.userId !== userId ||
    envelope.walletAddress.toLowerCase() !== checksummedWallet.toLowerCase() ||
    envelope.domain !== domain.trim().toLowerCase() ||
    envelope.chainId !== EXPECTED_CHAIN_ID
  ) {
    if (auditLogger) {
      await auditLogger('WALLET_BIND_REJECTED', {
        userId,
        walletAddress: checksummedWallet,
        challengeId: cleanChallengeId,
        reason: 'Challenge binding mismatch (user, wallet, domain, or chainId)'
      });
    }
    throw new WalletBindingError(400, 'Wallet challenge does not match requested wallet, account, domain, or Sepolia network.');
  }

  const createdMs = row.createdAt instanceof Date ? row.createdAt.getTime() : new Date(row.createdAt).getTime();
  const effectiveExpiresAt = Math.min(envelope.expiresAt, createdMs + WALLET_CHALLENGE_TTL_MS);
  if (nowMs > effectiveExpiresAt) {
    await db.walletChallenge.deleteMany({ where: { id: cleanChallengeId, userId } });
    if (auditLogger) {
      await auditLogger('WALLET_BIND_REJECTED', {
        userId,
        walletAddress: checksummedWallet,
        challengeId: cleanChallengeId,
        reason: 'Challenge expired'
      });
    }
    throw new WalletBindingError(410, 'Wallet binding challenge has expired. Request a new challenge.');
  }

  const expectedMessage = formatWalletBindMessage(envelope);
  let recoveredSigner: string;
  try {
    recoveredSigner = ethers.verifyMessage(expectedMessage, cleanSignature);
  } catch {
    if (auditLogger) {
      await auditLogger('WALLET_BIND_REJECTED', {
        userId,
        walletAddress: checksummedWallet,
        challengeId: cleanChallengeId,
        reason: 'Signature recovery error'
      });
    }
    throw new WalletBindingError(401, 'Invalid cryptographic wallet signature.');
  }

  if (recoveredSigner.toLowerCase() !== checksummedWallet.toLowerCase()) {
    if (auditLogger) {
      await auditLogger('WALLET_BIND_REJECTED', {
        userId,
        walletAddress: checksummedWallet,
        challengeId: cleanChallengeId,
        reason: 'Recovered signer mismatch'
      });
    }
    throw new WalletBindingError(401, 'Wallet signature verification failed: signer does not control the target wallet.');
  }

  let previousWallet: string | null = null;
  try {
    await runTransaction(db, async (tx) => {
      const user = await tx.user.findUnique({
        where: { id: userId },
        select: { id: true, walletAddress: true }
      });
      if (!user) {
        throw new WalletBindingError(404, 'Authenticated user account not found.');
      }

      previousWallet = user.walletAddress ?? null;

      const ownedAssetCount = await tx.asset.count({
        where: {
          ownerId: userId,
          status: { in: ['CONFIRMED', 'PENDING', 'DEMO'] }
        }
      });
      if (
        ownedAssetCount > 0 &&
        previousWallet &&
        previousWallet.trim().length > 0 &&
        previousWallet.trim().toLowerCase() !== checksummedWallet.toLowerCase()
      ) {
        throw new WalletBindingError(
          409,
          'Cannot rebind wallet: existing verified or pending assets belong to your current wallet address.'
        );
      }

      const existingOwner = await tx.user.findFirst({
        where: {
          id: { not: userId },
          walletAddress: { equals: checksummedWallet, mode: 'insensitive' }
        },
        select: { id: true }
      });
      if (existingOwner) {
        throw new WalletBindingError(409, 'This wallet address is already bound to another TrueVault account.');
      }

      // Atomically consume the single-use challenge row; prevents concurrent/replay submissions.
      const consumed = await tx.walletChallenge.deleteMany({
        where: {
          id: cleanChallengeId,
          userId,
          nonce: row.nonce
        }
      });
      if (!consumed || consumed.count !== 1) {
        throw new WalletBindingError(409, 'Wallet challenge has already been used or invalidated.');
      }

      await tx.user.update({
        where: { id: userId },
        data: { walletAddress: checksummedWallet }
      });
    });
  } catch (err: any) {
    if (err instanceof WalletBindingError) {
      if (auditLogger) {
        await auditLogger('WALLET_BIND_REJECTED', {
          userId,
          walletAddress: checksummedWallet,
          challengeId: cleanChallengeId,
          reason: err.message
        });
      }
      throw err;
    }
    if (err?.code === 'P2002') {
      throw new WalletBindingError(409, 'This wallet address is already bound to another TrueVault account.');
    }
    throw err;
  }

  let onChainVerified: boolean | null = null;
  if (bcAdapter && typeof bcAdapter.isVerified === 'function') {
    try {
      onChainVerified = Boolean(await bcAdapter.isVerified(checksummedWallet));
    } catch {
      onChainVerified = null;
    }
  }

  if (auditLogger) {
    await auditLogger('WALLET_BOUND', {
      userId,
      previousWallet,
      walletAddress: checksummedWallet,
      challengeId: cleanChallengeId,
      chainId: EXPECTED_CHAIN_ID,
      onChainVerified
    });
  }

  return {
    walletAddress: checksummedWallet,
    previousWallet,
    onChainVerified
  };
}
