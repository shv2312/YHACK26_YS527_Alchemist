import { ethers } from 'ethers';
import { RealBlockchainAdapter } from './blockchain/RealBlockchainAdapter';

export interface PermissionPermitPayload {
  tokenId: string;
  owner: string;
  grantee: string;
  nonce: string | number | bigint;
  deadline: string | number | bigint;
  signature: string;
}

export interface IdentityRegistrationResult {
  txHash: string | null;
  status: string;
  alreadyVerified?: boolean;
}

export interface IBlockchainAdapter {
  getHealth(): Promise<string>;
  verifyNetwork(): Promise<number>;
  verifyStartupReadiness?(): Promise<void>;
  isVerified(walletAddress: string): Promise<boolean>;
  registerIdentity(walletAddress: string): Promise<IdentityRegistrationResult>;
  mintOwnership(assetId: string, ownerWallet: string, assetHashHex: string): Promise<{ txHash: string; status: string; tokenId: string }>;
  getOwner(assetId: string): Promise<string | null>;
  grantPermission(assetId: string, granteeWallet: string): Promise<{ txHash: string; status: string }>;
  revokePermission(assetId: string, granteeWallet: string): Promise<{ txHash: string; status: string }>;
  getPermissions(assetId: string): Promise<string[]>;
  checkAccess(assetId: string, userWallet: string): Promise<boolean>;
  verifyIntegrity(assetId: string, fileHash: string): Promise<boolean>;
  getNonce(assetId: string): Promise<string>;
  getDomainSeparator(): Promise<string>;
  getContractAddress(): Promise<string>;
  grantPermissionWithPermit(assetId: string, permit: PermissionPermitPayload): Promise<{ txHash: string; status: string }>;
  revokePermissionWithPermit(assetId: string, permit: PermissionPermitPayload): Promise<{ txHash: string; status: string }>;
}

export class MockBlockchainAdapter implements IBlockchainAdapter {
  private grantedPermissions: Map<string, Set<string>> = new Map();
  private mintedTokens: Map<string, { owner: string; fileHash: string; tokenId: string; txHash: string }> = new Map();
  private tokenNonces: Map<string, bigint> = new Map();
  private registeredIdentities: Set<string> = new Set();

  async getHealth(): Promise<string> {
    return 'MOCK';
  }

  async verifyNetwork(): Promise<number> {
    return 31337;
  }

  async isVerified(walletAddress: string): Promise<boolean> {
    const normalized = String(walletAddress || '').toLowerCase().trim();
    if (!/^0x[a-f0-9]{40}$/.test(normalized) || normalized === '0x0000000000000000000000000000000000000000') {
      return false;
    }
    return this.registeredIdentities.has(normalized);
  }

  private nextMockTxHash(prefix: string): string {
    return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  }

  async registerIdentity(walletAddress: string): Promise<IdentityRegistrationResult> {
    const normalized = walletAddress.toLowerCase().trim();
    if (this.registeredIdentities.has(normalized)) {
      return {
        txHash: null,
        status: 'ALREADY_VERIFIED',
        alreadyVerified: true
      };
    }
    console.log(`[Mock Blockchain] Registering identity for ${walletAddress}`);
    this.registeredIdentities.add(normalized);
    return {
      txHash: this.nextMockTxHash('mock_tx_ident'),
      status: 'DEMO',
      alreadyVerified: false
    };
  }

  async mintOwnership(assetId: string, ownerWallet: string, assetHashHex: string): Promise<{ txHash: string; status: string; tokenId: string }> {
    const normalizedOwner = String(ownerWallet || '').toLowerCase().trim();
    if (!/^0x[a-f0-9]{40}$/.test(normalizedOwner) || normalizedOwner === '0x0000000000000000000000000000000000000000') {
      throw new Error('Invalid owner wallet address for minting');
    }
    console.log(`[Mock Blockchain] Minting ownership for asset ${assetId} to ${ownerWallet} with hash ${assetHashHex}`);
    const tokenId = `mock_token_${Date.now()}`;
    const txHash = this.nextMockTxHash('mock_tx');
    const cleanHash = String(assetHashHex || '').trim().replace(/^0x/i, '').toLowerCase();
    this.mintedTokens.set(assetId, {
      owner: normalizedOwner,
      fileHash: cleanHash,
      tokenId,
      txHash
    });
    return {
      txHash,
      status: 'DEMO',
      tokenId
    };
  }

