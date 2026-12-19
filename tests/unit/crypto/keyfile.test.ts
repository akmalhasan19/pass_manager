import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash, hkdfSync, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { KEYFILE_CONFIG } from '@shared/constants';
import {
  generateKeyfile,
  keyfileFingerprintFromDigest,
  KeyfileError,
  readAndDigestKeyfile,
} from '@main/crypto/keyfile';
import { combineKekWithKeyfile } from '@main/crypto/envelopeCrypto';
import {
  readVaultAuthMetadata,
  validateAuthMetadata,
  writeVaultAuthMetadata,
} from '@main/file-system/vaultAuthStorage';
import type { AuthMetadata, WrappedKeySlot } from '@shared/types';

const testDataDir = join(process.cwd(), 'test-data', 'keyfile-unit');
const TEST_VAULT_ID = '550e8400-e29b-41d4-a716-446655440000';

vi.mock('electron', () => ({
  app: {
    getPath: () => testDataDir,
  },
}));

function expectKeyfileError(fn: () => unknown, code: string): void {
  try {
    fn();
    expect.unreachable(`Expected KeyfileError with code ${code}`);
  } catch (error) {
    expect(error).toBeInstanceOf(KeyfileError);
    expect((error as KeyfileError).code).toBe(code);
  }
}

function makeKeyfile(name: string, content: Buffer | string): string {
  const filePath = join(testDataDir, name);
  writeFileSync(filePath, content);
  return filePath;
}

function validSlot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    wrappedDek: Buffer.alloc(60, 0x11).toString('base64'),
    salt: Buffer.alloc(32, 0x22).toString('base64'),
    kdfAlgorithm: 'argon2id',
    kdfParams: { algorithm: 'argon2id', memoryCost: 65536, timeCost: 3, parallelism: 4 },
    createdAt: 1700000000000,
    ...overrides,
  };
}

function baseMetadata(): Record<string, unknown> {
  return {
    salt: Buffer.alloc(32, 0x22).toString('base64'),
    verificationHash: 'a'.repeat(64),
    kdfAlgorithm: 'argon2id',
    kdfMemory: 65536,
    kdfParallelism: 4,
    createdAt: 1700000000000,
    kdfVersion: 3,
    masterKeySlot: validSlot(),
    recoveryKeySlot: null,
    vaultFormatVersion: 2,
  };
}

