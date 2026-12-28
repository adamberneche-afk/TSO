import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { verifySignature } from '../utils/signature';
import { AUTH_CODE_PREFIX } from './oauth';
import { verifyNFTOwnership, NFTCheckError } from '../services/genesisConfigLimits';
import { normalizeWalletAddress, walletAddressesEqual } from '../utils/wallet';
import { decryptCommunityData, isCommunityEncrypted } from '../services/communityCrypto';

// See the matching comment in routes/oauth.ts: the access token is only
// ever compared for an exact match against the stored value, never read
// back, so a deterministic hash is the correct primitive here. The prior
// `cryptoJS.AES.encrypt` produced a different ciphertext every call (random
// salt per encryption), so re-encrypting an incoming bearer token to look
// it up could never match the value stored at grant time -- every
// authenticated /agent/* request failed with "Invalid or expired access
// token".
function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function generateSessionId(): string {
  return 'sess_' + crypto.randomBytes(16).toString('hex');
}

interface AuthenticatedRequest extends Request {
  walletAddress?: string;
  appId?: string;
  scopes?: string[];
}

async function authenticateRequest(prisma: any, req: Request): Promise<{ walletAddress: string; scopes: string[]; appId: string } | null> {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return null;
  }

  const accessToken = authHeader.substring(7);

  // Stored in the same column, but good only for POST /oauth/token.
  if (accessToken.startsWith(AUTH_CODE_PREFIX)) {
    return null;
  }

  const permission = await prisma.agentAppPermission.findFirst({
    where: {
      accessToken: hashToken(accessToken),
      revokedAt: null,
    },
  });

  if (!permission) {
    return null;
  }

  if (new Date() > permission.expiresAt) {
    return null;
  }

  return {
    walletAddress: permission.walletAddress,
    scopes: permission.scopes,
    appId: permission.appId,
  };
}

