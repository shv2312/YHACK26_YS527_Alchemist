import { Router } from 'express';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { PrismaClient } from '@prisma/client';
import multer from 'multer';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { ethers } from 'ethers';
import { authenticateToken, AuthRequest, requireRole, getJwtSecret, revokeToken } from './auth';
import { logEvent } from './audit';
import { blockchainAdapter, IBlockchainAdapter } from './blockchainAdapter';
import { sanitizeBlockchainError, ZERO_ADDRESS } from './blockchain/RealBlockchainAdapter';
import { encryptFile, decryptFile, generateHash } from './crypto';
import { createRateLimiter, loginRateLimiter, uploadRateLimiter, walletBindRateLimiter } from './rateLimiter';
import { ensureStorageReady, storeEncryptedBlob, readEncryptedBlob, removeStoredBlob } from './storage';
import { reconcilePendingAssets, InvalidReconciliationOptionError } from './reconciliation';
import {
  WalletBindingError,
  createWalletBindChallenge,
  resolveRequestDomain,
  verifyAndConsumeWalletBind
} from './walletBinding';

const router = Router();
const prisma = new PrismaClient();

export const MAX_FILE_SIZE_BYTES = 50 * 1024 * 1024; // 50MB aligned with frontend

const upload = multer({ 
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE_BYTES }
});

const handleSingleUpload = (req: any, res: any, next: any) => {
  upload.single('file')(req, res, (err: any) => {
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ error: 'File size exceeds the 50MB limit' });
      }
      return res.status(400).json({ error: `Upload error: ${err.message}` });
    } else if (err) {
      return res.status(400).json({ error: err.message || 'File upload failed' });
    }
    next();
  });
};
ensureStorageReady();

export interface HealthCheckResult {
  statusCode: number;
  body: {
    status: string;
    timestamp: string;
    database: string;
    blockchain: string;
  };
}

/**
 * Executes a bounded health check evaluating PostgreSQL connectivity and blockchain adapter status.
 * Protects readiness probes from hanging indefinitely on stalled database connections.
 * Accepts optional query/adapter overrides for testing in isolated environments.
 */
export async function performHealthCheck(
  dbProbeFn: () => Promise<any> = () => prisma.$queryRaw`SELECT 1`,
  bcAdapter: { getHealth: () => Promise<string> } = blockchainAdapter,
  timeoutMs: number = 3000
): Promise<HealthCheckResult> {
  const timestamp = new Date().toISOString();
  let dbStatus = 'ok';
  let blockchainStatus = 'ok';
  let isHealthy = true;

  // 1. Read-only PostgreSQL connectivity check bounded by timeout
  let timer: NodeJS.Timeout | null = null;
  try {
    const probePromise = dbProbeFn();
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Database health probe timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });

    await Promise.race([probePromise, timeoutPromise]);
  } catch (dbErr: any) {
    dbStatus = 'error';
    isHealthy = false;
    console.error('[Health Check] Database connectivity check failed:', dbErr.message);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }

  // 2. Blockchain subsystem readiness check
  try {
    const bcHealth = await bcAdapter.getHealth();
    blockchainStatus = bcHealth;
    if (bcHealth !== 'AVAILABLE' && bcHealth !== 'MOCK') {
      isHealthy = false;
    }
  } catch (bcErr: any) {
    blockchainStatus = 'error';
    isHealthy = false;
    console.error('[Health Check] Blockchain health check failed:', bcErr.message);
  }

  const statusCode = isHealthy ? 200 : 503;
  return {
    statusCode,
    body: {
      status: isHealthy ? 'ok' : 'degraded',
      timestamp,
      database: dbStatus,
      blockchain: blockchainStatus
    }
  };
}

// Health Check (Read-Only PostgreSQL Connectivity & Blockchain Readiness)
router.get('/health', async (req, res) => {
  const result = await performHealthCheck();
  return res.status(result.statusCode).json(result.body);
});

// Login
router.post('/auth/login', loginRateLimiter, async (req, res) => {
  try {
    const { username, password, simulatedBiometric } = req.body;
    
    if (!username || !password) {
      await logEvent('LOGIN_FAILED', { username, reason: 'Missing credentials' });
      return res.status(400).json({ error: 'Missing username or password' });
    }

    const user = await prisma.user.findUnique({ where: { username } });
    if (!user) {
      await logEvent('LOGIN_FAILED', { username, reason: 'Invalid user' });
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const match = await bcrypt.compare(password, user.passwordHash);
    if (!match) {
      await logEvent('LOGIN_FAILED', { username: user.username, reason: 'Incorrect password' });
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const token = jwt.sign(
      { id: user.id, username: user.username, role: user.role, walletAddress: user.walletAddress, jti: crypto.randomUUID() },
      getJwtSecret(),
      { expiresIn: '1d' }
    );
    
    const details: any = { userId: user.id, username: user.username };
    if (simulatedBiometric) {
      details.simulatedBiometric = "Simulated Biometric Success";
    }
    
    await logEvent('LOGIN_SUCCESS', details);
    
    res.json({ token, user: { id: user.id, username: user.username, role: user.role, walletAddress: user.walletAddress } });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Logout
router.post('/auth/logout', authenticateToken, async (req: AuthRequest, res) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  const jti = typeof (req.user as any)?.jti === 'string' ? (req.user as any).jti : undefined;
  const expSeconds = typeof (req.user as any)?.exp === 'number' ? (req.user as any).exp : undefined;
  if (jti) {
    revokeToken(jti, expSeconds);
  } else if (token) {
    revokeToken(token, expSeconds);
  }
  await logEvent('LOGOUT', { userId: req.user?.id, ...(jti ? { jti } : {}), ...(expSeconds !== undefined ? { exp: expSeconds } : {}) });
  res.json({ message: 'Logged out successfully' });
});

// Current User
router.get('/auth/me', authenticateToken, async (req: AuthRequest, res) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user!.id } });
    if (!user) return res.status(404).json({ error: 'User not found' });
    res.json({ user: { id: user.id, username: user.username, role: user.role, walletAddress: user.walletAddress } });
  } catch (e) {
    res.status(500).json({ error: 'Internal error' });
  }
});

