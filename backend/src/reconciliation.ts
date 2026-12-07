import { PrismaClient } from '@prisma/client';
import { blockchainAdapter } from './blockchainAdapter';
import { logEvent } from './audit';
import { ethers } from 'ethers';

const prisma = new PrismaClient();

// Process-local mutex to prevent overlapping reconciliation runs within the same Node process (SEC-5C-04)
let isReconciling = false;

export function getIsReconciling(): boolean {
  return isReconciling;
}

export interface ReconciliationResult {
  checked: number;
  confirmed: number;
  failed: number;
  retained: number;
  skipped: boolean;
  reason?: string;
  details: Array<{ assetId: string; outcome: string; reason?: string }>;
}

export const DEFAULT_RECONCILIATION_THRESHOLD_MS = 10 * 60 * 1000; // 10 minutes
export const MIN_RECONCILIATION_THRESHOLD_MS = 1000; // 1 second
export const MAX_RECONCILIATION_THRESHOLD_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const DEFAULT_RECONCILIATION_BATCH = 20;
export const MIN_RECONCILIATION_BATCH = 1;
export const MAX_RECONCILIATION_BATCH = 100;

export class InvalidReconciliationOptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidReconciliationOptionError';
  }
}

function validateBoundedPositiveInteger(
  value: unknown,
  fieldName: string,
  min: number,
  max: number
): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    throw new InvalidReconciliationOptionError(
      `Invalid ${fieldName}: must be a finite integer between ${min} and ${max}.`
    );
  }
  if (value <= 0 || value < min || value > max) {
    throw new InvalidReconciliationOptionError(
      `Invalid ${fieldName}: must be between ${min} and ${max}.`
    );
  }
  return value;
}

export function validateReconciliationOptions(options?: {
  thresholdMs?: unknown;
  maxBatch?: unknown;
}): { thresholdMs: number; maxBatch: number } {
  let thresholdMs: number;
  if (options?.thresholdMs !== undefined) {
    thresholdMs = validateBoundedPositiveInteger(
      options.thresholdMs,
      'thresholdMs',
      MIN_RECONCILIATION_THRESHOLD_MS,
      MAX_RECONCILIATION_THRESHOLD_MS
    );
  } else {
    const rawEnvThreshold = process.env.PENDING_RECONCILIATION_THRESHOLD_MS;
    if (rawEnvThreshold !== undefined && rawEnvThreshold.trim() !== '') {
      const parsedEnv = Number(rawEnvThreshold.trim());
      thresholdMs = validateBoundedPositiveInteger(
        parsedEnv,
        'PENDING_RECONCILIATION_THRESHOLD_MS',
        MIN_RECONCILIATION_THRESHOLD_MS,
        MAX_RECONCILIATION_THRESHOLD_MS
      );
    } else {
      thresholdMs = DEFAULT_RECONCILIATION_THRESHOLD_MS;
    }
  }

  const maxBatch =
    options?.maxBatch !== undefined
      ? validateBoundedPositiveInteger(
          options.maxBatch,
          'maxBatch',
          MIN_RECONCILIATION_BATCH,
          MAX_RECONCILIATION_BATCH
        )
      : DEFAULT_RECONCILIATION_BATCH;

  return { thresholdMs, maxBatch };
}

/**
 * Safely reconciles stale PENDING assets after server interruptions.
 * - Identifies PENDING assets older than thresholdMs.
 * - Confirms on-chain state via blockchainAdapter.getOwner(asset.id).
 * - If on-chain mint exists and matches owner: marks CONFIRMED.
 * - If verified unminted on-chain: marks FAILED (allowing safe retry).
 * - If inconclusive: retains PENDING without modification.
 * - NEVER initiates automatic or duplicate on-chain minting.
 */
