/**
 * TRUEVAULT PHASE 2A: HARDENED EIP-712 CLIENT-SIDE SIGNING SERVICE
 *
 * Enforces Ethereum Sepolia (chainId 11155111), cross-validates both backendContractAddress
 * and VITE_CONTRACT_ADDRESS, rejects zero/malformed addresses, validates live DOMAIN_SEPARATOR(),
 * and never silently switches networks or submits wallet signature prompts on wrong chains.
 */

import type { PermissionPermitPayload } from './api';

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

export const SEPOLIA_CHAIN_ID = 11155111;
export const SEPOLIA_CHAIN_ID_HEX = '0xaa36a7';
export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
export const ETH_ADDRESS_REGEX = /^0x[a-fA-F0-9]{40}$/;
export const BYTES32_HEX_REGEX = /^0x[a-fA-F0-9]{64}$/;
export const SIGNATURE_HEX_REGEX = /^0x[a-fA-F0-9]{130}$/;
export const DEV_FALLBACK_CONTRACT_ADDRESS = '0x5FbDB2315678afecb367f032d93F642f64180aa3';

export class WrongNetworkError extends Error {
  public readonly actualChainId: number;
  public readonly expectedChainId: number;

  constructor(actualChainId: number, expectedChainId: number = SEPOLIA_CHAIN_ID) {
    super(
      `Wrong Ethereum network connected (chain ID ${actualChainId}). Please switch your wallet to Ethereum Sepolia (chain ID ${expectedChainId}) using the "Switch to Sepolia" button before signing.`
    );
    this.name = 'WrongNetworkError';
    this.actualChainId = actualChainId;
    this.expectedChainId = expectedChainId;
  }
}

/**
 * Validates that an Ethereum address is strictly 0x + 40 hex characters and not the zero address.
 */
export function validateNonZeroEthAddress(address: string | null | undefined, label: string): string {
  const candidate = typeof address === 'string' ? address.trim() : '';
  if (!candidate || !ETH_ADDRESS_REGEX.test(candidate)) {
    throw new Error(`${label} is missing or invalid: ${candidate || '(empty)'}`);
  }
  if (candidate.toLowerCase() === ZERO_ADDRESS) {
    throw new Error(`${label} cannot be the zero address (${ZERO_ADDRESS}).`);
  }
  return candidate;
}

export interface ContractResolutionOptions {
  contractAddress?: string;
  backendContractAddress?: string | null;
  configuredContractAddress?: string;
  isDev?: boolean;
}

/**
 * Resolves and cross-validates the verifying contract address against both the backend-provided
 * address and VITE_CONTRACT_ADDRESS. Rejects malformed, zero, missing, or mismatched addresses.
 */
export function resolveAndValidateVerifyingContract(
  options: ContractResolutionOptions = {}
): string {
  const isDev = options.isDev ?? import.meta.env.DEV;
  const rawOverride = typeof options.contractAddress === 'string' ? options.contractAddress.trim() : '';
  const rawBackend = typeof options.backendContractAddress === 'string' ? options.backendContractAddress.trim() : '';
  const rawConfigured =
    typeof options.configuredContractAddress === 'string'
      ? options.configuredContractAddress.trim()
      : String(import.meta.env.VITE_CONTRACT_ADDRESS || '').trim();

  const validatedOverride = rawOverride
    ? validateNonZeroEthAddress(rawOverride, 'Contract address override')
    : '';
  const validatedBackend = rawBackend
    ? validateNonZeroEthAddress(rawBackend, 'Backend contract address')
    : '';
  const validatedConfigured = rawConfigured
    ? validateNonZeroEthAddress(rawConfigured, 'VITE_CONTRACT_ADDRESS')
    : '';

  if (validatedBackend && validatedConfigured) {
    if (validatedBackend.toLowerCase() !== validatedConfigured.toLowerCase()) {
      throw new Error(
        `Contract address mismatch: VITE_CONTRACT_ADDRESS (${validatedConfigured}) disagrees with backend contract (${validatedBackend}).`
      );
    }
  }

  if (validatedOverride && validatedBackend) {
    if (validatedOverride.toLowerCase() !== validatedBackend.toLowerCase()) {
      throw new Error(
        `Contract address mismatch: override (${validatedOverride}) disagrees with backend contract (${validatedBackend}).`
      );
    }
  }

  if (validatedOverride && validatedConfigured) {
    if (validatedOverride.toLowerCase() !== validatedConfigured.toLowerCase()) {
      throw new Error(
        `Contract address mismatch: override (${validatedOverride}) disagrees with VITE_CONTRACT_ADDRESS (${validatedConfigured}).`
      );
    }
  }

  const resolved = validatedOverride || validatedConfigured || validatedBackend;
  if (resolved) {
    return resolved;
  }

  if (isDev) {
    return DEV_FALLBACK_CONTRACT_ADDRESS;
  }

  throw new Error(
    'Contract address is not configured. VITE_CONTRACT_ADDRESS environment variable is required in production.'
  );
}