  async getOwner(assetId: string): Promise<string | null> {
    console.log(`[Mock Blockchain] Checking owner for asset ${assetId}`);
    const token = this.mintedTokens.get(assetId);
    if (token) {
      return token.owner;
    }
    return null;
  }

  async grantPermission(assetId: string, granteeWallet: string): Promise<{ txHash: string; status: string }> {
    console.log(`[Mock Blockchain] Granting permission for asset ${assetId} to ${granteeWallet}`);
    const normalizedWallet = granteeWallet.toLowerCase().trim();
    if (!this.grantedPermissions.has(assetId)) {
      this.grantedPermissions.set(assetId, new Set());
    }
    this.grantedPermissions.get(assetId)!.add(normalizedWallet);
    return {
      txHash: this.nextMockTxHash('mock_tx_grant'),
      status: 'DEMO'
    };
  }

  async revokePermission(assetId: string, granteeWallet: string): Promise<{ txHash: string; status: string }> {
    console.log(`[Mock Blockchain] Revoking permission for asset ${assetId} from ${granteeWallet}`);
    const normalizedWallet = granteeWallet.toLowerCase().trim();
    const assetPerms = this.grantedPermissions.get(assetId);
    if (assetPerms) {
      assetPerms.delete(normalizedWallet);
    }
    return {
      txHash: this.nextMockTxHash('mock_tx_revoke'),
      status: 'DEMO'
    };
  }

  async getPermissions(assetId: string): Promise<string[]> {
    const assetPerms = this.grantedPermissions.get(assetId);
    return assetPerms ? Array.from(assetPerms) : [];
  }

  async checkAccess(assetId: string, userWallet: string): Promise<boolean> {
    const normalizedWallet = userWallet.toLowerCase().trim();
    const assetPerms = this.grantedPermissions.get(assetId);
    if (!assetPerms) {
      return false; // Fail closed if no permissions granted for this asset
    }
    return assetPerms.has(normalizedWallet);
  }

  seedMintedToken(assetId: string, ownerWallet: string, fileHash: string, tokenId: string): void {
    const cleanAssetId = String(assetId || '').trim();
    const cleanTokenId = String(tokenId || '').trim();
    const cleanHash = String(fileHash || '').trim().replace(/^0x/i, '').toLowerCase();
    if (!cleanAssetId || !cleanTokenId || !/^[0-9a-f]{64}$/.test(cleanHash)) {
      return;
    }
    this.mintedTokens.set(cleanAssetId, {
      owner: String(ownerWallet || '').toLowerCase().trim(),
      fileHash: cleanHash,
      tokenId: cleanTokenId,
      txHash: `mock_rehydrated_${cleanAssetId}`
    });
  }

  seedRegisteredIdentity(walletAddress: string): void {
    const normalized = String(walletAddress || '').toLowerCase().trim();
    if (/^0x[a-f0-9]{40}$/.test(normalized) && normalized !== '0x0000000000000000000000000000000000000000') {
      this.registeredIdentities.add(normalized);
    }
  }

  seedGrantedPermission(assetId: string, walletAddress: string): void {
    const cleanAssetId = String(assetId || '').trim();
    const normalizedWallet = String(walletAddress || '').toLowerCase().trim();
    if (
      !cleanAssetId ||
      !this.mintedTokens.has(cleanAssetId) ||
      !/^0x[a-f0-9]{40}$/.test(normalizedWallet) ||
      normalizedWallet === '0x0000000000000000000000000000000000000000'
    ) {
      return;
    }
    if (!this.grantedPermissions.has(cleanAssetId)) {
      this.grantedPermissions.set(cleanAssetId, new Set());
    }
    this.grantedPermissions.get(cleanAssetId)!.add(normalizedWallet);
  }

