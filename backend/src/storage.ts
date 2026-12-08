import path from 'path';
import fs from 'fs';
import crypto from 'crypto';

/**
 * Returns the resolved storage directory for encrypted document blobs.
 * Defaults to backend/private relative to module location if FILE_STORAGE_DIR is not set.
 */
export function getStorageDir(): string {
  if (process.env.FILE_STORAGE_DIR && process.env.FILE_STORAGE_DIR.trim().length > 0) {
    return path.resolve(process.env.FILE_STORAGE_DIR.trim());
  }
  return path.resolve(__dirname, '..', 'private');
}

/**
 * Ensures the configured storage directory exists on disk safely.
 */
export function ensureStorageDir(): string {
  const dir = getStorageDir();
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

/**
 * Saves an encrypted file blob to the configured storage directory.
 * Returns the portable relative filename (stored in database) and full absolute path.
 */
export function storeEncryptedFile(encryptedBuffer: Buffer): { filename: string; filepath: string } {
  const storageDir = ensureStorageDir();
  const filename = `${crypto.randomUUID()}.enc`;
  const filepath = path.join(storageDir, filename);

  fs.writeFileSync(filepath, encryptedBuffer);

  // Return the portable filename as the stored identifier
  return {
    filename,
    filepath: filename // Storing portable filename in DB ensures cross-environment compatibility
  };
}

/**
 * Safely removes a stored file blob from disk during upload failure rollback.
 * Uses resolveAssetFilePath to guarantee the target resides strictly within
 * the approved storage directory before unlinking.
 */
export function removeStoredFile(storedIdentifier: string | null | undefined): boolean {
  if (!storedIdentifier || typeof storedIdentifier !== 'string') {
    return false;
  }
  const resolved = resolveAssetFilePath(storedIdentifier);
  if (!resolved) {
    return false;
  }
  try {
    if (fs.existsSync(resolved)) {
      fs.unlinkSync(resolved);
      return true;
    }
  } catch (err: any) {
    console.error(`[Storage Cleanup Error] Failed to delete file ${storedIdentifier}:`, err.message);
  }
  return false;
}

/**
 * Helper to determine if a candidate path is strictly contained within a parent directory.
 * Uses path.relative() rather than unsafe string prefix matching to avoid directory boundary escapes.
 */
export function isPathContained(parentDir: string, candidatePath: string): boolean {
  const rel = path.relative(parentDir, candidatePath);
  return !rel.startsWith('..') && !path.isAbsolute(rel) && rel !== '';
}

/**
 * Helper to canonicalize a path via fs.realpathSync to detect symlink escapes.
 * Returns null if the path does not exist or cannot be resolved.
 */
function getCanonicalPath(targetPath: string): string | null {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return null;
  }
}

/**
 * Safely resolves an asset's file path on disk for downloads.
 * Strictly enforces:
 *  1. Rejection of null bytes and directory traversal sequences ('..').
 *  2. Relative storage identifiers resolve ONLY within current getStorageDir().
 *  3. Legacy absolute file paths are ONLY permitted if they reside strictly inside
 *     approved storage roots (current FILE_STORAGE_DIR or original backend/private).
 *  4. Arbitrary host absolute paths (e.g. /etc/passwd or C:\Windows\...) are REJECTED.
 *  5. Canonical realpath verification prevents symlink-based boundary escapes.
 */
