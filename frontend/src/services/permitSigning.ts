/**
 * TRUEVAULT PHASE 6 / BATCH 6E: HARDENED EIP-712 CLIENT-SIDE SIGNING SERVICE
 *
 * Implements browser wallet interaction, fail-closed contract address resolution,
 * on-chain DOMAIN_SEPARATOR() verification, connected account verification,
 * fail-closed chain ID retrieval, and strictly dev-gated demo mode.
 */

import type { PermissionPermitPayload } from './api';

// Extend Window interface for Ethereum provider
declare global {
  interface Window {
    ethereum?: {
      isMetaMask?: boolean;
      request: (args: { method: string; params?: any[] | Record<string, any> }) => Promise<any>;
      on?: (eventName: string, handler: (...args: any[]) => void) => void;
      removeListener?: (eventName: string, handler: (...args: any[]) => void) => void;
    };
  }
}

export const ETH_ADDRESS_REGEX = /^0x[a-fA-F0-9]{40}$/;
export const BYTES32_HEX_REGEX = /^0x[a-fA-F0-9]{64}$/;

/**
 * Resolves the verifying contract address.
 * Fails closed in production if VITE_CONTRACT_ADDRESS is missing or malformed.
 * Restricts the Hardhat fallback address strictly to development mode.
 */
export function getVerifyingContractAddress(overrideAddress?: string): string {
  const candidate = (overrideAddress || import.meta.env.VITE_CONTRACT_ADDRESS || '').trim();

  if (candidate) {
    if (!ETH_ADDRESS_REGEX.test(candidate)) {
      throw new Error(`Configured contract address is invalid: ${candidate}`);
    }
    return candidate;
  }

  // Development mode only fallback
  if (import.meta.env.DEV) {
    return '0x5FbDB2315678afecb367f032d93F642f64180aa3';
  }

  throw new Error('Contract address is not configured. VITE_CONTRACT_ADDRESS environment variable is required in production.');
}

export const DEFAULT_CONTRACT_ADDRESS =
  import.meta.env.VITE_CONTRACT_ADDRESS || (import.meta.env.DEV ? '0x5FbDB2315678afecb367f032d93F642f64180aa3' : '');

export const EIP712_DOMAIN_NAME = 'TrueVaultAsset';
export const EIP712_DOMAIN_VERSION = '1';

