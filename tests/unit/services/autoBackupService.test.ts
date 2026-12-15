import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import {
  createVaultSnapshot,
  listVaultSnapshots,
  maybeRunScheduledBackup,
  pruneOldSnapshots,
  resolveVaultBackupDir,
  type AutoBackupSettingsInput,
} from '../../../src/main/services/autoBackupService';
import { closeDatabase } from '../../../src/main/database/connection';
import { createVaultMetadata } from '../../../src/main/file-system/storageManager';
import { writeVaultAuthMetadata } from '../../../src/main/file-system/vaultAuthStorage';
import { invalidateRegistryCache } from '../../../src/main/file-system/vaultRegistry';
import type { VaultBackupFileV2, WrappedKeySlot } from '../../../src/shared/types';

const testDataDir = join(process.cwd(), 'test-data', 'auto-backup-service');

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

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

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
  writeFileSync(join(attachmentsDir, 'ignored.txt'), Buffer.from('not encrypted', 'utf-8'));

  return { vaultId: vault.id, databasePath: vault.databasePath, databaseBytes, attachmentBytes };
}

function writeCraftedSnapshot(dir: string, fileName: string): string {
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, fileName);
  writeFileSync(filePath, '{}', 'utf-8');
  return filePath;
}

const BASE_SETTINGS: AutoBackupSettingsInput = {
  autoBackupEnabled: true,
  autoBackupFrequency: 'daily',
  autoBackupMaxSnapshots: 7,
  autoBackupDir: join(testDataDir, 'custom-backups'),
};

