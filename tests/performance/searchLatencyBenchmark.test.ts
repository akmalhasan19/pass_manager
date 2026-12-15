import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  initializeSqlJs,
  openDatabaseForVault,
  closeDatabase,
  getDatabase,
} from '../../src/main/database/connection';
import { migrateVaultDatabase } from '../../src/main/database/migrations';
import { createVaultMetadata } from '../../src/main/file-system/storageManager';
import { invalidateRegistryCache } from '../../src/main/file-system/vaultRegistry';
import { FolderRepository } from '../../src/main/database/repositories/FolderRepository';
import { encryptString } from '../../src/main/crypto/encryption';
import { secureClear } from '../../src/shared/secureMemory';
import {
  buildSearchIndex,
  clearSearchIndex,
  querySearchIndex,
} from '../../src/main/services/searchIndexService';

/**
 * Fase 6 / Sub-Task 6.2.1 (search half) — Performance benchmark:
 * `querySearchIndex` latency on a 5,000-item vault (notes + custom
 * fields indexed) must stay under 20ms per query.
 */

const testDataDir = join(process.cwd(), 'test-data', 'perf-search');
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
  clearSearchIndex();
  invalidateRegistryCache();
  if (existsSync(testDataDir)) {
    rmSync(testDataDir, { recursive: true, force: true });
  }
  mkdirSync(testDataDir, { recursive: true });
}

describe('Search latency benchmark (5,000 items)', () => {
  beforeAll(async () => {
    await initializeSqlJs();
  });

  beforeEach(async () => {
    resetTestData();
    const vault = createVaultMetadata({ name: 'Search Benchmark Vault' });
    migrateVaultDatabase(vault.id, dek);
    openDatabaseForVault(vault.id, dek);

    const folder = new FolderRepository().create(null, 'Benchmark');
    const db = getDatabase();
    const now = Date.now();

    db.run('BEGIN TRANSACTION');
    try {
      for (let i = 0; i < 5000; i++) {
        const notesEncrypted = encryptString(`benchmark note lorem ipsum ${i}`, dek);
        const hostEncrypted = encryptString('db01.internal', dek);
        try {
          db.run(
            `INSERT INTO items (id, folder_id, title, username, password_encrypted, password_updated_at, url, notes_encrypted, emoji, cover_image, created_at, updated_at, sort_order, otp_secret, otp_period, otp_digits, otp_algorithm)
           VALUES (?, ?, ?, '', NULL, NULL, '', ?, NULL, NULL, ?, ?, ?, NULL, 30, 6, 'SHA1')`,
            [`bench-${i}`, folder.id, `Benchmark ${i}`, notesEncrypted, now, now, i],
          );
          db.run(
            `INSERT INTO item_custom_fields (id, item_id, label, field_type, value_encrypted, sort_order, created_at, updated_at)
           VALUES (?, ?, 'Host', 'text', ?, 0, ?, ?)`,
            [`field-${i}`, `bench-${i}`, hostEncrypted, now, now],
          );
        } finally {
          secureClear(notesEncrypted);
          secureClear(hostEncrypted);
        }
      }
      db.run('COMMIT');
    } catch (error) {
      db.run('ROLLBACK');
      throw error;
    }

    await buildSearchIndex(dek);
  });

  afterAll(() => {
    try {
      closeDatabase();
    } catch {
      // Ignore cleanup errors
    }
    clearSearchIndex();
  });

  it('answers deep-search queries over 5,000 items in under 20ms each', () => {
    // Warmup.
    querySearchIndex('benchmark 2500');

    const queries = ['benchmark 2500', 'lorem', 'db01.internal', 'benchmark 4999'];
    for (const query of queries) {
      // Median of 5 runs: single-shot timings in the shared vitest
      // environment include GC/JIT spikes unrelated to steady-state
      // query latency (the <20ms budget targets steady-state queries).
      const samples: number[] = [];
      let resultCount = 0;
      for (let rep = 0; rep < 5; rep++) {
        const start = performance.now();
        const results = querySearchIndex(query);
        samples.push(performance.now() - start);
        resultCount = results.length;
      }
      samples.sort((a, b) => a - b);
      const median = samples[2];
      expect(resultCount, `query "${query}" returned no results`).toBeGreaterThan(0);
      expect(
        median,
        `query "${query}" median ${median.toFixed(1)}ms over [${samples.map((s) => s.toFixed(1)).join(', ')}]ms (limit 20ms)`,
      ).toBeLessThan(20);
    }
  }, 120_000);
});
