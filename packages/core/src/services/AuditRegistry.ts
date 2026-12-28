import crypto from 'crypto';
import path from 'path';
import fs from 'fs/promises';
import { accessSync, readFileSync, writeFileSync } from 'fs';
import { ethers } from 'ethers';
import { AuditReport, YARAFinding, AuditReportSchema } from '@think/types';
import { verifySignature } from '../utils/signature';
import { isNotFound } from '../utils/fsErrors';

// Default to THINK Genesis Bundle for beta testing
// Future: Custom contracts deployed via $THINK staking
const DEFAULT_AUDITOR_NFT = process.env.AUDITOR_NFT_ADDRESS || 
                             process.env.GENESIS_CONTRACT || 
                             '0x11B3EfbF04F0bA505F380aC20444B6952970AdA6';
const ABI = ['function balanceOf(address owner) view returns (uint256)'];

interface CacheEntry {
  reports: AuditReport[];
  maliciousSkills: string[];
  timestamp: number;
  signature?: string;
}

export class AuditRegistry {
  private provider: ethers.Provider;
  private cachePath: string;
  private cacheMap: Map<string, AuditReport[]> = new Map();
  private maliciousSkills: Set<string> = new Set();
  private signingKey: string | null = null;
  private auditorNftAddress: string;
  private loaded: Promise<void>;

  constructor(rpcUrl: string, userDataPath: string, auditorNftAddress?: string) {
    this.provider = new ethers.JsonRpcProvider(rpcUrl, 1);
    this.cachePath = path.join(userDataPath, '.audit_cache.json');
    
    // Use provided address, env var, or default (Genesis Bundle for beta)
    this.auditorNftAddress = auditorNftAddress || DEFAULT_AUDITOR_NFT;
    
    this.ensureSigningKey();
    this.loaded = this.loadCache();
    // Every method below awaits `loaded` and gets this error; without a handler
    // here, Node would also end the process before the first call.
    this.loaded.catch((error) => console.error('Failed to load the audit registry:', error));
  }

  // Synchronous by design -- see the matching comment in TokenService's
  // ensureSigningKey. Was `async`, called fire-and-forget from the
  // constructor, letting its secret-file write still be in flight when a
  // caller (or a test's teardown) moved on.
  private ensureSigningKey() {
    try {
      const secretPath = path.join(path.dirname(this.cachePath), '.audit_secret');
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
      console.error('Failed to initialize Audit signing key. Caching disabled.', error);
      this.signingKey = null;
    }
  }

  private async loadCache() {
    try {
      const data = await fs.readFile(this.cachePath, 'utf-8');
      const parsed = JSON.parse(data);

      for (const [skillHash, reports] of Object.entries(parsed.reports || {})) {
        if (Array.isArray(reports)) {
          this.cacheMap.set(skillHash, reports as AuditReport[]);
        }
      }

      const malicious = parsed.malicious || [];
      this.maliciousSkills = new Set(malicious);
    } catch (error) {
      // No file yet is a new install. Anything else would leave the list of
      // malicious skills empty and every skill looking safe.
      if (!isNotFound(error)) throw error;
    }
  }

  private async saveCache() {
    if (!this.signingKey) return;

    const reports: Record<string, AuditReport[]> = {};
    for (const [skillHash, auditList] of this.cacheMap.entries()) {
      reports[skillHash] = auditList;
    }

    const obj = {
      reports,
      malicious: Array.from(this.maliciousSkills),
      timestamp: Date.now(),
    };

    await fs.writeFile(this.cachePath, JSON.stringify(obj, null, 2), 'utf-8');
  }

  private async verifyAuditorNft(walletAddress: string): Promise<boolean> {
    // Throws when the chain can't be read: that is not "holds no NFT".
    const contract = new ethers.Contract(this.auditorNftAddress, ABI, this.provider);
    const balance: bigint = await contract.balanceOf(walletAddress);
    return balance > 0n;
  }

  private verifyReportSignature(report: AuditReport): boolean {
    // Same issue as IsnadService.addLink: a plain hash of public fields
    // (skill_hash, auditor, status, findings, timestamp) proves nothing --
    // anyone can compute the same hash for any auditor wallet without
    // ever touching that wallet's private key, letting them forge a
    // "malicious" report against a competitor's skill (or a fraudulent
    // "safe" report for their own). Real ECDSA verification actually
    // ties the report to the wallet that claims to have authored it.
    const payload = `${report.skill_hash}:${report.auditor}:${report.status}:${JSON.stringify(report.findings)}:${report.timestamp}`;
    return verifySignature(payload, report.signature, report.auditor).valid;
  }

