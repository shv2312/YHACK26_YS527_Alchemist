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

    if (!rpcUrl || !contractAddr || !privateKey) {
      throw new Error('FATAL: BLOCKCHAIN_MODE is "real" but required variables (BLOCKCHAIN_RPC_URL, CONTRACT_ADDRESS, BACKEND_PRIVATE_KEY) are missing.');
    }
  }

  // 5. Check Production CORS
  if (isProduction) {
    const corsOrigin = process.env.CORS_ORIGIN;
    if (!corsOrigin || corsOrigin.trim().length === 0) {
      console.warn('[SECURITY WARNING] CORS_ORIGIN is not configured in production. Rejecting cross-origin requests (fail-closed).');
    }
  }
}
