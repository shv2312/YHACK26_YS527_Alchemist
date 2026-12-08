import fs from 'fs';
import path from 'path';
import { ethers } from 'ethers';
import { PrismaClient } from '@prisma/client';
import { IBlockchainAdapter, IdentityRegistrationResult, PermissionPermitPayload } from '../blockchainAdapter';
import { getStorageDir, getStorageProviderMode } from '../storage';

export const EXPECTED_CHAIN_ID = 11155111;
export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
export const ZERO_PRIVATE_KEY_HEX = `0x${'0'.repeat(64)}`;

/**
 * Loads the compiled TrueVaultAsset ABI JSON synced from Hardhat artifacts.
 * Resolves relative to compiled dist/ or ts-node src/ paths.
 */
export function loadTrueVaultAssetAbi(): any[] {
  const candidates = [
    path.join(__dirname, 'TrueVaultAsset.abi.json'),
    path.resolve(__dirname, '..', '..', 'src', 'blockchain', 'TrueVaultAsset.abi.json')
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed;
      }
    }
  }
  throw new Error('Synced TrueVaultAsset.abi.json artifact could not be located.');
}

export const TRUEVAULT_CONTRACT_ABI = loadTrueVaultAssetAbi();

export const ETH_ADDRESS_REGEX = /^0x[a-fA-F0-9]{40}$/;
export const ETH_PRIVATE_KEY_REGEX = /^(0x)?[0-9a-fA-F]{64}$/;
export const HEX_32_BYTES_REGEX = /^[0-9a-f]{64}$/;

export const DEFAULT_RPC_CHUNK_SIZE = 2000;
export const MIN_RPC_CHUNK_SIZE = 100;
export const MAX_RPC_CHUNK_SIZE = 10000;
export const ADAPTIVE_MIN_LOG_BLOCK_SPAN = 10;

export const DEFAULT_PERMISSION_REORG_LOOKBACK_BLOCKS = 12;
export const DEFAULT_RPC_LOG_RETRY_ATTEMPTS = 3;
export const DEFAULT_RPC_LOG_RETRY_BASE_MS = 250;

export const ACCESS_GRANTED_TOPIC0 = ethers.id('AccessGranted(uint256,address)');
export const ACCESS_REVOKED_TOPIC0 = ethers.id('AccessRevoked(uint256,address)');
export const TRUEVAULT_CONTRACT_INTERFACE = new ethers.Interface(TRUEVAULT_CONTRACT_ABI);

export const DEFAULT_TX_CONFIRMATION_TIMEOUT_MS = 120_000;
export const MIN_TX_CONFIRMATION_TIMEOUT_MS = 5_000;
export const MAX_TX_CONFIRMATION_TIMEOUT_MS = 600_000;
export const DEFAULT_RPC_HTTP_TIMEOUT_MS = 9_000;

/**
 * Builds an ethers v6 JsonRpcProvider configured with an explicit bounded FetchRequest HTTP timeout
 * (default 9000ms instead of ethers' 300000ms default) so stalled RPCs fail promptly.
 */
export function createJsonRpcProvider(
  rpcUrl: string,
  httpTimeoutMs: number = DEFAULT_RPC_HTTP_TIMEOUT_MS
): ethers.JsonRpcProvider {
  const normalizedUrl = String(rpcUrl || '').trim();
  if (/^https?:\/\//i.test(normalizedUrl)) {
    const fetchRequest = new ethers.FetchRequest(normalizedUrl);
    fetchRequest.timeout = httpTimeoutMs;
    return new ethers.JsonRpcProvider(fetchRequest);
  }
  return new ethers.JsonRpcProvider(normalizedUrl);
}

export interface PermissionEventData {
  type: 'GRANT' | 'REVOKE';
  wallet: string;
  blockNumber: number;
  transactionIndex: number;
  index: number;
}

export interface PermissionSyncCursor {
  version: 1;
  chainId: number;
  contractAddress: string;
  tokenId: string;
  syncedFromBlock: number;
  lastSyncedBlock: number;
  events: PermissionEventData[];
}

export interface PermissionCursorStore {
  load(key: string): PermissionSyncCursor | null | Promise<PermissionSyncCursor | null>;
  save(key: string, cursor: PermissionSyncCursor): void | Promise<void>;
}

export class InMemoryPermissionCursorStore implements PermissionCursorStore {
  private readonly store = new Map<string, PermissionSyncCursor>();

  load(key: string): PermissionSyncCursor | null {
    const entry = this.store.get(key);
    if (!entry) return null;
    return {
      ...entry,
      events: entry.events.map((ev) => ({ ...ev }))
    };
  }

  save(key: string, cursor: PermissionSyncCursor): void {
    this.store.set(key, {
      ...cursor,
      events: cursor.events.map((ev) => ({ ...ev }))
    });
  }
}

export class FilePermissionCursorStore implements PermissionCursorStore {
  private readonly dirPath: string;

  constructor(dirPath: string) {
    this.dirPath = dirPath;
  }

  private getFilePath(key: string): string {
    const safeKey = key.replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(this.dirPath, `${safeKey}.json`);
  }

