import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, rmSync, existsSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  atomicWriteFile,
  closeDatabase,
  decryptDatabaseBlob,
  encryptDatabaseBlob,
  getDatabase,
  initializeSqlJs,
  openDatabaseForVault,
  saveDatabase,
} from '../../../src/main/database/connection';
import { migrateVaultDatabase, runSchema } from '../../../src/main/database/migrations';
import { generateVaultDek, deriveDbSubkey } from '../../../src/main/crypto/envelopeCrypto';
import { createVaultMetadata } from '../../../src/main/file-system/storageManager';
import { invalidateRegistryCache } from '../../../src/main/file-system/vaultRegistry';
import { DB_ENVELOPE } from '../../../src/shared/constants';

const testDataDir = join(process.cwd(), 'test-data', 'full-db-encryption');

vi.mock('electron', () => ({
  app: {
    getAppPath: () => process.cwd(),
    getPath: (name: string) => {
      if (name !== 'userData') {
        throw new Error(`Unexpected Electron path request: ${name}`);
      }
      return testDataDir;
    },
  },
}));

const VAULT_ID = '550e8400-e29b-41d4-a716-446655440000';
const OTHER_VAULT_ID = '550e8400-e29b-41d4-a716-446655440001';

function resetTestData(): void {
  try {
    closeDatabase();
  } catch {
    // Ignore close errors during cleanup
  }
  invalidateRegistryCache();
  rmSync(testDataDir, { recursive: true, force: true });
  mkdirSync(testDataDir, { recursive: true });
}

describe('SPDB encrypt/decrypt helpers', () => {
  it('round-trips raw SQLite bytes through the SPDB envelope', () => {
    const dek = generateVaultDek();
    const dbKey = deriveDbSubkey(dek);
    const rawSqlite = Buffer.from('SQLite format 3\0fake-sqlite-bytes-for-test', 'utf-8');

    const spdb = encryptDatabaseBlob(rawSqlite, dbKey, VAULT_ID);

    // Layout: [4B SPDB][1B version=1][1B flags=0][12B IV][16B tag][ciphertext]
    expect(spdb.subarray(0, 4).toString('utf-8')).toBe('SPDB');
    expect(spdb.readUInt8(4)).toBe(1);
    expect(spdb.readUInt8(5)).toBe(0);
    expect(spdb.length).toBe(DB_ENVELOPE.HEADER_BYTES + rawSqlite.length);
    expect(spdb.subarray(DB_ENVELOPE.HEADER_BYTES)).not.toEqual(rawSqlite);

    const decrypted = decryptDatabaseBlob(spdb, dbKey, VAULT_ID);
    expect(decrypted).toEqual(rawSqlite);
  });

  it('uses a fresh IV on each encryption (same inputs produce different blobs)', () => {
    const dek = generateVaultDek();
    const dbKey = deriveDbSubkey(dek);
    const rawSqlite = Buffer.from('SQLite format 3\0data', 'utf-8');

    const first = encryptDatabaseBlob(rawSqlite, dbKey, VAULT_ID);
    const second = encryptDatabaseBlob(rawSqlite, dbKey, VAULT_ID);

    expect(first).not.toEqual(second);
    expect(decryptDatabaseBlob(first, dbKey, VAULT_ID)).toEqual(rawSqlite);
    expect(decryptDatabaseBlob(second, dbKey, VAULT_ID)).toEqual(rawSqlite);
  });

  it('rejects decryption with the wrong vaultId (AAD mismatch)', () => {
    const dek = generateVaultDek();
    const dbKey = deriveDbSubkey(dek);
    const rawSqlite = Buffer.from('SQLite format 3\0data', 'utf-8');
    const spdb = encryptDatabaseBlob(rawSqlite, dbKey, VAULT_ID);

    expect(() => decryptDatabaseBlob(spdb, dbKey, OTHER_VAULT_ID)).toThrow();
  });

  it('rejects decryption with the wrong dbKey', () => {
    const dek = generateVaultDek();
    const dbKey = deriveDbSubkey(dek);
    const otherKey = deriveDbSubkey(generateVaultDek());
    const rawSqlite = Buffer.from('SQLite format 3\0data', 'utf-8');
    const spdb = encryptDatabaseBlob(rawSqlite, dbKey, VAULT_ID);

    expect(() => decryptDatabaseBlob(spdb, otherKey, VAULT_ID)).toThrow();
  });

  it('rejects a tampered ciphertext', () => {
    const dek = generateVaultDek();
    const dbKey = deriveDbSubkey(dek);
    const rawSqlite = Buffer.from('SQLite format 3\0data', 'utf-8');
    const spdb = encryptDatabaseBlob(rawSqlite, dbKey, VAULT_ID);
    spdb[spdb.length - 1] ^= 0xff;

    expect(() => decryptDatabaseBlob(spdb, dbKey, VAULT_ID)).toThrow();
  });

  it('rejects a non-SPDB buffer', () => {
    const dek = generateVaultDek();
    const dbKey = deriveDbSubkey(dek);
    const notSpdb = Buffer.from('SQLite format 3\0data', 'utf-8');

    expect(() => decryptDatabaseBlob(notSpdb, dbKey, VAULT_ID)).toThrow();
  });
});

