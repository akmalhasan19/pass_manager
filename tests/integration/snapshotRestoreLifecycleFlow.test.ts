import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import {
  registerAuthHandlers,
  clearKeys,
  getMasterKey,
  getActiveAuthVaultId,
} from '@main/ipc/authHandlers';
import { registerVaultHandlers } from '@main/ipc/vaultHandlers';
import { registerFileHandlers } from '@main/ipc/fileHandlers';
import { registerBackupHandlers } from '@main/ipc/backupHandlers';
import { closeDatabase, isDatabaseOpen } from '@main/database/connection';
import { invalidateRegistryCache, getVaultById } from '@main/file-system/vaultRegistry';
import { FolderRepository } from '@main/database/repositories/FolderRepository';
import { ItemRepository } from '@main/database/repositories/ItemRepository';
import { encryptString } from '@main/crypto/encryption';
import { clearSearchIndex } from '@main/services/searchIndexService';
import { verifyVaultSnapshot, listVaultSnapshots } from '@main/services/autoBackupService';
import type {
  AutoBackupSnapshotInfo,
  SnapshotRestoreResult,
  SnapshotVerificationResult,
  VaultBackupFileV2,
} from '@shared/types';

/**
 * Fase 4 / Sub-Task 4.1.1 — Snapshot restore lifecycle end-to-end (Main Process):
 * create snapshot → verify SHA-256 → restore `new_vault` →
 * restore `overwrite_active` rejected with wrong Master Password →
 * succeeds with correct Master Password → `pre_restore` snapshot exists and
 * the active vault is locked.
 */

const testDataDir = join(process.cwd(), 'test-data', 'snapshot-restore-lifecycle');
const MASTER_PASSWORD = 'Lifecyc!eMaster2026';
const ATTACHMENT_CONTENT = 'snapshot-lifecycle-attachment-payload';

const ipcHandlers = new Map<string, (_event: unknown, ...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => {
      if (name === 'userData') return testDataDir;
      if (name === 'appPath') return process.cwd();
      throw new Error(`Unexpected Electron path request: ${name}`);
    },
    getAppPath: () => process.cwd(),
  },
  ipcMain: {
    handle: (channel: string, handler: (_event: unknown, ...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, handler);
    },
    on: vi.fn(),
    once: vi.fn(),
    removeHandler: vi.fn(),
    removeAllListeners: vi.fn(),
  },
  dialog: {
    showOpenDialog: vi.fn(),
    showSaveDialog: vi.fn(),
  },
  BrowserWindow: {
    getFocusedWindow: vi.fn(() => null),
    getAllWindows: vi.fn(() => []),
  },
  shell: {
    showItemInFolder: vi.fn(),
  },
  powerMonitor: {
    getSystemIdleTime: vi.fn(() => 0),
    on: vi.fn(),
    removeListener: vi.fn(),
  },
}));

async function invokeIpc<T>(channel: string, ...args: unknown[]): Promise<T> {
  const handler = ipcHandlers.get(channel);
  if (!handler) throw new Error(`No IPC handler registered for channel: ${channel}`);
  return (await handler(null, ...args)) as T;
}

interface IpcResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
}

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function resetTestData(): void {
  try {
    closeDatabase();
  } catch {
    // Ignore close errors during cleanup
  }
  clearKeys();
  clearSearchIndex();
  invalidateRegistryCache();
  if (existsSync(testDataDir)) {
    rmSync(testDataDir, { recursive: true, force: true });
  }
  mkdirSync(testDataDir, { recursive: true });
}

const folderRepo = new FolderRepository();
const itemRepo = new ItemRepository();

