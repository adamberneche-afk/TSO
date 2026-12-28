import { app } from 'electron';
import { safeStorage } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { isNotFound } from '../utils/fsErrors';

const SERVICE_NAME = 'THINK_TAIS';

export class CredentialManager {
  private getStoragePath(): string {
    return path.join(app.getPath('userData'), 'byok_key.enc');
  }

  isEncryptionAvailable(): boolean {
    return safeStorage.isEncryptionAvailable();
  }

  setByokKey(apiKey: string): void {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error(
        "SECURITY_ERROR: System does not support secure key storage. " +
        "Please enable a Keyring (Mac Keychain, Windows Credential Manager, Gnome Keyring) to use this feature."
      );
    }

    const encrypted = safeStorage.encryptString(apiKey);
    const storagePath = this.getStoragePath();
    // Ensure the directory exists
    const dir = path.dirname(storagePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(storagePath, encrypted);
    console.log('Key encrypted and stored securely.');
  }

  getByokKey(): string | null {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error("SECURITY_ERROR: Encryption system unavailable.");
    }

    const storagePath = this.getStoragePath();
    try {
      const encryptedBuffer = fs.readFileSync(storagePath);
      return safeStorage.decryptString(encryptedBuffer);
    } catch (error) {
      // No key saved yet. A key that can't be read or decrypted is an error.
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  clearKeys(): void {
    const storagePath = this.getStoragePath();
    try {
      fs.unlinkSync(storagePath);
      console.log('Keys cleared');
    } catch (error) {
      // A key that could not be deleted is still on disk, so say so.
      if (!isNotFound(error)) throw error;
      console.log('No keys to clear');
    }
  }
}
