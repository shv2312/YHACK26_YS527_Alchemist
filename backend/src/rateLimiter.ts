import { Request, Response, NextFunction } from 'express';

export interface RateLimiterOptions {
  windowMs: number;
  max: number;
  message: string;
  keyGenerator?: (req: Request) => string;
}

export interface RateLimiterInstance {
  (req: Request, res: Response, next: NextFunction): void;
  reset(): void;
  getEntry(key: string): { count: number; resetTime: number } | undefined;
}

export function createRateLimiter(options: RateLimiterOptions): RateLimiterInstance {
  const {
    windowMs,
    max,
    message,
    keyGenerator = (req: Request) => req.ip || req.socket.remoteAddress || 'unknown'
  } = options;

  const hits = new Map<string, { count: number; resetTime: number }>();

  // Periodic cleanup to prevent unbounded memory growth in the tracking map
  const cleanupInterval = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits.entries()) {
      if (now > entry.resetTime) {
        hits.delete(key);
      }
    }
  }, Math.min(windowMs, 60000));

  // Ensure timer does not prevent process termination (e.g. in tests)
  if (cleanupInterval.unref) {
    cleanupInterval.unref();
  }

  const rateLimiterMiddleware = (req: Request, res: Response, next: NextFunction) => {
    const key = keyGenerator(req);
    const now = Date.now();
    const entry = hits.get(key);

    if (!entry || now > entry.resetTime) {
      hits.set(key, { count: 1, resetTime: now + windowMs });
      res.setHeader('RateLimit-Limit', max);
      res.setHeader('RateLimit-Remaining', max - 1);
      res.setHeader('RateLimit-Reset', Math.ceil((now + windowMs) / 1000));
      return next();
    }

    if (entry.count < max) {
      entry.count += 1;
      res.setHeader('RateLimit-Limit', max);
      res.setHeader('RateLimit-Remaining', Math.max(0, max - entry.count));
      res.setHeader('RateLimit-Reset', Math.ceil(entry.resetTime / 1000));
      return next();
    }

    // Rate limit exceeded
    const retryAfterSec = Math.max(1, Math.ceil((entry.resetTime - now) / 1000));
    res.setHeader('Retry-After', retryAfterSec);
    res.setHeader('RateLimit-Limit', max);
    res.setHeader('RateLimit-Remaining', 0);
    res.setHeader('RateLimit-Reset', Math.ceil(entry.resetTime / 1000));

    return res.status(429).json({ error: message });
  };

  rateLimiterMiddleware.reset = () => {
    hits.clear();
  };

  rateLimiterMiddleware.getEntry = (key: string) => {
    return hits.get(key);
  };

  return rateLimiterMiddleware;
}

// 1. Login Rate Limiter: max 10 requests per IP per 15-minute window
export const loginRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 10,
  message: 'Too many login attempts. Please try again later.',
  keyGenerator: (req: Request) => req.ip || req.socket.remoteAddress || 'unknown'
});

// 2. Upload Rate Limiter: max 20 uploads per user per 15-minute window (falls back to IP)
export const uploadRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 20,
  message: 'Upload rate limit exceeded. Please try again later.',
  keyGenerator: (req: Request) => {
    const user = (req as any).user;
    if (user && user.id) {
      return `user_${user.id}`;
    }
    return `ip_${req.ip || req.socket.remoteAddress || 'unknown'}`;
  }
});

// 3. Wallet Binding Rate Limiter: max 20 challenge/bind attempts per user per 15-minute window
export const walletBindRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: 'Too many wallet binding requests. Please try again later.',
  keyGenerator: (req: Request) => {
    const user = (req as any).user;
    if (user && user.id) {
      return `wallet_user_${user.id}`;
    }
    return `wallet_ip_${req.ip || req.socket.remoteAddress || 'unknown'}`;
  }
});