  seedRevokedPermission(assetId: string, walletAddress: string): void {
    const cleanAssetId = String(assetId || '').trim();
    const normalizedWallet = String(walletAddress || '').toLowerCase().trim();
    const assetPerms = this.grantedPermissions.get(cleanAssetId);
    if (assetPerms && normalizedWallet) {
      assetPerms.delete(normalizedWallet);
    }
  }

  seedTokenNonce(assetId: string, nextNonce: bigint | number | string): void {
    const cleanAssetId = String(assetId || '').trim();
    if (!cleanAssetId || !this.mintedTokens.has(cleanAssetId)) {
      return;
    }
    try {
      const parsed = BigInt(nextNonce);
      if (parsed < 0n) return;
      const tokenIdStr = BigInt(ethers.keccak256(ethers.toUtf8Bytes(cleanAssetId))).toString();
      const current = this.tokenNonces.get(tokenIdStr) ?? 0n;
      if (parsed > current) {
        this.tokenNonces.set(tokenIdStr, parsed);
      }
    } catch {
      // Ignore malformed nonce values during replay
    }
  }

  async verifyIntegrity(assetId: string, fileHash: string): Promise<boolean> {
    console.log(`[Mock Blockchain] Verifying integrity for asset ${assetId} with hash ${fileHash}`);
    const cleanHash = String(fileHash || '').trim().replace(/^0x/i, '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(cleanHash)) {
      return false;
    }
    const token = this.mintedTokens.get(assetId);
    if (!token) {
      return false; // Fail closed: never trust unknown or unminted tokens
    }
    return token.fileHash.toLowerCase() === cleanHash;
  }

  async getNonce(assetId: string): Promise<string> {
    const tokenIdStr = BigInt(ethers.keccak256(ethers.toUtf8Bytes(assetId))).toString();
    const nonce = this.tokenNonces.get(tokenIdStr) ?? 0n;
    return nonce.toString();
  }

  async getDomainSeparator(): Promise<string> {
    return '0x' + 'da'.repeat(32);
  }

  async getContractAddress(): Promise<string> {
    return process.env.CONTRACT_ADDRESS || '0x5FbDB2315678afecb367f032d93F642f64180aa3';
  }

  async grantPermissionWithPermit(assetId: string, permit: PermissionPermitPayload): Promise<{ txHash: string; status: string }> {
    console.log(`[Mock Blockchain] Relaying grant permit for asset ${assetId} to ${permit.grantee}`);
    const tokenIdStr = BigInt(ethers.keccak256(ethers.toUtf8Bytes(assetId))).toString();
    const currentNonce = this.tokenNonces.get(tokenIdStr) ?? 0n;

    if (BigInt(permit.nonce) !== currentNonce) {
      throw new Error(`Invalid nonce: expected ${currentNonce}, received ${permit.nonce}`);
    }

    const nowSeconds = BigInt(Math.floor(Date.now() / 1000));
    if (BigInt(permit.deadline) < nowSeconds) {
      throw new Error('Permit expired');
    }

    // Advance nonce
    this.tokenNonces.set(tokenIdStr, currentNonce + 1n);

    // Grant access
    const normalizedGrantee = permit.grantee.toLowerCase().trim();
    if (!this.grantedPermissions.has(assetId)) {
      this.grantedPermissions.set(assetId, new Set());
    }
    this.grantedPermissions.get(assetId)!.add(normalizedGrantee);

    return {
      txHash: this.nextMockTxHash('mock_tx_permit_grant'),
      status: 'DEMO'
    };
  }

