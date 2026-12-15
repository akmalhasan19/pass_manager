import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'node:path';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import {
  validateAuthMetadata,
  readVaultAuthMetadata,
  writeVaultAuthMetadata,
  getVaultAuthPath,
} from '../../../src/main/file-system/vaultAuthStorage';
import type { AuthMetadata } from '../../../src/shared/types';

const TEST_VAULT_ID = '550e8400-e29b-41d4-a716-446655440000';
const TEST_AUTH_DIR = join(process.cwd(), 'test-data-v3', 'vault-auth');

vi.mock('electron', () => ({
  app: {
    getPath: () => join(process.cwd(), 'test-data-v3'),
  },
}));

function validMasterKeySlot() {
  return {
    wrappedDek: Buffer.alloc(50, 0x11).toString('base64'),
    salt: Buffer.alloc(32, 0xab).toString('base64'),
    kdfAlgorithm: 'argon2id' as const,
    kdfParams: { algorithm: 'argon2id' as const, memoryCost: 65536, timeCost: 3, parallelism: 4 },
    createdAt: 1700000000000,
  };
}

function validRecoveryKeySlot() {
  return {
    ...validMasterKeySlot(),
    keyHint: 'A7K9-...-3M2Q',
  };
}

function baseLegacyMetadata() {
  return {
    salt: Buffer.alloc(32, 0xab).toString('base64'),
    verificationHash: 'a'.repeat(64),
    kdfAlgorithm: 'argon2id',
    kdfMemory: 65536,
    kdfParallelism: 4,
    createdAt: 1700000000000,
  };
}

function writeRawAuthFile(payload: Record<string, unknown>): void {
  mkdirSync(TEST_AUTH_DIR, { recursive: true });
  writeFileSync(
    join(TEST_AUTH_DIR, `${TEST_VAULT_ID}.auth.json`),
    JSON.stringify(payload),
    'utf-8',
  );
}

describe('validateAuthMetadata v3 slots', () => {
  it('accepts v3 metadata with masterKeySlot and recoveryKeySlot', () => {
    const metadata = {
      ...baseLegacyMetadata(),
      kdfVersion: 3,
      masterKeySlot: validMasterKeySlot(),
      recoveryKeySlot: validRecoveryKeySlot(),
      vaultFormatVersion: 1,
    };
    expect(validateAuthMetadata(metadata)).toBeNull();
  });

  it('accepts v3 metadata with null recoveryKeySlot', () => {
    const metadata = {
      ...baseLegacyMetadata(),
      kdfVersion: 3,
      masterKeySlot: validMasterKeySlot(),
      recoveryKeySlot: null,
      vaultFormatVersion: 2,
    };
    expect(validateAuthMetadata(metadata)).toBeNull();
  });

  it('still accepts legacy v1/v2 metadata without slots', () => {
    expect(validateAuthMetadata(baseLegacyMetadata())).toBeNull();
    expect(
      validateAuthMetadata({
        ...baseLegacyMetadata(),
        kdfVersion: 2,
        migratedAt: 1700000000000,
      }),
    ).toBeNull();
  });

  it('rejects a masterKeySlot with invalid wrappedDek base64', () => {
    const metadata = {
      ...baseLegacyMetadata(),
      kdfVersion: 3,
      masterKeySlot: { ...validMasterKeySlot(), wrappedDek: 'not-base64!!!' },
    };
    expect(validateAuthMetadata(metadata)).toContain('masterKeySlot.wrappedDek');
  });

  it('rejects a masterKeySlot whose kdfParams algorithm mismatches', () => {
    const metadata = {
      ...baseLegacyMetadata(),
      kdfVersion: 3,
      masterKeySlot: {
        ...validMasterKeySlot(),
        kdfParams: { algorithm: 'pbkdf2', iterations: 600000 },
      },
    };
    expect(validateAuthMetadata(metadata)).toContain('masterKeySlot.kdfParams');
  });

  it('rejects a recoveryKeySlot without keyHint', () => {
    const { keyHint: _hint, ...slotWithoutHint } = validRecoveryKeySlot();
    const metadata = {
      ...baseLegacyMetadata(),
      kdfVersion: 3,
      masterKeySlot: validMasterKeySlot(),
      recoveryKeySlot: slotWithoutHint,
    };
    expect(validateAuthMetadata(metadata)).toContain('recoveryKeySlot.keyHint');
  });

  it('rejects an unsupported vaultFormatVersion', () => {
    const metadata = {
      ...baseLegacyMetadata(),
      kdfVersion: 3,
      masterKeySlot: validMasterKeySlot(),
      vaultFormatVersion: 99,
    };
    expect(validateAuthMetadata(metadata)).toContain('vaultFormatVersion');
  });
});

