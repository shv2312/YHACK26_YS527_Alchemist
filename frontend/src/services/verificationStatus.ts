export interface PublicVerificationPresentation {
  verified: boolean;
  isTemporaryUnavailable: boolean;
  heading: string;
  description: string;
  cardBorderClass: string;
  badgeStatus: 'success' | 'info' | 'warning' | 'danger';
  badgeText: string;
  integrityLabel: string;
  integrityClass: string;
}

/**
 * Maps /api/assets/verify/:hash outcomes into honest UI status presentation so temporary storage
 * or blockchain outages are surfaced as retryable errors rather than false tamper alerts.
 */
export function classifyPublicVerificationResult(
  verified: boolean,
  blockchainStatus: string,
  fileName?: string | null
): PublicVerificationPresentation {
  if (verified) {
    const isDemo = blockchainStatus === 'DEMO';
    return {
      verified: true,
      isTemporaryUnavailable: false,
      heading: 'Asset Record Verified',
      description: fileName
        ? `Matched from file: ${fileName}`
        : 'Cryptographic proof verified on TrueVault',
      cardBorderClass: 'border-border-light',
      badgeStatus: isDemo ? 'info' : 'success',
      badgeText: isDemo ? 'Demo Ledger' : 'Verified Ledger',
      integrityLabel: 'PASSED (UNMODIFIED)',
      integrityClass: 'bg-emerald-50 text-emerald-700 border-emerald-200'
    };
  }

  if (blockchainStatus === 'STORAGE_UNAVAILABLE') {
    return {
      verified: false,
      isTemporaryUnavailable: true,
      heading: 'Temporary Verification Error',
      description:
        'Encrypted document storage is temporarily unavailable. Integrity could not be confirmed right now; please try again shortly.',
      cardBorderClass: 'border-amber-200',
      badgeStatus: 'warning',
      badgeText: 'Storage Unavailable',
      integrityLabel: 'TEMPORARILY UNAVAILABLE (STORAGE)',
      integrityClass: 'bg-amber-50 text-amber-700 border-amber-200'
    };
  }

  if (blockchainStatus === 'BLOCKCHAIN_UNAVAILABLE') {
    return {
      verified: false,
      isTemporaryUnavailable: true,
      heading: 'Temporary Verification Error',
      description:
        'Blockchain verification service is temporarily unavailable. Please try again shortly.',
      cardBorderClass: 'border-amber-200',
      badgeStatus: 'warning',
      badgeText: 'Blockchain Unavailable',
      integrityLabel: 'TEMPORARILY UNAVAILABLE (BLOCKCHAIN)',
      integrityClass: 'bg-amber-50 text-amber-700 border-amber-200'
    };
  }

  if (blockchainStatus === 'PENDING' || blockchainStatus === 'FAILED') {
    return {
      verified: false,
      isTemporaryUnavailable: false,
      heading: 'Integrity Verification Failed',
      description: 'Asset record is not confirmed on the blockchain yet.',
      cardBorderClass: 'border-red-200',
      badgeStatus: 'danger',
      badgeText: 'Verification Failed',
      integrityLabel: 'FAILED (UNCONFIRMED RECORD)',
      integrityClass: 'bg-red-50 text-red-700 border-red-200'
    };
  }

  return {
    verified: false,
    isTemporaryUnavailable: false,
    heading: 'Integrity Verification Failed',
    description:
      blockchainStatus === 'TAMPER_DETECTED'
        ? 'Stored file integrity check failed or ciphertext was altered.'
        : 'Asset record is not confirmed or integrity check failed.',
    cardBorderClass: 'border-red-200',
    badgeStatus: 'danger',
    badgeText: blockchainStatus === 'TAMPER_DETECTED' ? 'Tamper Detected' : 'Verification Failed',
    integrityLabel: 'FAILED (TAMPERED)',
    integrityClass: 'bg-red-50 text-red-700 border-red-200'
  };
}