export function resolveAssetFilePath(storedPath: string | null | undefined): string | null {
  if (!storedPath || typeof storedPath !== 'string' || storedPath.trim().length === 0) {
    return null;
  }

  const cleanPath = storedPath.trim();

  // Guard against null byte injections or directory traversal sequences
  if (cleanPath.includes('\0') || cleanPath.includes('..')) {
    return null;
  }

  const currentStorageDir = path.resolve(getStorageDir());
  const defaultLegacyDir = path.resolve(__dirname, '..', 'private');

  // Case 1: Handle relative filename identifiers (e.g. "<uuid>.enc")
  if (!path.isAbsolute(cleanPath)) {
    // Relative storage identifiers must be simple filenames without path separators
    if (cleanPath.includes('/') || cleanPath.includes('\\')) {
      return null;
    }

    const filename = path.basename(cleanPath);
    const targetPath = path.resolve(currentStorageDir, filename);

    // Verify containment within currentStorageDir
    if (!isPathContained(currentStorageDir, targetPath) || !fs.existsSync(targetPath)) {
      return null;
    }

    // Canonical symlink escape verification
    const canonicalTarget = getCanonicalPath(targetPath);
    const canonicalStorage = getCanonicalPath(currentStorageDir) || currentStorageDir;
    if (canonicalTarget && isPathContained(canonicalStorage, canonicalTarget)) {
      return canonicalTarget;
    }
    return null;
  }

  // Case 2: Handle legacy absolute file paths
  const resolvedClean = path.resolve(cleanPath);

  // 2A. Check if the file (by basename) exists in the currently configured storage directory
  const filename = path.basename(resolvedClean);
  const targetInCurrent = path.resolve(currentStorageDir, filename);
  if (isPathContained(currentStorageDir, targetInCurrent) && fs.existsSync(targetInCurrent)) {
    const canonicalTarget = getCanonicalPath(targetInCurrent);
    const canonicalStorage = getCanonicalPath(currentStorageDir) || currentStorageDir;
    if (canonicalTarget && isPathContained(canonicalStorage, canonicalTarget)) {
      return canonicalTarget;
    }
  }

  // 2B. Legacy approved roots check: Must reside strictly inside currentStorageDir OR defaultLegacyDir
  const isInsideCurrent = isPathContained(currentStorageDir, resolvedClean);
  const isInsideLegacy = isPathContained(defaultLegacyDir, resolvedClean);

  if (!isInsideCurrent && !isInsideLegacy) {
    // Arbitrary host absolute path outside approved storage boundaries -> REJECT
    return null;
  }

  if (!fs.existsSync(resolvedClean)) {
    return null;
  }

  // Canonical symlink escape verification for legacy paths
  const canonicalTarget = getCanonicalPath(resolvedClean);
  if (!canonicalTarget) {
    return null;
  }

  const approvedParent = isInsideCurrent ? currentStorageDir : defaultLegacyDir;
  const canonicalApprovedParent = getCanonicalPath(approvedParent) || approvedParent;

  if (isPathContained(canonicalApprovedParent, canonicalTarget)) {
    return canonicalTarget;
  }

  return null;
}

export type StorageProviderMode = 'local' | 'supabase';

export interface SupabaseStorageConfig {
  url: string;
  serviceRoleKey: string;
  bucket: string;
}

const SUPABASE_BUCKET_REGEX = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const SAFE_STORAGE_OBJECT_KEY_REGEX = /^[a-zA-Z0-9._-]+\.enc$/i;

/**
 * Resolves configured encrypted blob storage provider ("local" or "supabase").
 * Defaults to "local" when STORAGE_PROVIDER is unset so local development and tests remain unchanged.
 */
export function getStorageProviderMode(rawMode: string | undefined = process.env.STORAGE_PROVIDER): StorageProviderMode {
  if (rawMode === undefined || rawMode === null || rawMode.trim() === '') {
    return 'local';
  }
  const normalized = rawMode.trim().toLowerCase();
  if (normalized === 'local' || normalized === 'supabase') {
    return normalized;
  }
  throw new Error(`Invalid STORAGE_PROVIDER "${rawMode}": must be "local" or "supabase".`);
}

/**
 * Validates and normalizes Supabase private Storage environment variables.
 */
