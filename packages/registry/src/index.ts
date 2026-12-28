import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import dotenv from 'dotenv';
import winston from 'winston';
import { PrismaClient } from '@prisma/client';

interface AuthenticatedRequest extends Request {
  user?: {
    walletAddress: string;
  };
  prisma?: PrismaClient;
  log?: {
    info: (message: any, ...optional: any[]) => void;
    error: (message: any, ...optional: any[]) => void;
    warn: (message: any, ...optional: any[]) => void;
  };
}

// Extend the Request type with the properties we add in middleware
interface ExtendedRequest extends Request {
  id?: string;
  prisma?: PrismaClient;
  log?: {
    info: (message: any, ...optional: any[]) => void;
    error: (message: any, ...optional: any[]) => void;
    warn: (message: any, ...optional: any[]) => void;
  };
}

// Squad Gamma - Infrastructure & Security
import { getCorsConfig } from './config/cors';
import { createSecurityHeaders } from './config/security';
import { requestIdMiddleware } from './middleware/requestId';

// Squad Alpha - Authentication
import { AuthService } from './services/auth';
import { ApiKeyService } from './services/apiKey';
import { authenticateToken, optionalAuth } from './middleware/auth';
import { createAdminMiddleware } from './middleware/admin';

// Squad Beta - Access Control & Validation
import { NFTVerificationService } from './services/nftVerification';
import { rateLimiters } from './middleware/rateLimit';
import { requirePublisherNFT, requireAuditorNFT } from './middleware/nftAuth';

// Routes
import { skillRoutes } from './routes/skills';
import { authRoutes } from './routes/auth';
import { auditRoutes } from './routes/audits';
import { provenanceRoutes } from './routes/provenance';
import { searchRoutes } from './routes/search';
import { adminRoutes } from './routes/admin';
import { healthRoutes } from './routes/health';
import { versionRoutes } from './routes/version';

// Load environment variables
dotenv.config();

// Initialize logger
const logger = winston.createLogger({
  level: process.env.LOG_LEVEL || 'info',
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.json()
  ),
  transports: [
    new winston.transports.Console(),
    new winston.transports.File({ filename: 'logs/error.log', level: 'error' }),
    new winston.transports.File({ filename: 'logs/combined.log' })
  ]
});

// Import centralized configuration
import { loadConfig, getDatabaseClients } from './config/index';

// Load and validate configuration
const config = loadConfig();

// Initialize database clients using centralized configuration
const { ragPrisma, skillsPrisma, prisma } = getDatabaseClients(config, logger);

// Squad Zeta Fix: Configure trust proxy for IP spoofing prevention
const trustedProxies = process.env.TRUSTED_PROXIES?.split(',') || false;

// Initialize services - use skillsPrisma for auth-related services
const authService = new AuthService(skillsPrisma, logger);
const apiKeyService = new ApiKeyService(skillsPrisma);
console.log('[Index] RPC_URL env var:', process.env.RPC_URL);
const nftService = new NFTVerificationService({
  publisherAddress: process.env.PUBLISHER_NFT_ADDRESS || process.env.GENESIS_CONTRACT || '',
  auditorAddress: process.env.AUDITOR_NFT_ADDRESS || process.env.GENESIS_CONTRACT || '',
  rpcUrl: process.env.RPC_URL || 'https://cloudflare-eth.com'
}, logger);

// Create middleware instances
const authMiddleware = authenticateToken(authService);
const optionalAuthMiddleware = optionalAuth(authService);
const adminMiddleware = createAdminMiddleware();
const publisherNftMiddleware = requirePublisherNFT(nftService);
const auditorNftMiddleware = requireAuditorNFT(nftService);

// Initialize Express app
const app = express();

// Squad Zeta Fix: Configure trust proxy before any middleware
app.set('trust proxy', trustedProxies);

// Squad Gamma: Request ID middleware (first to track all requests)
app.use(requestIdMiddleware);

// Squad Gamma: Security headers
app.use(createSecurityHeaders());

// Squad Gamma: CORS configuration
const corsConfig = getCorsConfig();
app.use(cors(corsConfig));

// Squad Gamma: Body parsing
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));

// Squad Gamma: Request logging
app.use((req: ExtendedRequest, res: Response, next: NextFunction) => {
   req.prisma = skillsPrisma; // Use skillsPrisma for auth/config routes
   req.id = req.id || crypto.randomUUID(); // Generate ID if not present from requestIdMiddleware
   req.log = logger.child({ requestId: req.id as string });
   
   req.log.info({
     method: req.method,
     path: req.path,
     ip: req.ip,
     userAgent: req.headers['user-agent']
   }, 'Incoming request');
   
   next();
 });

