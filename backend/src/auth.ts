import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { PrismaClient } from '@prisma/client';
import { withTimeout } from './timeout';

export const DEFAULT_AUTH_REHYDRATION_TIMEOUT_MS = 8_000;

export interface AuthRequest extends Request {
  user?: {
    id: string;
    username: string;
    role: string;
  };
}

// Process-local revoked JWT cache (token -> expiration timestamp in ms) for stateless single-instance logout invalidation
const revokedTokens = new Map<string, number>();

const revokeCleanupInterval = setInterval(() => {
  const now = Date.now();
  for (const [tok, expiresAt] of revokedTokens.entries()) {
    if (expiresAt <= now) {
      revokedTokens.delete(tok);
    }
  }
}, 60 * 1000);

if (revokeCleanupInterval.unref) {
  revokeCleanupInterval.unref();
}

export function revokeToken(tokenOrJti: string, expSeconds?: number): void {
  if (!tokenOrJti || typeof tokenOrJti !== 'string') return;
  const fallbackMs = Date.now() + 24 * 60 * 60 * 1000;
  const expiresAtMs =
    typeof expSeconds === 'number' && Number.isFinite(expSeconds) && expSeconds > 0
      ? expSeconds * 1000
      : fallbackMs;
  revokedTokens.set(tokenOrJti.trim(), expiresAtMs);
}

export function isTokenRevoked(token: string, jti?: string): boolean {
  const keys = [jti, token].filter((k): k is string => typeof k === 'string' && k.trim().length > 0);
  for (const rawKey of keys) {
    const key = rawKey.trim();
    const expiresAt = revokedTokens.get(key);
    if (expiresAt === undefined) continue;
    if (expiresAt <= Date.now()) {
      revokedTokens.delete(key);
      continue;
    }
    return true;
  }
  return false;
}

export function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  const isProduction = process.env.NODE_ENV === 'production';

  if (!secret) {
    if (isProduction) {
      throw new Error('FATAL: JWT_SECRET environment variable must be defined in production.');
    }
    console.warn('[SECURITY WARNING] JWT_SECRET is not set. Using development-only fallback key. NEVER use this in production.');
    return 'dev-only-insecure-secret-do-not-use-in-production';
  }

  if (secret.length < 16) {
    if (isProduction) {
      throw new Error('FATAL: JWT_SECRET must be at least 16 characters long in production.');
    }
    console.warn('[SECURITY WARNING] JWT_SECRET is shorter than 16 characters.');
  }

  return secret;
}

export const authenticateToken = (req: AuthRequest, res: Response, next: NextFunction) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  jwt.verify(token, getJwtSecret(), (err: any, user: any) => {
    if (err) return res.status(403).json({ error: 'Forbidden' });
    if (isTokenRevoked(token, user?.jti)) {
      return res.status(401).json({ error: 'Session has been logged out' });
    }
    req.user = user;
    next();
  });
};

export const requireRole = (roles: string[]) => {
  return (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Forbidden: Invalid role' });
    }
    next();
  };
};

/**
 * Rehydrates unexpired revoked JWT IDs (`jti`) from persisted LOGOUT audit events on startup
 * so logged-out sessions remain rejected across server restarts.
 * Enforces a bounded startup timeout and tears down owned database clients promptly on timeout.
 */
export async function rehydrateRevokedTokensOnStartup(
  deps: {
    db?: {
      auditEvent: { findMany: (args: any) => Promise<any[]> };
      $disconnect?: () => Promise<void>;
    };
    dbFactory?: () => {
      auditEvent: { findMany: (args: any) => Promise<any[]> };
      $disconnect?: () => Promise<void>;
    };
    nowMs?: number;
    timeoutMs?: number;
  } = {}
): Promise<number> {
  const ownPrisma = !deps.db;
  const db = deps.db ?? (deps.dbFactory ? deps.dbFactory() : new PrismaClient());
  const nowMs = deps.nowMs ?? Date.now();
  const timeoutMs = deps.timeoutMs ?? DEFAULT_AUTH_REHYDRATION_TIMEOUT_MS;
  let restored = 0;
  let disconnectPromise: Promise<void> | null = null;

  const triggerOwnedDisconnect = (): Promise<void> => {
    if (!ownPrisma || typeof db.$disconnect !== 'function') {
      return Promise.resolve();
    }
    if (!disconnectPromise) {
      disconnectPromise = Promise.race([
        Promise.resolve(db.$disconnect()).catch(() => undefined),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1000);
          if (typeof timer.unref === 'function') {
            timer.unref();
          }
        })
      ]);
    }
    return disconnectPromise;
  };

  try {
    const logoutEvents = await withTimeout(
      db.auditEvent.findMany({
        where: {
          action: 'LOGOUT',
          details: { contains: '"jti"' }
        },
        orderBy: { timestamp: 'desc' },
        take: 2000
      }),
      timeoutMs,
      'Database revoked-token rehydration',
      () => {
        void triggerOwnedDisconnect();
      }
    );

    for (const ev of Array.isArray(logoutEvents) ? logoutEvents : []) {
      if (typeof ev.details !== 'string' || !ev.details.trim()) continue;
      let parsed: any;
      try {
        parsed = JSON.parse(ev.details);
      } catch {
        continue;
      }
      const jti = typeof parsed?.jti === 'string' ? parsed.jti.trim() : '';
      const exp = typeof parsed?.exp === 'number' && Number.isFinite(parsed.exp) ? parsed.exp : undefined;
      if (!jti) continue;
      if (exp !== undefined && exp * 1000 <= nowMs) continue;
      revokeToken(jti, exp);
      restored += 1;
    }
    return restored;
  } finally {
    await triggerOwnedDisconnect();
  }
}