export async function reconcilePendingAssets(options?: {
  thresholdMs?: number;
  maxBatch?: number;
  bcAdapter?: {
    getHealth: () => Promise<string>;
    getOwner: (assetId: string) => Promise<string | null>;
  };
  db?: {
    asset: {
      findMany: (args: any) => Promise<any[]>;
      update: (args: any) => any;
    };
    chainOperation: {
      upsert: (args: any) => any;
    };
    $transaction: (ops: any[]) => Promise<any>;
  };
  auditLogger?: (action: string, details?: any) => Promise<any>;
}): Promise<ReconciliationResult> {
  const { thresholdMs, maxBatch } = validateReconciliationOptions(options);
  const adapter = options?.bcAdapter || blockchainAdapter;
  const db = options?.db || prisma;
  const auditFn = options?.auditLogger || logEvent;

  const result: ReconciliationResult = {
    checked: 0,
    confirmed: 0,
    failed: 0,
    retained: 0,
    skipped: false,
    details: []
  };

  // Concurrency Guard (SEC-5C-04): Prevent overlapping reconciliation in the same Node.js process
  if (isReconciling) {
    result.skipped = true;
    result.reason = 'Reconciliation already in progress in this process (process-local mutex active)';
    console.warn(`[Reconciliation] ${result.reason}`);
    return result;
  }

  isReconciling = true;
  try {
    // 1. Health check: avoid reconciling unless blockchain subsystem is explicitly ready or in mock mode
    try {
      const health = await adapter.getHealth();
      if (health !== 'AVAILABLE' && health !== 'MOCK') {
        result.skipped = true;
        result.reason = `Blockchain subsystem not ready (${health}) - reconciliation aborted to prevent erroneous state transitions`;
        console.warn(`[Reconciliation] ${result.reason}`);
        return result;
      }
    } catch (healthErr: any) {
      result.skipped = true;
      result.reason = `Blockchain health probe failed: ${healthErr.message}`;
      console.warn(`[Reconciliation] ${result.reason}`);
      return result;
    }

    // 2. Query stale PENDING assets bounded by maxBatch
    const cutoffTime = new Date(Date.now() - thresholdMs);
    let staleAssets;
    try {
      staleAssets = await db.asset.findMany({
        where: {
          status: 'PENDING',
          updatedAt: { lt: cutoffTime }
        },
        include: {
          owner: { select: { walletAddress: true } }
        },
        take: maxBatch
      });
    } catch (dbErr: any) {
      result.skipped = true;
      result.reason = `Database query failed during reconciliation: ${dbErr.message}`;
      console.warn(`[Reconciliation] ${result.reason}`);
      return result;
    }

    if (!staleAssets || staleAssets.length === 0) {
      return result;
    }

    result.checked = staleAssets.length;

    for (const asset of staleAssets) {
      try {
        // Check on-chain ownership
        const onChainOwner = await adapter.getOwner(asset.id);
        const expectedWallet = asset.owner?.walletAddress?.toLowerCase().trim();

        if (onChainOwner && expectedWallet && onChainOwner.toLowerCase() === expectedWallet) {
          // Case A: Positively verified as minted to owner
          // Compute deterministic tokenId from asset.id
          const tokenId = BigInt(ethers.keccak256(ethers.toUtf8Bytes(asset.id))).toString();

          await db.$transaction([
            db.asset.update({
              where: { id: asset.id },
              data: { status: 'CONFIRMED', nftTokenId: tokenId }
            }),
            db.chainOperation.upsert({
              where: { txHash: `reconciled_mint_${asset.id}` },
              update: { status: 'CONFIRMED' },
              create: {
                txHash: `reconciled_mint_${asset.id}`,
                status: 'CONFIRMED'
              }
            })
          ]);

          await auditFn('ASSET_RECONCILED_CONFIRMED', {
            assetId: asset.id,
            ownerWallet: onChainOwner,
            tokenId,
            reconciled: true
          });

          result.confirmed++;
          result.details.push({
            assetId: asset.id,
            outcome: 'CONFIRMED',
            reason: 'Verified on-chain ownership matches asset owner'
          });
        } else if (onChainOwner === null) {
          // Case B: Positively unminted on blockchain, and stale beyond threshold
          // Safely transition status from PENDING to FAILED so user/admin can retry via /retry-mint
          await db.asset.update({
            where: { id: asset.id },
            data: { status: 'FAILED' }
          });

          await auditFn('ASSET_RECONCILED_FAILED', {
            assetId: asset.id,
            reason: 'Stale pending timeout with verified unminted state on-chain',
            reconciled: true
          });

          result.failed++;
          result.details.push({
            assetId: asset.id,
            outcome: 'FAILED',
            reason: 'Verified unminted on blockchain; reset to FAILED for retry eligibility'
          });
        } else {
          // Case C: Inconclusive (e.g. onChainOwner belongs to someone else or unexpected state)
          // Retain PENDING - do not touch
          result.retained++;
          result.details.push({
            assetId: asset.id,
            outcome: 'RETAINED_PENDING',
            reason: 'On-chain owner does not match expected owner; manual review required'
          });
          await auditFn('ASSET_RECONCILIATION_INCONCLUSIVE', {
            assetId: asset.id,
            onChainOwner,
            expectedWallet
          });
        }
      } catch (assetErr: any) {
        console.error(`[Reconciliation] Error evaluating asset ${asset.id}:`, assetErr.message);
        result.retained++;
        result.details.push({ assetId: asset.id, outcome: 'ERROR', reason: assetErr.message });
      }
    }

    return result;
  } finally {
    isReconciling = false;
  }
}