// Squad Gamma: Request timing middleware
app.use((req: any, res: any, next: any) => {
  req.startTime = Date.now();
  
  res.on('finish', () => {
    const duration = Date.now() - req.startTime;
    req.log.info({
      duration,
      statusCode: res.statusCode,
      method: req.method,
      path: req.path
    }, 'Request completed');
  });
  
  next();
});

// Squad Gamma: API version header on all responses
app.use((req: any, res: any, next: any) => {
  res.setHeader('X-API-Version', 'v1');
  next();
});

// ============================================
// SQUAD DELTA CRITICAL FIX: Middleware Chain Utility
// Properly applies multiple middleware in sequence
// ============================================

const applyMiddlewareChain = (middlewares: any[]) => {
  return (req: any, res: any, next: any) => {
    let index = 0;
    
    const runNext = (err?: any) => {
      if (err) return next(err);
      if (index >= middlewares.length) return next();
      const middleware = middlewares[index++];
      try {
        middleware(req, res, runNext);
      } catch (error) {
        next(error);
      }
    };
    
    runNext();
  };
};

// ============================================
// ROUTE MOUNTING WITH SECURITY MIDDLEWARE
// ============================================

// Health check (unversioned, no auth)
app.use('/health', healthRoutes);

// Deploy-version marker (unversioned, no auth, public) -- polled directly
// by tools/deploy-drift/check.js; see routes/version.ts's own header for
// the full mechanism.
app.use('/api/version', versionRoutes);

// API v1 Routes
const apiV1Router = express.Router();

// Squad Beta: Apply standard rate limiting to all API routes
apiV1Router.use(rateLimiters.standard);

// Squad THETA Fix: LOW-1 - API Key middleware for programmatic access
import { apiKeyMiddleware } from './middleware/apiKey';
apiV1Router.use(apiKeyMiddleware(apiKeyService));

// Squad Alpha: Auth routes with strict rate limiting for login
// Squad KAPPA Fix: INFO-3 - IP-based rate limiting for failed auth attempts
apiV1Router.use('/auth', rateLimiters.auth, authRoutes);

// Squad Beta: Search routes (public, optional auth)
apiV1Router.use('/search', searchRoutes);

// Squad Delta CRITICAL FIX: Skills routes with FULL security
// POST /skills now requires: rate limit -> auth -> publisher NFT
apiV1Router.use('/skills', 
  (req: any, res: any, next: any) => {
    if (req.method === 'POST') {
      // CRITICAL FIX: Apply middleware chain for POST requests
      return applyMiddlewareChain([
        rateLimiters.strict,
        authMiddleware,
        publisherNftMiddleware
      ])(req, res, next);
    }
    next();
  },
  skillRoutes
);

// Squad Delta CRITICAL FIX: Audit routes with FULL security
// POST /audits now requires: rate limit -> auth -> auditor NFT
apiV1Router.use('/audits',
  (req: any, res: any, next: any) => {
    if (req.method === 'POST') {
      // CRITICAL FIX: Apply middleware chain for POST requests
      return applyMiddlewareChain([
        rateLimiters.strict,
        authMiddleware,
        auditorNftMiddleware
      ])(req, res, next);
    }
    next();
  },
  auditRoutes
);

// Provenance routes (community chain) -- POST requires auth only, no
// NFT gate: unlike /audits, a voucher link is deliberately open to any
// authenticated wallet (see routes/provenance.ts).
apiV1Router.use('/provenance',
  (req: any, res: any, next: any) => {
    if (req.method === 'POST') {
      return applyMiddlewareChain([
        rateLimiters.strict,
        authMiddleware
      ])(req, res, next);
    }
    next();
  },
  provenanceRoutes
);

// Squad Alpha: Admin routes (protected)
apiV1Router.use('/admin',
  authMiddleware,
  adminMiddleware,
  rateLimiters.authenticated,
  adminRoutes
);

// Genesis Holder: Agent configuration persistence routes
import { configurationRoutes } from './routes/configurations';
apiV1Router.use('/configurations',
  authMiddleware,
  rateLimiters.authenticated,
  configurationRoutes
);