/**
 * Resolves a single verifying contract address while enforcing non-zero validation.
 */
export function getVerifyingContractAddress(overrideAddress?: string): string {
  return resolveAndValidateVerifyingContract({
    contractAddress: overrideAddress
  });
}

export const DEFAULT_CONTRACT_ADDRESS =
  import.meta.env.VITE_CONTRACT_ADDRESS || (import.meta.env.DEV ? DEV_FALLBACK_CONTRACT_ADDRESS : '');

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
    if (err.code === -32002) {
      throw new Error('A wallet connection request is already pending. Please check your wallet extension.');
    }
    throw new Error(err.message || 'Failed to connect wallet.');
  }
}

/**
 * Gets the connected network chain ID from the wallet provider (fails closed on RPC/provider errors).
 */
export async function getConnectedChainId(): Promise<number> {
  if (!isWalletAvailable()) {
    throw new Error('No Ethereum wallet extension detected to verify network chain ID.');
  }

  try {
    const chainIdHex = await window.ethereum!.request({ method: 'eth_chainId' });
    if (!chainIdHex || typeof chainIdHex !== 'string') {
      throw new Error(`Malformed chainId response from wallet: ${chainIdHex}`);
    }
    const chainId = parseInt(chainIdHex, 16);
    if (!Number.isInteger(chainId) || chainId <= 0) {
      throw new Error(`Invalid numeric chainId parsed from ${chainIdHex}`);
    }
    return chainId;
  } catch (err: any) {
    throw new Error(`Failed to retrieve verified network chain ID from wallet: ${err?.message || err}`);
  }
}

/**
 * Enforces that the wallet is connected to Ethereum Sepolia (chainId 11155111).
 * Does NOT auto-switch networks; throws WrongNetworkError if connected to another chain.
 */
export async function assertSepoliaNetwork(expectedChainId: number = SEPOLIA_CHAIN_ID): Promise<number> {
  const chainId = await getConnectedChainId();
  if (chainId !== expectedChainId) {
    throw new WrongNetworkError(chainId, expectedChainId);
  }
  return chainId;
}

/**
 * Explicit user-initiated action to switch the connected wallet to Ethereum Sepolia (11155111).
 * Only invokes wallet_addEthereumChain if Sepolia is missing from the user's wallet (error 4902).
 */
