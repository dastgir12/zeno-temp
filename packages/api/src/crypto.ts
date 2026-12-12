import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * AES-256-GCM for cookies and proxy credentials at rest. Firestore encrypts
 * at rest itself, but a leaked export or a mis-scoped service account must
 * still not yield usable X sessions.
 *
 * Wire format: `v1.<iv b64url>.<tag b64url>.<ciphertext b64url>`.
 */
export class Cipher {
  private readonly key: Buffer;

  constructor(keyMaterial: string) {
    this.key = Cipher.parseKey(keyMaterial);
  }

  /** Accepts 32 raw bytes as base64, base64url or hex. */
  static parseKey(material: string): Buffer {
    const trimmed = material.trim();
    if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
      return Buffer.from(trimmed, 'hex');
    }
    const b64 = Buffer.from(trimmed, 'base64');
    if (b64.length === 32) return b64;
    const b64url = Buffer.from(trimmed, 'base64url');
    if (b64url.length === 32) return b64url;
    throw new Error('COOKIE_ENCRYPTION_KEY must be 32 bytes as hex, base64 or base64url');
  }

  static generateKey(): string {
    return randomBytes(32).toString('base64');
  }

  encrypt(plaintext: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return ['v1', iv.toString('base64url'), tag.toString('base64url'), ct.toString('base64url')].join('.');
  }

  decrypt(payload: string): string {
    const parts = payload.split('.');
    if (parts.length !== 4 || parts[0] !== 'v1') {
      throw new Error('ciphertext has an unknown format');
    }
    const iv = Buffer.from(parts[1] ?? '', 'base64url');
    const tag = Buffer.from(parts[2] ?? '', 'base64url');
    const ct = Buffer.from(parts[3] ?? '', 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', this.key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  }

  encryptJson(value: unknown): string {
    return this.encrypt(JSON.stringify(value));
  }

  decryptJson<T>(payload: string): T {
    return JSON.parse(this.decrypt(payload)) as T;
  }
}
