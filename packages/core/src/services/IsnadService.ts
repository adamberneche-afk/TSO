import crypto from 'crypto';
import path from 'path';
import fs from 'fs/promises';
import { accessSync, readFileSync, writeFileSync } from 'fs';
import { ethers } from 'ethers';
import { SkillProvenanceSchema, IsnadLink } from '@think/types';
import { TokenService } from './TokenService';
import { StakingService } from './StakingService';
import { isNotFound } from '../utils/fsErrors';
import { verifySignature } from '../utils/signature';

// Default to THINK Genesis Bundle for beta testing
// Future: Custom contracts deployed via $THINK staking
const DEFAULT_PUBLISHER_NFT = process.env.PUBLISHER_NFT_ADDRESS || 
                               process.env.GENESIS_CONTRACT || 
                               '0x11B3EfbF04F0bA505F380aC20444B6952970AdA6';
const DEFAULT_AUDITOR_NFT = process.env.AUDITOR_NFT_ADDRESS || 
                             process.env.GENESIS_CONTRACT || 
                             '0x11B3EfbF04F0bA505F380aC20444B6952970AdA6';
const ABI = ['function balanceOf(address owner) view returns (uint256)'];

interface CacheEntry {
  isnadChain: IsnadLink[];
  trustScore: number;
  timestamp: number;
  signature?: string;
}

export class IsnadService {
  private provider: ethers.Provider;
  private cachePath: string;
  private cacheMap: Map<string, CacheEntry> = new Map();
  private signingKey: string | null = null;
  private tokenService: TokenService;
  private stakingService: StakingService;
  private publisherNftAddress: string;
  private auditorNftAddress: string;

  constructor(rpcUrl: string, userDataPath: string, publisherNftAddress?: string, auditorNftAddress?: string) {
    this.provider = new ethers.JsonRpcProvider(rpcUrl, 1);
    this.cachePath = path.join(userDataPath, '.isnad_cache.json');
    this.tokenService = new TokenService(rpcUrl, userDataPath);
    this.stakingService = new StakingService(rpcUrl, userDataPath);
    
    // Use provided addresses, env vars, or defaults (Genesis Bundle for beta)
    this.publisherNftAddress = publisherNftAddress || DEFAULT_PUBLISHER_NFT;
    this.auditorNftAddress = auditorNftAddress || DEFAULT_AUDITOR_NFT;
    
    this.ensureSigningKey();
    this.loadCache();
    
    console.log(`🔐 IsnadService initialized:`);
    console.log(`   Publisher NFT: ${this.publisherNftAddress}`);
    console.log(`   Auditor NFT: ${this.auditorNftAddress}`);
    console.log(`   THINK Token: 0xF9ff95468cb9A0cD57b8542bbc4c148e290Ff465`);
    console.log(`   Staking Contract: 0x08071901A5C4D2950888Ce2b299bBd0e3087d101`);
    console.log(`   Cache Path: ${this.cachePath}`);
    console.log(`   Mode: ${process.env.PUBLISHER_NFT_ADDRESS ? 'Custom Contracts' : 'Genesis Bundle (Beta)'}`);
  }

  // Synchronous by design -- see the matching comment in TokenService's
  // ensureSigningKey. Was `async`, called fire-and-forget from the
  // constructor, letting its secret-file write still be in flight when a
  // caller (or a test's teardown) moved on.
  private ensureSigningKey() {
    try {
      const secretPath = path.join(path.dirname(this.cachePath), '.isnad_secret');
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
      console.error('Failed to initialize Isnad signing key. Caching disabled.', error);
      this.signingKey = null;
    }
  }

  private async loadCache() {
    try {
      const data = await fs.readFile(this.cachePath, 'utf-8');
      const parsed = JSON.parse(data);
      const validMap = new Map<string, CacheEntry>();
      for (const [skillHash, entry] of Object.entries(parsed)) {
        if (this.verifyCacheEntry(skillHash, entry as CacheEntry)) {
          validMap.set(skillHash, entry as CacheEntry);
        }
      }
      this.cacheMap = validMap;
    } catch (error) {
      // A cache: entries are signed and rebuilt by addLink, so carry on without
      // it, but say so unless it simply isn't there yet.
      if (!isNotFound(error)) console.warn('Ignoring an unreadable provenance cache:', error);
    }
  }

  private verifyCacheEntry(skillHash: string, entry: CacheEntry): boolean {
    if (!this.signingKey || !entry.signature) return false;
    const payload = `${JSON.stringify(entry.isnadChain)}:${entry.trustScore}:${entry.timestamp}`;
    const expectedSignature = crypto.createHmac('sha256', this.signingKey).update(payload).digest('hex');
    return crypto.timingSafeEqual(Buffer.from(expectedSignature), Buffer.from(entry.signature));
  }

