// Portfolio standard 2: a failed read or check is an error, never "empty" or
// "fine". Only "the file isn't there yet" means empty.

const mockContract: Record<string, jest.Mock> = {};
jest.mock('ethers', () => {
  const actual = jest.requireActual('ethers');
  return {
    ...actual,
    ethers: {
      ...actual.ethers,
      JsonRpcProvider: jest.fn().mockImplementation(() => ({})),
      Contract: jest.fn().mockImplementation(() => mockContract),
    },
  };
});
let mockUserData = '';
const mockDecrypt = jest.fn();
jest.mock('electron', () => ({
  app: { getPath: () => mockUserData },
  safeStorage: { isEncryptionAvailable: () => true, decryptString: (value: Buffer) => mockDecrypt(value) },
}), { virtual: true });

import fs from 'fs';
import os from 'os';
import path from 'path';
import { AuditRegistry } from '../AuditRegistry';
import { CredentialManager } from '../CredentialManager';
import { FileSystemService } from '../FileSystemService';
import { IsnadService } from '../IsnadService';
import { NftService } from '../NftService';
import { SkillInstaller } from '../SkillInstaller';
import { StakingService } from '../StakingService';
import { TokenService } from '../TokenService';

const RPC = 'http://localhost:8545';
const WALLET = '0x1234567890123456789012345678901234567890';
const down = () => jest.fn().mockRejectedValue(new Error('RPC down'));

beforeEach(() => {
  mockUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'failed-reads-'));
  for (const method of ['balanceOf', 'decimals', 'symbol', 'name', 'getStaked', 'getRewards', 'currentEpoch', 'getTotalStaked']) {
    mockContract[method] = down();
  }
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(mockUserData, { recursive: true, force: true });
});

const write = (name: string, text: string) => fs.writeFileSync(path.join(mockUserData, name), text);

describe('files', () => {
  it('the saved profile: missing is null, corrupt is an error', async () => {
    const service = new FileSystemService({ getPath: () => mockUserData } as any);
    await expect(service.read()).resolves.toBeNull();
    await expect(service.exists()).resolves.toBe(false);
    write('user_profile.json', '{ half a prof');
    await expect(service.read()).rejects.toThrow(SyntaxError);
  });

  it('the stored API key: missing is null, undecryptable is an error', () => {
    const manager = new CredentialManager();
    expect(manager.getByokKey()).toBeNull();
    write('byok_key.enc', 'x');
    mockDecrypt.mockImplementationOnce(() => { throw new Error('keyring changed'); });
    expect(() => manager.getByokKey()).toThrow('keyring changed');
  });

  it('a corrupt audit file never makes a skill look safe', async () => {
    await expect(new AuditRegistry(RPC, mockUserData).isSkillMalicious('a')).resolves.toBe(false);
    write('.audit_cache.json', '{ "malicious": ["a"');
    const registry = new AuditRegistry(RPC, mockUserData);
    await expect(registry.isSkillMalicious('a')).rejects.toThrow(SyntaxError);
    await expect(registry.getAuditSummary('a')).rejects.toThrow(SyntaxError);
  });

  it('a check right after start-up waits for the malicious list to load', async () => {
    write('.audit_cache.json', JSON.stringify({ reports: {}, malicious: ['a'] }));
    await expect(new AuditRegistry(RPC, mockUserData).isSkillMalicious('a')).resolves.toBe(true);
  });

  it('installed skills: only folders, and an unreadable folder is an error', async () => {
    const installer = new SkillInstaller({} as any, {} as any, mockUserData);
    const skills = (installer as any).skillsPath as string;
    fs.rmSync(skills, { recursive: true, force: true });
    await expect(installer.listInstalledSkills()).resolves.toEqual([]);
    fs.mkdirSync(path.join(skills, 'real'), { recursive: true });
    fs.writeFileSync(path.join(skills, 'stray.txt'), '');
    await expect(installer.listInstalledSkills()).resolves.toEqual(['real']);
    fs.rmSync(skills, { recursive: true });
    fs.writeFileSync(skills, 'a file where the folder should be');
    await expect(installer.listInstalledSkills()).rejects.toThrow();
  });
});

describe('the chain is unreachable', () => {
  it('no balance, stake or NFT is reported as zero or absent', async () => {
    const token = new TokenService(RPC, mockUserData);
    const staking = new StakingService(RPC, mockUserData);
    await expect(token.getTokenBalance(WALLET)).rejects.toThrow('RPC down');
    await expect(token.verifyMinThinkTokens('10', WALLET)).rejects.toThrow('RPC down');
    await expect(token.calculateTrustScore(WALLET)).rejects.toThrow('RPC down');
    await expect(staking.getStakingInfo(WALLET)).rejects.toThrow('RPC down');
    await expect(staking.calculateStakingWeight(WALLET)).rejects.toThrow('RPC down');
    await expect(staking.getCombinedStakingInfo(WALLET)).rejects.toThrow('RPC down');
    await expect(new NftService(RPC, mockUserData).verifyOwnership(WALLET)).rejects.toThrow('RPC down');
  });

  it('a score already known is still used when it is only out of date', async () => {
    const token = new TokenService(RPC, mockUserData);
    (token as any).cacheMap.set(WALLET, { balance: '1500', decimals: 18, symbol: 'THINK', timestamp: 0 });
    await expect(token.calculateTrustScore(WALLET)).resolves.toBe(0.8);
    const staking = new StakingService(RPC, mockUserData);
    (staking as any).cacheMap.set(WALLET, { balance: '0', decimals: 18, symbol: 'THINK', staked: '150', rewards: '0', timestamp: 0 });
    await expect(staking.calculateStakingWeight(WALLET)).resolves.toBe(0.6);
  });

  it('a publisher is told the check failed, not that they hold no NFT', async () => {
    const isnad = new IsnadService(RPC, mockUserData);
    const result = await isnad.addLink('a', { wallet: WALLET, role: 'author', signature: 'x', timestamp: new Date().toISOString() } as any);
    expect(result).toEqual({ success: false, error: 'RPC down' });
    await expect(isnad.verifyProvenance({ not: 'a provenance' })).resolves.toBe(false);
  });
});