  load(key: string): PermissionSyncCursor | null {
    try {
      const target = this.getFilePath(key);
      if (!fs.existsSync(target)) return null;
      const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
      if (!isValidPermissionSyncCursor(parsed)) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  save(key: string, cursor: PermissionSyncCursor): void {
    fs.mkdirSync(this.dirPath, { recursive: true });
    const target = this.getFilePath(key);
    const tmpPath = `${target}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(cursor), 'utf8');
    fs.renameSync(tmpPath, target);
  }
}

export interface PermissionCursorDbDelegate {
  permissionCursor: {
    findUnique: (args: any) => Promise<any>;
    upsert: (args: any) => Promise<any>;
  };
}

/**
 * Durable PostgreSQL-backed permission sync cursor store (for ephemeral container environments like Render Free).
 */
export class PostgresPermissionCursorStore implements PermissionCursorStore {
  private prismaClient: any = null;
  private readonly dbDelegate?: PermissionCursorDbDelegate;

  constructor(dbDelegate?: PermissionCursorDbDelegate) {
    this.dbDelegate = dbDelegate;
  }

  private getDb(): PermissionCursorDbDelegate {
    if (this.dbDelegate) {
      return this.dbDelegate;
    }
    if (!this.prismaClient) {
      this.prismaClient = new PrismaClient();
    }
    return this.prismaClient;
  }

  async load(key: string): Promise<PermissionSyncCursor | null> {
    try {
      const row = await this.getDb().permissionCursor.findUnique({ where: { key } });
      if (!row) {
        return null;
      }
      const parsedEvents = typeof row.eventsJson === 'string' ? JSON.parse(row.eventsJson) : row.eventsJson;
      const candidate = {
        version: 1,
        chainId: row.chainId,
        contractAddress: row.contractAddress,
        tokenId: row.tokenId,
        syncedFromBlock: row.syncedFromBlock,
        lastSyncedBlock: row.lastSyncedBlock,
        events: parsedEvents
      };
      if (!isValidPermissionSyncCursor(candidate)) {
        return null;
      }
      return candidate;
    } catch (err: any) {
      console.warn('[PermissionCursorStore] Failed to load PostgreSQL cursor:', sanitizeBlockchainError(err));
      return null;
    }
  }

  async save(key: string, cursor: PermissionSyncCursor): Promise<void> {
    if (!isValidPermissionSyncCursor(cursor)) {
      throw new Error('Refusing to persist invalid permission sync cursor.');
    }
    const serializedEvents = JSON.stringify(cursor.events);
    await this.getDb().permissionCursor.upsert({
      where: { key },
      update: {
        chainId: cursor.chainId,
        contractAddress: cursor.contractAddress,
        tokenId: cursor.tokenId,
        syncedFromBlock: cursor.syncedFromBlock,
        lastSyncedBlock: cursor.lastSyncedBlock,
        eventsJson: serializedEvents
      },
      create: {
        key,
        chainId: cursor.chainId,
        contractAddress: cursor.contractAddress,
        tokenId: cursor.tokenId,
        syncedFromBlock: cursor.syncedFromBlock,
        lastSyncedBlock: cursor.lastSyncedBlock,
        eventsJson: serializedEvents
      }
    });
  }
}

export function resolveDefaultPermissionCursorStore(): PermissionCursorStore {
  const configured = (process.env.PERMISSION_CURSOR_STORE || '').trim().toLowerCase();
  if (configured === 'postgres') {
    return new PostgresPermissionCursorStore();
  }
  if (configured === 'file') {
    return new FilePermissionCursorStore(path.join(getStorageDir(), '.permission-cursors'));
  }
  if (getStorageProviderMode() === 'supabase') {
    return new PostgresPermissionCursorStore();
  }
  return new FilePermissionCursorStore(path.join(getStorageDir(), '.permission-cursors'));
}

export function isValidPermissionSyncCursor(value: any): value is PermissionSyncCursor {
  if (!value || typeof value !== 'object') return false;
  if (value.version !== 1) return false;
  if (!Number.isInteger(value.chainId) || value.chainId <= 0) return false;
  if (typeof value.contractAddress !== 'string' || !ETH_ADDRESS_REGEX.test(value.contractAddress)) return false;
  if (typeof value.tokenId !== 'string' || !/^\d+$/.test(value.tokenId)) return false;
  if (!Number.isInteger(value.syncedFromBlock) || value.syncedFromBlock < 0) return false;
  if (!Number.isInteger(value.lastSyncedBlock) || value.lastSyncedBlock < value.syncedFromBlock) return false;
  if (!Array.isArray(value.events)) return false;
  for (const ev of value.events) {
    if (!ev || typeof ev !== 'object') return false;
    if (ev.type !== 'GRANT' && ev.type !== 'REVOKE') return false;
    if (typeof ev.wallet !== 'string' || !ETH_ADDRESS_REGEX.test(ev.wallet)) return false;
    if (!Number.isInteger(ev.blockNumber) || ev.blockNumber < 0) return false;
    if (!Number.isInteger(ev.transactionIndex) || ev.transactionIndex < 0) return false;
    if (!Number.isInteger(ev.index) || ev.index < 0) return false;
  }
  return true;
}

export interface BlockChunk {
  from: number;
  to: number;
}

/**
 * Safely parses and validates CONTRACT_DEPLOYMENT_BLOCK.
 * When requireExplicit is true (real blockchain mode), missing/empty values fail closed.
 * When requireExplicit is false (legacy/optional helper usage), empty returns 0.
 */
export function parseDeploymentBlock(envValue?: string, requireExplicit: boolean = false): number {
  if (envValue === undefined || envValue === null || envValue.trim() === '') {
    if (requireExplicit) {
      throw new Error(
        'CONTRACT_DEPLOYMENT_BLOCK is required in real blockchain mode and cannot be empty or undefined.'
      );
    }
    return 0;
  }
  const trimmed = envValue.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid CONTRACT_DEPLOYMENT_BLOCK configuration: "${envValue}". Must be a non-negative integer.`);
  }
  const parsed = parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid CONTRACT_DEPLOYMENT_BLOCK configuration: "${envValue}". Must be a non-negative safe integer.`);
  }
  return parsed;
}

/**
 * Safely parses and validates RPC_CHUNK_SIZE.
 * Returns DEFAULT_RPC_CHUNK_SIZE (2000) if not configured. Throws if malformed or out of bounds.
 */
export function parseChunkSize(envValue?: string): number {
  if (envValue === undefined || envValue === null || envValue.trim() === '') {
    return DEFAULT_RPC_CHUNK_SIZE;
  }
  const trimmed = envValue.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid RPC_CHUNK_SIZE configuration: "${envValue}". Must be a positive integer between ${MIN_RPC_CHUNK_SIZE} and ${MAX_RPC_CHUNK_SIZE}.`);
  }
  const parsed = parseInt(trimmed, 10);
  if (parsed < MIN_RPC_CHUNK_SIZE || parsed > MAX_RPC_CHUNK_SIZE) {
    throw new Error(`RPC_CHUNK_SIZE ${parsed} out of allowed bounds (${MIN_RPC_CHUNK_SIZE} - ${MAX_RPC_CHUNK_SIZE}).`);
  }
  return parsed;
}

/**
 * Computes contiguous, non-overlapping block chunks spanning fromBlock to toBlock.
 * Returns an empty array if fromBlock > toBlock.
 */
export function calculateBlockChunks(fromBlock: number, toBlock: number, chunkSize: number): BlockChunk[] {
  if (!Number.isInteger(fromBlock) || fromBlock < 0) {
    throw new Error(`Invalid fromBlock: ${fromBlock}. Must be a non-negative integer.`);
  }
  if (!Number.isInteger(toBlock) || toBlock < 0) {
    throw new Error(`Invalid toBlock: ${toBlock}. Must be a non-negative integer.`);
  }
  if (!Number.isInteger(chunkSize) || chunkSize < 1) {
    throw new Error(`Invalid chunkSize: ${chunkSize}. Must be a positive integer.`);
  }
  if (fromBlock > toBlock) {
    return [];
  }

  const chunks: BlockChunk[] = [];
  let current = fromBlock;
  while (current <= toBlock) {
    const chunkEnd = Math.min(current + chunkSize - 1, toBlock);
    chunks.push({ from: current, to: chunkEnd });
    current = chunkEnd + 1;
  }
  return chunks;
}

/**
 * Converts and strictly validates an ethers event log into PermissionEventData.
 * Fails safely if decoding arguments or ordering metadata are missing/invalid.
 */
export function mapEventLogToPermissionData(event: any, type: 'GRANT' | 'REVOKE'): PermissionEventData {
  if (!event || typeof event !== 'object') {
    throw new Error(`Malformed ${type} event: expected event object`);
  }
  if (!('args' in event) || !event.args || event.args[1] === undefined || event.args[1] === null) {
    throw new Error(`Failed to decode ${type} event arguments at block ${event.blockNumber}, tx ${event.transactionIndex}, index ${event.index}`);
  }
  const wallet = String(event.args[1]).trim();
  if (!ETH_ADDRESS_REGEX.test(wallet)) {
    throw new Error(`Invalid wallet address "${wallet}" in ${type} event at block ${event.blockNumber}, tx ${event.transactionIndex}, index ${event.index}`);
  }
  if (!Number.isInteger(event.blockNumber) || event.blockNumber < 0) {
    throw new Error(`Invalid blockNumber in ${type} event: ${event.blockNumber}`);
  }
  if (!Number.isInteger(event.transactionIndex) || event.transactionIndex < 0) {
    throw new Error(`Invalid transactionIndex in ${type} event: ${event.transactionIndex}`);
  }
  if (!Number.isInteger(event.index) || event.index < 0) {
    throw new Error(`Invalid log index in ${type} event: ${event.index}`);
  }
  return {
    type,
    wallet,
    blockNumber: event.blockNumber,
    transactionIndex: event.transactionIndex,
    index: event.index
  };
}