  private signCacheEntry(isnadChain: IsnadLink[], trustScore: number): string {
    if (!this.signingKey) throw new Error("Signing Key Missing");
    const timestamp = Date.now();
    const payload = `${JSON.stringify(isnadChain)}:${trustScore}:${timestamp}`;
    return crypto.createHmac('sha256', this.signingKey).update(payload).digest('hex');
  }

  private async saveCache() {
    if (!this.signingKey) return;
    const obj: Record<string, any> = {};
    for (const [skillHash, entry] of this.cacheMap.entries()) {
      entry.signature = this.signCacheEntry(entry.isnadChain, entry.trustScore);
      entry.timestamp = Date.now();
      obj[skillHash] = entry;
    }
    await fs.writeFile(this.cachePath, JSON.stringify(obj, null, 2), 'utf-8');
  }

  private async verifyPublisherNft(walletAddress: string): Promise<boolean> {
    // Throws when the chain can't be read: that is not "holds no NFT".
    const contract = new ethers.Contract(this.publisherNftAddress, ABI, this.provider);
    const balance: bigint = await contract.balanceOf(walletAddress);
    return balance > 0n;
  }

  private async verifyAuditorNft(walletAddress: string): Promise<boolean> {
    // Throws when the chain can't be read: that is not "holds no NFT".
    const contract = new ethers.Contract(this.auditorNftAddress, ABI, this.provider);
    const balance: bigint = await contract.balanceOf(walletAddress);
    return balance > 0n;
  }

  async addLink(skillHash: string, link: IsnadLink): Promise<{ success: boolean; error?: string }> {
    try {
      if (link.role === 'author') {
        const hasPublisherNft = await this.verifyPublisherNft(link.wallet);
        if (!hasPublisherNft) {
          return { success: false, error: "Author must hold Publisher NFT" };
        }
      }

      if (link.role === 'auditor') {
        const hasAuditorNft = await this.verifyAuditorNft(link.wallet);
        if (!hasAuditorNft) {
          return { success: false, error: "Auditor must hold Auditor NFT" };
        }
      }

      // The "signature" here must actually prove link.wallet's owner
      // authorized this link -- a plain hash of public fields (skillHash,
      // wallet, role, timestamp) proves nothing, since anyone can compute
      // the same hash without ever touching that wallet's private key.
      // Real ECDSA verification (recover the signer from the signature
      // and compare against link.wallet) is the only thing that actually
      // ties this submission to the claimed wallet.
      const signaturePayload = `${skillHash}:${link.wallet}:${link.role}:${link.timestamp}`;
      const verification = verifySignature(signaturePayload, link.signature, link.wallet);

      if (!verification.valid) {
        return { success: false, error: "Invalid signature" };
      }

      const entry = this.cacheMap.get(skillHash) || { isnadChain: [], trustScore: 0, timestamp: Date.now() };
      entry.isnadChain.push(link);
      entry.trustScore = await this.calculateTrustScore(entry.isnadChain, link.wallet);
      this.cacheMap.set(skillHash, entry);
      await this.saveCache();

      return { success: true };
    } catch (error) {
      return { success: false, error: (error as Error).message };
    }
  }

  getChain(skillHash: string): IsnadLink[] {
    const entry = this.cacheMap.get(skillHash);
    return entry?.isnadChain || [];
  }

  async calculateTrustScore(chain: IsnadLink[], walletAddress?: string): Promise<number> {
    let score = 0;
    const now = Date.now();
    const DAY_MS = 24 * 60 * 60 * 1000;

    // Base score from isnad chain
    for (const link of chain) {
      const linkAge = now - new Date(link.timestamp).getTime();
      const freshness = Math.max(0, 1 - (linkAge / (30 * DAY_MS)));

      switch (link.role) {
        case 'author':
          score += 30 * freshness;
          break;
        case 'auditor':
          score += 20 * freshness;
          break;
        case 'voucher':
          score += 10 * freshness;
          break;
      }
    }

    // Additional score from THINK token holdings
    if (walletAddress) {
      // Not caught: a score missing its staking part would look like a real, lower one.
      const stakingWeight = await this.stakingService.calculateStakingWeight(walletAddress);
      score += Math.min(30, stakingWeight * 30); // Up to 30 points for staking
    }

    return Math.min(1.0, score / 120); // Max score: 100 (60 from isnad + 30 from tokens + 30 from staking)
  }

  async verifyProvenance(provenance: any, walletAddress?: string): Promise<boolean> {
    const parsed = SkillProvenanceSchema.safeParse(provenance);
    if (!parsed.success) return false;
    const validated = parsed.data;

    for (const link of validated.auditors) {
      // See addLink above: this must be a real signature from
      // link.wallet, not a hash of public fields anyone could compute.
      const signaturePayload = `${link.role}:${link.wallet}:${link.timestamp}`;
      const verification = verifySignature(signaturePayload, link.signature, link.wallet);

      if (!verification.valid) {
        return false;
      }
    }

    const calculatedScore = await this.calculateTrustScore(validated.auditors, walletAddress);
    return Math.abs(calculatedScore - validated.trust_score) < 0.01;
  }
}