  async submitAudit(report: AuditReport): Promise<{ success: boolean; error?: string }> {
    try {
      await this.loaded;
      const validated = AuditReportSchema.parse(report);

      const hasAuditorNft = await this.verifyAuditorNft(report.auditor);
      if (!hasAuditorNft) {
        return { success: false, error: "Auditor must hold Auditor NFT" };
      }

      if (!this.verifyReportSignature(validated)) {
        return { success: false, error: "Invalid audit signature" };
      }

      if (!this.cacheMap.has(validated.skill_hash)) {
        this.cacheMap.set(validated.skill_hash, []);
      }

      const existingAudits = this.cacheMap.get(validated.skill_hash)!;

      const existingIndex = existingAudits.findIndex(
        a => a.auditor === validated.auditor && a.skill_hash === validated.skill_hash
      );

      if (existingIndex >= 0) {
        existingAudits[existingIndex] = validated;
      } else {
        existingAudits.push(validated);
      }

      existingAudits.sort((a, b) =>
        new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
      );

      if (validated.status === 'malicious') {
        this.maliciousSkills.add(validated.skill_hash);
      }

      await this.saveCache();

      return { success: true };
    } catch (error) {
      return { success: false, error: (error as Error).message };
    }
  }

  async getAudits(skillHash: string): Promise<AuditReport[]> {
    await this.loaded;
    return this.cacheMap.get(skillHash) || [];
  }

  async isSkillMalicious(skillHash: string): Promise<boolean> {
    await this.loaded;
    return this.maliciousSkills.has(skillHash);
  }

  async queryMaliciousSkills(): Promise<string[]> {
    await this.loaded;
    return Array.from(this.maliciousSkills);
  }

  async getSkillsByAuditor(auditor: string): Promise<Record<string, AuditReport[]>> {
    await this.loaded;
    const result: Record<string, AuditReport[]> = {};

    for (const [skillHash, audits] of this.cacheMap.entries()) {
      const auditorAudits = audits.filter(a => a.auditor === auditor);
      if (auditorAudits.length > 0) {
        result[skillHash] = auditorAudits;
      }
    }

    return result;
  }

  async getAuditSummary(skillHash: string): Promise<{
    total: number;
    safe: number;
    suspicious: number;
    malicious: number;
    uniqueAuditors: number;
  }> {
    await this.loaded;
    const audits = this.cacheMap.get(skillHash) || [];

    const summary = {
      total: audits.length,
      safe: 0,
      suspicious: 0,
      malicious: 0,
      uniqueAuditors: new Set<string>(),
    };

    for (const audit of audits) {
      summary.uniqueAuditors.add(audit.auditor);
      switch (audit.status) {
        case 'safe':
          summary.safe++;
          break;
        case 'suspicious':
          summary.suspicious++;
          break;
        case 'malicious':
          summary.malicious++;
          break;
      }
    }

    return {
      total: summary.total,
      safe: summary.safe,
      suspicious: summary.suspicious,
      malicious: summary.malicious,
      uniqueAuditors: summary.uniqueAuditors.size,
    };
  }

  async getRecentAudits(limit: number = 50): Promise<AuditReport[]> {
    await this.loaded;
    const allAudits: AuditReport[] = [];

    for (const audits of this.cacheMap.values()) {
      allAudits.push(...audits);
    }

    allAudits.sort((a, b) =>
      new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
    );

    return allAudits.slice(0, limit);
  }

  async exportAuditData(): Promise<string> {
    await this.loaded;
    const data = {
      reports: Object.fromEntries(this.cacheMap),
      malicious: Array.from(this.maliciousSkills),
      exported_at: new Date().toISOString(),
    };

    return JSON.stringify(data, null, 2);
  }

  async importAuditData(jsonData: string): Promise<{ success: boolean; imported: number; error?: string }> {
    try {
      await this.loaded;
      const data = JSON.parse(jsonData);

      let imported = 0;
      for (const [skillHash, reports] of Object.entries(data.reports || {})) {
        if (!Array.isArray(reports)) continue;

        for (const report of reports as AuditReport[]) {
          if (AuditReportSchema.safeParse(report).success) {
            if (!this.cacheMap.has(skillHash)) {
              this.cacheMap.set(skillHash, []);
            }
            this.cacheMap.get(skillHash)!.push(report);
            imported++;
          }
        }
      }

      if (Array.isArray(data.malicious)) {
        for (const hash of data.malicious) {
          this.maliciousSkills.add(hash);
        }
      }

      await this.saveCache();

      return { success: true, imported };
    } catch (error) {
      return { success: false, imported: 0, error: (error as Error).message };
    }
  }
}
