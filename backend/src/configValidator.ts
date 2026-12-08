import {
  ETH_ADDRESS_REGEX,
  EXPECTED_CHAIN_ID,
  ZERO_ADDRESS,
  normalizeAndValidatePrivateKey,
  parseChunkSize,
  parseDeploymentBlock,
  parseMaxFeePerGasWei,
  parseRelayerAddress,
  parseTxConfirmationTimeout
} from './blockchain/RealBlockchainAdapter';
import { getStorageProviderMode, getSupabaseStorageConfig } from './storage';

/**
 * Validates mandatory backend environment configuration on startup.
 * Throws a descriptive, sanitized fatal error if invalid configuration is detected.
 */
export function validateStartupConfig(): void {
  const isProduction = process.env.NODE_ENV === 'production';
  const blockchainMode = process.env.BLOCKCHAIN_MODE;

  // 1. Validate BLOCKCHAIN_MODE
  if (!blockchainMode || (blockchainMode !== 'mock' && blockchainMode !== 'real')) {
    throw new Error('FATAL: BLOCKCHAIN_MODE must be explicitly set to "real" or "mock". Silent fallback is disabled.');
  }

  // 2. Validate FILE_ENCRYPTION_KEY
  const encryptionKey = process.env.FILE_ENCRYPTION_KEY;
  if (!encryptionKey) {
    throw new Error('FATAL: FILE_ENCRYPTION_KEY environment variable is not defined.');
  }

  const isHex64 = /^[0-9a-fA-F]{64}$/.test(encryptionKey.trim());
  if (!isHex64) {
    throw new Error('FATAL: FILE_ENCRYPTION_KEY must be exactly 64 hexadecimal characters representing a 32-byte key.');
  }

  // 3. Validate JWT_SECRET
  const jwtSecret = process.env.JWT_SECRET;
  if (isProduction) {
    if (!jwtSecret || jwtSecret.trim().length === 0) {
      throw new Error('FATAL: JWT_SECRET environment variable must be defined in production.');
    }
    if (jwtSecret.trim().length < 16) {
      throw new Error('FATAL: JWT_SECRET must be at least 16 characters long in production.');
    }
  } else {
    if (!jwtSecret) {
      console.warn('[SECURITY WARNING] JWT_SECRET is not set. Using development-only fallback key. NEVER use this in production.');
    } else if (jwtSecret.length < 16) {
      console.warn('[SECURITY WARNING] JWT_SECRET is shorter than 16 characters.');
    }
  }

  // 4. Validate Real Blockchain Configuration if selected
  if (blockchainMode === 'real') {
    const rpcUrl = process.env.BLOCKCHAIN_RPC_URL;
    const contractAddr = process.env.CONTRACT_ADDRESS;
    const privateKey = process.env.BACKEND_PRIVATE_KEY;

    if (!rpcUrl || !rpcUrl.trim() || !contractAddr || !contractAddr.trim() || !privateKey || !privateKey.trim()) {
      throw new Error('FATAL: BLOCKCHAIN_MODE is "real" but required variables (BLOCKCHAIN_RPC_URL, CONTRACT_ADDRESS, BACKEND_PRIVATE_KEY) are missing.');
    }

    const normalizedContract = contractAddr.trim();
    if (!ETH_ADDRESS_REGEX.test(normalizedContract) || normalizedContract.toLowerCase() === ZERO_ADDRESS) {
      throw new Error('FATAL: CONTRACT_ADDRESS must be a valid non-zero Ethereum address when BLOCKCHAIN_MODE is "real".');
    }

    // Validate BACKEND_PRIVATE_KEY format safely without exposing secret material
    normalizeAndValidatePrivateKey(privateKey);

    // Validate optional BACKEND_RELAYER_ADDRESS if configured
    parseRelayerAddress(process.env.BACKEND_RELAYER_ADDRESS);

    // Require explicit non-negative CONTRACT_DEPLOYMENT_BLOCK in real mode (PRE-6F-Q-02)
    parseDeploymentBlock(process.env.CONTRACT_DEPLOYMENT_BLOCK, true);

    // Validate optional operational tuning parameters if supplied
    parseChunkSize(process.env.RPC_CHUNK_SIZE);
    parseTxConfirmationTimeout(process.env.TX_CONFIRMATION_TIMEOUT_MS);
    parseMaxFeePerGasWei(process.env.MAX_FEE_PER_GAS_GWEI);

    // Reject explicit conflicting chain ID if configured (PRE-6F-Q-04)
    const rawChainId = process.env.BLOCKCHAIN_CHAIN_ID;
    if (rawChainId !== undefined && rawChainId.trim() !== '') {
      const parsedChainId = Number(rawChainId.trim());
      if (!Number.isInteger(parsedChainId) || parsedChainId !== EXPECTED_CHAIN_ID) {
        throw new Error(
          `FATAL: BLOCKCHAIN_CHAIN_ID must be Ethereum Sepolia (${EXPECTED_CHAIN_ID}) when BLOCKCHAIN_MODE is "real".`
        );
      }
    }
  }

  // 5. Validate Storage Provider & Optional Supabase / Permission Cursor Config
  let storageMode: 'local' | 'supabase';
  try {
    storageMode = getStorageProviderMode(process.env.STORAGE_PROVIDER);
  } catch (storageErr: any) {
    throw new Error(`FATAL: ${storageErr.message}`);
  }

  if (storageMode === 'supabase') {
    try {
      getSupabaseStorageConfig(process.env);
    } catch (supabaseErr: any) {
      throw new Error(`FATAL: ${supabaseErr.message}`);
    }
  }

  const rawCursorStore = process.env.PERMISSION_CURSOR_STORE;
  if (rawCursorStore !== undefined && rawCursorStore.trim() !== '') {
    const normalizedCursorStore = rawCursorStore.trim().toLowerCase();
    if (normalizedCursorStore !== 'file' && normalizedCursorStore !== 'postgres') {
      throw new Error(
        `FATAL: Invalid PERMISSION_CURSOR_STORE "${rawCursorStore}": must be "file" or "postgres".`
      );
    }
  }

  // 6. Check Production CORS & Prisma Direct Migration URL
  if (isProduction) {
    const corsOrigin = process.env.CORS_ORIGIN;
    if (!corsOrigin || corsOrigin.trim().length === 0) {
      console.warn('[SECURITY WARNING] CORS_ORIGIN is not configured in production. Rejecting cross-origin requests (fail-closed).');
    }
    if (!process.env.DIRECT_URL || process.env.DIRECT_URL.trim().length === 0) {
      console.warn('[CONFIG WARNING] DIRECT_URL is not set. Prisma migrations against Supabase Pooler require DIRECT_URL.');
    }
  }
}
