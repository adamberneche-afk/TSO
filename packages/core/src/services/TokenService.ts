import crypto from 'crypto';
import path from 'path';
import fs from 'fs/promises';
import { accessSync, readFileSync, writeFileSync } from 'fs';
import { ethers } from 'ethers';
import { isNotFound } from '../utils/fsErrors';
import { TokenBalance, TokenType, TokenHolding } from '@think/types';

const THINK_TOKEN_ADDRESS = '0xF9ff95468cb9A0cD57b8542bbc4c148e290Ff465';
const ABI = [
  'function balanceOf(address owner) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
  'function name() view returns (string)'
];

interface CacheEntry {
  balance: string;
  decimals: number;
  symbol: string;
  timestamp: number;
  signature?: string;
}

export class TokenService {
  private provider: ethers.Provider;
  private cachePath: string;
  private cacheMap: Map<string, CacheEntry> = new Map();
  private signingKey: string | null = null;

  constructor(rpcUrl: string, userDataPath: string) {
    this.provider = new ethers.JsonRpcProvider(rpcUrl, 1);
    this.cachePath = path.join(userDataPath, '.token_cache.json');
    this.ensureSigningKey();
    this.loadCache();
    
    console.log(`🪙 TokenService initialized:`);
    console.log(`   THINK Token: ${THINK_TOKEN_ADDRESS}`);
    console.log(`   Cache Path: ${this.cachePath}`);
  }

  // Synchronous by design: this used to be `async`, called fire-and-forget
  // from the constructor (a constructor can't be awaited). That let a
  // caller start using this service -- or a test tear down the very
  // directory this writes into -- while the secret-file read/write was
  // still in flight, racing a synchronous `fs.rmSync(userDataPath, {
  // recursive: true })` in SkillInstaller's test suite into an
  // intermittent ENOTEMPTY. This is a one-time local file check at
  // startup; there's no benefit to doing it asynchronously, and doing it
  // synchronously guarantees signingKey is already resolved by the time
  // the constructor returns.
  private ensureSigningKey() {
    try {
      const secretPath = path.join(path.dirname(this.cachePath), '.token_secret');
      try {
        accessSync(secretPath);
        const secretContent = readFileSync(secretPath, 'utf-8');
        this.signingKey = secretContent.trim();
      } catch (accessError) {
        const newSecret = crypto.randomBytes(32).toString('hex');
        writeFileSync(secretPath, newSecret, { mode: 0o600 });
        this.signingKey = newSecret;
      }
    } catch (error) {
      console.error('Failed to initialize Token signing key. Caching disabled.', error);
      this.signingKey = null;
    }
  }

  private async loadCache() {
    try {
      const data = await fs.readFile(this.cachePath, 'utf-8');
      const parsed = JSON.parse(data);
      const validMap = new Map<string, CacheEntry>();
      for (const [walletAddress, entry] of Object.entries(parsed)) {
        if (this.verifyCacheEntry(walletAddress, entry as CacheEntry)) {
          validMap.set(walletAddress, entry as CacheEntry);
        }
      }
      this.cacheMap = validMap;
    } catch (error) {
      // A cache: balances are fetched again, so carry on without it, but say so
      // unless it simply isn't there yet.
      if (!isNotFound(error)) console.warn('Ignoring an unreadable balance cache:', error);
    }
  }

  private verifyCacheEntry(walletAddress: string, entry: CacheEntry): boolean {
    if (!this.signingKey || !entry.signature) return false;
    const payload = `${entry.balance}:${entry.decimals}:${entry.symbol}:${entry.timestamp}`;
    const expectedSignature = crypto.createHmac('sha256', this.signingKey).update(payload).digest('hex');
    return crypto.timingSafeEqual(Buffer.from(expectedSignature), Buffer.from(entry.signature));
  }

  private signCacheEntry(balance: string, decimals: number, symbol: string): string {
    if (!this.signingKey) throw new Error("Signing Key Missing");
    const timestamp = Date.now();
    const payload = `${balance}:${decimals}:${symbol}:${timestamp}`;
    return crypto.createHmac('sha256', this.signingKey).update(payload).digest('hex');
  }

