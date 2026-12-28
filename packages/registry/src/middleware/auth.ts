import { Request, Response, NextFunction } from 'express';
import { AuthService, InvalidTokenError } from '../services/auth';
import { PrismaClient } from '@prisma/client';

/**
 * Authentication Middleware
 * Squad Alpha - Provides JWT validation for protected routes
 */

export interface AuthenticatedRequest extends Request {
  user?: {
    walletAddress: string;
  };
  prisma?: PrismaClient;
  log?: {
    info: (message: any, ...optional: any[]) => void;
    error: (message: any, ...optional: any[]) => void;
    warn: (message: any, ...optional: any[]) => void;
  };
  session?: any;
  wallet?: string;
  startTime?: number;
  ipfs?: any;
}

/** 503 for a login that couldn't be checked, as opposed to one that is bad (401). */
export function authUnavailable(req: AuthenticatedRequest, res: Response, error: unknown) {
  (req.log || console).error({ error }, 'Could not check a login token');
  return res.status(503).json({
    error: 'Authentication unavailable',
    message: 'Your login could not be checked. Please try again.'
  });
}

/**
 * Validate JWT token middleware
 * Attaches user object to request if valid
 */
export const authenticateToken = (
  authService: AuthService
) => {
  return async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const authHeader = req.headers.authorization;
      const token = authService.extractTokenFromHeader(authHeader);

      if (!token) {
        return res.status(401).json({ 
          error: 'Authentication required',
          message: 'No token provided. Please login first.'
        });
      }

       const decoded = await authService.validateActiveToken(token);
       req.user = { walletAddress: decoded.walletAddress };
    } catch (error) {
      if (error instanceof InvalidTokenError) {
        return res.status(401).json({
          error: 'Authentication failed',
          message: error.message
        });
      }
      return authUnavailable(req, res, error);
    }
    next();
  };
};

/**
 * Optional authentication middleware
 * Attaches user if token present, but doesn't require it
 */
export const optionalAuth = (
  authService: AuthService
) => {
  return async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const authHeader = req.headers.authorization;
      const token = authService.extractTokenFromHeader(authHeader);

      if (token) {
        const decoded = await authService.validateActiveToken(token);
        req.user = { walletAddress: decoded.walletAddress };
      }
    } catch (error) {
      // A bad token is fine here, since signing in is optional. Failing to
      // check one is not: the caller would silently be treated as signed out.
      if (!(error instanceof InvalidTokenError)) return authUnavailable(req, res, error);
    }
    next();
  };
};

export default authenticateToken;