// ============================================
// Guided Discovery Routes
// Interview-driven agent creation (replaces templates)
// ============================================
import { createGuidedDiscoveryRoutes } from './routes/guidedDiscovery';

apiV1Router.use('/guided-discovery',
  createGuidedDiscoveryRoutes(skillsPrisma, logger)
);

// Admin-only migration endpoint for v2.7.0 hybrid config
//
// adminMiddleware only checks req.user -- it never populates it. Without
// authMiddleware running first, req.user is always undefined here, so
// this 401'd unconditionally for every caller, including real admins
// with valid credentials. Mirrors the working '/admin' mount above,
// which correctly runs authMiddleware before adminMiddleware.
import { createMigrateRoutes } from './routes/migrate';
apiV1Router.use('/admin/migrate',
  authMiddleware,
  adminMiddleware,
  createMigrateRoutes(skillsPrisma)
);

// ============================================
// RAG (Retrieval-Augmented Generation) Routes
// Three-tier RAG: Private, Platform, App
// Uses separate RAG database (tais-rag)
// ============================================
import { ragRoutes } from './routes/rag';
import { createSessionRoutes } from './services/ragSession';

// RAG session management (for streamlined uploads)
apiV1Router.use('/rag/session', createSessionRoutes(prisma, logger));

        // RAG routes with tier-based rate limiting and authentication
        // Uses ragPrisma for RAG-specific database operations
        apiV1Router.use('/rag',
          authMiddleware, // Authenticate JWT token
          rateLimiters.authenticated, // Apply rate limiting to all RAG routes
          ragRoutes
        );

// ============================================
// SDK Authentication Routes
// Wallet signature auth for third-party developers
// Requires Gold tier (Genesis NFT holder)
// ============================================
import { createSDKAuthRoutes } from './routes/sdkAuth';
import { createOAuthRoutes } from './routes/oauth';
import { createAgentRoutes } from './routes/agent';
import { createBillingRoutes } from './routes/billing';
import { createEnterpriseRoutes } from './routes/enterprise';
import { createMemoryBackupRoutes } from './routes/memoryBackup';
import { createRCRTRoutes } from './routes/rcrt';
import { createKBRoutes } from './routes/kb';

apiV1Router.use('/sdk/auth', createSDKAuthRoutes(skillsPrisma, logger));
apiV1Router.use('/oauth', createOAuthRoutes(skillsPrisma, logger, authMiddleware));
apiV1Router.use('/agent', createAgentRoutes(skillsPrisma, logger));
apiV1Router.use('/billing', rateLimiters.authenticated, authMiddleware, createBillingRoutes(skillsPrisma, logger));
apiV1Router.use('/enterprise', rateLimiters.authenticated, authMiddleware, createEnterpriseRoutes(skillsPrisma, logger));

// ============================================
// Enterprise RAG: email/password identity + orgs
// (docs/ENTERPRISE_RAG_DATA_MODEL.md, docs/ENTERPRISE_RAG_IDENTITY.md)
// Not the same "enterprise" as the /enterprise mount above -- that one
// is Cross-App Agent Portability's AgentAppPermission management; this
// is Organization/OrganizationMember for shared RAG documents.
// ============================================
import { createEmailAuthRoutes } from './routes/emailAuth';
import { createOrgRoutes } from './routes/orgs';

// Login/password-reset only -- no self-serve registration, see emailAuth.ts.
apiV1Router.use('/auth/email', rateLimiters.auth, createEmailAuthRoutes(skillsPrisma, authService, logger));
// optionalAuthMiddleware, not authMiddleware: the invitation preview/accept
// routes are deliberately public (a brand-new invitee has no token yet);
// every other handler in orgs.ts checks req.user itself and 401s if unset.
apiV1Router.use('/orgs', rateLimiters.authenticated, optionalAuthMiddleware, createOrgRoutes(skillsPrisma, authService, logger));

// ============================================
// Agent Marketplace (docs/DOCS_VS_CODEBASE.md row 22,
// docs/AGENT_MARKETPLACE_DATA_MODEL.md)
// ============================================
import { createAgentListingRoutes } from './routes/agentListings';