export const GRANT_PERMIT_TYPES = {
  EIP712Domain: [
    { name: 'name', type: 'string' },
    { name: 'version', type: 'string' },
    { name: 'chainId', type: 'uint256' },
    { name: 'verifyingContract', type: 'address' }
  ],
  GrantPermit: [
    { name: 'tokenId', type: 'uint256' },
    { name: 'owner', type: 'address' },
    { name: 'grantee', type: 'address' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' }
  ]
};

export const REVOKE_PERMIT_TYPES = {
  EIP712Domain: [
    { name: 'name', type: 'string' },
    { name: 'version', type: 'string' },
    { name: 'chainId', type: 'uint256' },
    { name: 'verifyingContract', type: 'address' }
  ],
  RevokePermit: [
    { name: 'tokenId', type: 'uint256' },
    { name: 'owner', type: 'address' },
    { name: 'grantee', type: 'address' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' }
  ]
};

/**
 * Checks whether an EIP-1193 compatible wallet extension is injected in the browser.
 */
export function isWalletAvailable(): boolean {
  return typeof window !== 'undefined' && Boolean(window.ethereum && typeof window.ethereum.request === 'function');
}

/**
 * Gets currently active accounts without triggering a popup.
 * Returns lowercase 42-char address or null if none connected.
 */
export async function getConnectedAccount(): Promise<string | null> {
  if (!isWalletAvailable()) return null;
  try {
    const accounts = await window.ethereum!.request({ method: 'eth_accounts' });
    if (Array.isArray(accounts) && accounts.length > 0 && accounts[0]) {
      return accounts[0].trim().toLowerCase();
    }
    return null;
  } catch (err) {
    console.warn('[PermitSigning] Error querying accounts:', err);
    return null;
  }
}

/**
 * Prompts user to connect their wallet extension via eth_requestAccounts.
 */
export async function connectWallet(): Promise<string> {
  if (!isWalletAvailable()) {
    throw new Error('No Ethereum wallet extension detected. Please install or enable MetaMask or another Web3 browser wallet.');
  }

  try {
    const accounts = await window.ethereum!.request({ method: 'eth_requestAccounts' });
    if (!Array.isArray(accounts) || accounts.length === 0 || !accounts[0]) {
      throw new Error('No accounts selected in wallet.');
    }
    return accounts[0].trim().toLowerCase();
  } catch (err: any) {
    if (err.code === 4001 || err.message?.includes('User rejected') || err.message?.includes('user rejected')) {
      throw new Error('Wallet connection request rejected by user.');
    }
    throw new Error(err.message || 'Failed to connect wallet.');
  }
}

/**
 * Gets the connected network chain ID from the wallet provider.
 * Fails closed in production if the provider is unavailable, response is malformed, or RPC fails.
 */
export async function getConnectedChainId(): Promise<number> {
  if (!isWalletAvailable()) {
    if (import.meta.env.DEV) {
      return 31337;
    }
    throw new Error('No Ethereum wallet extension detected to verify network chain ID.');
  }

  try {
    const chainIdHex = await window.ethereum!.request({ method: 'eth_chainId' });
    if (!chainIdHex || typeof chainIdHex !== 'string') {
      throw new Error(`Malformed chainId response from wallet: ${chainIdHex}`);
    }
    const chainId = parseInt(chainIdHex, 16);
    if (isNaN(chainId) || chainId <= 0) {
      throw new Error(`Invalid numeric chainId parsed from ${chainIdHex}`);
    }
    return chainId;
  } catch (err: any) {
    if (import.meta.env.DEV) {
      console.warn('[PermitSigning] eth_chainId failed in DEV mode, defaulting to 31337:', err.message);
      return 31337;
    }
    throw new Error(`Failed to retrieve verified network chain ID from wallet: ${err.message || err}`);
  }
}

export interface DomainVerificationParams {
  contractAddress: string;
  expectedDomainSeparator: string;
  backendContractAddress?: string | null;
}

/**
 * Verifies that the client's configured contract matches the backend relayer's address
 * and validates the live contract DOMAIN_SEPARATOR() via eth_call (selector 0x3644e515).
 */
export async function verifyDomainSeparator(params: DomainVerificationParams): Promise<string> {
  const { contractAddress, expectedDomainSeparator, backendContractAddress } = params;

  if (!contractAddress || !ETH_ADDRESS_REGEX.test(contractAddress)) {
    throw new Error(`Invalid or missing verifying contract address: ${contractAddress}`);
  }

  if (backendContractAddress && backendContractAddress.trim()) {
    if (backendContractAddress.trim().toLowerCase() !== contractAddress.toLowerCase()) {
      throw new Error(
        `Contract address mismatch: frontend is configured for ${contractAddress} but backend relayer reported ${backendContractAddress}`
      );
    }
  }

  if (!expectedDomainSeparator || !BYTES32_HEX_REGEX.test(expectedDomainSeparator)) {
    throw new Error(`Invalid domain separator provided by backend: ${expectedDomainSeparator}`);
  }

  if (!isWalletAvailable()) {
    return expectedDomainSeparator;
  }

  try {
    const liveSeparator = await window.ethereum!.request({
      method: 'eth_call',
      params: [
        {
          to: contractAddress,
          data: '0x3644e515' // DOMAIN_SEPARATOR() selector
        },
        'latest'
      ]
    });

    if (!liveSeparator || typeof liveSeparator !== 'string' || !BYTES32_HEX_REGEX.test(liveSeparator)) {
      throw new Error(`On-chain DOMAIN_SEPARATOR() returned invalid 32-byte response: ${liveSeparator}`);
    }

    if (liveSeparator.toLowerCase() !== expectedDomainSeparator.toLowerCase()) {
      throw new Error(
        `EIP-712 domain separator mismatch: live contract returned ${liveSeparator} but backend reported ${expectedDomainSeparator}`
      );
    }

    return liveSeparator;
  } catch (err: any) {
    // If in dev environment and mock blockchain adapter is active, handle mock domain separator gracefully
    if (import.meta.env.DEV && expectedDomainSeparator.toLowerCase() === ('0x' + 'da'.repeat(32)).toLowerCase()) {
      console.warn('[PermitSigning] Development mock domain separator detected, skipping live eth_call verification');
      return expectedDomainSeparator;
    }
    throw new Error(`Failed to verify live contract domain separator: ${err.message || err}`);
  }
}

export interface SignPermitParams {
  tokenId: string;
  expectedOwner: string;
  grantee: string;
  nonce: string;
  deadlineSeconds?: number;
  contractAddress?: string;
  expectedDomainSeparator?: string;
  backendContractAddress?: string | null;
}

/**
 * Normalizes error messages from wallet RPC interactions into clean, user-facing text.
 */
function normalizeWalletError(err: any): Error {
  if (!err) return new Error('Unknown wallet error during signing.');
  const msg = err.message || String(err);
  if (err.code === 4001 || msg.includes('User rejected') || msg.includes('user rejected') || msg.includes('User denied')) {
    return new Error('Permit signing cancelled by user in wallet.');
  }
  if (msg.includes('Method not found') || msg.includes('unsupported')) {
    return new Error('Wallet does not support eth_signTypedData_v4 EIP-712 signing.');
  }
  return new Error(msg);
}

/**
 * Verifies that the connected wallet account matches the registered asset owner's wallet.
 */
async function verifyConnectedOwner(expectedOwner: string): Promise<string> {
  let connected = await getConnectedAccount();
  if (!connected) {
    connected = await connectWallet();
  }

  if (connected.toLowerCase() !== expectedOwner.toLowerCase().trim()) {
    const shortConnected = `${connected.slice(0, 6)}...${connected.slice(-4)}`;
    const shortExpected = `${expectedOwner.slice(0, 6)}...${expectedOwner.slice(-4)}`;
    throw new Error(
      `Connected wallet (${shortConnected}) does not match the registered asset owner wallet (${shortExpected}). Please switch accounts in your wallet extension.`
    );
  }

  return connected;
}

/**
 * Generates and signs an EIP-712 GrantPermit using the connected wallet.
 */
export async function signGrantPermit(params: SignPermitParams): Promise<PermissionPermitPayload> {
  const {
    tokenId,
    expectedOwner,
    grantee,
    nonce,
    deadlineSeconds,
    contractAddress,
    expectedDomainSeparator,
    backendContractAddress
  } = params;

  const isDemo = Boolean(import.meta.env.DEV && localStorage.getItem('truevault_demo_mode') === 'true');

  if (!isWalletAvailable()) {
    // Strictly dev-gated demo mode fallback
    if (isDemo) {
      const demoDeadline = (Math.floor(Date.now() / 1000) + (deadlineSeconds || 3600)).toString();
      return {
        tokenId,
        owner: expectedOwner.toLowerCase().trim(),
        grantee: grantee.toLowerCase().trim(),
        nonce,
        deadline: demoDeadline,
        signature: '0x' + 'aa'.repeat(65)
      };
    }
    throw new Error('No Ethereum wallet extension detected. Please install or enable MetaMask to sign the permit.');
  }

  const verifyingContract = getVerifyingContractAddress(contractAddress || backendContractAddress || undefined);
  const owner = await verifyConnectedOwner(expectedOwner);
  const chainId = await getConnectedChainId();

  // Verify domain separator if supplied
  if (expectedDomainSeparator) {
    await verifyDomainSeparator({
      contractAddress: verifyingContract,
      expectedDomainSeparator,
      backendContractAddress
    });
  }

  const deadline = (Math.floor(Date.now() / 1000) + (deadlineSeconds || 3600)).toString();

  const typedData = {
    types: GRANT_PERMIT_TYPES,
    primaryType: 'GrantPermit',
    domain: {
      name: EIP712_DOMAIN_NAME,
      version: EIP712_DOMAIN_VERSION,
      chainId,
      verifyingContract
    },
    message: {
      tokenId,
      owner,
      grantee: grantee.toLowerCase().trim(),
      nonce,
      deadline
    }
  };

  try {
    const signature = await window.ethereum!.request({
      method: 'eth_signTypedData_v4',
      params: [owner, JSON.stringify(typedData)]
    });

    if (!signature || typeof signature !== 'string') {
      throw new Error('Invalid signature returned by wallet.');
    }

    return {
      tokenId,
      owner,
      grantee: grantee.toLowerCase().trim(),
      nonce,
      deadline,
      signature
    };
  } catch (err: any) {
    throw normalizeWalletError(err);
  }
}

/**
 * Generates and signs an EIP-712 RevokePermit using the connected wallet.
 */
export async function signRevokePermit(params: SignPermitParams): Promise<PermissionPermitPayload> {
  const {
    tokenId,
    expectedOwner,
    grantee,
    nonce,
    deadlineSeconds,
    contractAddress,
    expectedDomainSeparator,
    backendContractAddress
  } = params;

  const isDemo = Boolean(import.meta.env.DEV && localStorage.getItem('truevault_demo_mode') === 'true');

  if (!isWalletAvailable()) {
    if (isDemo) {
      const demoDeadline = (Math.floor(Date.now() / 1000) + (deadlineSeconds || 3600)).toString();
      return {
        tokenId,
        owner: expectedOwner.toLowerCase().trim(),
        grantee: grantee.toLowerCase().trim(),
        nonce,
        deadline: demoDeadline,
        signature: '0x' + 'bb'.repeat(65)
      };
    }
    throw new Error('No Ethereum wallet extension detected. Please install or enable MetaMask to sign the revocation permit.');
  }

  const verifyingContract = getVerifyingContractAddress(contractAddress || backendContractAddress || undefined);
  const owner = await verifyConnectedOwner(expectedOwner);
  const chainId = await getConnectedChainId();

  // Verify domain separator if supplied
  if (expectedDomainSeparator) {
    await verifyDomainSeparator({
      contractAddress: verifyingContract,
      expectedDomainSeparator,
      backendContractAddress
    });
  }

  const deadline = (Math.floor(Date.now() / 1000) + (deadlineSeconds || 3600)).toString();

  const typedData = {
    types: REVOKE_PERMIT_TYPES,
    primaryType: 'RevokePermit',
    domain: {
      name: EIP712_DOMAIN_NAME,
      version: EIP712_DOMAIN_VERSION,
      chainId,
      verifyingContract
    },
    message: {
      tokenId,
      owner,
      grantee: grantee.toLowerCase().trim(),
      nonce,
      deadline
    }
  };

  try {
    const signature = await window.ethereum!.request({
      method: 'eth_signTypedData_v4',
      params: [owner, JSON.stringify(typedData)]
    });

    if (!signature || typeof signature !== 'string') {
      throw new Error('Invalid signature returned by wallet.');
    }

    return {
      tokenId,
      owner,
      grantee: grantee.toLowerCase().trim(),
      nonce,
      deadline,
      signature
    };
  } catch (err: any) {
    throw normalizeWalletError(err);
  }
}
