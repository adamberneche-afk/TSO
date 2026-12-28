// Portfolio standard 2: a failed read or check is an error, never "empty" or
// "fine".

import { AuthService, InvalidTokenError } from '../../services/auth';
import { authenticateToken, optionalAuth } from '../../middleware/auth';
import { RAGAccessControl } from '../../services/ragAccessControl';

jest.mock('ethers', () => {
  const actual = jest.requireActual('ethers');
  class DeadProvider {
    async getBlockNumber() { throw new Error('RPC down'); }
  }
  return { ...actual, ethers: { ...actual.ethers, JsonRpcProvider: DeadProvider } };
});
import { canCreateConfiguration, NFTCheckError, verifyNFTOwnership } from '../../services/genesisConfigLimits';

const WALLET = '0x1234567890123456789012345678901234567890';
const quiet = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };

describe('JWT_SECRET', () => {
  const original = process.env.JWT_SECRET;
  afterEach(() => { process.env.JWT_SECRET = original; });

  it('refuses the placeholder .env.example ships', () => {
    process.env.JWT_SECRET = 'your_super_secret_jwt_key_change_in_production';
    expect(() => new AuthService({} as any)).toThrow('default value');
  });

  it('accepts a real secret, including one of the same length or with wide characters', () => {
    for (const secret of ['x'.repeat(46), 'é'.repeat(46), original!]) {
      process.env.JWT_SECRET = secret;
      expect(() => new AuthService({} as any)).not.toThrow();
    }
  });
});

describe('a login that could not be checked', () => {
  const prisma = (findUnique: jest.Mock) => ({ tokenBlacklist: { findUnique } }) as any;
  const run = async (middleware: typeof authenticateToken, findUnique: jest.Mock, token?: string) => {
    const service = new AuthService(prisma(findUnique), quiet);
    const req: any = { headers: { authorization: `Bearer ${token ?? service.generateToken(WALLET)}` }, log: quiet };
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    const next = jest.fn();
    await middleware(service)(req, res, next);
    return { status: res.status.mock.calls[0]?.[0], next, user: req.user };
  };
  const down = () => jest.fn().mockRejectedValue(new Error('database down'));

  it('is a 503, not a pass and not a 401', async () => {
    for (const middleware of [authenticateToken, optionalAuth]) {
      const { status, next } = await run(middleware, down());
      expect(status).toBe(503);
      expect(next).not.toHaveBeenCalled();
    }
  });

  it('a bad token is still a 401, or signed out where login is optional', async () => {
    const strict = await run(authenticateToken, down(), 'nonsense');
    expect(strict.status).toBe(401);
    const optional = await run(optionalAuth, down(), 'nonsense');
    expect(optional.next).toHaveBeenCalledTimes(1);
    expect(optional.user).toBeUndefined();
  });

  it('a logged-out token is an InvalidTokenError', async () => {
    const service = new AuthService(prisma(jest.fn().mockResolvedValue({ id: '1' })), quiet);
    await expect(service.validateActiveToken(service.generateToken(WALLET))).rejects.toThrow(InvalidTokenError);
  });
});

describe('an NFT check no RPC provider answered', () => {
  beforeAll(() => { jest.spyOn(console, 'error').mockImplementation(() => undefined); });
  afterAll(() => { jest.restoreAllMocks(); });

  it('is an NFTCheckError, not "holds none"', async () => {
    await expect(verifyNFTOwnership(WALLET)).rejects.toThrow(NFTCheckError);
    await expect(canCreateConfiguration(WALLET)).rejects.toThrow(NFTCheckError);
  });

  it('does not drop a holder to the bronze tier', async () => {
    await expect(new RAGAccessControl({}, quiet).getUserTier(WALLET)).rejects.toThrow(NFTCheckError);
  });
});
