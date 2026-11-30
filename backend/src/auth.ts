import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { PrismaClient } from '@prisma/client';

export interface AuthRequest extends Request {
  user?: {
    id: string;
    username: string;
    role: string;
  };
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
