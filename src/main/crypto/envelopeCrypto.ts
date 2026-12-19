import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { KEYFILE_CONFIG, RECOVERY_KEY_CONFIG } from '../../shared/constants';
import { secureClear } from '../../shared/secureMemory';

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const KEY_BYTES = 32;
const DB_SUBKEY_INFO = 'securepass-db-at-rest-v1';

// Crockford Base32 alphabet (no I, L, O, U).
const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CROCKFORD_LOOKUP = new Map<string, number>(
  [...CROCKFORD_ALPHABET].map((char, index) => [char, index]),
);

export function generateVaultDek(): Buffer {
  return randomBytes(KEY_BYTES);
}

export function deriveDbSubkey(dek: Buffer): Buffer {
  if (dek.length !== KEY_BYTES) {
    throw new Error(`DEK must be ${KEY_BYTES} bytes (got ${dek.length})`);
  }
  const derived = hkdfSync('sha256', dek, Buffer.alloc(0), DB_SUBKEY_INFO, KEY_BYTES);
  return Buffer.from(derived);
}

/**
 * Derives the combined KEK (password KEK + optional keyfile digest) using
 * HKDF-SHA256. Caller owns the returned buffer and must wipe both inputs and
 * the result with `secureClear()`.
 */
export function combineKekWithKeyfile(passwordKek: Buffer, keyfileDigest: Buffer): Buffer {
  if (passwordKek.length !== KEY_BYTES) {
    throw new Error(`Password KEK must be ${KEY_BYTES} bytes (got ${passwordKek.length})`);
  }
  if (keyfileDigest.length !== KEY_BYTES) {
    throw new Error(`Keyfile digest must be ${KEY_BYTES} bytes (got ${keyfileDigest.length})`);
  }
  const derived = hkdfSync(
    'sha256',
    passwordKek,
    keyfileDigest,
    KEYFILE_CONFIG.HKDF_INFO,
    KEY_BYTES,
  );
  return Buffer.from(derived);
}

export function wrapDek(dek: Buffer, kek: Buffer, aadContext: string): string {
  if (dek.length !== KEY_BYTES) {
    throw new Error(`DEK must be ${KEY_BYTES} bytes (got ${dek.length})`);
  }
  if (kek.length !== KEY_BYTES) {
    throw new Error(`KEK must be ${KEY_BYTES} bytes (got ${kek.length})`);
  }

  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, kek, iv);
  cipher.setAAD(Buffer.from(aadContext, 'utf-8'));
  const ciphertext = Buffer.concat([cipher.update(dek), cipher.final()]);
  const tag = cipher.getAuthTag();

  const ivLength = Buffer.alloc(1, iv.length);
  const tagLength = Buffer.alloc(1, tag.length);
  const serialized = Buffer.concat([ivLength, tagLength, iv, tag, ciphertext]);
  return serialized.toString('base64');
}

export function unwrapDek(wrappedDekB64: string, kek: Buffer, aadContext: string): Buffer {
  if (kek.length !== KEY_BYTES) {
    throw new Error(`KEK must be ${KEY_BYTES} bytes (got ${kek.length})`);
  }

  const serialized = Buffer.from(wrappedDekB64, 'base64');
  if (serialized.length < 2) {
    throw new Error('Wrapped DEK is corrupt: blob too short.');
  }

  const ivLength = serialized.readUInt8(0);
  const tagLength = serialized.readUInt8(1);
  const headerLength = 2 + ivLength + tagLength;
  if (serialized.length < headerLength) {
    throw new Error('Wrapped DEK is corrupt: truncated blob.');
  }

  const iv = serialized.subarray(2, 2 + ivLength);
  const tag = serialized.subarray(2 + ivLength, headerLength);
  const ciphertext = serialized.subarray(headerLength);

  const decipher = createDecipheriv(ALGORITHM, kek, iv);
  decipher.setAAD(Buffer.from(aadContext, 'utf-8'));
  decipher.setAuthTag(tag);
  const dek = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  if (dek.length !== KEY_BYTES) {
    secureClear(dek);
    throw new Error('Unwrapped DEK has invalid length.');
  }
  return dek;
}

function encodeCrockfordBase32(bytes: Buffer): string {
  let value = 0n;
  for (const byte of bytes) {
    value = (value << 8n) | BigInt(byte);
  }

  // 32 bytes = 256 bits = 52 Base32 chars with 4 pad bits in the most significant group.
  const totalBits = bytes.length * 8;
  const charCount = Math.ceil(totalBits / 5);
  const padBits = charCount * 5 - totalBits;
  value <<= BigInt(padBits);

  let encoded = '';
  for (let i = charCount - 1; i >= 0; i--) {
    const shift = BigInt(i * 5);
    const index = Number((value >> shift) & 31n);
    encoded += CROCKFORD_ALPHABET[index];
  }
  return encoded;
}

function decodeCrockfordBase32(input: string, expectedBytes: number): Buffer {
  const normalized = input.replace(/[\s-]/g, '').toUpperCase();
  if (normalized.length === 0) {
    throw new Error('Recovery key is empty.');
  }

  let value = 0n;
  for (const char of normalized) {
    const index = CROCKFORD_LOOKUP.get(char);
    if (index === undefined) {
      throw new Error(`Recovery key contains invalid character: ${char}`);
    }
    value = (value << 5n) | BigInt(index);
  }

  const totalBits = normalized.length * 5;
  const expectedBits = expectedBytes * 8;
  if (totalBits < expectedBits) {
    throw new Error('Recovery key is too short.');
  }

  const padBits = totalBits - expectedBits;
  value >>= BigInt(padBits);

  const bytes = Buffer.alloc(expectedBytes);
  let remaining = value;
  for (let i = expectedBytes - 1; i >= 0; i--) {
    bytes[i] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  if (remaining !== 0n) {
    throw new Error('Recovery key is too long.');
  }
  return bytes;
}

function formatCrockfordGroups(encoded: string): string {
  const groups: string[] = [];
  for (let i = 0; i < encoded.length; i += RECOVERY_KEY_CONFIG.GROUP_SIZE) {
    groups.push(encoded.slice(i, i + RECOVERY_KEY_CONFIG.GROUP_SIZE));
  }
  return groups.join('-');
}

export function generateFormattedRecoveryKey(): {
  rawBytes: Buffer;
  formatted: string;
  keyHint: string;
} {
  const rawBytes = randomBytes(RECOVERY_KEY_CONFIG.KEY_BYTES);
  const formatted = formatCrockfordGroups(encodeCrockfordBase32(rawBytes));
  const keyHint = `${formatted.slice(0, RECOVERY_KEY_CONFIG.GROUP_SIZE)}-...-${formatted.slice(-RECOVERY_KEY_CONFIG.GROUP_SIZE)}`;
  return { rawBytes, formatted, keyHint };
}

export function parseFormattedRecoveryKey(input: string): Buffer {
  return decodeCrockfordBase32(input, RECOVERY_KEY_CONFIG.KEY_BYTES);
}