// Request Single-Use Wallet Binding Challenge
router.post('/auth/wallet/challenge', authenticateToken, walletBindRateLimiter, async (req: AuthRequest, res) => {
  try {
    const { walletAddress, action } = req.body || {};
    const domain = resolveRequestDomain(req.headers);
    const challenge = await createWalletBindChallenge({
      userId: req.user!.id,
      walletAddress,
      action,
      domain,
      auditLogger: logEvent
    });
    return res.json(challenge);
  } catch (err: any) {
    if (err instanceof WalletBindingError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error('Wallet challenge generation error:', err?.message || err);
    return res.status(500).json({ error: 'Failed to generate wallet binding challenge' });
  }
});

// Verify Signed Challenge and Atomically Bind Wallet
router.post('/auth/wallet/bind', authenticateToken, walletBindRateLimiter, async (req: AuthRequest, res) => {
  try {
    const { challengeId, walletAddress, signature } = req.body || {};
    const domain = resolveRequestDomain(req.headers);
    const result = await verifyAndConsumeWalletBind({
      userId: req.user!.id,
      challengeId,
      walletAddress,
      signature,
      domain,
      bcAdapter: blockchainAdapter,
      auditLogger: logEvent
    });
    return res.json({
      message: 'Wallet bound to your TrueVault account.',
      ...result
    });
  } catch (err: any) {
    if (err instanceof WalletBindingError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error('Wallet binding error:', err?.message || err);
    return res.status(500).json({ error: 'Failed to bind wallet address' });
  }
});

export function getShareableAssetStatuses(mode: string | undefined = process.env.BLOCKCHAIN_MODE): string[] {
  return (mode || '').trim() === 'mock' ? ['CONFIRMED', 'DEMO'] : ['CONFIRMED'];
}

/**
 * Authorizes read/download access for an asset:
 * owner -> OWNER, ADMIN -> SHARED, or non-owner grantee verified via blockchainAdapter.checkAccess -> SHARED.
 * Fails closed on missing user wallet, unconfirmed status, or blockchain lookup failure.
 */
export async function authorizeAssetAccess(
  asset: { id: string; ownerId: string; status: string },
  user: { id: string; role: string } | undefined,
  deps: {
    db?: { user: { findUnique: (args: any) => Promise<any> } };
    bcAdapter?: Pick<IBlockchainAdapter, 'checkAccess'>;
    mode?: string;
  } = {}
): Promise<{ authorized: boolean; accessStatus: 'OWNER' | 'SHARED' | null }> {
  if (!user || !user.id) {
    return { authorized: false, accessStatus: null };
  }

  if (asset.ownerId === user.id) {
    return { authorized: true, accessStatus: 'OWNER' };
  }

  if (user.role === 'ADMIN') {
    return { authorized: true, accessStatus: 'SHARED' };
  }

  const allowedStatuses = getShareableAssetStatuses(deps.mode);
  if (!allowedStatuses.includes(asset.status)) {
    return { authorized: false, accessStatus: null };
  }

  const db = deps.db || prisma;
  const bcAdapter = deps.bcAdapter || blockchainAdapter;
  const userDb = await db.user.findUnique({
    where: { id: user.id },
    select: { walletAddress: true }
  });

  if (!userDb?.walletAddress) {
    return { authorized: false, accessStatus: null };
  }

  try {
    const hasAccess = await bcAdapter.checkAccess(asset.id, userDb.walletAddress);
    if (hasAccess) {
      return { authorized: true, accessStatus: 'SHARED' };
    }
  } catch {
    // Fail closed if blockchain permission check fails
  }

  return { authorized: false, accessStatus: null };
}

/**
 * Lists assets visible to the authenticated user:
 * ADMIN sees all; non-admin sees owned assets plus assets shared via blockchainAdapter.checkAccess.
 */
export async function listAuthorizedAssetsForUser(
  user: { id: string; role: string } | undefined,
  deps: {
    db?: {
      asset: { findMany: (args: any) => Promise<any[]> };
      user: { findUnique: (args: any) => Promise<any> };
    };
    bcAdapter?: Pick<IBlockchainAdapter, 'checkAccess'>;
    mode?: string;
  } = {}
): Promise<any[]> {
  if (!user || !user.id) {
    return [];
  }

  const db = deps.db || prisma;
  const bcAdapter = deps.bcAdapter || blockchainAdapter;

  const projectAsset = (a: any, accessStatus: 'OWNER' | 'SHARED') => {
    const isMinted = a.status === 'CONFIRMED' || a.status === 'DEMO';
    return {
      id: a.id,
      name: a.name,
      type: a.type,
      ownerId: a.ownerId,
      ownerWallet: a.owner?.walletAddress,
      nftTokenId: isMinted ? a.nftTokenId : null,
      fileHash: a.fileHash,
      accessStatus,
      blockchainStatus: a.status
    };
  };

  if (user.role === 'ADMIN') {
    const allAssets = await db.asset.findMany({
      include: { owner: { select: { walletAddress: true } } }
    });
    return allAssets.map(a => projectAsset(a, a.ownerId === user.id ? 'OWNER' : 'SHARED'));
  }

  const ownedAssets = await db.asset.findMany({
    where: { ownerId: user.id },
    include: { owner: { select: { walletAddress: true } } }
  });
  const result = ownedAssets.map(a => projectAsset(a, 'OWNER'));

  const userDb = await db.user.findUnique({
    where: { id: user.id },
    select: { walletAddress: true }
  });

  if (userDb?.walletAddress) {
    const allowedStatuses = getShareableAssetStatuses(deps.mode);
    const candidateAssets = await db.asset.findMany({
      where: {
        ownerId: { not: user.id },
        status: { in: allowedStatuses }
      },
      include: { owner: { select: { walletAddress: true } } }
    });

    for (const candidate of candidateAssets) {
      try {
        const hasAccess = await bcAdapter.checkAccess(candidate.id, userDb.walletAddress);
        if (hasAccess) {
          result.push(projectAsset(candidate, 'SHARED'));
        }
      } catch {
        // Fail closed on access lookup failure
      }
    }
  }

  return result;
}

// List Assets
router.get('/assets', authenticateToken, async (req: AuthRequest, res) => {
  try {
    const safeAssets = await listAuthorizedAssetsForUser(req.user);
    res.json(safeAssets);
  } catch (e) {
    res.status(500).json({ error: 'Failed to fetch assets' });
  }
});

// Asset Details
router.get('/assets/:id', authenticateToken, async (req: AuthRequest, res) => {
  try {
    if (req.params.id === 'upload') return res.status(400).json({error: 'Invalid ID'}); // Catch wrong route mapping
    const asset = await prisma.asset.findUnique({
      where: { id: req.params.id },
      include: { owner: { select: { walletAddress: true } } }
    });
    if (!asset) return res.status(404).json({ error: 'Asset not found' });

    const access = await authorizeAssetAccess(asset, req.user);
    if (!access.authorized || !access.accessStatus) {
      await logEvent('UNAUTHORIZED_ACCESS_DENIED', { userId: req.user?.id, assetId: asset.id, action: 'VIEW_ASSET_DETAILS' });
      return res.status(403).json({ error: 'Forbidden' });
    }

    const isMinted = asset.status === 'CONFIRMED' || asset.status === 'DEMO';
    let mintTxHash: string | null = null;
    if (asset.status === 'CONFIRMED') {
      const confirmLog = await prisma.auditEvent.findFirst({
        where: { assetId: asset.id, action: 'BLOCKCHAIN_TRANSACTION_CONFIRMED' },
        orderBy: { timestamp: 'desc' },
        select: { details: true }
      });
      if (confirmLog?.details) {
        try {
          const parsed = JSON.parse(confirmLog.details);
          if (typeof parsed?.txHash === 'string' && /^0x[a-fA-F0-9]{64}$/.test(parsed.txHash)) {
            mintTxHash = parsed.txHash;
          }
        } catch {
          // Ignore malformed audit details JSON
        }
      }
    }

    res.json({
      id: asset.id,
      name: asset.name,
      type: asset.type,
      ownerId: asset.ownerId,
      ownerWallet: asset.owner?.walletAddress,
      nftTokenId: isMinted ? asset.nftTokenId : null,
      mintTxHash,
      fileHash: asset.fileHash,
      accessStatus: access.accessStatus,
      blockchainStatus: asset.status,
      createdAt: asset.createdAt
    });
  } catch (e) {
    res.status(500).json({ error: 'Internal error' });
  }
});

async function persistMintConfirmation(
  assetId: string,
  txHash: string,
  status: string,
  tokenId: string
) {
  const createOp = prisma.chainOperation.create({
    data: {
      txHash,
      status: status as any
    }
  });
  const updateAsset = prisma.asset.update({
    where: { id: assetId },
    data: { status, nftTokenId: tokenId }
  });
  if (typeof (prisma as any).$transaction === 'function') {
    const [, updatedAsset] = await prisma.$transaction([createOp, updateAsset]);
    return updatedAsset;
  }
  await createOp;
  return await updateAsset;
}

// Upload Asset
router.post('/assets/upload', authenticateToken, requireRole(['OWNER', 'ADMIN']), uploadRateLimiter, handleSingleUpload, async (req: AuthRequest, res) => {
  try {
    const { name, type } = req.body;
    const file = req.file;

    if (!file || !name) {
      return res.status(400).json({ error: 'File and name are required' });
    }

    const userDb = await prisma.user.findUnique({ where: { id: req.user!.id } });
    if (!userDb || !userDb.walletAddress) {
      return res.status(400).json({ error: 'User wallet address not configured' });
    }

    const fileHash = generateHash(file.buffer);
    
    // Reject duplicates
    const existing = await prisma.asset.findFirst({ where: { fileHash } });
    if (existing) {
      return res.status(409).json({ error: 'Duplicate document hash' });
    }

    const { encrypted, iv, authTag } = encryptFile(file.buffer);
    const { filepath: storedPath } = await storeEncryptedBlob(encrypted);

    let asset;
    try {
      asset = await prisma.asset.create({
        data: {
          name,
          type: type || 'document',
          ownerId: req.user!.id,
          status: 'PENDING',
          nftTokenId: null,
          filepath: storedPath,
          iv,
          authTag,
          fileHash
        }
      });
      await logEvent('HASH_GENERATED', { userId: req.user?.id, assetId: asset.id, fileHash });
      await logEvent('ENCRYPTION_COMPLETED', { userId: req.user?.id, assetId: asset.id, fileHash });
      await logEvent('ASSET_UPLOADED', { assetId: asset.id, ownerId: req.user?.id });
    } catch (dbError: any) {
      // Rollback: delete newly written encrypted file if database record creation failed
      await removeStoredBlob(storedPath);
      console.error('[Upload Rollback] Cleaned up orphaned file after database asset creation failure:', dbError.message);
      if (dbError?.code === 'P2002') {
        return res.status(409).json({ error: 'Duplicate document hash' });
      }
      throw dbError;
    }

    try {
      const bcResult = await blockchainAdapter.mintOwnership(asset.id, userDb.walletAddress, fileHash);
      asset = await persistMintConfirmation(asset.id, bcResult.txHash, bcResult.status, bcResult.tokenId);

      await logEvent(`BLOCKCHAIN_TRANSACTION_${bcResult.status}`, { assetId: asset.id, txHash: bcResult.txHash });
      return res.json({
        message: 'Upload successful',
        asset: {
          id: asset.id,
          name: asset.name,
          status: bcResult.status,
          nftTokenId: asset.nftTokenId,
          fileHash: asset.fileHash
        }
      });
    } catch (bcError: any) {
      const safeDetail = sanitizeBlockchainError(bcError);
      await logEvent('BLOCKCHAIN_UNAVAILABLE', { assetId: asset.id, error: safeDetail });
      
      // Do not falsely mark as minted
      asset = await prisma.asset.update({
        where: { id: asset.id },
        data: { status: 'FAILED', nftTokenId: null }
      });
      return res.status(502).json({ error: 'Blockchain execution failed', details: safeDetail });
    }
  } catch (error) {
    console.error('Upload failed:', error);
    res.status(500).json({ error: 'Upload failed' });
  }
});

// Retry Blockchain Minting for Failed Asset
router.post('/assets/:id/retry-mint', authenticateToken, async (req: AuthRequest, res) => {
  try {
    const assetId = req.params.id;
    if (!assetId || assetId.trim().length === 0) {
      return res.status(400).json({ error: 'Asset ID is required' });
    }

    const asset = await prisma.asset.findUnique({
      where: { id: assetId },
      include: { owner: { select: { walletAddress: true } } }
    });

    if (!asset) {
      return res.status(404).json({ error: 'Asset not found' });
    }

    // Authorization: only the asset owner or an admin can retry minting
    if (asset.ownerId !== req.user!.id && req.user!.role !== 'ADMIN') {
      await logEvent('UNAUTHORIZED_ACCESS_DENIED', { userId: req.user?.id, assetId, action: 'RETRY_MINT' });
      return res.status(403).json({ error: 'Forbidden' });
    }

    // Eligibility validation
    if (asset.status === 'CONFIRMED') {
      return res.status(400).json({ error: 'Asset is already confirmed on blockchain', status: asset.status, nftTokenId: asset.nftTokenId });
    }

    if (asset.status === 'PENDING') {
      return res.status(409).json({ error: 'Asset minting is currently pending or in progress' });
    }

    if (asset.status !== 'FAILED') {
      return res.status(400).json({ error: `Asset status '${asset.status}' is not eligible for mint retry` });
    }

    if (!asset.fileHash) {
      return res.status(400).json({ error: 'Asset missing required file hash for minting' });
    }

    // User wallet address resolution
    let userWallet = asset.owner?.walletAddress;
    if (!userWallet) {
      const userDb = await prisma.user.findUnique({ where: { id: req.user!.id } });
      userWallet = userDb?.walletAddress || null;
    }
    if (!userWallet) {
      return res.status(400).json({ error: 'User wallet address not configured' });
    }

    // Concurrency guard: Atomically transition status from FAILED to PENDING
    const lockResult = await prisma.asset.updateMany({
      where: { id: assetId, status: 'FAILED' },
      data: { status: 'PENDING' }
    });

    if (lockResult.count === 0) {
      return res.status(409).json({ error: 'Concurrent minting operation in progress or asset status changed' });
    }

    try {
      const bcResult = await blockchainAdapter.mintOwnership(asset.id, userWallet, asset.fileHash);
      const updatedAsset = await persistMintConfirmation(asset.id, bcResult.txHash, bcResult.status, bcResult.tokenId);

      await logEvent(`BLOCKCHAIN_TRANSACTION_${bcResult.status}`, { assetId: asset.id, txHash: bcResult.txHash, retry: true });
      return res.json({
        message: 'Minting retry successful',
        asset: { id: updatedAsset.id, name: updatedAsset.name, status: updatedAsset.status, nftTokenId: updatedAsset.nftTokenId }
      });
    } catch (bcError: any) {
      const safeDetail = sanitizeBlockchainError(bcError);
      await logEvent('BLOCKCHAIN_UNAVAILABLE', { assetId: asset.id, error: safeDetail, retry: true });

      await prisma.asset.update({
        where: { id: asset.id },
        data: { status: 'FAILED', nftTokenId: null }
      });
      return res.status(502).json({ error: 'Blockchain execution failed during retry', details: safeDetail });
    }
  } catch (error: any) {
    console.error('Retry mint failed:', error.message);
    res.status(500).json({ error: 'Internal server error during mint retry' });
  }
});

// Ethereum 20-byte address format regex (0x followed by 40 hex digits)
export const ETH_ADDRESS_REGEX = /^0x[a-fA-F0-9]{40}$/;

// EIP-712 65-byte signature regex (0x followed by 130 hex digits)
export const SIGNATURE_HEX_REGEX = /^0x[a-fA-F0-9]{130}$/;

export interface ValidatedPermitRequest {
  tokenId: string;
  owner: string;
  grantee: string;
  nonce: string;
  deadline: string;
  signature: string;
}

/**
 * Strict request validator for EIP-712 permission permit payloads (SEC-5C-02 remediation).
 * Prevents invalid, malformed, expired, or spoofed permit payloads from reaching the blockchain relayer.
 */
export function validatePermitPayload(
  payload: any,
  expectedTokenId: string,
  expectedOwnerWallet: string
): { isValid: boolean; error?: string; permit?: ValidatedPermitRequest } {
  if (!payload || typeof payload !== 'object') {
    return { isValid: false, error: 'Permit payload object is required' };
  }

  const { tokenId, owner, grantee, nonce, deadline, signature } = payload;

  // 1. tokenId format and matching
  if (!tokenId || typeof tokenId !== 'string' || !/^\d+$/.test(tokenId.trim())) {
    return { isValid: false, error: 'Invalid tokenId: must be a non-empty numeric string representing uint256' };
  }
  if (tokenId.trim() !== expectedTokenId) {
    return { isValid: false, error: `TokenId mismatch: expected ${expectedTokenId}, received ${tokenId.trim()}` };
  }

  // 2. Owner address
  if (!owner || typeof owner !== 'string' || !ETH_ADDRESS_REGEX.test(owner.trim())) {
    return { isValid: false, error: 'Invalid owner address: must be a 42-character hex address (0x followed by 40 hex digits)' };
  }
  if (owner.trim().toLowerCase() !== expectedOwnerWallet.toLowerCase().trim()) {
    return { isValid: false, error: 'Permit owner address does not match asset owner registered wallet' };
  }

  // 3. Grantee address
  if (!grantee || typeof grantee !== 'string' || !ETH_ADDRESS_REGEX.test(grantee.trim())) {
    return { isValid: false, error: 'Invalid grantee address: must be a 42-character hex address (0x followed by 40 hex digits)' };
  }
  if (grantee.trim().toLowerCase() === ethers.ZeroAddress.toLowerCase()) {
    return { isValid: false, error: 'Grantee cannot be the zero address' };
  }
  if (grantee.trim().toLowerCase() === expectedOwnerWallet.toLowerCase().trim()) {
    return { isValid: false, error: 'Grantee cannot be the asset owner' };
  }

  // 4. Nonce
  if (nonce === undefined || nonce === null || typeof nonce === 'boolean' || !/^\d+$/.test(String(nonce).trim())) {
    return { isValid: false, error: 'Invalid nonce: must be a non-negative integer or numeric string' };
  }
  let parsedNonce: bigint;
  try {
    parsedNonce = BigInt(String(nonce).trim());
    if (parsedNonce < 0n) {
      return { isValid: false, error: 'Nonce cannot be negative' };
    }
  } catch {
    return { isValid: false, error: 'Malformed nonce value' };
  }

  // 5. Deadline
  if (deadline === undefined || deadline === null || typeof deadline === 'boolean' || !/^\d+$/.test(String(deadline).trim())) {
    return { isValid: false, error: 'Invalid deadline: must be a positive integer timestamp' };
  }
  let parsedDeadline: bigint;
  try {
    parsedDeadline = BigInt(String(deadline).trim());
    const currentSeconds = BigInt(Math.floor(Date.now() / 1000));
    if (parsedDeadline <= currentSeconds) {
      return { isValid: false, error: 'Permit deadline has expired' };
    }
  } catch {
    return { isValid: false, error: 'Malformed deadline value' };
  }

  // 6. Signature
  if (!signature || typeof signature !== 'string' || !SIGNATURE_HEX_REGEX.test(signature.trim())) {
    return { isValid: false, error: 'Invalid signature: must be a 65-byte hex string (0x followed by 130 hex characters)' };
  }

  return {
    isValid: true,
    permit: {
      tokenId: tokenId.trim(),
      owner: owner.trim().toLowerCase(),
      grantee: grantee.trim().toLowerCase(),
      nonce: parsedNonce.toString(),
      deadline: parsedDeadline.toString(),
      signature: signature.trim()
    }
  };
}

export const EIP712_DOMAIN_NAME = 'TrueVaultAsset';
export const EIP712_DOMAIN_VERSION = '1';
export const EIP712_SEPOLIA_CHAIN_ID = 11155111;

export const GRANT_PERMIT_EIP712_TYPES = {
  GrantPermit: [
    { name: 'tokenId', type: 'uint256' },
    { name: 'owner', type: 'address' },
    { name: 'grantee', type: 'address' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' }
  ]
};

export const REVOKE_PERMIT_EIP712_TYPES = {
  RevokePermit: [
    { name: 'tokenId', type: 'uint256' },
    { name: 'owner', type: 'address' },
    { name: 'grantee', type: 'address' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' }
  ]
};

export type PermitActionType = 'GrantPermit' | 'RevokePermit';

/**
 * Cryptographically verifies an EIP-712 GrantPermit or RevokePermit signature off-chain
 * against the deployed TrueVaultAsset domain (chainId 11155111) and expected asset owner.
 * Prevents spoofed, wrong-domain, cross-action, or corrupted signatures from reaching the relayer.
 */
export function verifyPermitTypedDataSignature(
  permit: ValidatedPermitRequest,
  actionType: PermitActionType,
  expectedOwnerWallet: string,
  verifyingContract: string,
  chainId: number = EIP712_SEPOLIA_CHAIN_ID
): { isValid: boolean; recoveredSigner?: string; error?: string } {
  if (
    !verifyingContract ||
    typeof verifyingContract !== 'string' ||
    !ETH_ADDRESS_REGEX.test(verifyingContract.trim()) ||
    verifyingContract.trim().toLowerCase() === ZERO_ADDRESS
  ) {
    return { isValid: false, error: 'Invalid verifying contract address for EIP-712 permit verification' };
  }

  let checksummedContract: string;
  try {
    checksummedContract = ethers.getAddress(verifyingContract.trim());
  } catch {
    return { isValid: false, error: 'Malformed verifying contract address for EIP-712 permit verification' };
  }

  const domain = {
    name: EIP712_DOMAIN_NAME,
    version: EIP712_DOMAIN_VERSION,
    chainId,
    verifyingContract: checksummedContract
  };

  const types = actionType === 'GrantPermit' ? GRANT_PERMIT_EIP712_TYPES : REVOKE_PERMIT_EIP712_TYPES;
  const message = {
    tokenId: permit.tokenId,
    owner: permit.owner,
    grantee: permit.grantee,
    nonce: permit.nonce,
    deadline: permit.deadline
  };

  let recovered: string;
  try {
    recovered = ethers.verifyTypedData(domain, types, message, permit.signature);
  } catch {
    return { isValid: false, error: 'Invalid EIP-712 permit signature' };
  }

  if (!recovered || recovered.toLowerCase() !== expectedOwnerWallet.toLowerCase().trim()) {
    return {
      isValid: false,
      recoveredSigner: recovered,
      error: `Invalid EIP-712 permit signature: recovered signer (${recovered || 'unknown'}) does not match asset owner wallet`
    };
  }

  return { isValid: true, recoveredSigner: recovered };
}

// Query Permissions for an Asset
router.get('/assets/:id/permissions', authenticateToken, async (req: AuthRequest, res) => {
  try {
    const assetId = req.params.id;
    if (!assetId || assetId.trim().length === 0) {
      return res.status(400).json({ error: 'Asset ID is required' });
    }

    const asset = await prisma.asset.findUnique({
      where: { id: assetId },
      include: { owner: { select: { id: true, username: true, walletAddress: true } } }
    });

    if (!asset) {
      return res.status(404).json({ error: 'Asset not found' });
    }

    // Authorization: caller must be asset owner or ADMIN
    if (asset.ownerId !== req.user!.id && req.user!.role !== 'ADMIN') {
      await logEvent('UNAUTHORIZED_ACCESS_DENIED', { userId: req.user?.id, assetId, action: 'QUERY_PERMISSIONS' });
      return res.status(403).json({ error: 'Forbidden: Insufficient privileges to view asset permissions' });
    }

    let permissions: string[] = [];
    try {
      permissions = await blockchainAdapter.getPermissions(asset.id);
    } catch (bcErr: any) {
      const safeDetail = sanitizeBlockchainError(bcErr);
      console.error('[Permissions Query] Blockchain query failed:', safeDetail);
      return res.status(502).json({ error: 'Failed to retrieve asset permissions from blockchain', details: safeDetail });
    }

    res.json({
      assetId: asset.id,
      assetName: asset.name,
      ownerWallet: asset.owner?.walletAddress || null,
      permissions
    });
  } catch (error: any) {
    console.error('Failed to query permissions:', error.message);
    res.status(500).json({ error: 'Internal server error while retrieving permissions' });
  }
});

export function rejectLegacyDirectPermissionInRealMode(
  res: any,
  mode: string | undefined = process.env.BLOCKCHAIN_MODE
): boolean {
  if ((mode || '').trim() === 'real') {
    res.status(400).json({
      error:
        'Direct permission mutations without an owner-signed EIP-712 permit are unsupported in real blockchain mode. Use /permissions/grant-permit or /permissions/revoke-permit.'
    });
    return true;
  }
  return false;
}

// Grant Permission for an Asset
router.post('/assets/:id/permissions', authenticateToken, async (req: AuthRequest, res) => {
  try {
    if (rejectLegacyDirectPermissionInRealMode(res)) {
      return;
    }

    const assetId = req.params.id;
    const { walletAddress, role } = req.body;

    if (!assetId || assetId.trim().length === 0) {
      return res.status(400).json({ error: 'Asset ID is required' });
    }

    if (!walletAddress || typeof walletAddress !== 'string' || !ETH_ADDRESS_REGEX.test(walletAddress.trim())) {
      return res.status(400).json({ error: 'Valid Ethereum wallet address (0x followed by 40 hex characters) is required' });
    }

    const targetWallet = walletAddress.trim().toLowerCase();

    const asset = await prisma.asset.findUnique({
      where: { id: assetId },
      include: { owner: { select: { id: true, username: true, walletAddress: true } } }
    });

    if (!asset) {
      return res.status(404).json({ error: 'Asset not found' });
    }

    // Authorization: caller must be asset owner or ADMIN
    if (asset.ownerId !== req.user!.id && req.user!.role !== 'ADMIN') {
      await logEvent('UNAUTHORIZED_ACCESS_DENIED', { userId: req.user?.id, assetId, action: 'GRANT_PERMISSION' });
      return res.status(403).json({ error: 'Forbidden: Only asset owner or administrators can grant permissions' });
    }

    // Asset must be confirmed (or DEMO in mock mode)
    const allowedStatuses = getShareableAssetStatuses();
    if (!allowedStatuses.includes(asset.status)) {
      return res.status(400).json({ error: `Cannot grant permissions: Asset status is '${asset.status}'. Asset must be confirmed on blockchain.` });
    }

    // Prevent granting permissions to the asset owner itself
    if (asset.owner?.walletAddress && asset.owner.walletAddress.toLowerCase().trim() === targetWallet) {
      return res.status(400).json({ error: 'Cannot grant external permission to the asset owner' });
    }

    // Prevent duplicate grant
    const alreadyGranted = await blockchainAdapter.checkAccess(asset.id, targetWallet);
    if (alreadyGranted) {
      return res.status(409).json({ error: 'Permission already granted for this wallet address' });
    }

    try {
      const bcResult = await blockchainAdapter.grantPermission(asset.id, targetWallet);

      await prisma.chainOperation.create({
        data: {
          txHash: bcResult.txHash,
          status: bcResult.status as any
        }
      });

      await logEvent('PERMISSION_GRANTED', {
        assetId: asset.id,
        granteeWallet: targetWallet,
        grantedBy: req.user?.id,
        role: role || 'OFFICIAL',
        txHash: bcResult.txHash
      });

      res.json({
        message: 'Permission granted successfully',
        assetId: asset.id,
        walletAddress: targetWallet,
        txHash: bcResult.txHash,
        status: bcResult.status
      });
    } catch (bcError: any) {
      const safeDetail = sanitizeBlockchainError(bcError);
      console.error('[Grant Permission Error]:', safeDetail);
      await logEvent('BLOCKCHAIN_OPERATION_FAILED', { assetId: asset.id, action: 'GRANT_PERMISSION', error: safeDetail });
      res.status(502).json({ error: 'Failed to record permission grant on blockchain', details: safeDetail });
    }
  } catch (error: any) {
    console.error('Grant permission handler failed:', error.message);
    res.status(500).json({ error: 'Internal server error during permission grant' });
  }
});

// Revoke Permission for an Asset
router.delete('/assets/:id/permissions/:walletAddress', authenticateToken, async (req: AuthRequest, res) => {
  try {
    if (rejectLegacyDirectPermissionInRealMode(res)) {
      return;
    }

    const { id: assetId, walletAddress } = req.params;

    if (!assetId || assetId.trim().length === 0) {
      return res.status(400).json({ error: 'Asset ID is required' });
    }

    if (!walletAddress || typeof walletAddress !== 'string' || !ETH_ADDRESS_REGEX.test(walletAddress.trim())) {
      return res.status(400).json({ error: 'Valid Ethereum wallet address (0x followed by 40 hex characters) is required' });
    }

    const targetWallet = walletAddress.trim().toLowerCase();

    const asset = await prisma.asset.findUnique({
      where: { id: assetId },
      include: { owner: { select: { id: true, username: true, walletAddress: true } } }
    });

    if (!asset) {
      return res.status(404).json({ error: 'Asset not found' });
    }

    // Authorization: caller must be asset owner or ADMIN
    if (asset.ownerId !== req.user!.id && req.user!.role !== 'ADMIN') {
      await logEvent('UNAUTHORIZED_ACCESS_DENIED', { userId: req.user?.id, assetId, action: 'REVOKE_PERMISSION' });
      return res.status(403).json({ error: 'Forbidden: Only asset owner or administrators can revoke permissions' });
    }

    const allowedStatuses = getShareableAssetStatuses();
    if (!allowedStatuses.includes(asset.status)) {
      return res.status(400).json({ error: `Cannot revoke permissions: Asset status is '${asset.status}'.` });
    }

    // Check if permission actually exists
    const hasPermission = await blockchainAdapter.checkAccess(asset.id, targetWallet);
    if (!hasPermission) {
      return res.status(404).json({ error: 'No active permission found for this wallet address on this asset' });
    }

    try {
      const bcResult = await blockchainAdapter.revokePermission(asset.id, targetWallet);

      await prisma.chainOperation.create({
        data: {
          txHash: bcResult.txHash,
          status: bcResult.status as any
        }
      });

      await logEvent('PERMISSION_REVOKED', {
        assetId: asset.id,
        revokedWallet: targetWallet,
        revokedBy: req.user?.id,
        txHash: bcResult.txHash
      });

      res.json({
        message: 'Permission revoked successfully',
        assetId: asset.id,
        walletAddress: targetWallet,
        txHash: bcResult.txHash,
        status: bcResult.status
      });
    } catch (bcError: any) {
      const safeDetail = sanitizeBlockchainError(bcError);
      console.error('[Revoke Permission Error]:', safeDetail);
      await logEvent('BLOCKCHAIN_OPERATION_FAILED', { assetId: asset.id, action: 'REVOKE_PERMISSION', error: safeDetail });
      res.status(502).json({ error: 'Failed to record permission revocation on blockchain', details: safeDetail });
    }
  } catch (error: any) {
    console.error('Revoke permission handler failed:', error.message);
    res.status(500).json({ error: 'Internal server error during permission revocation' });
  }
});

// Query Current Nonce and Domain Separator for Asset Permit Signing
const getNonceHandler = async (req: AuthRequest, res: any) => {
  try {
    const assetId = req.params.id;
    if (!assetId || assetId.trim().length === 0) {
      return res.status(400).json({ error: 'Asset ID is required' });
    }

    const asset = await prisma.asset.findUnique({
      where: { id: assetId },
      include: { owner: { select: { id: true, username: true, walletAddress: true } } }
    });

    if (!asset) {
      return res.status(404).json({ error: 'Asset not found' });
    }

    // Caller must be asset owner or admin
    if (asset.ownerId !== req.user!.id && req.user!.role !== 'ADMIN') {
      return res.status(403).json({ error: 'Forbidden: Only asset owner or administrators can query permit nonce' });
    }

    const tokenId = BigInt(ethers.keccak256(ethers.toUtf8Bytes(asset.id))).toString();
    const nonce = await blockchainAdapter.getNonce(asset.id);
    const domainSeparator = await blockchainAdapter.getDomainSeparator();
    const contractAddress = await blockchainAdapter.getContractAddress();

    res.json({
      assetId: asset.id,
      tokenId,
      ownerWallet: asset.owner?.walletAddress || null,
      nonce,
      domainSeparator,
      contractAddress
    });
  } catch (error: any) {
    console.error('Failed to query permit nonce:', sanitizeBlockchainError(error));
    res.status(500).json({ error: 'Internal server error while retrieving permit nonce' });
  }
};

router.get('/assets/:id/permissions/nonce', authenticateToken, getNonceHandler);
router.get('/assets/:id/nonce', authenticateToken, getNonceHandler);

async function relayOwnerSignedPermit(
  req: AuthRequest,
  res: any,
  actionType: PermitActionType
) {
  const isGrant = actionType === 'GrantPermit';
  const relayActionTag = isGrant ? 'GRANT_PERMIT_RELAY' : 'REVOKE_PERMIT_RELAY';
  const logLabel = isGrant ? 'Grant' : 'Revoke';

  try {
    const assetId = req.params.id;
    if (!assetId || assetId.trim().length === 0) {
      return res.status(400).json({ error: 'Asset ID is required' });
    }

    const asset = await prisma.asset.findUnique({
      where: { id: assetId },
      include: { owner: { select: { id: true, username: true, walletAddress: true } } }
    });

    if (!asset) {
      return res.status(404).json({ error: 'Asset not found' });
    }

    // Caller must be the asset owner (strictly no administrative impersonation or bypass)
    if (asset.ownerId !== req.user!.id) {
      await logEvent('UNAUTHORIZED_ACCESS_DENIED', { userId: req.user?.id, assetId, action: relayActionTag });
      return res.status(403).json({ error: 'Forbidden: Only the asset owner can submit signed permits' });
    }

    // Asset must be confirmed (or DEMO in mock mode)
    const allowedStatuses = getShareableAssetStatuses();
    if (!allowedStatuses.includes(asset.status)) {
      return res.status(400).json({
        error: isGrant
          ? `Cannot relay permit: Asset status is '${asset.status}'. Asset must be confirmed on blockchain.`
          : `Cannot relay permit: Asset status is '${asset.status}'.`
      });
    }

    if (!asset.owner?.walletAddress) {
      return res.status(400).json({ error: 'Asset owner does not have a registered wallet address' });
    }

    const expectedTokenId = BigInt(ethers.keccak256(ethers.toUtf8Bytes(asset.id))).toString();
    const validation = validatePermitPayload(req.body, expectedTokenId, asset.owner.walletAddress);
    if (!validation.isValid || !validation.permit) {
      return res.status(400).json({ error: validation.error || 'Invalid permit payload' });
    }

    const permit = validation.permit;

    // Verify EIP-712 typed-data signature locally against adapter verifyingContract before any relayer tx
    let verifyingContract: string;
    try {
      verifyingContract = await blockchainAdapter.getContractAddress();
    } catch (contractErr: any) {
      const safeDetail = sanitizeBlockchainError(contractErr);
      console.error(`[${logLabel} Permit Contract Error]:`, safeDetail);
      return res.status(502).json({ error: 'Failed to retrieve verifying contract address', details: safeDetail });
    }

    const sigCheck = verifyPermitTypedDataSignature(
      permit,
      actionType,
      asset.owner.walletAddress,
      verifyingContract,
      EIP712_SEPOLIA_CHAIN_ID
    );
    if (!sigCheck.isValid) {
      return res.status(400).json({ error: sigCheck.error || 'Invalid EIP-712 permit signature' });
    }

    // Verify on-chain nonce freshness
    let currentNonce: string;
    try {
      currentNonce = await blockchainAdapter.getNonce(asset.id);
    } catch (nonceErr: any) {
      const safeDetail = sanitizeBlockchainError(nonceErr);
      console.error(`[${logLabel} Permit Nonce Error]:`, safeDetail);
      return res.status(502).json({ error: 'Failed to retrieve current on-chain nonce', details: safeDetail });
    }

    if (BigInt(permit.nonce) !== BigInt(currentNonce)) {
      return res.status(400).json({
        error: `Stale or invalid nonce. Expected on-chain nonce is ${currentNonce}, received ${permit.nonce}`
      });
    }

    // Verify access state precondition before submitting transaction
    const hasPermission = await blockchainAdapter.checkAccess(asset.id, permit.grantee);
    if (isGrant && hasPermission) {
      return res.status(409).json({ error: 'Permission already granted for this wallet address' });
    }
    if (!isGrant && !hasPermission) {
      return res.status(404).json({ error: 'No active permission found for this wallet address on this asset' });
    }

    try {
      const bcResult = isGrant
        ? await blockchainAdapter.grantPermissionWithPermit(asset.id, permit)
        : await blockchainAdapter.revokePermissionWithPermit(asset.id, permit);

      await prisma.chainOperation.create({
        data: {
          txHash: bcResult.txHash,
          status: bcResult.status as any
        }
      });

      await logEvent(isGrant ? 'PERMISSION_GRANTED' : 'PERMISSION_REVOKED', {
        assetId: asset.id,
        ...(isGrant
          ? { granteeWallet: permit.grantee, grantedBy: req.user?.id }
          : { revokedWallet: permit.grantee, revokedBy: req.user?.id }),
        method: 'EIP712_PERMIT',
        nonce: permit.nonce,
        txHash: bcResult.txHash
      });

      res.json({
        message: isGrant
          ? 'Permission granted via permit successfully'
          : 'Permission revoked via permit successfully',
        assetId: asset.id,
        walletAddress: permit.grantee,
        txHash: bcResult.txHash,
        status: bcResult.status
      });
    } catch (bcError: any) {
      const safeDetail = sanitizeBlockchainError(bcError);
      console.error(`[${logLabel} Permit Relay Error]:`, safeDetail);
      await logEvent('BLOCKCHAIN_OPERATION_FAILED', {
        assetId: asset.id,
        action: relayActionTag,
        error: safeDetail
      });
      res.status(502).json({
        error: isGrant
          ? 'Failed to record permission grant on blockchain'
          : 'Failed to record permission revocation on blockchain',
        details: safeDetail
      });
    }
  } catch (error: any) {
    console.error(`${logLabel} permit relay handler failed:`, error.message);
    res.status(500).json({
      error: isGrant
        ? 'Internal server error during permit grant relay'
        : 'Internal server error during permit revocation relay'
    });
  }
}

// Relay Owner-Signed Grant Permit
router.post('/assets/:id/permissions/grant-permit', authenticateToken, async (req: AuthRequest, res) => {
  await relayOwnerSignedPermit(req, res, 'GrantPermit');
});

// Relay Owner-Signed Revoke Permit
router.post('/assets/:id/permissions/revoke-permit', authenticateToken, async (req: AuthRequest, res) => {
  await relayOwnerSignedPermit(req, res, 'RevokePermit');
});

export const identityRegistrationRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: 'Too many identity registration requests. Please try again later.',
  keyGenerator: (req: any) => req.user?.id || req.ip || 'unknown'
});

/**
 * Validates identity registration input payload and returns checksummed walletAddress.
 */
export function validateIdentityRegistrationPayload(body: any): {
  isValid: boolean;
  walletAddress?: string;
  error?: string;
} {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { isValid: false, error: 'Request body must be a JSON object' };
  }

  const rawWallet = body.walletAddress;
  if (typeof rawWallet !== 'string' || rawWallet.trim().length === 0) {
    return { isValid: false, error: 'walletAddress is required' };
  }

  const trimmed = rawWallet.trim();
  if (!ETH_ADDRESS_REGEX.test(trimmed)) {
    return {
      isValid: false,
      error: 'Valid Ethereum wallet address (0x followed by 40 hex characters) is required'
    };
  }

  let checksummed: string;
  try {
    checksummed = ethers.getAddress(trimmed);
  } catch {
    return { isValid: false, error: 'Invalid Ethereum wallet address checksum' };
  }

  if (checksummed === ZERO_ADDRESS) {
    return { isValid: false, error: 'Zero address cannot be registered' };
  }

  return { isValid: true, walletAddress: checksummed };
}

/**
 * Executes authorized on-chain identity registration with idempotent duplicate handling
 * and strict error sanitization (PRE-6F-Q-01).
 */
export async function executeIdentityRegistration(
  body: any,
  caller: { id: string; role: string } | undefined,
  deps: {
    bcAdapter?: Pick<IBlockchainAdapter, 'registerIdentity'>;
    auditLogger?: (action: string, details: any) => Promise<any>;
  } = {}
): Promise<{ statusCode: number; body: Record<string, any> }> {
  if (!caller || (caller.role !== 'ADMIN' && caller.role !== 'VERIFIER')) {
    return {
      statusCode: 403,
      body: { error: 'Forbidden: Only ADMIN or VERIFIER roles may register on-chain identities' }
    };
  }

  const validation = validateIdentityRegistrationPayload(body);
  if (!validation.isValid || !validation.walletAddress) {
    return {
      statusCode: 400,
      body: { error: validation.error || 'Invalid wallet address' }
    };
  }

  const bcAdapter = deps.bcAdapter || blockchainAdapter;
  const auditFn = deps.auditLogger || logEvent;
  const walletAddress = validation.walletAddress;

  try {
    const result = await bcAdapter.registerIdentity(walletAddress);
    await auditFn('IDENTITY_REGISTERED', {
      userId: caller.id,
      walletAddress,
      status: result.status,
      alreadyVerified: Boolean(result.alreadyVerified),
      txHash: result.txHash || null
    });

    return {
      statusCode: 200,
      body: {
        message: result.alreadyVerified
          ? 'Wallet identity is already verified on-chain'
          : 'Wallet identity registered on-chain',
        walletAddress,
        status: result.status,
        alreadyVerified: Boolean(result.alreadyVerified),
        txHash: result.txHash || null
      }
    };
  } catch (err: any) {
    const safeDetail = sanitizeBlockchainError(err);
    await auditFn('IDENTITY_REGISTRATION_FAILED', {
      userId: caller.id,
      walletAddress,
      reason: safeDetail
    });

    return {
      statusCode: 502,
      body: {
        error: 'Failed to register identity on blockchain',
        details: safeDetail
      }
    };
  }
}

// Authorized On-Chain Identity Verification Registration (ADMIN / VERIFIER only)
router.post(
  '/identities/register',
  authenticateToken,
  requireRole(['ADMIN', 'VERIFIER']),
  identityRegistrationRateLimiter,
  async (req: AuthRequest, res) => {
    try {
      const outcome = await executeIdentityRegistration(req.body, req.user);
      return res.status(outcome.statusCode).json(outcome.body);
    } catch (error: any) {
      console.error('Identity registration route failed:', sanitizeBlockchainError(error));
      return res.status(500).json({ error: 'Internal server error during identity registration' });
    }
  }
);

/**
 * Executes read-only identity verification status check for ADMIN / VERIFIER callers.
 */
export async function executeIdentityStatusLookup(
  rawWallet: string,
  caller: { id: string; role: string } | undefined,
  deps: {
    bcAdapter?: Pick<IBlockchainAdapter, 'isVerified'>;
  } = {}
): Promise<{ statusCode: number; body: Record<string, any> }> {
  if (!caller || (caller.role !== 'ADMIN' && caller.role !== 'VERIFIER')) {
    return {
      statusCode: 403,
      body: { error: 'Forbidden: Only ADMIN or VERIFIER roles may query identity verification status' }
    };
  }

  const validation = validateIdentityRegistrationPayload({ walletAddress: rawWallet });
  if (!validation.isValid || !validation.walletAddress) {
    return {
      statusCode: 400,
      body: { error: validation.error || 'Invalid wallet address' }
    };
  }

  const bcAdapter = deps.bcAdapter || blockchainAdapter;
  const walletAddress = validation.walletAddress;

  try {
    const verified = await bcAdapter.isVerified(walletAddress);
    return {
      statusCode: 200,
      body: {
        walletAddress,
        verified: Boolean(verified)
      }
    };
  } catch (err: any) {
    const safeDetail = sanitizeBlockchainError(err);
    return {
      statusCode: 502,
      body: {
        error: 'Failed to check identity verification status on blockchain',
        details: safeDetail
      }
    };
  }
}

// Read-Only Identity Verification Status Lookup (ADMIN / VERIFIER only)
router.get(
  '/identities/:walletAddress',
  authenticateToken,
  requireRole(['ADMIN', 'VERIFIER']),
  async (req: AuthRequest, res) => {
    try {
      const outcome = await executeIdentityStatusLookup(req.params.walletAddress, req.user);
      return res.status(outcome.statusCode).json(outcome.body);
    } catch (error: any) {
      console.error('Identity lookup route failed:', sanitizeBlockchainError(error));
      return res.status(500).json({ error: 'Internal server error during identity status check' });
    }
  }
);

// Admin Safe PENDING Asset Reconciliation Endpoint
router.post('/admin/reconcile-pending', authenticateToken, requireRole(['ADMIN']), async (req: AuthRequest, res) => {
  try {
    const options = {
      thresholdMs: req.body?.thresholdMs,
      maxBatch: req.body?.maxBatch
    };
    const result = await reconcilePendingAssets(options);
    res.json({
      message: 'Reconciliation process completed',
      result
    });
  } catch (error: any) {
    if (error instanceof InvalidReconciliationOptionError) {
      return res.status(400).json({ error: error.message });
    }
    console.error('Reconciliation endpoint failed:', error.message);
    res.status(500).json({ error: 'Failed to execute reconciliation process' });
  }
});

// Download/Access File
router.get('/assets/:id/download', authenticateToken, async (req: AuthRequest, res) => {
  try {
    const assetId = req.params.id;
    const asset = await prisma.asset.findUnique({ where: { id: assetId } });
    if (!asset) {
      await logEvent('UNAUTHORIZED_ACCESS_DENIED', { userId: req.user?.id, assetId, reason: 'Missing asset' });
      return res.status(404).json({ error: 'Asset not found' });
    }

    const access = await authorizeAssetAccess(asset, req.user);
    if (!access.authorized) {
      await logEvent('UNAUTHORIZED_ACCESS_DENIED', { userId: req.user?.id, assetId });
      return res.status(403).json({ error: 'Forbidden' });
    }

    if (!asset.filepath || !asset.iv || !asset.authTag) {
      return res.status(500).json({ error: 'File corrupted or missing metadata' });
    }

    let encryptedData: Buffer | null;
    try {
      encryptedData = await readEncryptedBlob(asset.filepath);
    } catch (storageErr: any) {
      console.error('[Download Storage Error]:', storageErr?.message || 'Storage read failure');
      return res.status(502).json({ error: 'Encrypted file storage is temporarily unavailable' });
    }
    if (!encryptedData) {
      return res.status(404).json({ error: 'File not found on disk' });
    }

    try {
      const decryptedData = decryptFile(encryptedData, asset.iv, asset.authTag);
      if (asset.fileHash && generateHash(decryptedData) !== asset.fileHash.trim().toLowerCase()) {
        await logEvent('TAMPER_DETECTED', { userId: req.user?.id, assetId });
        return res.status(500).json({ error: 'Decryption failed: Data may be tampered with' });
      }
      await logEvent('AUTHORIZED_ACCESS', { userId: req.user?.id, assetId });
      const safeFilename = String(asset.name || 'document').replace(/[\r\n"\\/]/g, '_');
      res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}"`);
      res.setHeader('Content-Type', 'application/octet-stream');
      return res.send(decryptedData);
    } catch (decError) {
      await logEvent('TAMPER_DETECTED', { userId: req.user?.id, assetId });
      return res.status(500).json({ error: 'Decryption failed: Data may be tampered with' });
    }
  } catch (error) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * Verifies public SHA-256 asset integrity across DB record, stored ciphertext (when present),
 * and blockchain registry without ever trusting unknown or unconfirmed records.
 */
export async function verifyAssetIntegrityByHash(
  rawHash: string,
  deps: {
    db?: { asset: { findFirst: (args: any) => Promise<any> } };
    bcAdapter?: Pick<IBlockchainAdapter, 'verifyIntegrity'>;
    auditLogger?: (action: string, details?: any) => Promise<any>;
    mode?: string;
  } = {}
): Promise<{ statusCode: number; body: Record<string, any> }> {
  const cleanHash = String(rawHash || '').trim().replace(/^0x/i, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleanHash)) {
    return { statusCode: 400, body: { error: 'Invalid SHA-256 hash format' } };
  }

  const db = deps.db || prisma;
  const bcAdapter = deps.bcAdapter || blockchainAdapter;
  const auditFn = deps.auditLogger || logEvent;
  const mode = (deps.mode ?? process.env.BLOCKCHAIN_MODE ?? '').trim();

  const asset = await db.asset.findFirst({ where: { fileHash: cleanHash } });
  if (!asset) {
    return { statusCode: 404, body: { error: 'Asset not found' } };
  }

  const eligibleStatuses = mode === 'mock' ? ['CONFIRMED', 'DEMO'] : ['CONFIRMED'];
  if (!eligibleStatuses.includes(asset.status)) {
    return { statusCode: 200, body: { verified: false, status: asset.status } };
  }

  let blockchainVerified = false;
  try {
    blockchainVerified = await bcAdapter.verifyIntegrity(asset.id, cleanHash);
  } catch (bcErr: any) {
    console.error('[Verify Integrity] Blockchain check failed:', sanitizeBlockchainError(bcErr));
    return { statusCode: 200, body: { verified: false, status: 'BLOCKCHAIN_UNAVAILABLE' } };
  }

  if (!blockchainVerified) {
    return { statusCode: 200, body: { verified: false, status: asset.status } };
  }

  // If encrypted storage metadata is present, verify stored ciphertext decrypts cleanly to the same SHA-256
  if (asset.filepath && asset.iv && asset.authTag) {
    let encryptedBytes: Buffer | null;
    try {
      encryptedBytes = await readEncryptedBlob(asset.filepath);
    } catch (storageErr: any) {
      console.error('[Verify Integrity] Storage read failed:', storageErr?.message || 'Storage read error');
      return { statusCode: 200, body: { verified: false, status: 'STORAGE_UNAVAILABLE' } };
    }
    if (!encryptedBytes) {
      await auditFn('TAMPER_DETECTED', { assetId: asset.id, action: 'PUBLIC_VERIFY', reason: 'Missing file blob' });
      return { statusCode: 200, body: { verified: false, status: 'TAMPER_DETECTED' } };
    }
    try {
      const decryptedBytes = decryptFile(encryptedBytes, asset.iv, asset.authTag);
      if (generateHash(decryptedBytes) !== cleanHash) {
        await auditFn('TAMPER_DETECTED', { assetId: asset.id, action: 'PUBLIC_VERIFY', reason: 'Hash mismatch' });
        return { statusCode: 200, body: { verified: false, status: 'TAMPER_DETECTED' } };
      }
    } catch {
      await auditFn('TAMPER_DETECTED', { assetId: asset.id, action: 'PUBLIC_VERIFY', reason: 'Decryption failure' });
      return { statusCode: 200, body: { verified: false, status: 'TAMPER_DETECTED' } };
    }
  }

  return { statusCode: 200, body: { verified: true, status: asset.status } };
}

// Public Verification
router.get('/assets/verify/:hash', async (req, res) => {
  try {
    const outcome = await verifyAssetIntegrityByHash(req.params.hash);
    return res.status(outcome.statusCode).json(outcome.body);
  } catch (e) {
    res.status(500).json({ error: 'Internal error' });
  }
});

function extractAuditAssetId(log: { assetId?: string | null; details?: string | null }): string | null {
  if (typeof log.assetId === 'string' && log.assetId.trim().length > 0) {
    return log.assetId.trim();
  }
  if (typeof log.details === 'string' && log.details.trim().length > 0) {
    try {
      const parsed = JSON.parse(log.details);
      if (parsed && typeof parsed.assetId === 'string' && parsed.assetId.trim().length > 0) {
        return parsed.assetId.trim();
      }
    } catch {
      // Ignore malformed details JSON
    }
  }
  return null;
}

function deriveAuditActorCategory(action: string, details?: string | null): string {
  const act = String(action || '').toUpperCase();
  let parsed: any = null;
  if (typeof details === 'string' && details.trim().length > 0) {
    try {
      parsed = JSON.parse(details);
    } catch {
      parsed = null;
    }
  }

  if (act.startsWith('IDENTITY_')) {
    return 'Verifier / Admin';
  }
  if (act.startsWith('WALLET_')) {
    return 'Account Owner';
  }
  if (act === 'PERMISSION_GRANTED' || act === 'PERMISSION_REVOKED') {
    return parsed?.method === 'EIP712_PERMIT' ? 'Asset Owner (Permit)' : 'Owner / Admin';
  }
  if (act === 'ASSET_UPLOADED' || act === 'HASH_GENERATED' || act === 'ENCRYPTION_COMPLETED') {
    return 'Asset Owner';
  }
  if (act === 'AUTHORIZED_ACCESS') {
    return 'Authorized User';
  }
  if (act === 'UNAUTHORIZED_ACCESS_DENIED') {
    return 'Unauthorized Caller';
  }
  if (act === 'TAMPER_DETECTED') {
    return parsed?.action === 'PUBLIC_VERIFY' ? 'Public Verifier' : 'Integrity Check';
  }
  if (act === 'LOGIN_SUCCESS' || act === 'LOGIN_FAILED' || act === 'LOGOUT') {
    return 'User Session';
  }
  if (act === 'BLOCKCHAIN_TRANSACTION_DEMO') {
    return 'Mock Adapter';
  }
  if (act.startsWith('BLOCKCHAIN_')) {
    return 'Blockchain Relayer';
  }
  if (act.includes('RECONCIL')) {
    return 'Reconciliation';
  }
  return 'System Event';
}

export class InvalidAuditPaginationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidAuditPaginationError';
  }
}

export function parseAuditPagination(query: any): { limit: number; offset: number } {
  let limit = 100;
  let offset = 0;

  if (query?.limit !== undefined && query.limit !== '') {
    const rawLimit = String(query.limit).trim();
    if (!/^\d+$/.test(rawLimit)) {
      throw new InvalidAuditPaginationError('Invalid limit parameter: must be an integer between 1 and 200');
    }
    limit = parseInt(rawLimit, 10);
    if (limit < 1 || limit > 200) {
      throw new InvalidAuditPaginationError('Invalid limit parameter: must be between 1 and 200');
    }
  }

  if (query?.offset !== undefined && query.offset !== '') {
    const rawOffset = String(query.offset).trim();
    if (!/^\d+$/.test(rawOffset)) {
      throw new InvalidAuditPaginationError('Invalid offset parameter: must be a non-negative integer');
    }
    offset = parseInt(rawOffset, 10);
    if (offset < 0 || offset > 10000) {
      throw new InvalidAuditPaginationError('Invalid offset parameter: must be between 0 and 10000');
    }
  }

  return { limit, offset };
}

export async function fetchAuthorizedAuditLogs(
  user: { id: string; role: string } | undefined,
  deps: {
    db?: {
      asset: { findMany: (args: any) => Promise<any[]> };
      user: { findUnique: (args: any) => Promise<any> };
      auditEvent: { findMany: (args: any) => Promise<any[]> };
    };
    bcAdapter?: Pick<IBlockchainAdapter, 'checkAccess'>;
    mode?: string;
    limit?: number;
    offset?: number;
  } = {}
): Promise<Array<{ id: string; action: string; timestamp: Date | string; assetId: string | null; actorCategory: string }>> {
  if (!user || !user.id) {
    return [];
  }

  const limit = deps.limit ?? 100;
  const offset = deps.offset ?? 0;
  const db = deps.db || prisma;
  const bcAdapter = deps.bcAdapter || blockchainAdapter;

  if (user.role === 'ADMIN') {
    const adminQuery: any = {
      orderBy: { timestamp: 'desc' },
      take: limit
    };
    if (offset > 0) {
      adminQuery.skip = offset;
    }
    const logs = await db.auditEvent.findMany(adminQuery);
    return logs.map((l: any) => ({
      id: l.id,
      action: l.action,
      timestamp: l.timestamp,
      assetId: extractAuditAssetId(l),
      actorCategory: deriveAuditActorCategory(l.action, l.details)
    }));
  }

  // Non-admin callers only receive metadata for assets they own or hold active permission for
  const ownedAssets = await db.asset.findMany({
    where: { ownerId: user.id },
    select: { id: true }
  });
  const authorizedIds = new Set<string>(ownedAssets.map((a: any) => a.id));

  const userDb = await db.user.findUnique({
    where: { id: user.id },
    select: { walletAddress: true }
  });

  if (userDb?.walletAddress) {
    const allowedStatuses = getShareableAssetStatuses(deps.mode);
    const candidateAssets = await db.asset.findMany({
      where: {
        status: allowedStatuses.length === 1 ? allowedStatuses[0] : { in: allowedStatuses },
        ownerId: { not: user.id }
      },
      select: { id: true }
    });
    for (const candidate of candidateAssets) {
      try {
        const hasAccess = await bcAdapter.checkAccess(candidate.id, userDb.walletAddress);
        if (hasAccess) {
          authorizedIds.add(candidate.id);
        }
      } catch {
        // Fail closed on access lookup failure
      }
    }
  }

  const scopedIds = Array.from(authorizedIds);
  if (scopedIds.length === 0) {
    return [];
  }

  const windowSize = offset + limit;
  const indexedLogs = await db.auditEvent.findMany({
    where: { assetId: { in: scopedIds } },
    orderBy: { timestamp: 'desc' },
    take: windowSize
  });

  // Also check historical rows where assetId column was null but details JSON carries assetId
  const legacyCandidates = await db.auditEvent.findMany({
    where: {
      assetId: null,
      details: { contains: '"assetId"' }
    },
    orderBy: { timestamp: 'desc' },
    take: Math.max(200, windowSize)
  });

  const mergedById = new Map<string, any>();
  for (const row of [...(Array.isArray(indexedLogs) ? indexedLogs : []), ...(Array.isArray(legacyCandidates) ? legacyCandidates : [])]) {
    const resolvedAssetId = extractAuditAssetId(row);
    if (!resolvedAssetId || !authorizedIds.has(resolvedAssetId)) {
      continue;
    }
    if (!mergedById.has(row.id)) {
      mergedById.set(row.id, {
        id: row.id,
        action: row.action,
        timestamp: row.timestamp,
        assetId: resolvedAssetId,
        actorCategory: deriveAuditActorCategory(row.action, row.details)
      });
    }
  }

  return Array.from(mergedById.values())
    .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
    .slice(offset, offset + limit);
}

// Audit Logs
router.get('/audit', authenticateToken, async (req: AuthRequest, res) => {
  try {
    const { limit, offset } = parseAuditPagination(req.query);
    const scopedLogs = await fetchAuthorizedAuditLogs(req.user, { limit, offset });
    res.json(scopedLogs);
  } catch (e: any) {
    if (e instanceof InvalidAuditPaginationError) {
      return res.status(400).json({ error: e.message });
    }
    res.status(500).json({ error: 'Internal error' });
  }
});

export default router;
