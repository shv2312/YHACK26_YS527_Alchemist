export class StartupTimeoutError extends Error {
  public readonly step: string;
  public readonly timeoutMs: number;

  constructor(step: string, timeoutMs: number) {
    super(`${step} timed out after ${timeoutMs}ms`);
    this.name = 'StartupTimeoutError';
    this.step = step;
    this.timeoutMs = timeoutMs;
  }
}

/**
 * Wraps an asynchronous operation with a strict timeout and optional cancellation hook.
 * Always clears timers and prevents unhandled rejections if the underlying operation settles late.
 */
export async function withTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  stepName: string,
  onTimeout?: () => void
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`Invalid timeoutMs for ${stepName}: must be a positive number.`);
  }

  let timer: NodeJS.Timeout | null = null;
  let timedOut = false;

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      try {
        onTimeout?.();
      } catch {
        // Ignore cleanup hook errors so the timeout error is surfaced reliably.
      }
      reject(new StartupTimeoutError(stepName, timeoutMs));
    }, timeoutMs);
  });

  // Prevent unhandled rejection if the wrapped promise rejects after timeout has already fired.
  const guardedOperation = operation.catch((err) => {
    if (timedOut) {
      return undefined as unknown as T;
    }
    throw err;
  });

  try {
    return await Promise.race([guardedOperation, timeoutPromise]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

/**
 * Redacts connection URLs, bearer/API tokens, JWTs, database credentials, and hex private keys
 * from error messages before startup logging.
 */
export function sanitizeStartupError(err: unknown): string {
  const raw =
    err && typeof err === 'object'
      ? String((err as any).reason || (err as any).shortMessage || (err as any).message || err)
      : String(err || 'Unknown startup error');

  return raw
    .replace(/\b(?:https?|wss?|postgres(?:ql)?):\/\/[^\s"'`<>]+/gi, '[REDACTED_URL]')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9\-._~+/]+=*/gi, '$1 [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[REDACTED_JWT]')
    .replace(
      /(["']?)(api[_-]?key|token|secret|password|authorization|private[_-]?key|service[_-]?role[_-]?key|mnemonic|seed)\1(\s*[=:]\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'`,;{}[\]()]+))/gi,
      (_m, q, k, sep) => `${q}${k}${q}${sep}[REDACTED]`
    )
    .replace(/\b(?:0x)?[0-9a-fA-F]{64}\b/g, '[REDACTED_HEX_64]');
}