// optionalAuthMiddleware: browsing (GET /, GET /:id) is public; every
// other handler in agentListings.ts checks req.user itself and 401s if
// unset, same convention as orgs.ts.
apiV1Router.use('/agent-listings', rateLimiters.standard, optionalAuthMiddleware, createAgentListingRoutes(skillsPrisma, logger));
// P0.4 fix: mounted with zero auth -- any wallet's private agent
// memories were readable/writable by anyone who knew or guessed the
// wallet address. memoryBackup.ts's own handlers now source the wallet
// from req.user, but that's only populated when authMiddleware runs.
apiV1Router.use('/memory', authMiddleware, createMemoryBackupRoutes(skillsPrisma, logger));
// P0.3 fix: this router used to trust an unverified, base64-decoded JWT
// payload (no signature check) and fell back to a client-supplied
// `?wallet=`/body `wallet` with no auth at all -- letting any caller read
// another wallet's RCRT status (including its live connection token),
// provision a device under someone else's identity, or revoke a real
// user's RCRT access. `optionalAuthMiddleware` populates req.user from a
// real, verified JWT when present; rcrt.ts's own handlers now source the
// wallet only from req.user and 401 where authentication is required
// (GET /status intentionally stays soft -- see rcrt.ts).
apiV1Router.use('/rcrt', rateLimiters.rcrt, optionalAuthMiddleware, createRCRTRoutes(ragPrisma, logger));
apiV1Router.use('/kb', createKBRoutes(prisma, logger, authMiddleware));

// ============================================
// CTO Agent Routes
// ============================================
//
// createCTOAgentRoutes was never imported/mounted here at all, so
// /api/v1/cto/projects and /api/v1/cto/insights (both actively called by
// GoldTierDashboard.tsx in tais_frontend) 404'd for every real user.
// Mounted authenticated: every route in ctoAgent.ts now derives its wallet
// from req.user (set by authMiddleware) and checks project ownership
// itself, rather than trusting a client-submitted wallet/project id with
// no check at all, so gating the whole router this way is required, not
// just consistent with the routes above.
import { createCTOAgentRoutes } from './routes/ctoAgent';
apiV1Router.use('/cto', rateLimiters.authenticated, authMiddleware, createCTOAgentRoutes(prisma, logger));

// ============================================
// Analytics Routes
// SDK/CTO-agent usage telemetry and weekly insights
// ============================================
//
// createAnalyticsRoutes was implemented but never imported/mounted here at
// all, so none of it (including its aggregate insights/summary/reports
// endpoints) was reachable on a running server. POST /track doesn't
// require authentication -- it records anonymous SDK session telemetry
// that can legitimately arrive before a wallet is ever connected -- but it
// does run optionalAuth so an authenticated caller's verified wallet (not
// an unverifiable client-submitted one) is what gets recorded when
// present (see routes/analytics.ts). The GET endpoints expose aggregate
// platform-wide usage stats (session/error counts, active wallets) and
// are gated the same way '/monitoring' is.
import { createAnalyticsRoutes } from './routes/analytics';
apiV1Router.use('/analytics',
  (req: any, res: any, next: any) => {
    if (req.method === 'GET') {
      return applyMiddlewareChain([authMiddleware, adminMiddleware])(req, res, next);
    }
    return optionalAuthMiddleware(req, res, next);
  },
  createAnalyticsRoutes(prisma, logger)
);

// ============================================
// Security Scanning Routes
// YARA-backed content scanner (see src/services/yaraScanner.ts)
// ============================================
//
// scanRoutes' POST / used to be a placeholder that always returned a
// hardcoded "clean" result and ignored the request body, and this router
// was never imported/mounted at all -- not even the placeholder was
// reachable. It's now backed by the real YaraScanner and mounted here,
// authenticated like the other authenticated routes above.
import { scanRoutes } from './routes/scan';
apiV1Router.use('/scan', rateLimiters.authenticated, authMiddleware, scanRoutes);

// ============================================
// Monitoring & Observability Routes
// Prometheus metrics, health dashboard, alerts
// ============================================
import { monitoringRoutes } from './routes/monitoring';
import { metricsMiddleware } from './monitoring/metrics';

// Apply metrics middleware to all API routes
apiV1Router.use(metricsMiddleware);

// Monitoring routes (unversioned, accessible at /monitoring)
//
// Previously mounted with no auth at all: the dashboard (internal
// system/DB/redis/cache stats), the Prometheus metrics dump, and
// /alerts/test (which sends a real outbound email via SendGrid on every
// call) were all reachable by anyone on the internet. Gated the whole
// router behind the same authMiddleware+adminMiddleware pair used for
// '/admin', since none of this is meant for public consumption.
app.use('/monitoring', rateLimiters.standard, authMiddleware, adminMiddleware, monitoringRoutes);

