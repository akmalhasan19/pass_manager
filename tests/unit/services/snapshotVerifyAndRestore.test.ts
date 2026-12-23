import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import {
  createVaultSnapshot,
  deleteVaultSnapshot,
  isValidBackupSnapshotPath,
  listVaultSnapshots,
  resolveVaultBackupDir,
  verifyVaultSnapshot,
} from '../../../src/main/services/autoBackupService';
import { closeDatabase } from '../../../src/main/database/connection';
import { createVaultMetadata } from '../../../src/main/file-system/storageManager';
import { writeVaultAuthMetadata } from '../../../src/main/file-system/vaultAuthStorage';
import { invalidateRegistryCache } from '../../../src/main/file-system/vaultRegistry';
import type { VaultBackupFileV2, WrappedKeySlot } from '../../../src/shared/types';

const testDataDir = join(process.cwd(), 'test-data', 'snapshot-verify-restore');

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => {
      if (name !== 'userData') {
        throw new Error(`Unexpected Electron path request: ${name}`);
      }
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
  rmSync(testDataDir, { recursive: true, force: true });
  mkdirSync(testDataDir, { recursive: true });
}

interface SeededVault {
  vaultId: string;
  vaultName: string;
  databasePath: string;
  databaseBytes: Buffer;
  attachmentBytes: Buffer;
}

function seedVault(name: string): SeededVault {
  const vault = createVaultMetadata({ name });
  const databaseBytes = Buffer.from('SPDB-fake-encrypted-database-bytes', 'utf-8');
  writeFileSync(vault.databasePath, databaseBytes);

  const masterKeySlot = {
    version: 1,
    wrappedDek: Buffer.alloc(48, 9).toString('base64'),
    salt: Buffer.alloc(32, 7).toString('base64'),
    iv: Buffer.alloc(12, 3).toString('base64'),
    authTag: Buffer.alloc(16, 5).toString('base64'),
    kdfAlgorithm: 'argon2id',
    kdfParams: { algorithm: 'argon2id', memoryCost: 47104, timeCost: 1, parallelism: 1 },
    createdAt: 1700000000000,
  } as unknown as WrappedKeySlot;

  writeVaultAuthMetadata(vault.id, {
    salt: Buffer.alloc(32, 1),
    kdfAlgorithm: 'argon2id',
    kdfIterations: 3,
    kdfMemory: 47104,
    kdfParallelism: 1,
    verificationHash: 'a'.repeat(64),
    createdAt: 1700000000000,
    masterKeySlot,
    recoveryKeySlot: null,
    vaultFormatVersion: 2,
  });

  const attachmentBytes = Buffer.from('raw-encrypted-attachment-bytes', 'utf-8');
  const attachmentsDir = join(testDataDir, 'attachments', vault.id);
  mkdirSync(attachmentsDir, { recursive: true });
  writeFileSync(join(attachmentsDir, 'note.enc'), attachmentBytes);

  return {
    vaultId: vault.id,
    vaultName: name,
    databasePath: vault.databasePath,
    databaseBytes,
    attachmentBytes,
  };
}

function writeCraftedSnapshot(dir: string, fileName: string, content: string): string {
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, fileName);
  writeFileSync(filePath, content, 'utf-8');
  return filePath;
}

function readBackup(filePath: string): VaultBackupFileV2 {
  return JSON.parse(readFileSync(filePath, 'utf-8')) as VaultBackupFileV2;
}

function writeBackup(filePath: string, backup: VaultBackupFileV2): void {
  writeFileSync(filePath, JSON.stringify(backup, null, 2), 'utf-8');
}