describe('Snapshot restore lifecycle flow (Fase 4.1.1)', () => {
  beforeAll(() => {
    registerAuthHandlers();
    registerVaultHandlers();
    registerFileHandlers();
    registerBackupHandlers();
  });

  afterAll(() => {
    try {
      closeDatabase();
    } catch {
      // Ignore cleanup errors
    }
    clearKeys();
    clearSearchIndex();
    invalidateRegistryCache();
    if (existsSync(testDataDir)) {
      rmSync(testDataDir, { recursive: true, force: true });
    }
  });

  beforeEach(() => {
    resetTestData();
  });

  it('creates, verifies, restores new_vault, and safely overwrites the active vault with re-auth + pre_restore', async () => {
    // 1. Create the active vault and seed an item with an encrypted attachment.
    const createResult = await invokeIpc<IpcResult<{ id: string; databasePath: string }>>(
      IPC_CHANNELS.VAULT_CREATE,
      { name: 'Lifecycle Vault', masterPassword: MASTER_PASSWORD },
    );
    expect(createResult.success).toBe(true);
    const vaultId = createResult.data!.id;
    expect(getActiveAuthVaultId()).toBe(vaultId);

    const dek = getMasterKey();
    expect(dek).not.toBeNull();
    const folder = folderRepo.create(null, 'Main');
    const item = itemRepo.create(folder.id, {
      title: 'Lifecycle Bank',
      username: 'lifecycle@bank.example',
      passwordEncrypted: encryptString('lifecycle-item-password', dek!) as unknown as ArrayBuffer,
    });

    const sourceFilePath = join(testDataDir, 'source-attachment.txt');
    writeFileSync(sourceFilePath, ATTACHMENT_CONTENT, 'utf-8');
    const attachResult = await invokeIpc<IpcResult>(IPC_CHANNELS.FILE_ATTACH, {
      itemId: item.id,
      filePath: sourceFilePath,
    });
    expect(attachResult.success).toBe(true);

    // 2. Create a `.spmv` v2 snapshot and verify its integrity/checksums.
    const backupResult = await invokeIpc<IpcResult<AutoBackupSnapshotInfo>>(
      IPC_CHANNELS.BACKUP_CREATE_NOW,
      {},
    );
    expect(backupResult.success).toBe(true);
    const snapshotPath = backupResult.data!.filePath;
    expect(existsSync(snapshotPath)).toBe(true);

    const backupFile = JSON.parse(readFileSync(snapshotPath, 'utf-8')) as VaultBackupFileV2;
    expect(backupFile.formatVersion).toBe(2);
    expect(backupFile.databaseSha256).toBe(
      sha256Hex(Buffer.from(backupFile.databaseBase64, 'base64')),
    );
    expect(backupFile.attachments).toHaveLength(1);

    const verifyResult = await invokeIpc<IpcResult<SnapshotVerificationResult>>(
      IPC_CHANNELS.BACKUP_VERIFY_SNAPSHOT,
      { filePath: snapshotPath },
    );
    expect(verifyResult.success).toBe(true);
    expect(verifyResult.data!.valid).toBe(true);
    expect(verifyResult.data!.databaseChecksumValid).toBe(true);
    expect(verifyResult.data!.attachmentCount).toBe(1);
    expect(verifyResult.data!.corruptedAttachments).toEqual([]);

    // 3. Restore the snapshot as a new vault (non-destructive).
    const newVaultResult = await invokeIpc<IpcResult<SnapshotRestoreResult>>(
      IPC_CHANNELS.BACKUP_RESTORE_SNAPSHOT,
      {
        filePath: snapshotPath,
        mode: 'new_vault',
        newVaultName: 'Lifecycle Restored Vault',
      },
    );
    expect(newVaultResult.success).toBe(true);
    expect(newVaultResult.data!.mode).toBe('new_vault');
    expect(newVaultResult.data!.vaultName).toBe('Lifecycle Restored Vault');
    expect(newVaultResult.data!.requiresUnlock).toBe(false);
    expect(newVaultResult.data!.vaultId).not.toBe(vaultId);
    expect(getVaultById(newVaultResult.data!.vaultId)).not.toBeNull();
    // The active vault session remains unlocked and unchanged.
    expect(getActiveAuthVaultId()).toBe(vaultId);
    expect(isDatabaseOpen()).toBe(true);

    // 4. Overwrite active vault with a WRONG Master Password must be rejected
    //    before creating any snapshot or touching the active files.
    const wrongPasswordResult = await invokeIpc<IpcResult<SnapshotRestoreResult>>(
      IPC_CHANNELS.BACKUP_RESTORE_SNAPSHOT,
      {
        filePath: snapshotPath,
        mode: 'overwrite_active',
        masterPassword: 'Wrong!LifecyclePassword2026',
      },
    );
    expect(wrongPasswordResult.success).toBe(false);
    expect(wrongPasswordResult.error).toBeTruthy();
    expect(getActiveAuthVaultId()).toBe(vaultId);
    expect(getMasterKey()).not.toBeNull();
    expect(isDatabaseOpen()).toBe(true);
    expect(listVaultSnapshots(vaultId).some((s) => s.trigger === 'pre_restore')).toBe(false);

    // 5. Overwrite active vault with the CORRECT Master Password succeeds:
    //    creates a pre_restore safety net and locks the vault afterwards.
    const overwriteResult = await invokeIpc<IpcResult<SnapshotRestoreResult>>(
      IPC_CHANNELS.BACKUP_RESTORE_SNAPSHOT,
      {
        filePath: snapshotPath,
        mode: 'overwrite_active',
        masterPassword: MASTER_PASSWORD,
      },
    );
    expect(overwriteResult.success).toBe(true);
    expect(overwriteResult.data!.mode).toBe('overwrite_active');
    expect(overwriteResult.data!.vaultId).toBe(vaultId);
    expect(overwriteResult.data!.requiresUnlock).toBe(true);

    const preRestorePath = overwriteResult.data!.preRestoreSnapshotPath;
    expect(preRestorePath).toBeTruthy();
    expect(existsSync(preRestorePath!)).toBe(true);
    expect(preRestorePath).toMatch(/backup-\d{8}-\d{6}-pre_restore\.spmv$/);
    expect(verifyVaultSnapshot(preRestorePath!).valid).toBe(true);

    const snapshotsAfter = await invokeIpc<IpcResult<AutoBackupSnapshotInfo[]>>(
      IPC_CHANNELS.BACKUP_LIST_SNAPSHOTS,
      { vaultId },
    );
    expect(snapshotsAfter.success).toBe(true);
    expect(snapshotsAfter.data!.some((s) => s.trigger === 'pre_restore')).toBe(true);

    // Fail-safe: the vault session is locked/wiped after overwrite.
    expect(getActiveAuthVaultId()).toBeNull();
    expect(getMasterKey()).toBeNull();
    expect(isDatabaseOpen()).toBe(false);
  }, 120_000);
});