/**
 * Validates all permission event entries and returns a canonically sorted copy.
 * Enforces strict numeric, type, address, and unambiguous global coordinate uniqueness.
 */
export function sortAndValidatePermissionEvents(events: PermissionEventData[]): PermissionEventData[] {
  if (!Array.isArray(events)) {
    throw new Error('Events must be an array');
  }

  const seenTuples = new Set<string>();

  // Validate all events BEFORE sorting
  for (const ev of events) {
    if (!ev || typeof ev !== 'object') {
      throw new Error('Event entry must be an object');
    }
    if (ev.type !== 'GRANT' && ev.type !== 'REVOKE') {
      throw new Error(`Invalid event type "${(ev as any).type}". Expected 'GRANT' or 'REVOKE'.`);
    }
    if (
      !Number.isInteger(ev.blockNumber) ||
      !Number.isInteger(ev.transactionIndex) ||
      !Number.isInteger(ev.index) ||
      ev.blockNumber < 0 ||
      ev.transactionIndex < 0 ||
      ev.index < 0
    ) {
      throw new Error(
        `Invalid event metadata for ordering: blockNumber=${ev.blockNumber}, txIndex=${ev.transactionIndex}, index=${ev.index}. Must be finite non-negative integers.`
      );
    }
    if (!ev.wallet || typeof ev.wallet !== 'string' || !ETH_ADDRESS_REGEX.test(ev.wallet.trim())) {
      throw new Error(`Invalid event grantee wallet address: "${ev.wallet}"`);
    }

    const tupleKey = `${ev.blockNumber}:${ev.transactionIndex}:${ev.index}`;
    if (seenTuples.has(tupleKey)) {
      throw new Error(
        `Ambiguous or duplicate event ordering tuple detected globally: block=${ev.blockNumber}, txIndex=${ev.transactionIndex}, index=${ev.index}`
      );
    }
    seenTuples.add(tupleKey);
  }

  // Sort chronologically by blockNumber, then transactionIndex, then log index
  return [...events].sort((a, b) => {
    if (a.blockNumber !== b.blockNumber) {
      return a.blockNumber - b.blockNumber;
    }
    if (a.transactionIndex !== b.transactionIndex) {
      return a.transactionIndex - b.transactionIndex;
    }
    return a.index - b.index;
  });
}

/**
 * Pure function to chronologically sort and reconstruct active permissions.
 * Solves SEC-5C-01 and SEC-5D-03 with strict numeric, type, address, and unambiguous ordering validation.
 */
export function replayPermissionEvents(events: PermissionEventData[]): string[] {
  const sorted = sortAndValidatePermissionEvents(events);

  const activeWallets = new Set<string>();
  for (const ev of sorted) {
    const normalized = ev.wallet.trim().toLowerCase();
    if (ev.type === 'GRANT') {
      activeWallets.add(normalized);
    } else if (ev.type === 'REVOKE') {
      activeWallets.delete(normalized);
    }
  }

  return Array.from(activeWallets);
}

export const IDENTITY_RECEIPT_CONFIRMATION_ERROR =
  'Identity registration transaction did not confirm cleanly.';
export const TX_RECEIPT_CONFIRMATION_ERROR =
  'Blockchain transaction did not confirm cleanly.';
export const WRONG_NETWORK_ERROR =
  `Wrong blockchain network detected (expected Ethereum Sepolia ${EXPECTED_CHAIN_ID}).`;

const INTERNAL_WRONG_NETWORK_REGEX = new RegExp(
  `^Wrong blockchain network detected(?:: chain ID (?:\\d+|NaN) \\(expected Ethereum Sepolia ${EXPECTED_CHAIN_ID}\\)\\.)?$`
);
const ERC721_NONEXISTENT_TOKEN_SELECTOR = ethers
  .id('ERC721NonexistentToken(uint256)')
  .slice(0, 10)
  .toLowerCase();

/**
 * Classifies whether a contract call error explicitly confirms a nonexistent ERC721 token
 * versus a transient RPC/network/provider failure (SEC-6F-X-02).
 */
export function isNonexistentTokenError(err: any): boolean {
  if (!err) return false;
  if (err?.revert?.name === 'ERC721NonexistentToken') {
    return true;
  }
  if (
    typeof err?.data === 'string' &&
    err.data.toLowerCase().startsWith(ERC721_NONEXISTENT_TOKEN_SELECTOR)
  ) {
    return true;
  }
  const msg = String(err.reason || err.shortMessage || err.message || '');
  return /ERC721NonexistentToken|ERC721:\s*invalid token ID|nonexistent token/i.test(msg);
}

export const TX_CONFIRMATION_TIMEOUT_ERROR =
  'Blockchain transaction confirmation timed out.';
export const WALLET_NOT_VERIFIED_ERROR =
  'Wallet is not verified for minting';

/**
 * Parses optional BACKEND_RELAYER_ADDRESS and returns the checksummed address or null when unset.
 * Fails closed on malformed format, bad checksum, or zero address.
 */
export function parseRelayerAddress(envValue?: string): string | null {
  if (envValue === undefined || envValue === null || envValue.trim() === '') {
    return null;
  }
  const trimmed = envValue.trim();
  if (!ETH_ADDRESS_REGEX.test(trimmed)) {
    throw new Error('FATAL: BACKEND_RELAYER_ADDRESS must be a valid non-zero Ethereum address.');
  }
  let checksummed: string;
  try {
    checksummed = ethers.getAddress(trimmed);
  } catch {
    throw new Error('FATAL: BACKEND_RELAYER_ADDRESS has an invalid Ethereum address checksum.');
  }
  if (checksummed === ZERO_ADDRESS) {
    throw new Error('FATAL: BACKEND_RELAYER_ADDRESS cannot be the zero address.');
  }
  return checksummed;
}

/**
 * Validates that a private key string is a 32-byte non-zero hex key without revealing it in errors.
 */
export function normalizeAndValidatePrivateKey(rawKey?: string): string {
  if (typeof rawKey !== 'string' || rawKey.trim() === '') {
    throw new Error('BACKEND_PRIVATE_KEY must be a non-empty 64-character hex private key.');
  }
  const trimmed = rawKey.trim();
  if (!ETH_PRIVATE_KEY_REGEX.test(trimmed)) {
    throw new Error('BACKEND_PRIVATE_KEY must be a valid 64-character hex string (with optional 0x prefix).');
  }
  const normalized = trimmed.startsWith('0x') || trimmed.startsWith('0X') ? `0x${trimmed.slice(2)}` : `0x${trimmed}`;
  if (normalized.toLowerCase() === ZERO_PRIVATE_KEY_HEX) {
    throw new Error('BACKEND_PRIVATE_KEY cannot be the zero key.');
  }
  try {
    new ethers.Wallet(normalized);
  } catch {
    throw new Error('BACKEND_PRIVATE_KEY is not a valid secp256k1 private key.');
  }
  return normalized;
}

/**
 * Parses and bounds TX_CONFIRMATION_TIMEOUT_MS for receipt confirmation waits.
 */