// Admin migration fix endpoint (run once to fix failed migrations)
//
// Same issue as '/admin/migrate' above: adminMiddleware only checks
// req.user, it never populates it. Mounted without authMiddleware
// first, this 401'd unconditionally for every caller -- including real
// admins with valid credentials -- since req.user was always undefined.
import { migrationFixRoutes } from './routes/migrationFix';
app.use('/admin/migration', rateLimiters.standard, authMiddleware, adminMiddleware, migrationFixRoutes);

// Cron endpoints (protected by secret)
import cronRoutes from './routes/cron';
app.use('/admin/cron', cronRoutes(ragPrisma, logger));

// Mount API v1 router
app.use('/api/v1', apiV1Router);

// Squad Beta: Error handling middleware
app.use((err: any, req: any, res: Response, next: NextFunction) => {
  // Log full error
  req.log.error({
    error: err.message,
    stack: err.stack,
    statusCode: err.statusCode || 500
  }, 'Error occurred');

  // Squad Beta: Sanitize error messages in production
  const isProduction = process.env.NODE_ENV === 'production';
  
  if (err.name === 'ZodError') {
    return res.status(400).json({
      error: 'Validation failed',
      details: isProduction ? undefined : err.errors
    });
  }

  if (err.name === 'UnauthorizedError') {
    return res.status(401).json({
      error: 'Authentication required'
    });
  }

  // Generic error response
  res.status(err.statusCode || 500).json({
    error: isProduction ? 'Internal server error' : err.message,
    requestId: req.id
  });
});

// Squad Gamma: 404 handler
app.use((req: Request, res: Response) => {
  res.status(404).json({
    error: 'Not found',
    message: 'The requested resource does not exist',
    path: req.path
  });
});

// Start server only when run directly (not when imported for tests)
const PORT = process.env.PORT || 3000;

if (process.env.NODE_ENV !== 'test') {
  app.listen(PORT, async () => {
    logger.info('==========================================');
    logger.info('🚀 TAIS Platform API Server Started');
    logger.info('==========================================');
    logger.info(`Environment: ${process.env.NODE_ENV || 'development'}`);
    logger.info(`Port: ${PORT}`);
    logger.info(`API Version: v1`);
    logger.info(`CORS Origins: ${corsConfig.origin.join(', ')}`);
    logger.info(`Trust Proxy: ${trustedProxies || 'disabled'}`);
    
    // Database configuration info
    const usingDualDb = process.env.RAG_DATABASE_URL && process.env.SKILLS_DATABASE_URL;
    logger.info('==========================================');
    if (usingDualDb) {
      logger.info('Database Configuration: Dual-Database Mode');
      logger.info('  📁 RAG Database: tais-rag (Public RAG documents)');
      logger.info('  📁 Skills Database: tais_registry (Skills & auth)');
    } else {
      logger.info('Database Configuration: Single-Database Mode');
      // In single database mode, we use the skills database for everything
      // RAG functionality would need to be disabled or use a different approach
      logger.info('  📁 Database: tais_registry (Shared for all functionality)');
      if (!process.env.SKILLS_DATABASE_URL && !process.env.DATABASE_URL) {
        logger.warn('  ⚠️  No database URL configured - using fallback');
      }
    }
    
    logger.info('==========================================');
    logger.info('Security Status:');
    logger.info('  ✅ JWT Authentication: Active');
    logger.info('  ✅ NFT Verification: Active (Fail-Closed)');
    logger.info('  ✅ Rate Limiting: Active');
    logger.info('  ✅ CORS Protection: Active');
    logger.info('  ✅ Security Headers: Active');
    logger.info('  ✅ Input Validation: Active');
    logger.info('  ✅ Trust Proxy: Configured');
    logger.info('==========================================');
  });
}

// Squad Gamma: Graceful shutdown
process.on('SIGTERM', async () => {
  logger.info('SIGTERM received, shutting down gracefully');
  logger.info('Disconnecting from databases...');
  await ragPrisma.$disconnect();
  await skillsPrisma.$disconnect();
  logger.info('✅ All database connections closed');
  process.exit(0);
});

process.on('SIGINT', async () => {
  logger.info('SIGINT received, shutting down gracefully');
  logger.info('Disconnecting from databases...');
  await ragPrisma.$disconnect();
  await skillsPrisma.$disconnect();
  logger.info('✅ All database connections closed');
  process.exit(0);
});

export default app;