export async function switchToSepoliaNetwork(): Promise<number> {
  if (!isWalletAvailable()) {
    throw new Error('No Ethereum wallet extension detected to switch networks.');
  }

  try {
    await window.ethereum!.request({
      method: 'wallet_switchEthereumChain',
      params: [{ chainId: SEPOLIA_CHAIN_ID_HEX }]
    });
  } catch (err: any) {
    if (err?.code === 4001 || String(err?.message || '').toLowerCase().includes('user rejected')) {
      throw new Error('Network switch to Ethereum Sepolia cancelled by user in wallet.');
    }
    if (err?.code === -32002) {
      throw new Error('A network switch prompt is already open in your wallet extension.');
    }
    if (err?.code === 4902) {
      try {
        await window.ethereum!.request({
          method: 'wallet_addEthereumChain',
          params: [
            {
              chainId: SEPOLIA_CHAIN_ID_HEX,
              chainName: 'Sepolia Test Network',
              nativeCurrency: {
                name: 'SepoliaETH',
                symbol: 'SEP',
                decimals: 18
              },
              rpcUrls: ['https://rpc.sepolia.org'],
              blockExplorerUrls: ['https://sepolia.etherscan.io']
            }
          ]
        });
      } catch (addErr: any) {
        if (addErr?.code === 4001 || String(addErr?.message || '').toLowerCase().includes('user rejected')) {
          throw new Error('Adding Ethereum Sepolia network cancelled by user in wallet.');
        }
        throw new Error(`Failed to add Ethereum Sepolia network: ${addErr?.message || addErr}`);
      }
    } else {
      throw new Error(`Failed to switch wallet to Ethereum Sepolia: ${err?.message || err}`);
    }
  }

  return assertSepoliaNetwork(SEPOLIA_CHAIN_ID);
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

  const validatedContract = validateNonZeroEthAddress(contractAddress, 'Verifying contract address');

  if (backendContractAddress && backendContractAddress.trim()) {
    const validatedBackend = validateNonZeroEthAddress(backendContractAddress, 'Backend contract address');
    if (validatedBackend.toLowerCase() !== validatedContract.toLowerCase()) {
      throw new Error(
        `Contract address mismatch: frontend is configured for ${validatedContract} but backend relayer reported ${validatedBackend}`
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
          to: validatedContract,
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

function normalizeWalletError(err: any): Error {
  if (!err) return new Error('Unknown wallet error during signing.');
  const msg = err.message || String(err);
  if (err.code === 4001 || msg.includes('User rejected') || msg.includes('user rejected') || msg.includes('User denied')) {
    return new Error('Permit signing cancelled by user in wallet.');
  }
  if (err.code === -32002) {
    return new Error('A wallet signature request is already pending. Please check your wallet extension.');
  }
  if (msg.includes('Method not found') || msg.includes('unsupported')) {
    return new Error('Wallet does not support eth_signTypedData_v4 EIP-712 signing.');
  }
  return new Error(msg);
}

async function verifyConnectedOwner(expectedOwner: string): Promise<string> {
  const normalizedExpected = validateNonZeroEthAddress(expectedOwner, 'Registered owner wallet').toLowerCase();
  let connected = await getConnectedAccount();
  if (!connected) {
    connected = await connectWallet();
  }

  if (connected.toLowerCase() !== normalizedExpected) {
    const shortConnected = `${connected.slice(0, 6)}...${connected.slice(-4)}`;
    const shortExpected = `${normalizedExpected.slice(0, 6)}...${normalizedExpected.slice(-4)}`;
    throw new Error(
      `Connected wallet (${shortConnected}) does not match the registered asset owner wallet (${shortExpected}). Please switch accounts in your wallet extension.`
    );
  }

  return connected;
}

async function signPermissionPermit(
  permitType: 'GrantPermit' | 'RevokePermit',
  params: SignPermitParams
): Promise<PermissionPermitPayload> {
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

  const cleanTokenId = String(tokenId || '').trim();
  const cleanNonce = String(nonce ?? '').trim();
  if (!/^\d+$/.test(cleanTokenId)) {
    throw new Error(`Invalid tokenId for permit signing: ${cleanTokenId || '(empty)'}`);
  }
  if (!/^\d+$/.test(cleanNonce)) {
    throw new Error(`Invalid nonce for permit signing: ${cleanNonce || '(empty)'}`);
  }

  const normalizedOwner = validateNonZeroEthAddress(expectedOwner, 'Registered owner wallet').toLowerCase();
  const normalizedGrantee = validateNonZeroEthAddress(grantee, 'Grantee wallet address').toLowerCase();
  if (normalizedGrantee === normalizedOwner) {
    throw new Error('Grantee address cannot be the asset owner address.');
  }

  const isDemo = Boolean(import.meta.env.DEV && localStorage.getItem('truevault_demo_mode') === 'true');
  if (!isWalletAvailable()) {
    if (isDemo) {
      const demoDeadline = (Math.floor(Date.now() / 1000) + (deadlineSeconds || 3600)).toString();
      return {
        tokenId: cleanTokenId,
        owner: normalizedOwner,
        grantee: normalizedGrantee,
        nonce: cleanNonce,
        deadline: demoDeadline,
        signature: '0x' + (permitType === 'GrantPermit' ? 'aa' : 'bb').repeat(65)
      };
    }
    throw new Error(
      permitType === 'GrantPermit'
        ? 'No Ethereum wallet extension detected. Please install or enable MetaMask to sign the permit.'
        : 'No Ethereum wallet extension detected. Please install or enable MetaMask to sign the revocation permit.'
    );
  }

  const verifyingContract = resolveAndValidateVerifyingContract({
    contractAddress,
    backendContractAddress
  });
  const owner = await verifyConnectedOwner(normalizedOwner);
  const chainId = await assertSepoliaNetwork(SEPOLIA_CHAIN_ID);

  if (expectedDomainSeparator) {
    await verifyDomainSeparator({
      contractAddress: verifyingContract,
      expectedDomainSeparator,
      backendContractAddress
    });
  }

  const deadline = (Math.floor(Date.now() / 1000) + (deadlineSeconds || 3600)).toString();
  const typedData = {
    types: permitType === 'GrantPermit' ? GRANT_PERMIT_TYPES : REVOKE_PERMIT_TYPES,
    primaryType: permitType,
    domain: {
      name: EIP712_DOMAIN_NAME,
      version: EIP712_DOMAIN_VERSION,
      chainId,
      verifyingContract
    },
    message: {
      tokenId: cleanTokenId,
      owner,
      grantee: normalizedGrantee,
      nonce: cleanNonce,
      deadline
    }
  };

  try {
    const signature = await window.ethereum!.request({
      method: 'eth_signTypedData_v4',
      params: [owner, JSON.stringify(typedData)]
    });

    if (!signature || typeof signature !== 'string' || !SIGNATURE_HEX_REGEX.test(signature.trim())) {
      throw new Error('Invalid ECDSA signature returned by wallet.');
    }

    return {
      tokenId: cleanTokenId,
      owner,
      grantee: normalizedGrantee,
      nonce: cleanNonce,
      deadline,
      signature: signature.trim()
    };
  } catch (err: any) {
    throw normalizeWalletError(err);
  }
}

/**
 * Generates and signs an EIP-712 GrantPermit on Ethereum Sepolia (chainId 11155111).
 */
export async function signGrantPermit(params: SignPermitParams): Promise<PermissionPermitPayload> {
  return signPermissionPermit('GrantPermit', params);
}

/**
 * Generates and signs an EIP-712 RevokePermit on Ethereum Sepolia (chainId 11155111).
 */
export async function signRevokePermit(params: SignPermitParams): Promise<PermissionPermitPayload> {
  return signPermissionPermit('RevokePermit', params);
}

/**
 * Signs a server-issued wallet-binding challenge via personal_sign after explicit user confirmation.
 * Enforces Sepolia chain ID (11155111) and verified active wallet match before calling personal_sign.
 */
export async function signWalletBindingChallenge(
  message: string,
  expectedWallet: string
): Promise<string> {
  if (typeof message !== 'string' || !message.trim()) {
    throw new Error('Wallet binding challenge message is required.');
  }
  if (!isWalletAvailable()) {
    throw new Error('No Ethereum wallet extension detected. Please install or enable MetaMask to bind your wallet.');
  }

  const normalizedExpected = validateNonZeroEthAddress(expectedWallet, 'Target wallet address').toLowerCase();
  const account = await verifyConnectedOwner(normalizedExpected);
  await assertSepoliaNetwork(SEPOLIA_CHAIN_ID);

  try {
    const signature = await window.ethereum!.request({
      method: 'personal_sign',
      params: [message, account]
    });

    if (!signature || typeof signature !== 'string' || !SIGNATURE_HEX_REGEX.test(signature.trim())) {
      throw new Error('Invalid ECDSA signature returned by wallet.');
    }

    return signature.trim();
  } catch (err: any) {
    throw normalizeWalletError(err);
  }
}