export function parseTxConfirmationTimeout(envValue?: string): number {
  if (envValue === undefined || envValue === null || envValue.trim() === '') {
    return DEFAULT_TX_CONFIRMATION_TIMEOUT_MS;
  }
  const trimmed = envValue.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `Invalid TX_CONFIRMATION_TIMEOUT_MS configuration. Must be an integer between ${MIN_TX_CONFIRMATION_TIMEOUT_MS} and ${MAX_TX_CONFIRMATION_TIMEOUT_MS}.`
    );
  }
  const parsed = parseInt(trimmed, 10);
  if (parsed < MIN_TX_CONFIRMATION_TIMEOUT_MS || parsed > MAX_TX_CONFIRMATION_TIMEOUT_MS) {
    throw new Error(
      `TX_CONFIRMATION_TIMEOUT_MS ${parsed} out of allowed bounds (${MIN_TX_CONFIRMATION_TIMEOUT_MS} - ${MAX_TX_CONFIRMATION_TIMEOUT_MS}).`
    );
  }
  return parsed;
}

/**
 * Parses optional MAX_FEE_PER_GAS_GWEI cap (positive decimal string) into wei.
 */
export function parseMaxFeePerGasWei(envValue?: string): bigint | null {
  if (envValue === undefined || envValue === null || envValue.trim() === '') {
    return null;
  }
  const trimmed = envValue.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) {
    throw new Error(`Invalid MAX_FEE_PER_GAS_GWEI configuration: "${trimmed}". Must be a positive number.`);
  }
  const parsedWei = ethers.parseUnits(trimmed, 'gwei');
  if (parsedWei <= 0n) {
    throw new Error('MAX_FEE_PER_GAS_GWEI must be greater than zero.');
  }
  return parsedWei;
}

function extractRpcErrorCode(err: any): unknown {
  return err?.info?.error?.code ?? err?.error?.code ?? err?.code;
}

function extractRpcErrorText(err: any): string {
  return [
    err?.info?.error?.message,
    err?.error?.message,
    err?.reason,
    err?.shortMessage,
    err?.message
  ]
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
    .join(' ')
    .toLowerCase();
}

/**
 * Detects RPC provider errors caused by excessive eth_getLogs block ranges (e.g. Alchemy 10-block limit).
 */
export function isRpcLogRangeLimitError(err: any): boolean {
  if (!err) return false;
  const code = extractRpcErrorCode(err);
  const msg = extractRpcErrorText(err);
  if (
    msg.includes('10 block') ||
    msg.includes('block range') ||
    msg.includes('exceeds max') ||
    msg.includes('query returned more than') ||
    msg.includes('log response size exceeded') ||
    msg.includes('too many blocks') ||
    msg.includes('400 bad request')
  ) {
    return true;
  }
  return (code === -32602 || code === -32005 || code === -32600) && msg.includes('block');
}

const TRANSIENT_RPC_CODES = new Set([
  'TIMEOUT',
  'ECONNRESET',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'EPIPE',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT'
]);

/**
 * Detects transient RPC rate-limiting or temporary network/transport failures eligible for bounded retry.
 */
export function isRpcRateLimitOrTransientError(err: any): boolean {
  if (!err || isRpcLogRangeLimitError(err)) return false;
  const httpStatus = err?.info?.responseStatus ?? err?.status;
  if (httpStatus === 429 || httpStatus === 502 || httpStatus === 503 || httpStatus === 504) {
    return true;
  }
  const code = extractRpcErrorCode(err);
  if (code === -32005 || code === -32016) {
    return true;
  }
  if (typeof code === 'string' && TRANSIENT_RPC_CODES.has(code.trim().toUpperCase())) {
    return true;
  }
  const msg = extractRpcErrorText(err);
  return (
    msg.includes('429') ||
    msg.includes('too many requests') ||
    msg.includes('rate limit') ||
    msg.includes('compute units') ||
    msg.includes('throttl') ||
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('econnrefused') ||
    msg.includes('eai_again') ||
    msg.includes('epipe') ||
    msg.includes('socket hang up') ||
    msg.includes('socket disconnected') ||
    msg.includes('client network socket disconnected') ||
    msg.includes('secure tls connection') ||
    msg.includes('request timeout') ||
    msg.includes('timeout') ||
    msg.includes('network error') ||
    msg.includes('connection reset') ||
    msg.includes('temporarily unavailable') ||
    msg.includes('bad gateway') ||
    msg.includes('gateway timeout')
  );
}

/**
 * Detects genuine RPC node limitations indicating historical archive state is pruned or unsupported
 * (distinct from transient timeouts or transport disconnects).
 */
export function isUnsupportedHistoricalStateError(err: any): boolean {
  if (!err || isNonexistentTokenError(err) || isRpcRateLimitOrTransientError(err)) {
    return false;
  }
  const msg = extractRpcErrorText(err);
  return (
    msg.includes('missing trie node') ||
    msg.includes('state not available') ||
    msg.includes('historical state') ||
    msg.includes('header not found') ||
    msg.includes('pruned') ||
    msg.includes('proof window') ||
    msg.includes('old data') ||
    msg.includes('unknown block') ||
    msg.includes('unsupported block')
  );
}

/**
 * Normalizes a 32-byte SHA-256 hex digest (with or without 0x prefix) into lowercase 0x-prefixed form.
 */
export function normalizeAssetHashHex(fileHash: string): string | null {
  if (typeof fileHash !== 'string') return null;
  const clean = fileHash.trim().replace(/^0x/i, '').toLowerCase();
  if (!HEX_32_BYTES_REGEX.test(clean)) {
    return null;
  }
  return `0x${clean}`;
}

/**
 * Sanitizes blockchain error messages to prevent exposing internal RPC credentials,
 * private keys, or infrastructure topology to clients while preserving actionable contract revert reasons.
 */