  async revokePermissionWithPermit(assetId: string, permit: PermissionPermitPayload): Promise<{ txHash: string; status: string }> {
    console.log(`[Mock Blockchain] Relaying revoke permit for asset ${assetId} from ${permit.grantee}`);
    const tokenIdStr = BigInt(ethers.keccak256(ethers.toUtf8Bytes(assetId))).toString();
    const currentNonce = this.tokenNonces.get(tokenIdStr) ?? 0n;

    if (BigInt(permit.nonce) !== currentNonce) {
      throw new Error(`Invalid nonce: expected ${currentNonce}, received ${permit.nonce}`);
    }

    const nowSeconds = BigInt(Math.floor(Date.now() / 1000));
    if (BigInt(permit.deadline) < nowSeconds) {
      throw new Error('Permit expired');
    }

    // Advance nonce
    this.tokenNonces.set(tokenIdStr, currentNonce + 1n);

    // Revoke access
    const normalizedGrantee = permit.grantee.toLowerCase().trim();
    const assetPerms = this.grantedPermissions.get(assetId);
    if (assetPerms) {
      assetPerms.delete(normalizedGrantee);
    }

    return {
      txHash: this.nextMockTxHash('mock_tx_permit_revoke'),
      status: 'DEMO'
    };
  }
}

// Lazily initialize adapter after startup configuration validation runs.
let initializedAdapter: IBlockchainAdapter | null = null;

export function initializeBlockchainAdapter(): IBlockchainAdapter {
  if (initializedAdapter) {
    return initializedAdapter;
  }

  const mode = process.env.BLOCKCHAIN_MODE;
  if (mode === 'mock') {
    initializedAdapter = new MockBlockchainAdapter();
  } else if (mode === 'real') {
    if (!process.env.BLOCKCHAIN_RPC_URL || !process.env.CONTRACT_ADDRESS || !process.env.BACKEND_PRIVATE_KEY) {
      throw new Error('BLOCKCHAIN_MODE is "real" but required blockchain environment variables are missing.');
    }
    initializedAdapter = new RealBlockchainAdapter(
      process.env.BLOCKCHAIN_RPC_URL,
      process.env.CONTRACT_ADDRESS,
      process.env.BACKEND_PRIVATE_KEY
    );
  } else {
    throw new Error('BLOCKCHAIN_MODE must be explicitly set to "real" or "mock". Silent fallback is disabled.');
  }

  return initializedAdapter;
}

export const blockchainAdapter: IBlockchainAdapter = {
  getHealth: () => initializeBlockchainAdapter().getHealth(),
  verifyNetwork: () => initializeBlockchainAdapter().verifyNetwork(),
  verifyStartupReadiness: () => {
    const target = initializeBlockchainAdapter();
    if (typeof target.verifyStartupReadiness === 'function') {
      return target.verifyStartupReadiness();
    }
    return target.verifyNetwork().then(() => undefined);
  },
  isVerified: (walletAddress: string) => initializeBlockchainAdapter().isVerified(walletAddress),
  registerIdentity: (walletAddress: string) => initializeBlockchainAdapter().registerIdentity(walletAddress),
  mintOwnership: (assetId: string, ownerWallet: string, assetHashHex: string) =>
    initializeBlockchainAdapter().mintOwnership(assetId, ownerWallet, assetHashHex),
  getOwner: (assetId: string) => initializeBlockchainAdapter().getOwner(assetId),
  grantPermission: (assetId: string, granteeWallet: string) =>
    initializeBlockchainAdapter().grantPermission(assetId, granteeWallet),
  revokePermission: (assetId: string, granteeWallet: string) =>
    initializeBlockchainAdapter().revokePermission(assetId, granteeWallet),
  getPermissions: (assetId: string) => initializeBlockchainAdapter().getPermissions(assetId),
  checkAccess: (assetId: string, userWallet: string) =>
    initializeBlockchainAdapter().checkAccess(assetId, userWallet),
  verifyIntegrity: (assetId: string, fileHash: string) =>
    initializeBlockchainAdapter().verifyIntegrity(assetId, fileHash),
  getNonce: (assetId: string) => initializeBlockchainAdapter().getNonce(assetId),
  getDomainSeparator: () => initializeBlockchainAdapter().getDomainSeparator(),
  getContractAddress: () => initializeBlockchainAdapter().getContractAddress(),
  grantPermissionWithPermit: (assetId: string, permit: PermissionPermitPayload) =>
    initializeBlockchainAdapter().grantPermissionWithPermit(assetId, permit),
  revokePermissionWithPermit: (assetId: string, permit: PermissionPermitPayload) =>
    initializeBlockchainAdapter().revokePermissionWithPermit(assetId, permit)
};