describe('read/write auth.json v1/v2/v3', () => {
  beforeEach(() => {
    if (!existsSync(TEST_AUTH_DIR)) mkdirSync(TEST_AUTH_DIR, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(TEST_AUTH_DIR)) rmSync(TEST_AUTH_DIR, { recursive: true, force: true });
  });

  it('reads a legacy v1 file (no kdfAlgorithm field)', () => {
    writeRawAuthFile({
      salt: Buffer.alloc(32, 0xab).toString('base64'),
      verificationHash: 'a'.repeat(64),
      kdfIterations: 600000,
      createdAt: 1700000000000,
    });
    const result = readVaultAuthMetadata(TEST_VAULT_ID);
    expect(result.salt).toHaveLength(32);
    expect(result.masterKeySlot).toBeUndefined();
  });

  it('reads a v2 file written by writeVaultAuthMetadata', () => {
    const metadata: AuthMetadata = {
      salt: Buffer.alloc(32, 0xab),
      kdfAlgorithm: 'argon2id',
      kdfIterations: 3,
      kdfMemory: 65536,
      kdfParallelism: 4,
      verificationHash: 'b'.repeat(64),
      createdAt: 1700000000000,
      kdfParams: { algorithm: 'argon2id', memoryCost: 65536, timeCost: 3, parallelism: 4 },
      kdfVersion: 2,
      migratedAt: 1700000001000,
    };
    writeVaultAuthMetadata(TEST_VAULT_ID, metadata);
    const result = readVaultAuthMetadata(TEST_VAULT_ID);
    expect(result.kdfVersion).toBe(2);
    expect(result.masterKeySlot).toBeUndefined();
  });

  it('round-trips a v3 file with masterKeySlot and recoveryKeySlot', () => {
    const metadata: AuthMetadata = {
      salt: Buffer.alloc(32, 0xab),
      kdfAlgorithm: 'argon2id',
      kdfIterations: 3,
      kdfMemory: 65536,
      kdfParallelism: 4,
      verificationHash: 'c'.repeat(64),
      createdAt: 1700000000000,
      kdfParams: { algorithm: 'argon2id', memoryCost: 65536, timeCost: 3, parallelism: 4 },
      kdfVersion: 3,
      masterKeySlot: validMasterKeySlot(),
      recoveryKeySlot: validRecoveryKeySlot(),
      vaultFormatVersion: 1,
    };
    writeVaultAuthMetadata(TEST_VAULT_ID, metadata);

    const result = readVaultAuthMetadata(TEST_VAULT_ID);
    expect(result.kdfVersion).toBe(3);
    expect(result.masterKeySlot?.wrappedDek).toBe(metadata.masterKeySlot?.wrappedDek);
    expect(result.recoveryKeySlot?.keyHint).toBe('A7K9-...-3M2Q');
    expect(result.vaultFormatVersion).toBe(1);

    // The raw file must not carry undefined slot keys.
    const raw = JSON.parse(readFileSync(getVaultAuthPath(TEST_VAULT_ID), 'utf-8'));
    expect(raw.masterKeySlot.wrappedDek).toBe(metadata.masterKeySlot?.wrappedDek);
  });

  it('writes atomically and leaves no temp file behind', () => {
    const metadata: AuthMetadata = {
      salt: Buffer.alloc(32, 0xab),
      kdfAlgorithm: 'argon2id',
      kdfIterations: 3,
      kdfMemory: 65536,
      kdfParallelism: 4,
      verificationHash: 'd'.repeat(64),
      createdAt: 1700000000000,
      kdfVersion: 3,
      masterKeySlot: validMasterKeySlot(),
      vaultFormatVersion: 1,
    };
    writeVaultAuthMetadata(TEST_VAULT_ID, metadata);
    writeVaultAuthMetadata(TEST_VAULT_ID, metadata);

    const files = readdirSync(TEST_AUTH_DIR);
    expect(files).toEqual([`${TEST_VAULT_ID}.auth.json`]);
    expect(existsSync(getVaultAuthPath(TEST_VAULT_ID))).toBe(true);
  });

  it('omits undefined v3 fields from the written JSON', () => {
    const metadata: AuthMetadata = {
      salt: Buffer.alloc(32, 0xab),
      kdfAlgorithm: 'pbkdf2',
      kdfIterations: 600000,
      kdfMemory: null,
      kdfParallelism: null,
      verificationHash: 'e'.repeat(64),
      createdAt: 1700000000000,
      kdfVersion: 3,
    };
    writeVaultAuthMetadata(TEST_VAULT_ID, metadata);
    const raw = JSON.parse(readFileSync(getVaultAuthPath(TEST_VAULT_ID), 'utf-8'));
    expect(raw.masterKeySlot).toBeUndefined();
    expect(raw.recoveryKeySlot).toBeUndefined();
    expect(raw.vaultFormatVersion).toBeUndefined();
  });
});