export function sanitizeBlockchainError(err: any): string {
  if (!err) return 'Unknown blockchain error';
  const msg = String(err.reason || err.shortMessage || err.message || err);

  // Extract custom TrueVaultAsset revert reasons
  const match = msg.match(/TrueVaultAsset:[^"'\n\r]+/);
  if (match) {
    return match[0].trim();
  }

  // Return fixed normalized message for internal wrong-network errors (no raw passthrough)
  if (INTERNAL_WRONG_NETWORK_REGEX.test(msg)) {
    return WRONG_NETWORK_ERROR;
  }

  // Return fixed, normalized messages for internal receipt confirmation errors (no raw passthrough)
  if (msg === IDENTITY_RECEIPT_CONFIRMATION_ERROR) {
    return IDENTITY_RECEIPT_CONFIRMATION_ERROR;
  }
  if (msg === TX_RECEIPT_CONFIRMATION_ERROR) {
    return TX_RECEIPT_CONFIRMATION_ERROR;
  }
  if (msg === TX_CONFIRMATION_TIMEOUT_ERROR) {
    return TX_CONFIRMATION_TIMEOUT_ERROR;
  }
  if (msg === WALLET_NOT_VERIFIED_ERROR || msg === `Minting failed: ${WALLET_NOT_VERIFIED_ERROR}`) {
    return WALLET_NOT_VERIFIED_ERROR;
  }
  if (msg.includes('MAX_FEE_PER_GAS_GWEI')) {
    return msg;
  }

  // Network / RPC provider errors
  if (msg.includes('network') || msg.includes('timeout') || msg.includes('ECONNREFUSED') || msg.includes('ENOTFOUND')) {
    return 'Blockchain network or RPC provider connection error';
  }

  // Contract execution reverts
  if (msg.includes('CALL_EXCEPTION') || msg.includes('execution reverted')) {
    return 'Blockchain transaction reverted by contract';
  }

  return 'Transaction submission failed on blockchain';
}

function assertConfirmedReceipt(
  tx: any,
  receipt: any,
  failureMessage = TX_RECEIPT_CONFIRMATION_ERROR
): string {
  if (!receipt || receipt.status !== 1) {
    throw new Error(failureMessage);
  }
  const txHash = receipt.hash || tx?.hash;
  if (!txHash) {
    throw new Error(failureMessage);
  }
  return txHash;
}

async function waitForConfirmedReceipt(
  tx: any,
  timeoutMs: number,
  failureMessage = TX_RECEIPT_CONFIRMATION_ERROR
): Promise<string> {
  if (!tx || typeof tx.wait !== 'function') {
    throw new Error(failureMessage);
  }
  let timer: NodeJS.Timeout | null = null;
  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(TX_CONFIRMATION_TIMEOUT_ERROR)), timeoutMs);
    });
    const receipt = await Promise.race([tx.wait(1), timeoutPromise]);
    return assertConfirmedReceipt(tx, receipt, failureMessage);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export class RealBlockchainAdapter implements IBlockchainAdapter {
  private provider: ethers.JsonRpcProvider;
  private wallet?: ethers.Wallet;
  private contract: ethers.Contract;
  private configuredContractAddress: string;
  private cursorStore: PermissionCursorStore;
  private sleepFn: (ms: number) => Promise<void>;
  private reorgSafetyBlocks: number;
  private maxLogRetries: number;
  private retryBaseDelayMs: number;
  private jitterFn: (baseDelayMs: number) => number;
  private learnedMaxLogBlockSpan: number | null = null;
  private writeQueue?: Promise<void>;
  private inflightPermissionQueries = new Map<string, Promise<string[]>>();

  constructor(
    rpcUrl: string,
    contractAddress: string,
    privateKey: string,
    deps?: {
      provider?: any;
      contract?: any;
      cursorStore?: PermissionCursorStore;
      sleep?: (ms: number) => Promise<void>;
      jitter?: (baseDelayMs: number) => number;
      reorgSafetyBlocks?: number;
      maxLogRetries?: number;
      retryBaseDelayMs?: number;
    }
  ) {
    this.provider = deps?.provider || createJsonRpcProvider(rpcUrl);
    this.configuredContractAddress = contractAddress;
    this.cursorStore = deps?.cursorStore || resolveDefaultPermissionCursorStore();
    this.sleepFn = deps?.sleep || ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.reorgSafetyBlocks = deps?.reorgSafetyBlocks ?? DEFAULT_PERMISSION_REORG_LOOKBACK_BLOCKS;
    this.maxLogRetries = deps?.maxLogRetries ?? DEFAULT_RPC_LOG_RETRY_ATTEMPTS;
    this.retryBaseDelayMs = deps?.retryBaseDelayMs ?? DEFAULT_RPC_LOG_RETRY_BASE_MS;
    this.jitterFn =
      deps?.jitter ||
      ((baseDelayMs: number) => (baseDelayMs > 0 ? Math.floor(Math.random() * Math.max(1, Math.floor(baseDelayMs * 0.25))) : 0));
    if (deps?.contract) {
      this.contract = deps.contract;
    } else {
      const validatedKey = normalizeAndValidatePrivateKey(privateKey);
      this.wallet = new ethers.Wallet(validatedKey, this.provider);
      this.contract = new ethers.Contract(contractAddress, TRUEVAULT_CONTRACT_ABI, this.wallet);
    }
  }

  getSignerAddress(): string | null {
    return this.wallet?.address || null;
  }

  private enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
    const prev = this.writeQueue ?? Promise.resolve();
    const result = prev.then(task, task);
    this.writeQueue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  private async prepareWriteTxOverrides(contractMethod: any, args: any[]): Promise<Record<string, any> | null> {
    const overrides: Record<string, any> = {};
    let hasOverrides = false;

    if (typeof this.provider?.getFeeData === 'function') {
      const feeData = await this.provider.getFeeData();
      const maxFeeCapWei = parseMaxFeePerGasWei(process.env.MAX_FEE_PER_GAS_GWEI);
      const effectiveMaxFee = feeData?.maxFeePerGas ?? feeData?.gasPrice ?? null;
      if (maxFeeCapWei !== null && effectiveMaxFee !== null && effectiveMaxFee > maxFeeCapWei) {
        throw new Error(
          `Network fee (${ethers.formatUnits(effectiveMaxFee, 'gwei')} gwei) exceeds MAX_FEE_PER_GAS_GWEI cap.`
        );
      }
    }

    if (typeof contractMethod?.estimateGas === 'function') {
      const estimatedGas: bigint = await contractMethod.estimateGas(...args);
      overrides.gasLimit = (estimatedGas * 120n) / 100n;
      hasOverrides = true;
    }

    return hasOverrides ? overrides : null;
  }

  private async submitWriteTransaction(
    methodName: string,
    args: any[],
    failureMessage = TX_RECEIPT_CONFIRMATION_ERROR
  ): Promise<string> {
    return this.enqueueWrite(async () => {
      const contractMethod = (this.contract as any)[methodName];
      const overrides = await this.prepareWriteTxOverrides(contractMethod, args);
      const tx = overrides ? await contractMethod(...args, overrides) : await contractMethod(...args);
      const timeoutMs = parseTxConfirmationTimeout(process.env.TX_CONFIRMATION_TIMEOUT_MS);
      return waitForConfirmedReceipt(tx, timeoutMs, failureMessage);
    });
  }

  /**
   * Verifies Sepolia chain identity, deployed contract bytecode, and relayer role/balance readiness.
   */
  async verifyStartupReadiness(): Promise<void> {
    await this.verifyNetwork();

    const contractAddress = await this.contract.getAddress();
    const code = await this.provider.getCode(contractAddress);
    if (!code || code === '0x') {
      throw new Error(`No contract bytecode found at CONTRACT_ADDRESS (${contractAddress}).`);
    }

    const expectedRelayerAddress = parseRelayerAddress(process.env.BACKEND_RELAYER_ADDRESS);
    const signerAddress = this.getSignerAddress();
    if (!signerAddress) {
      return;
    }

    if (
      expectedRelayerAddress !== null &&
      signerAddress.toLowerCase() !== expectedRelayerAddress.toLowerCase()
    ) {
      throw new Error(
        `Backend relayer signer (${signerAddress}) does not match configured BACKEND_RELAYER_ADDRESS (${expectedRelayerAddress}).`
      );
    }

    const [verifierRole, officialRole, adminRole] = await Promise.all([
      this.contract.VERIFIER_ROLE(),
      this.contract.OFFICIAL_ROLE(),
      this.contract.DEFAULT_ADMIN_ROLE()
    ]);

    const [hasVerifier, hasOfficial, hasAdmin, balanceWei] = await Promise.all([
      this.contract.hasRole(verifierRole, signerAddress),
      this.contract.hasRole(officialRole, signerAddress),
      this.contract.hasRole(adminRole, signerAddress),
      this.provider.getBalance(signerAddress)
    ]);

    if (!hasVerifier || !hasOfficial) {
      throw new Error(
        `Backend relayer (${signerAddress}) is missing required on-chain roles (VERIFIER_ROLE=${Boolean(hasVerifier)}, OFFICIAL_ROLE=${Boolean(hasOfficial)}).`
      );
    }

    if (hasAdmin) {
      throw new Error(
        `Backend relayer (${signerAddress}) holds DEFAULT_ADMIN_ROLE. Refusing startup; dedicated non-admin relayer required.`
      );
    }

    if (balanceWei === 0n) {
      throw new Error(
        `Backend relayer (${signerAddress}) has zero Sepolia ETH balance for transaction gas.`
      );
    }
  }

  async verifyNetwork(): Promise<number> {
    let network;
    try {
      network = await this.provider.getNetwork();
    } catch (e: any) {
      throw new Error(`Blockchain network verification failed: ${sanitizeBlockchainError(e)}`);
    }

    const chainId = Number(network?.chainId);
    if (!Number.isInteger(chainId) || chainId !== EXPECTED_CHAIN_ID) {
      throw new Error(
        `Wrong blockchain network detected: chain ID ${chainId} (expected Ethereum Sepolia ${EXPECTED_CHAIN_ID}).`
      );
    }
    return chainId;
  }

  async getHealth(): Promise<string> {
    try {
      const network = await this.provider.getNetwork();
      const chainId = Number(network?.chainId);
      if (!Number.isInteger(chainId) || chainId !== EXPECTED_CHAIN_ID) {
        return `Wrong Network (chainId ${chainId}, expected ${EXPECTED_CHAIN_ID})`;
      }
      const code = await this.provider.getCode(await this.contract.getAddress());
      if (code === '0x') {
        return 'RPC Reachable, Contract Missing';
      }
      return 'AVAILABLE';
    } catch (e) {
      return 'RPC Unavailable';
    }
  }

  async isVerified(walletAddress: string): Promise<boolean> {
    await this.verifyNetwork();
    return this.contract.isVerified(walletAddress);
  }

  async registerIdentity(walletAddress: string): Promise<IdentityRegistrationResult> {
    if (typeof walletAddress !== 'string' || !ETH_ADDRESS_REGEX.test(walletAddress.trim())) {
      throw new Error('Invalid wallet address format for identity registration.');
    }

    let normalizedWallet: string;
    try {
      normalizedWallet = ethers.getAddress(walletAddress.trim());
    } catch {
      throw new Error('Invalid wallet address checksum for identity registration.');
    }

    if (normalizedWallet === ZERO_ADDRESS) {
      throw new Error('Zero address cannot be registered as a verified identity.');
    }

    await this.verifyNetwork();

    try {
      const alreadyVerified = await this.contract.isVerified(normalizedWallet);
      if (alreadyVerified === true) {
        return {
          txHash: null,
          status: 'ALREADY_VERIFIED',
          alreadyVerified: true
        };
      }

      const txHash = await this.submitWriteTransaction(
        'registerIdentity',
        [normalizedWallet],
        IDENTITY_RECEIPT_CONFIRMATION_ERROR
      );
      return {
        txHash,
        status: 'CONFIRMED',
        alreadyVerified: false
      };
    } catch (e: any) {
      const sanitized = sanitizeBlockchainError(e);
      if (sanitized.includes('identity already registered')) {
        return {
          txHash: null,
          status: 'ALREADY_VERIFIED',
          alreadyVerified: true
        };
      }
      console.error('[Blockchain] registerIdentity failed:', sanitized);
      throw new Error(`Identity registration failed: ${sanitized}`);
    }
  }

  async mintOwnership(assetId: string, ownerWallet: string, assetHashHex: string): Promise<{ txHash: string; status: string; tokenId: string }> {
    try {
      await this.verifyNetwork();

      // Ensure the wallet is verified before minting
      const verified = await this.contract.isVerified(ownerWallet);
      if (!verified) {
        throw new Error('Wallet is not verified for minting');
      }

      // Convert the string UUID to a tokenId (hash it to uint256)
      const tokenIdStr = BigInt(ethers.keccak256(ethers.toUtf8Bytes(assetId))).toString();
      const formattedHash = normalizeAssetHashHex(assetHashHex) || `0x${String(assetHashHex).trim().replace(/^0x/i, '')}`;

      const txHash = await this.submitWriteTransaction('mintAsset', [ownerWallet, tokenIdStr, formattedHash]);
      return { txHash, status: 'CONFIRMED', tokenId: tokenIdStr };
    } catch (e: any) {
      const sanitized = e.message === 'Wallet is not verified for minting'
        ? e.message
        : sanitizeBlockchainError(e);
      console.error('[Blockchain] mintOwnership failed:', sanitized);
      throw new Error(`Minting failed: ${sanitized}`);
    }
  }

  async getOwner(assetId: string): Promise<string | null> {
    await this.verifyNetwork();
    try {
      const tokenIdStr = BigInt(ethers.keccak256(ethers.toUtf8Bytes(assetId))).toString();
      return await this.contract.ownerOf(tokenIdStr);
    } catch (e: any) {
      if (isNonexistentTokenError(e)) {
        return null;
      }
      const sanitized = sanitizeBlockchainError(e);
      console.error('[Blockchain] getOwner failed:', sanitized);
      throw new Error(`Ownership query failed: ${sanitized}`);
    }
  }

  async grantPermission(assetId: string, granteeWallet: string): Promise<{ txHash: string; status: string }> {
    try {
      await this.verifyNetwork();
      const tokenIdStr = BigInt(ethers.keccak256(ethers.toUtf8Bytes(assetId))).toString();
      const txHash = await this.submitWriteTransaction('grantAccess', [tokenIdStr, granteeWallet]);
      return { txHash, status: 'CONFIRMED' };
    } catch (e: any) {
      const sanitized = sanitizeBlockchainError(e);
      console.error('[Blockchain] grantPermission failed:', sanitized);
      throw new Error(`Granting permission failed: ${sanitized}`);
    }
  }

  async revokePermission(assetId: string, granteeWallet: string): Promise<{ txHash: string; status: string }> {
    try {
      await this.verifyNetwork();
      const tokenIdStr = BigInt(ethers.keccak256(ethers.toUtf8Bytes(assetId))).toString();
      const txHash = await this.submitWriteTransaction('revokeAccess', [tokenIdStr, granteeWallet]);
      return { txHash, status: 'CONFIRMED' };
    } catch (e: any) {
      const sanitized = sanitizeBlockchainError(e);
      console.error('[Blockchain] revokePermission failed:', sanitized);
      throw new Error(`Revoking permission failed: ${sanitized}`);
    }
  }

  private async executeRpcWithRetry<T>(
    operation: () => Promise<T>,
    shouldRetry: (err: any) => boolean = isRpcRateLimitOrTransientError
  ): Promise<T> {
    let attempt = 0;
    while (true) {
      try {
        return await operation();
      } catch (err: any) {
        if (shouldRetry(err) && attempt < this.maxLogRetries) {
          const expDelayMs = this.retryBaseDelayMs * Math.pow(2, attempt);
          const jitterMs = expDelayMs > 0 ? Math.max(0, this.jitterFn(expDelayMs)) : 0;
          attempt += 1;
          await this.sleepFn(expDelayMs + jitterMs);
          continue;
        }
        throw err;
      }
    }
  }

  private async callOwnerOfAtBlock(tokenIdStr: string, blockTag: number): Promise<string> {
    return this.executeRpcWithRetry(
      () => (this.contract as any).ownerOf(tokenIdStr, { blockTag }),
      (err) => !isNonexistentTokenError(err) && !isUnsupportedHistoricalStateError(err) && isRpcRateLimitOrTransientError(err)
    );
  }

  private async findTokenMintBlock(
    tokenIdStr: string,
    fromBlock: number,
    endingBlock: number
  ): Promise<{ exists: boolean; mintBlock: number }> {
    if (typeof (this.contract as any)?.ownerOf !== 'function') {
      return { exists: true, mintBlock: fromBlock };
    }

    // 1. Confirm token exists at endingBlock; nonexistent tokens cannot have permission events.
    try {
      await this.callOwnerOfAtBlock(tokenIdStr, endingBlock);
    } catch (err: any) {
      if (isNonexistentTokenError(err)) {
        return { exists: false, mintBlock: endingBlock };
      }
      if (isUnsupportedHistoricalStateError(err)) {
        return { exists: true, mintBlock: fromBlock };
      }
      throw err;
    }

    if (fromBlock >= endingBlock) {
      return { exists: true, mintBlock: fromBlock };
    }

    // 2. If token already existed at deployment/fromBlock, scan full window.
    try {
      await this.callOwnerOfAtBlock(tokenIdStr, fromBlock);
      return { exists: true, mintBlock: fromBlock };
    } catch (err: any) {
      if (isNonexistentTokenError(err)) {
        // Expected: token was minted after fromBlock; proceed with binary search.
      } else if (isUnsupportedHistoricalStateError(err)) {
        // Genuine non-archive RPC lacking historical state: fail safe to full deployment range.
        return { exists: true, mintBlock: fromBlock };
      } else {
        throw err;
      }
    }

    // 3. Binary search [fromBlock + 1, endingBlock] for the exact mint block.
    let low = fromBlock + 1;
    let high = endingBlock;
    let mintBlock = endingBlock;

    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      try {
        await this.callOwnerOfAtBlock(tokenIdStr, mid);
        mintBlock = mid;
        high = mid - 1;
      } catch (err: any) {
        if (isNonexistentTokenError(err)) {
          low = mid + 1;
        } else if (isUnsupportedHistoricalStateError(err)) {
          // Genuine non-archive historical-state limitation: fall back to proven lower bound.
          return { exists: true, mintBlock: low > fromBlock + 1 ? low - 1 : fromBlock };
        } else {
          throw err;
        }
      }
    }

    return { exists: true, mintBlock };
  }

  private parseCombinedPermissionLogs(
    rawLogs: any[],
    tokenIdBigInt: bigint
  ): PermissionEventData[] {
    const iface = (this.contract as any)?.interface || TRUEVAULT_CONTRACT_INTERFACE;
    const parsedEvents: PermissionEventData[] = [];
    for (const rawLog of rawLogs) {
      if (!rawLog || typeof rawLog !== 'object') {
        throw new Error('Malformed raw event log received from RPC provider');
      }
      const topic0 = Array.isArray(rawLog.topics) && typeof rawLog.topics[0] === 'string'
        ? rawLog.topics[0].toLowerCase()
        : '';
      const decoded = typeof iface?.parseLog === 'function'
        ? iface.parseLog({ topics: rawLog.topics, data: rawLog.data })
        : TRUEVAULT_CONTRACT_INTERFACE.parseLog({ topics: rawLog.topics, data: rawLog.data });

      if (!decoded || (decoded.name !== 'AccessGranted' && decoded.name !== 'AccessRevoked')) {
        if (topic0 === ACCESS_GRANTED_TOPIC0.toLowerCase() || topic0 === ACCESS_REVOKED_TOPIC0.toLowerCase()) {
          throw new Error('Failed to decode permission event arguments');
        }
        continue;
      }

      if (decoded.args && decoded.args[0] !== undefined && decoded.args[0] !== null) {
        if (BigInt(decoded.args[0]) !== tokenIdBigInt) {
          continue;
        }
      }

      const eventType: 'GRANT' | 'REVOKE' = decoded.name === 'AccessGranted' ? 'GRANT' : 'REVOKE';
      parsedEvents.push(
        mapEventLogToPermissionData(
          {
            args: decoded.args,
            blockNumber: rawLog.blockNumber,
            transactionIndex: rawLog.transactionIndex,
            index: rawLog.index ?? rawLog.logIndex
          },
          eventType
        )
      );
    }
    return parsedEvents;
  }

  private async fetchPermissionChunkWithRetry(
    resolvedContractAddr: string,
    tokenIdBigInt: bigint,
    tokenIdStr: string,
    tokenIdTopic: string,
    fromBlock: number,
    toBlock: number
  ): Promise<PermissionEventData[]> {
    return this.executeRpcWithRetry(async () => {
      if (typeof (this.provider as any)?.getLogs === 'function') {
        const rawLogs = await (this.provider as any).getLogs({
          address: resolvedContractAddr,
          fromBlock,
          toBlock,
          topics: [[ACCESS_GRANTED_TOPIC0, ACCESS_REVOKED_TOPIC0], tokenIdTopic]
        });
        return this.parseCombinedPermissionLogs(Array.isArray(rawLogs) ? rawLogs : [], tokenIdBigInt);
      }

      const grantedFilter = this.contract.filters.AccessGranted(tokenIdStr);
      const revokedFilter = this.contract.filters.AccessRevoked(tokenIdStr);
      const [grantedEvents, revokedEvents] = await Promise.all([
        this.contract.queryFilter(grantedFilter, fromBlock, toBlock),
        this.contract.queryFilter(revokedFilter, fromBlock, toBlock)
      ]);
      const chunkEvents: PermissionEventData[] = [];
      for (const event of grantedEvents) {
        chunkEvents.push(mapEventLogToPermissionData(event, 'GRANT'));
      }
      for (const event of revokedEvents) {
        chunkEvents.push(mapEventLogToPermissionData(event, 'REVOKE'));
      }
      return chunkEvents;
    });
  }

  async getPermissions(assetId: string): Promise<string[]> {
    const queryKey = String(assetId || '');
    const existing = this.inflightPermissionQueries.get(queryKey);
    if (existing) {
      return existing.then((list) => [...list]);
    }
    const runPromise = this.executeGetPermissions(assetId).finally(() => {
      if (this.inflightPermissionQueries.get(queryKey) === runPromise) {
        this.inflightPermissionQueries.delete(queryKey);
      }
    });
    this.inflightPermissionQueries.set(queryKey, runPromise);
    return runPromise.then((list) => [...list]);
  }

  private async executeGetPermissions(assetId: string): Promise<string[]> {
    try {
      await this.verifyNetwork();
      const tokenIdBigInt = BigInt(ethers.keccak256(ethers.toUtf8Bytes(assetId)));
      const tokenIdStr = tokenIdBigInt.toString();
      const tokenIdTopic = ethers.zeroPadValue(ethers.toBeHex(tokenIdBigInt), 32);

      // Strictly require CONTRACT_DEPLOYMENT_BLOCK in real mode (PRE-6F-Q-02)
      const fromBlock = parseDeploymentBlock(process.env.CONTRACT_DEPLOYMENT_BLOCK, true);

      // Validate & resolve configured chunk size (default 2000, bounds 100-10000) (SEC-5D-01)
      let activeChunkSize = parseChunkSize(process.env.RPC_CHUNK_SIZE);
      if (this.learnedMaxLogBlockSpan !== null) {
        activeChunkSize = Math.min(activeChunkSize, this.learnedMaxLogBlockSpan);
      }

      // Resolve consistent ending block height across the complete scan
      const endingBlock = await this.provider.getBlockNumber();

      // Safe handling when deployment block is beyond current chain height
      if (fromBlock > endingBlock) {
        console.warn(`[Blockchain] CONTRACT_DEPLOYMENT_BLOCK (${fromBlock}) is greater than current block (${endingBlock}). Returning empty permissions.`);
        return [];
      }

      const resolvedContractAddr =
        typeof (this.contract as any)?.getAddress === 'function'
          ? await (this.contract as any).getAddress()
          : this.configuredContractAddress;
      const cursorKey = `${EXPECTED_CHAIN_ID}_${resolvedContractAddr.toLowerCase()}_${tokenIdStr}`;
      const persisted = await this.cursorStore.load(cursorKey);

      const hasUsableCursor = Boolean(
        persisted &&
        persisted.version === 1 &&
        persisted.chainId === EXPECTED_CHAIN_ID &&
        persisted.contractAddress.toLowerCase() === resolvedContractAddr.toLowerCase() &&
        persisted.tokenId === tokenIdStr &&
        persisted.syncedFromBlock >= fromBlock &&
        persisted.syncedFromBlock <= endingBlock
      );

      let syncedFromBlock: number;
      let scanStart: number;
      let retainedPriorEvents: PermissionEventData[] = [];

      if (hasUsableCursor && persisted) {
        syncedFromBlock = persisted.syncedFromBlock;
        const anchorBlock = Math.min(persisted.lastSyncedBlock, endingBlock);
        scanStart = Math.max(syncedFromBlock, anchorBlock - Math.max(0, this.reorgSafetyBlocks));
        retainedPriorEvents = persisted.events.filter((ev) => ev.blockNumber < scanStart);
      } else {
        const mintLookup = await this.findTokenMintBlock(tokenIdStr, fromBlock, endingBlock);
        if (!mintLookup.exists) {
          return [];
        }
        syncedFromBlock = Math.max(fromBlock, mintLookup.mintBlock);
        scanStart = syncedFromBlock;
      }

      const fetchedEvents: PermissionEventData[] = [];
      let cursor = scanStart;

      // Query sequentially with adaptive range subdivision & bounded rate-limit retries
      while (cursor <= endingBlock) {
        const chunkEnd = Math.min(cursor + activeChunkSize - 1, endingBlock);
        try {
          const chunkEvents = await this.fetchPermissionChunkWithRetry(
            resolvedContractAddr,
            tokenIdBigInt,
            tokenIdStr,
            tokenIdTopic,
            cursor,
            chunkEnd
          );
          fetchedEvents.push(...chunkEvents);
          cursor = chunkEnd + 1;
        } catch (chunkErr: any) {
          const currentSpan = chunkEnd - cursor + 1;
          if (currentSpan > 1 && isRpcLogRangeLimitError(chunkErr)) {
            activeChunkSize =
              currentSpan > ADAPTIVE_MIN_LOG_BLOCK_SPAN
                ? ADAPTIVE_MIN_LOG_BLOCK_SPAN
                : Math.max(1, Math.floor(currentSpan / 2));
            this.learnedMaxLogBlockSpan = activeChunkSize;
            continue;
          }
          throw chunkErr;
        }
      }

      const unifiedEvents = [...retainedPriorEvents, ...fetchedEvents];
      const sortedCanonicalEvents = sortAndValidatePermissionEvents(unifiedEvents);
      const activePermissions = replayPermissionEvents(sortedCanonicalEvents);

      await this.cursorStore.save(cursorKey, {
        version: 1,
        chainId: EXPECTED_CHAIN_ID,
        contractAddress: resolvedContractAddr,
        tokenId: tokenIdStr,
        syncedFromBlock,
        lastSyncedBlock: endingBlock,
        events: sortedCanonicalEvents
      });

      return activePermissions;
    } catch (e: any) {
      const msg = String(e?.message || '');
      const safeMsg =
        msg.includes('CONTRACT_DEPLOYMENT_BLOCK') ||
        msg.includes('RPC_CHUNK_SIZE') ||
        msg.includes('Wrong blockchain network')
          ? msg
          : sanitizeBlockchainError(e);
      console.error('[Blockchain] getPermissions query failed:', safeMsg);
      // Propagate error to avoid falsely reporting an empty permission list or saving partial cursors
      throw new Error(`Failed to query permissions from blockchain: ${safeMsg}`);
    }
  }

  async checkAccess(assetId: string, userWallet: string): Promise<boolean> {
    try {
      await this.verifyNetwork();
      const tokenIdStr = BigInt(ethers.keccak256(ethers.toUtf8Bytes(assetId))).toString();
      return await this.contract.checkAccess(tokenIdStr, userWallet);
    } catch (e: any) {
      console.error('[Blockchain] checkAccess failed:', sanitizeBlockchainError(e));
      return false; // Fail closed if contract call fails or errors
    }
  }

  async verifyIntegrity(assetId: string, fileHash: string): Promise<boolean> {
    try {
      const expectedHash = normalizeAssetHashHex(fileHash);
      if (!expectedHash) {
        return false;
      }
      await this.verifyNetwork();
      const tokenIdStr = BigInt(ethers.keccak256(ethers.toUtf8Bytes(assetId))).toString();
      const onChainHash = await this.contract.getAssetHash(tokenIdStr);
      return typeof onChainHash === 'string' && onChainHash.trim().toLowerCase() === expectedHash;
    } catch (e) {
      return false;
    }
  }

  async getNonce(assetId: string): Promise<string> {
    try {
      await this.verifyNetwork();
      const tokenIdStr = BigInt(ethers.keccak256(ethers.toUtf8Bytes(assetId))).toString();
      const nonceBn = await this.contract.nonces(tokenIdStr);
      return nonceBn.toString();
    } catch (e: any) {
      console.error('[Blockchain] getNonce failed:', sanitizeBlockchainError(e));
      throw new Error(`Failed to query nonce from blockchain: ${sanitizeBlockchainError(e)}`);
    }
  }

  async getDomainSeparator(): Promise<string> {
    try {
      await this.verifyNetwork();
      return await this.contract.DOMAIN_SEPARATOR();
    } catch (e: any) {
      console.error('[Blockchain] getDomainSeparator failed:', sanitizeBlockchainError(e));
      throw new Error(`Failed to query DOMAIN_SEPARATOR from blockchain: ${sanitizeBlockchainError(e)}`);
    }
  }

  async getContractAddress(): Promise<string> {
    try {
      await this.verifyNetwork();
      return await this.contract.getAddress();
    } catch (e: any) {
      console.error('[Blockchain] getContractAddress failed:', sanitizeBlockchainError(e));
      throw new Error(`Failed to query contract address from blockchain: ${sanitizeBlockchainError(e)}`);
    }
  }

  async grantPermissionWithPermit(assetId: string, permit: PermissionPermitPayload): Promise<{ txHash: string; status: string }> {
    try {
      await this.verifyNetwork();
      const txHash = await this.submitWriteTransaction('grantAccessWithPermit', [
        permit.tokenId,
        permit.owner,
        permit.grantee,
        permit.nonce,
        permit.deadline,
        permit.signature
      ]);
      return { txHash, status: 'CONFIRMED' };
    } catch (e: any) {
      const sanitized = sanitizeBlockchainError(e);
      console.error('[Blockchain] grantPermissionWithPermit failed:', sanitized);
      throw new Error(`Granting permission with permit failed: ${sanitized}`);
    }
  }

  async revokePermissionWithPermit(assetId: string, permit: PermissionPermitPayload): Promise<{ txHash: string; status: string }> {
    try {
      await this.verifyNetwork();
      const txHash = await this.submitWriteTransaction('revokeAccessWithPermit', [
        permit.tokenId,
        permit.owner,
        permit.grantee,
        permit.nonce,
        permit.deadline,
        permit.signature
      ]);
      return { txHash, status: 'CONFIRMED' };
    } catch (e: any) {
      const sanitized = sanitizeBlockchainError(e);
      console.error('[Blockchain] revokePermissionWithPermit failed:', sanitized);
      throw new Error(`Revoking permission with permit failed: ${sanitized}`);
    }
  }
}