  private async saveCache() {
    if (!this.signingKey) return;
    const obj: Record<string, any> = {};
    for (const [walletAddress, entry] of this.cacheMap.entries()) {
      entry.signature = this.signCacheEntry(entry.balance, entry.decimals, entry.symbol);
      entry.timestamp = Date.now();
      obj[walletAddress] = entry;
    }
    await fs.writeFile(this.cachePath, JSON.stringify(obj, null, 2), 'utf-8');
  }

  async getTokenBalance(walletAddress: string): Promise<TokenBalance | null> {
    try {
      const contract = new ethers.Contract(THINK_TOKEN_ADDRESS, ABI, this.provider);
      
      const [balance, decimals, symbol, name] = await Promise.all([
        contract.balanceOf(walletAddress),
        contract.decimals(),
        contract.symbol(),
        contract.name()
      ]);

      const formattedBalance = ethers.formatUnits(balance, decimals);
      
      return {
        tokenAddress: THINK_TOKEN_ADDRESS,
        tokenType: 'ERC20' as TokenType,
        balance: formattedBalance,
        decimals: Number(decimals),
        symbol: symbol as string
      };
    } catch (error) {
      console.error(`Token balance check failed for ${walletAddress}:`, error);
      throw error;
    }
  }

  async getTokenHoldings(walletAddress: string, otherTokens?: string[]): Promise<TokenHolding | null> {
    try {
      const thinkBalance = await this.getTokenBalance(walletAddress);
      if (!thinkBalance) return null;

      const holdings: TokenBalance[] = [thinkBalance];
      
      if (otherTokens && otherTokens.length > 0) {
        for (const tokenAddress of otherTokens) {
          try {
            const tokenContract = new ethers.Contract(tokenAddress, ABI, this.provider);
            const balance = await tokenContract.balanceOf(walletAddress);
            const decimals = await tokenContract.decimals();
            const symbol = await tokenContract.symbol();
            const formattedBalance = ethers.formatUnits(balance, decimals);
            
            holdings.push({
              tokenAddress,
              tokenType: 'ERC20' as TokenType,
              balance: formattedBalance,
              decimals: Number(decimals),
              symbol: symbol as string
            });
          } catch (tokenError) {
            console.warn(`Failed to get balance for token ${tokenAddress}:`, tokenError);
          }
        }
      }

      return {
        address: walletAddress,
        holdings,
        totalUsdValue: undefined // Could be calculated with price oracle
      };
    } catch (error) {
      console.error(`Token holdings check failed for ${walletAddress}:`, error);
      throw error;
    }
  }

  async getRichList(wallets: string[]): Promise<TokenHolding[]> {
      const holdings: TokenHolding[] = [];
      
      for (const walletAddress of wallets) {
        const holding = await this.getTokenHoldings(walletAddress);
        if (holding) {
          holdings.push(holding);
        }
      }
      
      return holdings;
  }

  async verifyMinThinkTokens(minAmount: string, walletAddress: string): Promise<boolean> {
    try {
      const holding = await this.getTokenHoldings(walletAddress);
      if (!holding) return false;

      const thinkBalance = holding.holdings.find((h: any) => h.tokenAddress === THINK_TOKEN_ADDRESS);
      if (!thinkBalance) return false;

      // thinkBalance.balance is already a human-readable decimal string
      // (ethers.formatUnits'd in getTokenBalance/getTokenHoldings), not raw
      // base units -- BigInt(thinkBalance.balance) either threw on any
      // fractional balance (caught below, silently returning false) or
      // compared a tiny whole-number string against `amount` scaled by
      // 10^decimals, which is never true for a real balance. Parse both
      // sides through parseUnits so they're compared in the same base
      // units, mirroring validateTokenTransfer's correct pattern below.
      const amount = ethers.parseUnits(minAmount, thinkBalance.decimals || 18);
      const availableBalance = ethers.parseUnits(thinkBalance.balance, thinkBalance.decimals || 18);
      return BigInt(availableBalance) >= amount;
    } catch (error) {
      // Rethrown: a failed lookup is not a balance below the minimum.
      console.error(`THINK token verification failed:`, error);
      throw error;
    }
  }