describe('autoBackupService', () => {
  beforeEach(() => {
    resetTestData();
  });

  afterAll(() => {
    resetTestData();
  });

  describe('createVaultSnapshot', () => {
    it('bundles database, v3 auth metadata, and raw attachments into a .spmv v2 file', () => {
      const seeded = seedVault('Backup Source');

      const info = createVaultSnapshot(seeded.vaultId, 'manual');

      expect(existsSync(info.filePath)).toBe(true);
      expect(info.filePath).toBe(join(resolveVaultBackupDir(seeded.vaultId), info.fileName));
      expect(info.fileName).toMatch(/^backup-\d{8}-\d{6}-manual\.spmv$/);
      expect(info.trigger).toBe('manual');
      expect(info.attachmentCount).toBe(1);

      const backup = JSON.parse(readFileSync(info.filePath, 'utf-8')) as VaultBackupFileV2;
      expect(backup.magic).toBe('SPMV');
      expect(backup.formatVersion).toBe(2);
      expect(backup.databaseSha256).toBe(sha256Hex(seeded.databaseBytes));
      expect(Buffer.from(backup.databaseBase64, 'base64')).toEqual(seeded.databaseBytes);
      expect(backup.authMetadata.vaultFormatVersion).toBe(2);
      expect(backup.authMetadata.masterKeySlot).toBeDefined();
      expect(backup.authMetadata.recoveryKeySlot).toBeNull();
      expect(backup.attachments).toHaveLength(1);
      expect(backup.attachments[0].storageFileName).toBe('note.enc');
      expect(backup.attachments[0].sha256).toBe(sha256Hex(seeded.attachmentBytes));
      expect(Buffer.from(backup.attachments[0].encryptedDataBase64, 'base64')).toEqual(
        seeded.attachmentBytes,
      );
    });

    it('writes into the configured custom backup directory when provided', () => {
      const seeded = seedVault('Custom Dir Vault');
      const customDir = join(testDataDir, 'elsewhere');

      const info = createVaultSnapshot(seeded.vaultId, 'scheduled', { backupDir: customDir });

      expect(info.filePath.startsWith(join(customDir, seeded.vaultId))).toBe(true);
      expect(existsSync(info.filePath)).toBe(true);
    });

    it('throws for an unknown vault id', () => {
      expect(() => createVaultSnapshot('00000000-0000-4000-8000-000000000000', 'manual')).toThrow(
        /Vault not found/,
      );
    });
  });

  describe('listVaultSnapshots', () => {
    it('returns snapshots newest-first and ignores unrelated files', () => {
      const seeded = seedVault('Listing Vault');
      const dir = resolveVaultBackupDir(seeded.vaultId);
      writeCraftedSnapshot(dir, 'backup-20260101-100000-scheduled.spmv');
      writeCraftedSnapshot(dir, 'backup-20260103-100000-manual.spmv');
      writeCraftedSnapshot(dir, 'backup-20260102-100000-pre_import.spmv');
      writeFileSync(join(dir, 'unrelated.txt'), 'x', 'utf-8');

      const snapshots = listVaultSnapshots(seeded.vaultId);

      expect(snapshots.map((s) => s.fileName)).toEqual([
        'backup-20260103-100000-manual.spmv',
        'backup-20260102-100000-pre_import.spmv',
        'backup-20260101-100000-scheduled.spmv',
      ]);
      expect(snapshots[0].trigger).toBe('manual');
    });

    it('returns an empty list when the backup directory does not exist', () => {
      const seeded = seedVault('Empty Listing Vault');
      expect(listVaultSnapshots(seeded.vaultId)).toEqual([]);
    });
  });

  describe('pruneOldSnapshots', () => {
    it('keeps the newest snapshots up to the limit and never deletes manual ones', () => {
      const seeded = seedVault('Prune Vault');
      const dir = resolveVaultBackupDir(seeded.vaultId);
      const manualPath = writeCraftedSnapshot(dir, 'backup-20260101-100000-manual.spmv');
      const oldestScheduled = writeCraftedSnapshot(dir, 'backup-20260102-100000-scheduled.spmv');
      writeCraftedSnapshot(dir, 'backup-20260103-100000-scheduled.spmv');
      const newestScheduled = writeCraftedSnapshot(dir, 'backup-20260104-100000-scheduled.spmv');

      const deleted = pruneOldSnapshots(seeded.vaultId, 2);

      expect(deleted).toBe(2);
      expect(existsSync(manualPath)).toBe(true);
      expect(existsSync(oldestScheduled)).toBe(false);
      expect(existsSync(newestScheduled)).toBe(true);
      expect(readdirSync(dir)).toHaveLength(2);
    });

    it('deletes nothing when already within the retention limit', () => {
      const seeded = seedVault('Prune Noop Vault');
      const dir = resolveVaultBackupDir(seeded.vaultId);
      writeCraftedSnapshot(dir, 'backup-20260101-100000-scheduled.spmv');

      expect(pruneOldSnapshots(seeded.vaultId, 7)).toBe(0);
      expect(readdirSync(dir)).toHaveLength(1);
    });
  });

  describe('maybeRunScheduledBackup', () => {
    it('returns null and creates nothing when auto-backup is disabled', () => {
      const seeded = seedVault('Disabled Vault');

      const result = maybeRunScheduledBackup(seeded.vaultId, {
        ...BASE_SETTINGS,
        autoBackupEnabled: false,
      });

      expect(result).toBeNull();
      expect(listVaultSnapshots(seeded.vaultId, BASE_SETTINGS.autoBackupDir)).toEqual([]);
    });

    it('creates a scheduled snapshot, then skips while it is still fresh (daily)', () => {
      const seeded = seedVault('Daily Vault');

      const first = maybeRunScheduledBackup(seeded.vaultId, BASE_SETTINGS);
      expect(first).not.toBeNull();
      expect(first!.trigger).toBe('scheduled');

      const second = maybeRunScheduledBackup(seeded.vaultId, BASE_SETTINGS);
      expect(second).toBeNull();
    });

    it('creates a new daily snapshot when the newest one is over 24h old', () => {
      const seeded = seedVault('Stale Daily Vault');
      const dir = resolveVaultBackupDir(seeded.vaultId, BASE_SETTINGS.autoBackupDir);
      const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
      const pad = (n: number): string => String(n).padStart(2, '0');
      const stamp = `${twoDaysAgo.getFullYear()}${pad(twoDaysAgo.getMonth() + 1)}${pad(twoDaysAgo.getDate())}-${pad(twoDaysAgo.getHours())}${pad(twoDaysAgo.getMinutes())}${pad(twoDaysAgo.getSeconds())}`;
      writeCraftedSnapshot(dir, `backup-${stamp}-scheduled.spmv`);

      const result = maybeRunScheduledBackup(seeded.vaultId, BASE_SETTINGS);
      expect(result).not.toBeNull();
    });

    it('creates a pre_import snapshot even when scheduled backup is disabled', () => {
      const seeded = seedVault('Pre Import Vault');

      const result = maybeRunScheduledBackup(
        seeded.vaultId,
        { ...BASE_SETTINGS, autoBackupEnabled: false },
        'pre_import',
      );

      expect(result).not.toBeNull();
      expect(result!.trigger).toBe('pre_import');
      expect(existsSync(result!.filePath)).toBe(true);
    });
  });
});
