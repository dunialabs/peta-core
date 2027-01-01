import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const ENVELOPE_PREFIX = 'peta-cloudflared:v1:';
const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
const KEY_LENGTH = 32;
const ACTIVE_KEY_ENV = 'PETA_CLOUDFLARED_CREDENTIALS_KEY';
const PREVIOUS_KEY_ENV = 'PETA_CLOUDFLARED_CREDENTIALS_KEY_PREVIOUS';
const ADDITIONAL_AUTHENTICATED_DATA = Buffer.from(ENVELOPE_PREFIX, 'utf8');

interface CredentialEnvelope {
  algorithm: typeof ALGORITHM;
  iv: string;
  ciphertext: string;
  tag: string;
}

/**
 * Authenticated encryption for Cloudflare tunnel credentials stored in PostgreSQL.
 */
export class CloudflaredCredentialCipher {
  static isEncrypted(value: string): boolean {
    return value.startsWith(ENVELOPE_PREFIX);
  }

  static encrypt(plaintext: string): string {
    const key = this.loadKey(ACTIVE_KEY_ENV);
    const iv = randomBytes(IV_LENGTH);
    const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH });
    cipher.setAAD(ADDITIONAL_AUTHENTICATED_DATA);

    const ciphertext = Buffer.concat([
      cipher.update(plaintext, 'utf8'),
      cipher.final(),
    ]);
    const envelope: CredentialEnvelope = {
      algorithm: ALGORITHM,
      iv: iv.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
    };

    return ENVELOPE_PREFIX + Buffer.from(JSON.stringify(envelope), 'utf8').toString('base64');
  }

  static decrypt(storedValue: string): string {
    return this.decryptWithKey(storedValue, this.loadKey(ACTIVE_KEY_ENV));
  }

  static decryptWithPreviousKey(storedValue: string): string {
    return this.decryptWithKey(storedValue, this.loadKey(PREVIOUS_KEY_ENV));
  }

  private static decryptWithKey(storedValue: string, key: Buffer): string {
    const envelope = this.parseEnvelope(storedValue);

    try {
      const decipher = createDecipheriv(ALGORITHM, key, envelope.iv, {
        authTagLength: AUTH_TAG_LENGTH,
      });
      decipher.setAAD(ADDITIONAL_AUTHENTICATED_DATA);
      decipher.setAuthTag(envelope.tag);

      return Buffer.concat([
        decipher.update(envelope.ciphertext),
        decipher.final(),
      ]).toString('utf8');
    } catch {
      throw new Error('Stored cloudflared credentials failed authentication');
    }
  }

  private static parseEnvelope(storedValue: string): {
    iv: Buffer;
    ciphertext: Buffer;
    tag: Buffer;
  } {
    if (!this.isEncrypted(storedValue)) {
      throw new Error('Stored cloudflared credentials are not encrypted');
    }

    try {
      const serialized = this.decodeBase64(
        storedValue.slice(ENVELOPE_PREFIX.length),
        'credential envelope',
      ).toString('utf8');
      const parsed: unknown = JSON.parse(serialized);

      if (!parsed || typeof parsed !== 'object') {
        throw new Error('invalid envelope');
      }

      const envelope = parsed as Partial<CredentialEnvelope>;
      if (
        envelope.algorithm !== ALGORITHM
        || typeof envelope.iv !== 'string'
        || typeof envelope.ciphertext !== 'string'
        || typeof envelope.tag !== 'string'
      ) {
        throw new Error('invalid envelope fields');
      }

      const iv = this.decodeBase64(envelope.iv, 'initialization vector');
      const ciphertext = this.decodeBase64(envelope.ciphertext, 'ciphertext');
      const tag = this.decodeBase64(envelope.tag, 'authentication tag');
      if (iv.length !== IV_LENGTH || ciphertext.length === 0 || tag.length !== AUTH_TAG_LENGTH) {
        throw new Error('invalid envelope lengths');
      }

      return { iv, ciphertext, tag };
    } catch {
      throw new Error('Stored cloudflared credential envelope is invalid');
    }
  }

  private static loadKey(environmentVariable: string): Buffer {
    const encodedKey = process.env[environmentVariable]?.trim();
    if (!encodedKey) {
      throw new Error(`${environmentVariable} must contain a base64-encoded 32-byte key`);
    }

    const key = this.decodeBase64(encodedKey, environmentVariable);
    if (key.length !== KEY_LENGTH) {
      throw new Error(`${environmentVariable} must contain a base64-encoded 32-byte key`);
    }
    return key;
  }

  private static decodeBase64(value: string, label: string): Buffer {
    if (!value || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
      throw new Error(`${label} is not canonical base64`);
    }

    const decoded = Buffer.from(value, 'base64');
    if (decoded.toString('base64') !== value) {
      throw new Error(`${label} is not canonical base64`);
    }
    return decoded;
  }
}