export interface CursorWarmupResult {
  warmed: number;
  failed: number;
  skipped: boolean;
  reason?: string;
}

let isWarmingCursors = false;

/**
 * Non-blocking startup warm-up for real-mode permission event cursors.
 * Reads CONFIRMED assets (strictly read-only on PostgreSQL) and sequentially advances
 * persistent FILE_STORAGE_DIR/.permission-cursors checkpoints via adapter.getPermissions().
 */
export async function warmPermissionCursorsOnStartup(options?: {
  maxBatch?: number;
  mode?: string;
  bcAdapter?: {
    getHealth: () => Promise<string>;
    getPermissions: (assetId: string) => Promise<string[]>;
  };
  db?: {
    asset: {
      findMany: (args: any) => Promise<Array<{ id: string }>>;
    };
  };
}): Promise<CursorWarmupResult> {
  const mode = (options?.mode ?? process.env.BLOCKCHAIN_MODE ?? '').trim();
  const result: CursorWarmupResult = { warmed: 0, failed: 0, skipped: false };

  if (mode !== 'real') {
    result.skipped = true;
    result.reason = 'Permission cursor warm-up skipped in mock mode';
    return result;
  }

  if (isWarmingCursors) {
    result.skipped = true;
    result.reason = 'Permission cursor warm-up already in progress';
    return result;
  }

  const maxBatch =
    typeof options?.maxBatch === 'number' && Number.isInteger(options.maxBatch) && options.maxBatch >= 1
      ? Math.min(options.maxBatch, MAX_RECONCILIATION_BATCH)
      : DEFAULT_RECONCILIATION_BATCH;
  const adapter = options?.bcAdapter || blockchainAdapter;
  const db = options?.db || prisma;

  isWarmingCursors = true;
  try {
    const health = await adapter.getHealth();
    if (health !== 'AVAILABLE') {
      result.skipped = true;
      result.reason = `Blockchain subsystem not ready (${health}) - cursor warm-up deferred`;
      return result;
    }

    const confirmedAssets = await db.asset.findMany({
      where: { status: 'CONFIRMED' },
      select: { id: true },
      orderBy: { createdAt: 'desc' },
      take: maxBatch
    });

    for (const asset of Array.isArray(confirmedAssets) ? confirmedAssets : []) {
      try {
        await adapter.getPermissions(asset.id);
        result.warmed += 1;
      } catch (err: any) {
        result.failed += 1;
        console.warn(`[Permission Cursor Warmup] Deferred cursor warm-up for asset ${asset.id}: ${err?.message || 'unknown error'}`);
      }
    }

    return result;
  } catch (err: any) {
    result.skipped = true;
    result.reason = err?.message || 'Permission cursor warm-up failed';
    return result;
  } finally {
    isWarmingCursors = false;
  }
}
