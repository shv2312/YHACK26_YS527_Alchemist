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
