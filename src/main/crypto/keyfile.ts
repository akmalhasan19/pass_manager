/**
 * Optional Keyfile 2FA helpers (Fitur 3, v0.12.0).
 *
 * SECURITY:
 * - Keyfile bytes are read ONLY in the Main Process and never cross IPC.
 * - Raw file bytes are wiped with `secureClear()` in a `finally` block.
 * - Error messages never include the keyfile path so it cannot leak to logs
 *   or telemetry.
 */

import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { KEYFILE_CONFIG } from '../../shared/constants';
import { secureClear } from '../../shared/secureMemory';
import { atomicWriteFile } from '../database/connection';

const KEYFILE_HEADER = '# SecurePass Manager Keyfile v1';

export type KeyfileErrorCode =
  | 'MISSING_PATH'
  | 'NOT_FOUND'
  | 'NOT_FILE'
  | 'EMPTY'
  | 'TOO_LARGE'
  | 'READ_FAILED'
  | 'MISMATCH';

export class KeyfileError extends Error {
  public readonly code: KeyfileErrorCode;

  constructor(message: string, code: KeyfileErrorCode) {
    super(message);
    this.name = 'KeyfileError';
    this.code = code;
  }
}

export interface KeyfileDigestResult {
  /** SHA-256 digest (32 bytes) of the keyfile bytes. Caller owns and must wipe. */
  digest: Buffer;
  /** Non-sensitive double-hashed fingerprint (8 hex chars). */
  fingerprint: string;
  /** File size in bytes. */
  size: number;
}

export interface GeneratedKeyfileResult {
  filePath: string;
  fileName: string;
  fingerprint: string;
}

/**
 * Computes the non-sensitive display fingerprint from a keyfile digest:
 * `SHA-256(keyfileDigest).hex.slice(0, 8)`.
 */
export function keyfileFingerprintFromDigest(digest: Buffer): string {
  return createHash('sha256')
    .update(digest)
    .digest('hex')
    .slice(0, KEYFILE_CONFIG.FINGERPRINT_HEX_LENGTH);
}

/**
 * Validates, reads, and digests a keyfile located at `filePath`.
 *
 * Returns the SHA-256 digest (caller must wipe) and the double-hashed
 * fingerprint. The raw file bytes are always wiped before returning.
 */
export function readAndDigestKeyfile(filePath: string): KeyfileDigestResult {
  if (typeof filePath !== 'string' || filePath.trim().length === 0) {
    throw new KeyfileError('Keyfile path is required.', 'MISSING_PATH');
  }

  let stats;
  try {
    stats = statSync(filePath);
  } catch {
    throw new KeyfileError('Keyfile file could not be found or accessed.', 'NOT_FOUND');
  }

  if (!stats.isFile()) {
    throw new KeyfileError('Selected keyfile must be a regular file.', 'NOT_FILE');
  }

  if (stats.size < KEYFILE_CONFIG.MIN_FILE_BYTES) {
    throw new KeyfileError('Keyfile is empty.', 'EMPTY');
  }

  if (stats.size > KEYFILE_CONFIG.MAX_FILE_BYTES) {
    const maxMb = Math.floor(KEYFILE_CONFIG.MAX_FILE_BYTES / (1024 * 1024));
    throw new KeyfileError(`Keyfile exceeds the maximum size of ${maxMb} MB.`, 'TOO_LARGE');
  }

  let fileBytes: Buffer | null = null;
  try {
    try {
      fileBytes = readFileSync(filePath);
    } catch {
      throw new KeyfileError('Keyfile could not be read.', 'READ_FAILED');
    }

    if (fileBytes.length < KEYFILE_CONFIG.MIN_FILE_BYTES) {
      throw new KeyfileError('Keyfile is empty.', 'EMPTY');
    }
    if (fileBytes.length > KEYFILE_CONFIG.MAX_FILE_BYTES) {
      const maxMb = Math.floor(KEYFILE_CONFIG.MAX_FILE_BYTES / (1024 * 1024));
      throw new KeyfileError(`Keyfile exceeds the maximum size of ${maxMb} MB.`, 'TOO_LARGE');
    }

    const digest = createHash('sha256').update(fileBytes).digest();
    const fingerprint = keyfileFingerprintFromDigest(digest);
    return { digest, fingerprint, size: fileBytes.length };
  } finally {
    // SECURITY: Wipe raw keyfile bytes before leaving scope
    secureClear(fileBytes);
  }
}

/**
 * Generates a new deterministic-format `.spkey` keyfile containing 64 bytes
 * of CSPRNG entropy encoded as 128 hex characters, and writes it atomically.
 *
 * The file is chmod'ed to `0o600` on POSIX platforms.
 */
export function generateKeyfile(targetPath: string): GeneratedKeyfileResult {
  if (typeof targetPath !== 'string' || targetPath.trim().length === 0) {
    throw new KeyfileError('Keyfile destination path is required.', 'MISSING_PATH');
  }

  let entropy: Buffer | null = null;
  let payload: Buffer | null = null;
  try {
    entropy = randomBytes(KEYFILE_CONFIG.GENERATED_ENTROPY_BYTES);
    const content = `${KEYFILE_HEADER}\n${entropy.toString('hex')}\n`;
    payload = Buffer.from(content, 'utf-8');

    const digest = createHash('sha256').update(payload).digest();
    let fingerprint: string;
    try {
      fingerprint = keyfileFingerprintFromDigest(digest);
    } finally {
      secureClear(digest);
    }

    atomicWriteFile(targetPath, payload);
    if (process.platform !== 'win32') {
      chmodSync(targetPath, 0o600);
    }

    return {
      filePath: targetPath,
      fileName: basename(targetPath),
      fingerprint,
    };
  } finally {
    // SECURITY: Wipe key material copies after the file has been written
    secureClear(entropy);
    secureClear(payload);
  }
}