describe('atomicWriteFile', () => {
  beforeEach(() => {
    resetTestData();
  });

  afterEach(() => {
    resetTestData();
  });

  it('writes the exact bytes and leaves no temp files behind', () => {
    const targetPath = join(testDataDir, 'atomic', 'vault.db');
    const data = Buffer.from('SPDB-atomic-write-test-bytes', 'utf-8');

    atomicWriteFile(targetPath, data);

    expect(existsSync(targetPath)).toBe(true);
    expect(readFileSync(targetPath)).toEqual(data);

    const leftovers = readdirSync(join(testDataDir, 'atomic')).filter((name) =>
      name.includes('.tmp.'),
    );
    expect(leftovers).toEqual([]);
  });

  it('overwrites an existing target atomically', () => {
    const targetPath = join(testDataDir, 'atomic.db');
    writeFileSync(targetPath, Buffer.from('old-content', 'utf-8'));

    atomicWriteFile(targetPath, Buffer.from('new-content', 'utf-8'));

    expect(readFileSync(targetPath, 'utf-8')).toBe('new-content');
    const leftovers = readdirSync(testDataDir).filter((name) => name.includes('.tmp.'));
    expect(leftovers).toEqual([]);
  });
});

describe('full-DB encryption at rest (open/save)', () => {
  beforeAll(async () => {
    await initializeSqlJs();
  });

  beforeEach(() => {
    resetTestData();
  });

  afterEach(() => {
    resetTestData();
  });

  it('upgrades a legacy plaintext SQLite file to SPDB on save and reopens with DEK', () => {
    const vault = createVaultMetadata({ name: 'Legacy Upgrade' });
    const dek = generateVaultDek();

    // Create a legacy plaintext database (opened without a DEK).
    openDatabaseForVault(vault.id);
    runSchema();
    getDatabase().run("INSERT INTO settings (key, value) VALUES ('owner', 'legacy')");
    saveDatabase();
    closeDatabase();

    const beforeBytes = readFileSync(vault.databasePath);
    expect(beforeBytes.subarray(0, 16).toString('utf-8')).toBe('SQLite format 3\0');

    // Open with DEK and save: file must be upgraded to SPDB.
    openDatabaseForVault(vault.id, dek);
    getDatabase().run("INSERT INTO settings (key, value) VALUES ('phase', 'upgraded')");
    saveDatabase();
    closeDatabase();

    const afterBytes = readFileSync(vault.databasePath);
    expect(afterBytes.subarray(0, 4).toString('utf-8')).toBe('SPDB');
    expect(afterBytes.readUInt8(4)).toBe(1);

    // Reopen with the same DEK: data must be readable.
    openDatabaseForVault(vault.id, dek);
    try {
      const stmt = getDatabase().prepare("SELECT value FROM settings WHERE key = 'owner'");
      expect(stmt.step()).toBe(true);
      expect((stmt.getAsObject() as { value: string }).value).toBe('legacy');
      stmt.free();

      const phaseStmt = getDatabase().prepare("SELECT value FROM settings WHERE key = 'phase'");
      expect(phaseStmt.step()).toBe(true);
      expect((phaseStmt.getAsObject() as { value: string }).value).toBe('upgraded');
      phaseStmt.free();
    } finally {
      closeDatabase();
    }
  });

  it('rejects opening an SPDB file with the wrong DEK', () => {
    const vault = createVaultMetadata({ name: 'Wrong Dek' });
    const dek = generateVaultDek();
    const wrongDek = generateVaultDek();

    migrateVaultDatabase(vault.id, dek);

    const onDisk = readFileSync(vault.databasePath);
    expect(onDisk.subarray(0, 4).toString('utf-8')).toBe('SPDB');

    expect(() => openDatabaseForVault(vault.id, wrongDek)).toThrow();
  });

  it('rejects opening an SPDB file without a DEK', () => {
    const vault = createVaultMetadata({ name: 'No Dek' });
    const dek = generateVaultDek();

    migrateVaultDatabase(vault.id, dek);

    const onDisk = readFileSync(vault.databasePath);
    expect(onDisk.subarray(0, 4).toString('utf-8')).toBe('SPDB');

    expect(() => openDatabaseForVault(vault.id)).toThrow();
  });

  it('creates a new vault database directly in SPDB when DEK is provided', () => {
    const vault = createVaultMetadata({ name: 'Brand New SPDB' });
    const dek = generateVaultDek();

    migrateVaultDatabase(vault.id, dek);

    const onDisk = readFileSync(vault.databasePath);
    expect(onDisk.subarray(0, 4).toString('utf-8')).toBe('SPDB');
    expect(onDisk.readUInt8(4)).toBe(1);
    // The file must not contain the plaintext SQLite header anywhere.
    expect(onDisk.includes(Buffer.from('SQLite format 3\0', 'utf-8'))).toBe(false);
  });
});