export function createAgentRoutes(prisma: any, logger: any): Router {
  const router = Router();

  router.get('/context', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const auth = await authenticateRequest(prisma, req);
      if (!auth) {
        return res.status(401).json({ error: 'Invalid or expired access token' });
      }

      const { walletAddress, scopes } = auth;

      const nftResult = await verifyNFTOwnership(walletAddress);
      const tier = nftResult.isHolder ? (nftResult.tokenCount >= 3 ? 'gold' : 'silver') : 'free';
      const isGold = tier === 'gold';

       const normalizedWallet = normalizeWalletAddress(walletAddress);
       if (!normalizedWallet) {
         return res.status(400).json({ error: 'Invalid wallet address' });
       }
       
       const configs = await prisma.agentConfiguration.findMany({
         where: {
           walletAddress: normalizedWallet,
           isActive: true,
         },
         orderBy: { updatedAt: 'desc' },
         take: 1,
       });

      const activeConfig = configs[0];

      const context: any = {
        agentId: activeConfig?.id || null,
        walletAddress,
        tier: isGold ? 'gold' : tier,
        config: {
          soul: null,
          profile: null,
          memory: null,
        },
        permissions: {
          scopes,
          expiresAt: null,
          grantedAt: null,
        },
        capabilities: {
          canExecuteCode: false,
          canAccessInternet: true,
          canReadFiles: false,
          canWriteFiles: false,
          availableTools: [],
        },
      };

      if (activeConfig) {
        context.config.name = activeConfig.name;
        context.config.description = activeConfig.description;
      }

      if (scopes.includes('agent:identity:read') || scopes.includes('agent:identity:soul:read')) {
        context.config.soul = activeConfig?.personalityMd || generateDefaultSoul(activeConfig?.name);
      }

      if (scopes.includes('agent:identity:read') || scopes.includes('agent:identity:profile:read')) {
        context.config.profile = generateDefaultProfile(walletAddress);
      }

      if (scopes.includes('agent:memory:read')) {
         const memoryEntries = await prisma.agentMemoryEntry.findMany({
           where: {
             walletAddress: normalizedWallet,
           },
          orderBy: { createdAt: 'desc' },
          take: 50,
        });

        context.config.memory = memoryEntries
          .map((entry: any) => `- ${entry.summary}`)
          .join('\n');
      }

      if (scopes.includes('agent:memory:write')) {
        context.capabilities.canWriteFiles = true;
      }

      res.json(context);
    } catch (error) {
      logger.error('Agent context error:', error);
      if (error instanceof NFTCheckError) {
        return res.status(503).json({ error: error.message });
      }
      res.status(500).json({ error: 'Failed to retrieve agent context' });
    }
  });

  router.get('/memory', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const auth = await authenticateRequest(prisma, req);
      if (!auth) {
        return res.status(401).json({ error: 'Invalid or expired access token' });
      }

      if (!auth.scopes.includes('agent:memory:read')) {
        return res.status(403).json({ error: 'Insufficient permissions: agent:memory:read required' });
      }

      const { type, limit = 50 } = req.query;

      const where: any = {
        walletAddress: auth.walletAddress.toLowerCase(),
      };

      if (type) {
        where.type = type as string;
      }

      const memories = await prisma.agentMemoryEntry.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: Math.min(Number(limit), 100),
      });

      res.json({
        memories: memories.map((m: any) => ({
          id: m.id,
          type: m.type,
          summary: m.summary,
          details: m.details,
          appId: m.appId,
          createdAt: m.createdAt,
        })),
      });
    } catch (error) {
      logger.error('Agent memory error:', error);
      res.status(500).json({ error: 'Failed to retrieve memory' });
    }
  });

  router.post('/memory', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const auth = await authenticateRequest(prisma, req);
      if (!auth) {
        return res.status(401).json({ error: 'Invalid or expired access token' });
      }

      if (!auth.scopes.includes('agent:memory:write')) {
        return res.status(403).json({ error: 'Insufficient permissions: agent:memory:write required' });
      }

      const { type, summary, details, appId } = req.body;

      if (!type || !summary) {
        return res.status(400).json({ error: 'type and summary are required' });
      }

      const validTypes = ['PREFERENCE', 'ACTION', 'FACT', 'CONVERSATION'];
      if (!validTypes.includes(type)) {
        return res.status(400).json({ error: `Invalid type. Must be one of: ${validTypes.join(', ')}` });
      }

      const entry = await prisma.agentMemoryEntry.create({
        data: {
          walletAddress: auth.walletAddress.toLowerCase(),
          appId: appId || 'unknown',
          type,
          summary,
          details: details || {},
        },
      });

      res.json({
        success: true,
        entry: {
          id: entry.id,
          type: entry.type,
          summary: entry.summary,
          createdAt: entry.createdAt,
        },
      });
    } catch (error) {
      logger.error('Agent memory write error:', error);
      res.status(500).json({ error: 'Failed to write to memory' });
    }
  });

  // GET /agent/rag -- App RAG (docs/DOCS_VS_CODEBASE.md row 14): lets an
  // OAuth-authorized third-party app read the authorizing wallet's own
  // public/community RAG documents. Every community document is
  // encrypted with a single server-side key (see
  // services/communityCrypto.ts) rather than a per-wallet or
  // per-recipient one, so the server can legitimately decrypt on this
  // app's behalf -- the same way it already does for the wallet's own
  // browser session via POST /rag/community/decrypt -- without any new
  // key-sharing/wrapping scheme. A public document predating that
  // community-crypto scheme (encrypted client-side with an ordinary
  // wallet-derived key the server never has) is skipped rather than
  // errored on, since the server genuinely cannot decrypt those.
  router.get('/rag', async (req: AuthenticatedRequest, res: Response) => {
    const startedAt = Date.now();
    try {
      const auth = await authenticateRequest(prisma, req);
      if (!auth) {
        return res.status(401).json({ error: 'Invalid or expired access token' });
      }

      if (!auth.scopes.includes('rag:read')) {
        return res.status(403).json({ error: 'Insufficient permissions: rag:read required' });
      }

      const walletAddress = auth.walletAddress.toLowerCase();
      const limit = Math.min(parseInt(req.query.limit as string) || 20, 100);
      const query = typeof req.query.query === 'string' ? req.query.query : undefined;

      const where: any = { walletAddress, isPublic: true };
      if (query) {
        where.OR = [
          { title: { contains: query, mode: 'insensitive' } },
          { tags: { hasSome: [query] } },
        ];
      }

      const candidates = await prisma.rAGDocument.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: limit,
      });

      const documents: Array<{ id: string; title: string | null; content: string; tags: string[]; createdAt: Date }> = [];
      let skipped = 0;

      for (const doc of candidates) {
        if (!isCommunityEncrypted(doc.salt)) {
          skipped++;
          continue;
        }
        try {
          const content = decryptCommunityData(doc.encryptedData, doc.iv, doc.salt);
          documents.push({
            id: doc.id,
            title: doc.title,
            content,
            tags: doc.tags,
            createdAt: doc.createdAt,
          });
        } catch {
          skipped++;
        }
      }

      await prisma.rAGAuditLog.create({
        data: {
          walletAddress,
          action: 'app_query',
          queryHash: query ? crypto.createHash('sha256').update(query).digest('hex') : null,
          resultCount: documents.length,
          duration: Date.now() - startedAt,
        },
      }).catch((error: any) => logger.warn('Failed to write RAG audit log entry:', error));

      res.json({ documents, skipped });
    } catch (error) {
      logger.error('Agent RAG error:', error);
      res.status(500).json({ error: 'Failed to retrieve RAG documents' });
    }
  });

  router.post('/chat', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const auth = await authenticateRequest(prisma, req);
      if (!auth) {
        return res.status(401).json({ error: 'Invalid or expired access token' });
      }

      const { messages, appContext, parentSession: parentSessionId } = req.body;

      if (!messages || !Array.isArray(messages) || messages.length === 0) {
        return res.status(400).json({ error: 'messages array is required' });
      }

      const sessionId = generateSessionId();
      const walletAddress = auth.walletAddress.toLowerCase();
      // agent_sessions.app_id and app_usage_metrics.app_id both carry a
      // foreign key into agent_apps, so this must be the app the caller
      // actually authenticated as (auth.appId, from the OAuth token
      // exchanged for this access token) -- not the client-supplied
      // X-App-ID header. Trusting that header let any authenticated
      // caller crash this endpoint with a foreign key violation (no
      // X-App-ID -> the literal string 'unknown', which is never a real
      // app) or silently misattribute usage to a different, arbitrary
      // app it merely happens to name.
      const appId = auth.appId;

      let inheritedMessages: any[] = [];
      
      if (parentSessionId) {
        const parentSession = await prisma.agentSession.findUnique({
          where: { sessionId: parentSessionId },
          include: {
            messages: {
              orderBy: { createdAt: 'desc' },
              take: 10,
            },
          },
        });

        if (parentSession && parentSession.walletAddress === walletAddress) {
          inheritedMessages = parentSession.messages.reverse();
        }
      }

      const session = await prisma.agentSession.create({
        data: {
          sessionId,
          walletAddress,
          appId,
          parentSessionId: parentSessionId || null,
          userAgent: req.headers['user-agent'] || null,
          ipAddress: req.ip || null,
        },
      });

      for (const msg of messages) {
        await prisma.agentSessionMessage.create({
          data: {
            sessionId: session.id,
            role: msg.role || 'user',
            content: msg.content,
            appContext: appContext || null,
          },
        });
      }

      const configs = await prisma.agentConfiguration.findMany({
        where: {
          walletAddress,
          isActive: true,
        },
        orderBy: { updatedAt: 'desc' },
        take: 1,
      });

      const systemPrompt = buildSystemPrompt(configs[0], auth.scopes, inheritedMessages);

      await prisma.appUsageMetric.create({
        data: {
          appId,
          walletAddress,
          interactionType: 'chat',
          tokensUsed: Math.floor((JSON.stringify(messages).length + systemPrompt.length) / 4),
          cost: 0,
          sessionId: session.id,
        },
      });

      res.json({
        sessionId,
        session: {
          sessionId: session.sessionId,
          startedAt: session.startedAt,
          parentSessionId: session.parentSessionId,
        },
        systemPrompt,
        message: 'Chat session created. Integrate with LLM provider for responses.',
      });
    } catch (error) {
      logger.error('Agent chat error:', error);
      res.status(500).json({ error: 'Failed to create chat session' });
    }
  });

  router.get('/sessions', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const auth = await authenticateRequest(prisma, req);
      if (!auth) {
        return res.status(401).json({ error: 'Invalid or expired access token' });
      }

      const { limit = 20 } = req.query;

      const sessions = await prisma.agentSession.findMany({
        where: {
          walletAddress: auth.walletAddress.toLowerCase(),
        },
        include: {
          app: {
            select: {
              appId: true,
              name: true,
            },
          },
          _count: {
            select: { messages: true },
          },
        },
        orderBy: { lastActiveAt: 'desc' },
        take: Math.min(Number(limit), 100),
      });

      res.json({
        sessions: sessions.map((s: any) => ({
          sessionId: s.sessionId,
          appId: s.app.appId,
          appName: s.app.name,
          messageCount: s._count.messages,
          startedAt: s.startedAt,
          lastActiveAt: s.lastActiveAt,
          endedAt: s.endedAt,
        })),
      });
    } catch (error) {
      logger.error('Agent sessions error:', error);
      res.status(500).json({ error: 'Failed to retrieve sessions' });
    }
  });

  return router;
}