describe('snapshot verification and pre_restore trigger', () => {
  beforeEach(() => {
    resetTestData();
  });

  afterAll(() => {
    resetTestData();
  });

  describe('verifyVaultSnapshot', () => {
    it('verifies a valid v2 snapshot without decrypting or modifying it', () => {
      const seeded = seedVault('Verify Vault');
      const info = createVaultSnapshot(seeded.vaultId, 'manual');
      const before = readFileSync(info.filePath);

      const result = verifyVaultSnapshot(info.filePath);

      expect(result.valid).toBe(true);
      expect(result.errors).toEqual([]);
      expect(result.corruptedAttachments).toEqual([]);
      expect(result.filePath).toBe(info.filePath);
      expect(result.fileName).toBe(info.fileName);
      expect(result.formatVersion).toBe(2);
      expect(result.vaultName).toBe('Verify Vault');
      expect(result.databaseBytes).toBe(seeded.databaseBytes.length);
      expect(result.databaseChecksumValid).toBe(true);
      expect(result.attachmentCount).toBe(1);
      expect(result.exportedAt).toBeTypeOf('number');
      // Read-only: the snapshot bytes are unchanged.
      expect(readFileSync(info.filePath)).toEqual(before);
    });

    it('marks the snapshot invalid when the database SHA-256 does not match', () => {
      const seeded = seedVault('DB Corrupt Vault');
      const info = createVaultSnapshot(seeded.vaultId, 'manual');
      const backup = readBackup(info.filePath);
      const db = Buffer.from(backup.databaseBase64, 'base64');
      db[10] ^= 0xff;
      backup.databaseBase64 = db.toString('base64');
      writeBackup(info.filePath, backup);

      const result = verifyVaultSnapshot(info.filePath);

      expect(result.valid).toBe(false);
      expect(result.databaseChecksumValid).toBe(false);
      expect(result.errors.some((message) => /checksum mismatch/i.test(message))).toBe(true);
    });

    it('reports a corrupted attachment by name when its SHA-256 does not match', () => {
      const seeded = seedVault('Attachment Corrupt Vault');
      const info = createVaultSnapshot(seeded.vaultId, 'manual');
      const backup = readBackup(info.filePath);
      const attachment = backup.attachments[0];
      const data = Buffer.from(attachment.encryptedDataBase64, 'base64');
      data[0] ^= 0xff;
      attachment.encryptedDataBase64 = data.toString('base64');
      writeBackup(info.filePath, backup);

      const result = verifyVaultSnapshot(info.filePath);

      expect(result.valid).toBe(false);
      expect(result.attachmentCount).toBe(1);
      expect(result.corruptedAttachments).toEqual(['note.enc']);
      expect(result.errors.some((message) => /note\.enc/.test(message))).toBe(true);
    });

    it('rejects invalid JSON in a snapshot file', () => {
      const seeded = seedVault('Invalid JSON Vault');
      const filePath = writeCraftedSnapshot(
        resolveVaultBackupDir(seeded.vaultId),
        'backup-20260105-100000-manual.spmv',
        'not-valid-json',
      );

      const result = verifyVaultSnapshot(filePath);

      expect(result.valid).toBe(false);
      expect(result.formatVersion).toBeNull();
      expect(result.errors.some((message) => /not valid JSON/i.test(message))).toBe(true);
    });

    it('rejects a snapshot with an invalid magic header', () => {
      const seeded = seedVault('Invalid Magic Vault');
      const info = createVaultSnapshot(seeded.vaultId, 'manual');
      const backup = readBackup(info.filePath);
      backup.magic = 'NOPE';
      writeBackup(info.filePath, backup);

      const result = verifyVaultSnapshot(info.filePath);

      expect(result.valid).toBe(false);
      expect(result.errors.some((message) => /magic/i.test(message))).toBe(true);
    });

    it('rejects path traversal and non-.spmv files', () => {
      const seeded = seedVault('Traversal Vault');
      const baseDir = join(testDataDir, 'backups', seeded.vaultId);
      const traversalPath = `${baseDir}${sep}..${sep}..${sep}evil.spmv`;
      const txtPath = join(baseDir, 'notes.txt');

      expect(isValidBackupSnapshotPath(traversalPath)).toBe(false);
      expect(isValidBackupSnapshotPath(txtPath)).toBe(false);
      expect(deleteVaultSnapshot(traversalPath)).toBe(false);

      const result = verifyVaultSnapshot(traversalPath);
      expect(result.valid).toBe(false);
      expect(result.errors.some((message) => /invalid|outside/i.test(message))).toBe(true);
    });

    it('only accepts a custom backup directory path when that directory is supplied', () => {
      const seeded = seedVault('Custom Dir Vault');
      const customDir = join(testDataDir, 'custom-backups');
      const info = createVaultSnapshot(seeded.vaultId, 'manual', { backupDir: customDir });

      expect(isValidBackupSnapshotPath(info.filePath)).toBe(false);
      expect(verifyVaultSnapshot(info.filePath).valid).toBe(false);

      expect(isValidBackupSnapshotPath(info.filePath, customDir)).toBe(true);
      const result = verifyVaultSnapshot(info.filePath, customDir);
      expect(result.valid).toBe(true);
      expect(result.databaseChecksumValid).toBe(true);
    });
  });

  describe('pre_restore trigger and filename parsing', () => {
    it('creates a pre_restore snapshot with the expected filename pattern', () => {
      const seeded = seedVault('Pre Restore Vault');

      const info = createVaultSnapshot(seeded.vaultId, 'pre_restore');

      expect(info.trigger).toBe('pre_restore');
      expect(info.fileName).toMatch(/^backup-\d{8}-\d{6}-pre_restore\.spmv$/);
      expect(existsSync(info.filePath)).toBe(true);
      expect(verifyVaultSnapshot(info.filePath).valid).toBe(true);
    });

    it('parses pre_restore snapshot names in listVaultSnapshots', () => {
      const seeded = seedVault('List Pre Restore Vault');
      const dir = resolveVaultBackupDir(seeded.vaultId);
      writeCraftedSnapshot(dir, 'backup-20260106-120000-pre_restore.spmv', '{}');
      writeCraftedSnapshot(dir, 'backup-20260104-080000-manual.spmv', '{}');

      const snapshots = listVaultSnapshots(seeded.vaultId);

      expect(snapshots).toHaveLength(2);
      expect(snapshots[0].fileName).toBe('backup-20260106-120000-pre_restore.spmv');
      expect(snapshots[0].trigger).toBe('pre_restore');
      expect(snapshots[1].trigger).toBe('manual');
    });
  });
});
