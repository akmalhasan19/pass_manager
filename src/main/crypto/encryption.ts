import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { secureClear } from '../../shared/secureMemory';

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const KEY_BYTES = 32;

export interface EncryptedData {
  ciphertext: Buffer;
  iv: Buffer;
  tag: Buffer;
}

/**
 * Encrypt plaintext with AES-256-GCM.
 *
 * SECURITY: Callers MUST wipe the `plaintext` buffer after the returned
 * ciphertext is no longer needed. Use `secureClear(plaintext)` to zero
 * the buffer before releasing the reference.
 *
 * When `aad` is provided it is authenticated (but not encrypted) with the
 * ciphertext; decryption fails unless the identical AAD is supplied.
 */
export function encryptAES256GCM(plaintext: Buffer, key: Buffer, aad?: Buffer): EncryptedData {
  if (key.length !== KEY_BYTES) {
    throw new Error(`Key must be ${KEY_BYTES} bytes (got ${key.length})`);
  }

  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  if (aad) {
    cipher.setAAD(aad);
  }
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  return { ciphertext, iv, tag };
}

/**
 * Decrypt AES-256-GCM ciphertext.
 *
 * SECURITY: Callers MUST wipe the `data` components (iv, tag, ciphertext)
 * after the returned plaintext is no longer needed. If these are subarray
 * views, wiping them zeros the underlying buffer. Use `secureClear()` on
 * the original encrypted blob buffer to wipe all components at once.
 *
 * `aad` must match the value used at encryption time (if any).
 */
export function decryptAES256GCM(data: EncryptedData, key: Buffer, aad?: Buffer): Buffer {
  if (key.length !== KEY_BYTES) {
    throw new Error(`Key must be ${KEY_BYTES} bytes (got ${key.length})`);
  }

  const decipher = createDecipheriv(ALGORITHM, key, data.iv);
  decipher.setAuthTag(data.tag);
  if (aad) {
    decipher.setAAD(aad);
  }
  return Buffer.concat([decipher.update(data.ciphertext), decipher.final()]);
}

export function encryptString(value: string, key: Buffer): Buffer {
  const plaintextBuf = Buffer.from(value, 'utf-8');
  try {
    const encrypted = encryptAES256GCM(plaintextBuf, key);
    return serializeEncrypted(encrypted);
  } finally {
    // SECURITY: Wipe plaintext buffer after encryption
    secureClear(plaintextBuf);
  }
}

/**
 * Encrypts raw bytes (e.g. attachment contents) into the standard serialized
 * blob layout `[ivLen][tagLen][iv][tag][ciphertext]`.
 *
 * SECURITY: The caller owns `value` and must wipe it with `secureClear()`.
 */
export function encryptBuffer(value: Buffer, key: Buffer): Buffer {
  return serializeEncrypted(encryptAES256GCM(value, key));
}

export function decryptString(encryptedBlob: Buffer, key: Buffer): string {
  const data = deserializeEncrypted(encryptedBlob);
  const decrypted = decryptAES256GCM(data, key);
  // SECURITY: toString() creates an immutable V8 string that cannot be zeroed.
  // The decrypted buffer is wiped below, but the returned string will persist in
  // memory until GC collects it. Callers MUST minimize the lifetime of the
  // returned string and call secureClearString() when done.
  const result = decrypted.toString('utf-8');
  // SECURITY: Wipe decrypted buffer before returning the string
  secureClear(decrypted);
  return result;
}

export function encryptJSON(value: unknown, key: Buffer): Buffer {
  const json = JSON.stringify(value);
  return encryptString(json, key);
}

export function decryptJSON<T>(encryptedBlob: Buffer, key: Buffer): T {
  const data = deserializeEncrypted(encryptedBlob);
  const decrypted = decryptAES256GCM(data, key);
  // SECURITY: toString() creates an immutable V8 string that cannot be zeroed.
  // The decrypted buffer is wiped below, but the intermediate string will persist
  // in memory until GC collects it. The returned parsed object may also contain
  // sensitive string values — callers should handle with care.
  const result = decrypted.toString('utf-8');
  // SECURITY: Wipe decrypted buffer before returning the parsed result
  secureClear(decrypted);
  return JSON.parse(result) as T;
}

function serializeEncrypted(data: EncryptedData): Buffer {
  const ivLength = Buffer.alloc(1, data.iv.length);
  const tagLength = Buffer.alloc(1, data.tag.length);
  return Buffer.concat([ivLength, tagLength, data.iv, data.tag, data.ciphertext]);
}

export function deserializeEncrypted(buffer: Buffer): EncryptedData {
  let offset = 0;
  const ivLength = buffer.readUInt8(offset);
  offset += 1;
  const tagLength = buffer.readUInt8(offset);
  offset += 1;
  const iv = buffer.subarray(offset, offset + ivLength);
  offset += ivLength;
  const tag = buffer.subarray(offset, offset + tagLength);
  offset += tagLength;
  const ciphertext = buffer.subarray(offset);
  return { ciphertext, iv, tag };
}
