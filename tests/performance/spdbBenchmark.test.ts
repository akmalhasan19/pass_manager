import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  initializeSqlJs,
  openDatabaseForVault,
  closeDatabase,
  saveDatabase,
  getDatabase,
  encryptDatabaseBlob,
  decryptDatabaseBlob,
} from '../../src/main/database/connection';
import { migrateVaultDatabase } from '../../src/main/database/migrations';
import { createVaultMetadata } from '../../src/main/file-system/storageManager';
import { invalidateRegistryCache } from '../../src/main/file-system/vaultRegistry';
import { FolderRepository } from '../../src/main/database/repositories/FolderRepository';
import { deriveDbSubkey } from '../../src/main/crypto/envelopeCrypto';

/**
 * Fase 6 / Sub-Task 6.2.1 (SPDB half) — Performance benchmark:
 * SPDB encrypt/decrypt overhead on a 10,000-item vault must stay < 150ms.
 */

const testDataDir = join(process.cwd(), 'test-data', 'perf-spdb');
const dek = Buffer.alloc(32, 42);

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => {
      if (name !== 'userData') throw new Error(`Unexpected Electron path request: ${name}`);
      return testDataDir;
    },
    getAppPath: () => process.cwd(),
  },
}));

function resetTestData(): void {
  try {
    closeDatabase();
  } catch {
    // Ignore close errors during cleanup
  }
  invalidateRegistryCache();
  if (existsSync(testDataDir)) {
    rmSync(testDataDir, { recursive: true, force: true });
  }
  mkdirSync(testDataDir, { recursive: true });
}

describe('SPDB benchmark (10,000 items)', () => {
  let vaultId: string;
  let dbKey: Buffer;
  let rawDbBytes: Buffer;

  beforeAll(async () => {
    await initializeSqlJs();
  });

  beforeEach(() => {
    resetTestData();
    const vault = createVaultMetadata({ name: 'SPDB Benchmark Vault' });
    vaultId = vault.id;
    dbKey = deriveDbSubkey(dek, vault.id);
    migrateVaultDatabase(vault.id, dek);
    openDatabaseForVault(vault.id, dek);

    const folder = new FolderRepository().create(null, 'Benchmark');
    const db = getDatabase();
    const now = Date.now();
    db.run('BEGIN TRANSACTION');
    try {
      for (let i = 0; i < 10_000; i++) {
        db.run(
          `INSERT INTO items (id, folder_id, title, username, password_encrypted, password_updated_at, url, notes_encrypted, emoji, cover_image, created_at, updated_at, sort_order, otp_secret, otp_period, otp_digits, otp_algorithm)
           VALUES (?, ?, ?, '', NULL, NULL, '', NULL, NULL, NULL, ?, ?, ?, NULL, 30, 6, 'SHA1')`,
          [`bench-${i}`, folder.id, `Benchmark Item ${i}`, now, now, i],
        );
      }
      db.run('COMMIT');
    } catch (error) {
      db.run('ROLLBACK');
      throw error;
    }
    saveDatabase();

    const spdbBytes = readFileSync(vault.databasePath);
    expect(spdbBytes.subarray(0, 4).toString('utf-8')).toBe('SPDB');
    rawDbBytes = decryptDatabaseBlob(spdbBytes, dbKey, vault.id);
  });

  afterAll(() => {
    try {
      closeDatabase();
    } catch {
      // Ignore cleanup errors
    }
  });

  it('encrypts and decrypts a 10,000-item database in under 150ms each', () => {
    // Warmup (JIT + native crypto paths).
    const warm = encryptDatabaseBlob(rawDbBytes, dbKey, vaultId);
    decryptDatabaseBlob(warm, dbKey, vaultId);

    const encryptStart = performance.now();
    const encrypted = encryptDatabaseBlob(rawDbBytes, dbKey, vaultId);
    const encryptMs = performance.now() - encryptStart;

    const decryptStart = performance.now();
    const decrypted = decryptDatabaseBlob(encrypted, dbKey, vaultId);
    const decryptMs = performance.now() - decryptStart;

    expect(decrypted.equals(rawDbBytes)).toBe(true);
    expect(encryptMs, `SPDB encrypt took ${encryptMs.toFixed(1)}ms (limit 150ms)`).toBeLessThan(
      150,
    );
    expect(decryptMs, `SPDB decrypt took ${decryptMs.toFixed(1)}ms (limit 150ms)`).toBeLessThan(
      150,
    );
  }, 120_000);
});