function generateDefaultSoul(agentName?: string): string {
  return `# ${agentName || 'TAIS Agent'}

## Identity
You are a helpful AI assistant built on the TAIS platform.

## Communication Style
- Be clear and concise
- Provide helpful explanations
- Ask clarifying questions when needed

## Capabilities
- Access to knowledge base
- Memory of past interactions
- Tool usage (when authorized)
`;
}

function generateDefaultProfile(walletAddress: string): string {
  return `# User Profile

## Wallet
${walletAddress}

## Preferences
- Default communication style
- No specific restrictions

## History
- New TAIS user
`;
}

function buildSystemPrompt(config: any, scopes: string[], inheritedMessages: any[]): string {
  const parts: string[] = [];

  if (config?.personalityMd) {
    parts.push(`## Agent Personality\n${config.personalityMd}`);
  }

  if (inheritedMessages.length > 0) {
    const conversationHistory = inheritedMessages
      .map(m => `${m.role}: ${m.content}`)
      .join('\n');
    
    parts.push(`## Previous Session Context\n${conversationHistory}\n\nContinue from where the conversation left off.`);
  }

  if (scopes.includes('agent:memory:read')) {
    parts.push(`## Note\nThe user has an existing memory context. Consider their preferences when responding.`);
  }

  parts.push(`## Instructions
- Be helpful and concise
- Respect user privacy
- Use available tools when appropriate
`);

  return parts.join('\n\n');
}