export function getSupabaseStorageConfig(env: NodeJS.ProcessEnv = process.env): SupabaseStorageConfig {
  const rawUrl = (env.SUPABASE_URL || '').trim();
  const rawKey = (env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const rawBucket = (env.SUPABASE_STORAGE_BUCKET || '').trim();

  if (!rawUrl) {
    throw new Error('SUPABASE_URL environment variable is required when STORAGE_PROVIDER is "supabase".');
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new Error('SUPABASE_URL must be a valid URL.');
  }

  const isProd = (env.NODE_ENV || '').trim() === 'production';
  if (parsedUrl.protocol !== 'https:' && (isProd || parsedUrl.protocol !== 'http:')) {
    throw new Error('SUPABASE_URL must use HTTPS in production.');
  }

  if (!rawKey || /\s/.test(rawKey)) {
    throw new Error('SUPABASE_SERVICE_ROLE_KEY environment variable is missing or malformed.');
  }

  if (!rawBucket || !SUPABASE_BUCKET_REGEX.test(rawBucket)) {
    throw new Error('SUPABASE_STORAGE_BUCKET must be a valid lowercase bucket identifier.');
  }

  return {
    url: rawUrl.replace(/\/+$/, ''),
    serviceRoleKey: rawKey,
    bucket: rawBucket
  };
}

/**
 * Sanitizes storage error messages so Supabase URLs and service-role tokens are never logged or leaked.
 */
export function sanitizeStorageError(err: unknown, config?: Partial<SupabaseStorageConfig>): string {
  let msg = err instanceof Error ? err.message : String(err || 'Storage operation failed');
  if (config?.serviceRoleKey && config.serviceRoleKey.length > 6) {
    msg = msg.split(config.serviceRoleKey).join('[REDACTED_SUPABASE_KEY]');
  }
  if (config?.url && config.url.length > 8) {
    msg = msg.split(config.url).join('[REDACTED_SUPABASE_URL]');
  }
  return msg.replace(/\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]');
}

/**
 * Validates and extracts a safe object key (e.g. "<uuid>.enc") for remote object storage.
 * Rejects path traversal, null bytes, and unapproved host filesystem paths.
 */
export function extractSafeStorageObjectKey(storedPath: string | null | undefined): string | null {
  if (!storedPath || typeof storedPath !== 'string' || storedPath.trim().length === 0) {
    return null;
  }

  const cleanPath = storedPath.trim();
  if (cleanPath.includes('\0') || cleanPath.includes('..')) {
    return null;
  }

  if (!path.isAbsolute(cleanPath)) {
    if (cleanPath.includes('/') || cleanPath.includes('\\')) {
      return null;
    }
    const base = path.basename(cleanPath);
    return SAFE_STORAGE_OBJECT_KEY_REGEX.test(base) ? base : null;
  }

  // Legacy absolute path support strictly bounded to approved local storage roots
  const resolvedClean = path.resolve(cleanPath);
  const currentStorageDir = path.resolve(getStorageDir());
  const defaultLegacyDir = path.resolve(__dirname, '..', 'private');
  if (!isPathContained(currentStorageDir, resolvedClean) && !isPathContained(defaultLegacyDir, resolvedClean)) {
    return null;
  }

  const base = path.basename(resolvedClean);
  return SAFE_STORAGE_OBJECT_KEY_REGEX.test(base) ? base : null;
}

/**
 * Ensures storage prerequisites are initialized cleanly for the configured provider.
 */
export function ensureStorageReady(): void {
  if (getStorageProviderMode() === 'local') {
    ensureStorageDir();
  }
}

export interface StorageOperationOptions {
  mode?: StorageProviderMode;
  supabaseConfig?: SupabaseStorageConfig;
  fetchImpl?: typeof fetch;
}

/**
 * Builds Supabase Storage authentication headers.
 * Modern `sb_secret_` keys are non-JWT keys and are sent via `apikey` only (never `Authorization: Bearer`),
 * while legacy `eyJ...` service_role JWTs send both `apikey` and `Authorization: Bearer`.
 */
export function buildSupabaseAuthHeaders(
  serviceRoleKey: string,
  extraHeaders: Record<string, string> = {}
): Record<string, string> {
  const key = serviceRoleKey.trim();
  const headers: Record<string, string> = {
    apikey: key,
    ...extraHeaders
  };
  if (!key.startsWith('sb_secret_')) {
    headers.Authorization = `Bearer ${key}`;
  }
  return headers;
}

/**
 * Stores an already AES-256-GCM encrypted buffer in local storage or a private Supabase bucket.
 * Returns the portable "<uuid>.enc" identifier stored in PostgreSQL Asset.filepath.
 */
export async function storeEncryptedBlob(
  encryptedBuffer: Buffer,
  options?: StorageOperationOptions
): Promise<{ filename: string; filepath: string }> {
  const mode = options?.mode ?? getStorageProviderMode();
  if (mode === 'local') {
    return storeEncryptedFile(encryptedBuffer);
  }

  const cfg = options?.supabaseConfig ?? getSupabaseStorageConfig();
  const fetchFn = options?.fetchImpl ?? fetch;
  const filename = `${crypto.randomUUID()}.enc`;
  const endpoint = `${cfg.url}/storage/v1/object/${encodeURIComponent(cfg.bucket)}/${encodeURIComponent(filename)}`;

  try {
    const response = await fetchFn(endpoint, {
      method: 'POST',
      headers: buildSupabaseAuthHeaders(cfg.serviceRoleKey, {
        'Content-Type': 'application/octet-stream',
        'x-upsert': 'false'
      }),
      body: new Uint8Array(encryptedBuffer)
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`Supabase Storage upload failed (${response.status})${detail ? `: ${detail}` : ''}`);
    }

    return {
      filename,
      filepath: filename
    };
  } catch (err: any) {
    throw new Error(sanitizeStorageError(err, cfg));
  }
}

/**
 * Retrieves an encrypted ciphertext buffer from local storage or a private Supabase bucket.
 * Returns null if the object path is invalid or missing (404); throws on storage service errors.
 */
export async function readEncryptedBlob(
  storedPath: string | null | undefined,
  options?: StorageOperationOptions
): Promise<Buffer | null> {
  const mode = options?.mode ?? getStorageProviderMode();
  if (mode === 'local') {
    const resolved = resolveAssetFilePath(storedPath);
    if (!resolved || !fs.existsSync(resolved)) {
      return null;
    }
    return fs.readFileSync(resolved);
  }

  const objectKey = extractSafeStorageObjectKey(storedPath);
  if (!objectKey) {
    return null;
  }

  const cfg = options?.supabaseConfig ?? getSupabaseStorageConfig();
  const fetchFn = options?.fetchImpl ?? fetch;
  const endpoint = `${cfg.url}/storage/v1/object/${encodeURIComponent(cfg.bucket)}/${encodeURIComponent(objectKey)}`;

  try {
    const response = await fetchFn(endpoint, {
      method: 'GET',
      headers: buildSupabaseAuthHeaders(cfg.serviceRoleKey)
    });

    if (response.status === 404) {
      return null;
    }

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      if (response.status === 400 && /not[_\s]?found/i.test(detail)) {
        return null;
      }
      throw new Error(`Supabase Storage read failed (${response.status})${detail ? `: ${detail}` : ''}`);
    }

    const arrayBuf = await response.arrayBuffer();
    return Buffer.from(arrayBuf);
  } catch (err: any) {
    throw new Error(sanitizeStorageError(err, cfg));
  }
}

/**
 * Deletes an encrypted ciphertext object during upload failure rollback.
 */
export async function removeStoredBlob(
  storedIdentifier: string | null | undefined,
  options?: StorageOperationOptions
): Promise<boolean> {
  const mode = options?.mode ?? getStorageProviderMode();
  if (mode === 'local') {
    return removeStoredFile(storedIdentifier);
  }

  const objectKey = extractSafeStorageObjectKey(storedIdentifier);
  if (!objectKey) {
    return false;
  }

  const cfg = options?.supabaseConfig ?? getSupabaseStorageConfig();
  const fetchFn = options?.fetchImpl ?? fetch;
  const endpoint = `${cfg.url}/storage/v1/object/${encodeURIComponent(cfg.bucket)}`;

  try {
    const response = await fetchFn(endpoint, {
      method: 'DELETE',
      headers: buildSupabaseAuthHeaders(cfg.serviceRoleKey, {
        'Content-Type': 'application/json'
      }),
      body: JSON.stringify({ prefixes: [objectKey] })
    });
    return response.ok;
  } catch (err: any) {
    console.error(`[Storage Cleanup Error] Failed to delete object ${objectKey}:`, sanitizeStorageError(err, cfg));
    return false;
  }
}