  // Cache TTL for a live-fetched balance before it's considered stale
  // enough to re-fetch.
  private static readonly CACHE_TTL_MS = 15 * 60 * 1000;

  async calculateTrustScore(walletAddress: string): Promise<number> {
    let cacheEntry = this.cacheMap.get(walletAddress);
    const isFresh = cacheEntry && (Date.now() - cacheEntry.timestamp < TokenService.CACHE_TTL_MS);

    if (!isFresh) {
      // Nothing anywhere in this class ever populated cacheMap with a
      // live balance -- loadCache() only restores a previous saveCache()
      // call, and saveCache() was never invoked from anywhere -- so this
      // always returned 0 for every wallet. Fetch a real balance on a
      // miss or stale entry and persist it via the existing (until now
      // unused) signed-cache infrastructure.
      const tokenBalance = await this.getTokenBalance(walletAddress).catch((error) => {
        if (!cacheEntry) throw error;
        return null;
      });
      if (tokenBalance) {
        cacheEntry = {
          balance: tokenBalance.balance,
          decimals: tokenBalance.decimals ?? 18,
          symbol: tokenBalance.symbol || 'THINK',
          timestamp: Date.now(),
        };
        this.cacheMap.set(walletAddress, cacheEntry);
        await this.saveCache();
      }
      // If the live fetch failed, fall back to whatever was cached (even
      // if stale). With nothing cached there is no score to give, so the
      // error above goes to the caller instead of a 0.
    }

    if (!cacheEntry) return 0;

    const balance = ethers.parseUnits(cacheEntry.balance, cacheEntry.decimals || 18);
    const bigBalance = BigInt(balance);
    
    // Trust scoring based on THINK token holdings
    if (bigBalance >= BigInt(ethers.parseUnits('10000', 18))) {
      return 1.0; // Maximum trust for whale holders
    } else if (bigBalance >= BigInt(ethers.parseUnits('1000', 18))) {
      return 0.8; // High trust for large holders
    } else if (bigBalance >= BigInt(ethers.parseUnits('100', 18))) {
      return 0.6; // Medium trust for medium holders
    } else if (bigBalance >= BigInt(ethers.parseUnits('10', 18))) {
      return 0.4; // Low trust for small holders
    } else if (bigBalance > BigInt(0)) {
      return 0.2; // Minimal trust for dust holders
    } else {
      return 0.0; // No trust for non-holders
    }
  }

  async getTokenInfo(): Promise<{ name: string; symbol: string; decimals: number; totalSupply: string }> {
    try {
      const contract = new ethers.Contract(THINK_TOKEN_ADDRESS, [
        ...ABI,
        'function totalSupply() view returns (uint256)'
      ], this.provider);

      const [name, symbol, decimals, totalSupply] = await Promise.all([
        contract.name(),
        contract.symbol(),
        contract.decimals(),
        contract.totalSupply()
      ]);

      const formattedTotalSupply = ethers.formatUnits(totalSupply, decimals);

      return {
        name: name as string,
        symbol: symbol as string,
        decimals: Number(decimals),
        totalSupply: formattedTotalSupply
      };
    } catch (error) {
      console.error('Failed to get THINK token info:', error);
      throw error;
    }
  }

  async validateTokenTransfer(from: string, to: string, amount: string): Promise<{ valid: boolean; error?: string }> {
    try {
      const holding = await this.getTokenHoldings(from);
      if (!holding) {
        return { valid: false, error: "Sender has no THINK tokens" };
      }

      const thinkBalance = holding.holdings.find((h: any) => h.tokenAddress === THINK_TOKEN_ADDRESS);
      if (!thinkBalance) {
        return { valid: false, error: "Sender has no THINK tokens" };
      }

      const transferAmount = ethers.parseUnits(amount, thinkBalance.decimals || 18);
      const availableBalance = ethers.parseUnits(thinkBalance.balance, thinkBalance.decimals || 18);

      if (BigInt(transferAmount) > BigInt(availableBalance)) {
        return { valid: false, error: "Insufficient THINK token balance" };
      }

      return { valid: true };
    } catch (error) {
      return { valid: false, error: (error as Error).message };
    }
  }
}