describe('keyfile crypto helpers (Fase 3)', () => {
  beforeEach(() => {
    if (existsSync(testDataDir)) rmSync(testDataDir, { recursive: true, force: true });
    mkdirSync(testDataDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(testDataDir)) rmSync(testDataDir, { recursive: true, force: true });
  });

  describe('readAndDigestKeyfile validation', () => {
    it('rejects an empty path', () => {
      expectKeyfileError(() => readAndDigestKeyfile(''), 'MISSING_PATH');
      expectKeyfileError(() => readAndDigestKeyfile('   '), 'MISSING_PATH');
    });

    it('rejects a missing file', () => {
      expectKeyfileError(
        () => readAndDigestKeyfile(join(testDataDir, 'does-not-exist.spkey')),
        'NOT_FOUND',
      );
    });

    it('rejects a directory', () => {
      const dir = join(testDataDir, 'a-directory');
      mkdirSync(dir);
      expectKeyfileError(() => readAndDigestKeyfile(dir), 'NOT_FILE');
    });

    it('rejects an empty file', () => {
      const filePath = makeKeyfile('empty.bin', Buffer.alloc(0));
      expectKeyfileError(() => readAndDigestKeyfile(filePath), 'EMPTY');
    });

    it('rejects a file larger than the maximum size', () => {
      const filePath = makeKeyfile(
        'too-large.bin',
        Buffer.alloc(KEYFILE_CONFIG.MAX_FILE_BYTES + 1, 0x41),
      );
      expectKeyfileError(() => readAndDigestKeyfile(filePath), 'TOO_LARGE');
    });

    it('accepts a 1-byte file and returns only non-raw material', () => {
      const filePath = makeKeyfile('one-byte.bin', Buffer.from([0x7a]));
      const result = readAndDigestKeyfile(filePath);
      expect(result.size).toBe(1);
      expect(result.digest).toHaveLength(32);
      expect(result.fingerprint).toHaveLength(KEYFILE_CONFIG.FINGERPRINT_HEX_LENGTH);
      // Only digest/fingerprint/size are exposed; the raw bytes never leave.
      expect(Object.keys(result).sort()).toEqual(['digest', 'fingerprint', 'size']);
    });
  });

  describe('double-hash fingerprint consistency', () => {
    it('derives digest = SHA-256(bytes) and fingerprint = SHA-256(digest).hex[0..8]', () => {
      const content = randomBytes(128);
      const filePath = makeKeyfile('consistent.bin', content);

      const expectedDigest = createHash('sha256').update(content).digest();
      const expectedFingerprint = createHash('sha256')
        .update(expectedDigest)
        .digest('hex')
        .slice(0, KEYFILE_CONFIG.FINGERPRINT_HEX_LENGTH);

      const first = readAndDigestKeyfile(filePath);
      const second = readAndDigestKeyfile(filePath);

      expect(first.digest.equals(expectedDigest)).toBe(true);
      expect(first.fingerprint).toBe(expectedFingerprint);
      expect(first.fingerprint).toMatch(/^[a-f0-9]{8}$/);
      expect(second.digest.equals(first.digest)).toBe(true);
      expect(second.fingerprint).toBe(first.fingerprint);
      expect(keyfileFingerprintFromDigest(expectedDigest)).toBe(expectedFingerprint);
    });

    it('produces different fingerprints for different content', () => {
      const a = readAndDigestKeyfile(makeKeyfile('a.bin', randomBytes(32)));
      const b = readAndDigestKeyfile(makeKeyfile('b.bin', randomBytes(32)));
      expect(a.fingerprint).not.toBe(b.fingerprint);
      expect(a.digest.equals(b.digest)).toBe(false);
    });
  });

  describe('generateKeyfile round-trip', () => {
    it('writes a deterministic .spkey format with 64-byte entropy and round-trips', () => {
      const targetPath = join(testDataDir, 'generated.spkey');
      const generated = generateKeyfile(targetPath);

      expect(generated.filePath).toBe(targetPath);
      expect(generated.fileName).toBe('generated.spkey');
      expect(existsSync(targetPath)).toBe(true);

      const text = readFileSync(targetPath, 'utf-8');
      const lines = text.split('\n');
      expect(lines[0]).toBe('# SecurePass Manager Keyfile v1');
      expect(lines[1]).toBeDefined();
      expect(lines[1]).toMatch(
        new RegExp(`^[a-f0-9]{${KEYFILE_CONFIG.GENERATED_ENTROPY_BYTES * 2}}$`),
      );

      const digested = readAndDigestKeyfile(targetPath);
      expect(generated.fingerprint).toBe(digested.fingerprint);
      expect(digested.size).toBe(Buffer.byteLength(text, 'utf-8'));

      // A second generation must use fresh CSPRNG entropy.
      const secondPath = join(testDataDir, 'generated-2.spkey');
      const second = generateKeyfile(secondPath);
      expect(second.fingerprint).not.toBe(generated.fingerprint);
    });

    it('rejects an empty target path', () => {
      expectKeyfileError(() => generateKeyfile(''), 'MISSING_PATH');
    });
  });

  describe('combineKekWithKeyfile (HKDF-SHA256)', () => {
    it('matches hkdfSync with KEYFILE_CONFIG.HKDF_INFO and differs from the password KEK', () => {
      const passwordKek = randomBytes(32);
      const keyfileDigest = randomBytes(32);

      const combined = combineKekWithKeyfile(passwordKek, keyfileDigest);
      const expected = Buffer.from(
        hkdfSync('sha256', passwordKek, keyfileDigest, KEYFILE_CONFIG.HKDF_INFO, 32),
      );

      expect(combined).toHaveLength(32);
      expect(combined.equals(expected)).toBe(true);
      expect(combined.equals(passwordKek)).toBe(false);
    });

    it('is deterministic for the same inputs and changes when either input changes', () => {
      const passwordKek = randomBytes(32);
      const keyfileDigest = randomBytes(32);
      const otherDigest = randomBytes(32);
      const otherKek = randomBytes(32);

      const a = combineKekWithKeyfile(passwordKek, keyfileDigest);
      const b = combineKekWithKeyfile(passwordKek, keyfileDigest);
      const c = combineKekWithKeyfile(passwordKek, otherDigest);
      const d = combineKekWithKeyfile(otherKek, keyfileDigest);

      expect(a.equals(b)).toBe(true);
      expect(a.equals(c)).toBe(false);
      expect(a.equals(d)).toBe(false);
    });

    it('rejects invalid input lengths', () => {
      expect(() => combineKekWithKeyfile(randomBytes(16), randomBytes(32))).toThrow();
      expect(() => combineKekWithKeyfile(randomBytes(32), randomBytes(31))).toThrow();
    });
  });

  describe('vaultAuthStorage keyfile validation', () => {
    it('stays backward-compatible with slots lacking keyfile fields', () => {
      expect(validateAuthMetadata(baseMetadata())).toBeNull();
    });

    it('accepts keyfileRequired + keyfileFingerprint (8 hex, case-insensitive)', () => {
      const metadata = baseMetadata();
      metadata.masterKeySlot = validSlot({
        keyfileRequired: true,
        keyfileFingerprint: 'a3f91c2b',
      });
      expect(validateAuthMetadata(metadata)).toBeNull();

      metadata.masterKeySlot = validSlot({
        keyfileRequired: true,
        keyfileFingerprint: 'A3F91C2B',
      });
      expect(validateAuthMetadata(metadata)).toBeNull();
    });

    it('rejects non-boolean keyfileRequired and invalid fingerprints', () => {
      const metadata = baseMetadata();
      metadata.masterKeySlot = validSlot({ keyfileRequired: 'yes' });
      expect(validateAuthMetadata(metadata)).toContain('keyfileRequired');

      metadata.masterKeySlot = validSlot({ keyfileRequired: true, keyfileFingerprint: 'xyz' });
      expect(validateAuthMetadata(metadata)).toContain('keyfileFingerprint');

      metadata.masterKeySlot = validSlot({ keyfileRequired: true });
      expect(validateAuthMetadata(metadata)).toContain('keyfileFingerprint');
    });

    it('rejects forbidden keyfile path/content fields in slot or root metadata', () => {
      for (const field of ['keyfilePath', 'keyfile_path', 'keyfileContent', 'keyfileBytes']) {
        const slotMetadata = baseMetadata();
        slotMetadata.masterKeySlot = validSlot({ [field]: 'leaked-value' });
        expect(validateAuthMetadata(slotMetadata)).toContain('must not contain keyfile');

        const rootMetadata = baseMetadata();
        rootMetadata[field] = 'leaked-value';
        expect(validateAuthMetadata(rootMetadata)).toContain('keyfile path or content');
      }
    });

    it('round-trips keyfile slot metadata without ever persisting a path', () => {
      const metadata: AuthMetadata = {
        salt: Buffer.alloc(32, 0x22),
        verificationHash: 'a'.repeat(64),
        kdfAlgorithm: 'argon2id',
        kdfIterations: 3,
        kdfMemory: 65536,
        kdfParallelism: 4,
        createdAt: 1700000000000,
        kdfParams: { algorithm: 'argon2id', memoryCost: 65536, timeCost: 3, parallelism: 4 },
        kdfVersion: 3,
        masterKeySlot: {
          wrappedDek: Buffer.alloc(60, 0x11).toString('base64'),
          salt: Buffer.alloc(32, 0x22).toString('base64'),
          kdfAlgorithm: 'argon2id',
          kdfParams: { algorithm: 'argon2id', memoryCost: 65536, timeCost: 3, parallelism: 4 },
          createdAt: 1700000000000,
          keyfileRequired: true,
          keyfileFingerprint: 'deadbeef',
        } as WrappedKeySlot,
        recoveryKeySlot: null,
        vaultFormatVersion: 2,
      };
      writeVaultAuthMetadata(TEST_VAULT_ID, metadata);
      const readBack = readVaultAuthMetadata(TEST_VAULT_ID);
      expect(readBack.masterKeySlot?.keyfileRequired).toBe(true);
      expect(readBack.masterKeySlot?.keyfileFingerprint).toBe('deadbeef');
      const raw = readFileSync(
        join(testDataDir, 'vault-auth', `${TEST_VAULT_ID}.auth.json`),
        'utf-8',
      );
      expect(raw).not.toContain('keyfilePath');
    });
  });
});
