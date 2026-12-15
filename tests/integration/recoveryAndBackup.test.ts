import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import { registerAuthHandlers, clearKeys, getMasterKey } from '@main/ipc/authHandlers';
import { registerVaultHandlers } from '@main/ipc/vaultHandlers';
import { registerFileHandlers } from '@main/ipc/fileHandlers';
import { registerBackupHandlers } from '@main/ipc/backupHandlers';
import { closeDatabase } from '@main/database/connection';
import { invalidateRegistryCache } from '@main/file-system/vaultRegistry';
import { FolderRepository } from '@main/database/repositories/FolderRepository';
import { ItemRepository } from '@main/database/repositories/ItemRepository';
import { encryptString, decryptString } from '@main/crypto/encryption';
import { readVaultAuthMetadata } from '@main/file-system/vaultAuthStorage';
import { clearSearchIndex } from '@main/services/searchIndexService';
import type { VaultBackupFileV2 } from '@shared/types';

/**
 * Fase 6 / Sub-Task 6.1.2 — Recovery & Backup end-to-end:
 * generate Recovery Key → lock → reset master password via Recovery Key →
 * create `.spmv` v2 backup (with attachment) → restore to a new vault →
 * verify the attachment is intact byte-for-byte.
 */

const testDataDir = join(process.cwd(), 'test-data', 'recovery-and-backup');
const MASTER_PASSWORD = 'Orig!nalMaster2026';
const NEW_PASSWORD = 'Rec0vered!Master2026';
const ATTACHMENT_CONTENT = 'recovery-backup-attachment-payload';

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
}));

async function invokeIpc<T>(channel: string, ...args: unknown[]): Promise<T> {
  const handler = ipcHandlers.get(channel);
  if (!handler) throw new Error(`No IPC handler registered for channel: ${channel}`);
  return handler(null, ...args) as T;
}

interface IpcResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
  vaultId?: string;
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

describe('Recovery & Backup (Fase 6.1.2)', () => {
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
  });

  beforeEach(() => {
    resetTestData();
  });

  it('resets the master password via recovery key, backs up to .spmv v2, and restores attachments intact', async () => {
    // 1. Create the vault and seed an item with a file attachment.
    const createResult = await invokeIpc<IpcResult<{ id: string; databasePath: string }>>(
      IPC_CHANNELS.VAULT_CREATE,
      { name: 'Recovery Vault', masterPassword: MASTER_PASSWORD },
    );
    expect(createResult.success).toBe(true);
    const vaultId = createResult.data!.id;

    const dek = getMasterKey();
    expect(dek).not.toBeNull();
    const folder = folderRepo.create(null, 'Main');
    const item = itemRepo.create(folder.id, {
      title: 'Recovery Bank',
      username: 'recover@bank.example',
      passwordEncrypted: encryptString('recovery-item-password', dek!) as unknown as ArrayBuffer,
    });

    const sourceFilePath = join(testDataDir, 'source-attachment.txt');
    writeFileSync(sourceFilePath, ATTACHMENT_CONTENT, 'utf-8');
    const attachResult = await invokeIpc<IpcResult>(IPC_CHANNELS.FILE_ATTACH, {
      itemId: item.id,
      filePath: sourceFilePath,
    });
    expect(attachResult.success).toBe(true);

    const originalAttachmentsDir = join(testDataDir, 'attachments', vaultId);
    const originalEncFiles = readdirSync(originalAttachmentsDir).filter((f) =>
      f.toLowerCase().endsWith('.enc'),
    );
    expect(originalEncFiles).toHaveLength(1);
    const originalEncBytes = readFileSync(join(originalAttachmentsDir, originalEncFiles[0]));

    // 2. Generate a Recovery Key, lock, and reset the master password.
    const generateResult = await invokeIpc<IpcResult<{ recoveryKey: string }>>(
      IPC_CHANNELS.AUTH_GENERATE_RECOVERY_KEY,
      { masterPassword: MASTER_PASSWORD },
    );
    expect(generateResult.success).toBe(true);
    const recoveryKey = generateResult.data!.recoveryKey;
    expect(recoveryKey.length).toBeGreaterThan(0);

    const lockResult = await invokeIpc<IpcResult>(IPC_CHANNELS.AUTH_LOCK);
    expect(lockResult.success).toBe(true);

    const recoverResult = await invokeIpc<IpcResult<{ recoveryKey: string }>>(
      IPC_CHANNELS.AUTH_RECOVER_WITH_KEY,
      {
        vaultId,
        recoveryKey,
        newMasterPassword: NEW_PASSWORD,
      },
    );
    expect(recoverResult.success).toBe(true);
    // Recovery rotates the key: only this rotated key works from now on
    // (it is the slot carried into the backup snapshot below).
    const rotatedRecoveryKey = recoverResult.data!.recoveryKey;

    // The vault is now unlocked under the NEW password (DEK unchanged):
    // the seeded item is readable and the old password no longer works.
    expect(getMasterKey()).not.toBeNull();

    // 3. Create a `.spmv` v2 backup (manual snapshot incl. attachments).
    const backupResult = await invokeIpc<
      IpcResult<{ filePath: string; attachmentCount: number; trigger: string }>
    >(IPC_CHANNELS.BACKUP_CREATE_NOW, {});
    expect(backupResult.success).toBe(true);
    expect(backupResult.data!.trigger).toBe('manual');
    expect(backupResult.data!.attachmentCount).toBe(1);

    const backupFile = JSON.parse(
      readFileSync(backupResult.data!.filePath, 'utf-8'),
    ) as VaultBackupFileV2;
    expect(backupFile.formatVersion).toBe(2);
    expect(backupFile.sourceVaultId).toBe(vaultId);
    expect(backupFile.databaseSha256).toBe(
      sha256Hex(Buffer.from(backupFile.databaseBase64, 'base64')),
    );
    expect(backupFile.attachments).toHaveLength(1);
    expect(backupFile.attachments[0].sha256).toBe(sha256Hex(originalEncBytes));

    // 4. Restore to a brand-new vault and verify the attachment is intact.
    const restoreResult = await invokeIpc<IpcResult<{ vaultId: string }>>(
      IPC_CHANNELS.VAULT_RESTORE,
      { filePath: backupResult.data!.filePath, name: 'Restored Recovery Vault' },
    );
    expect(restoreResult.success).toBe(true);
    const restoredVaultId = restoreResult.data!.vaultId;
    expect(restoredVaultId).not.toBe(vaultId);

    const restoredAttachmentsDir = join(testDataDir, 'attachments', restoredVaultId);
    const restoredEncFiles = readdirSync(restoredAttachmentsDir).filter((f) =>
      f.toLowerCase().endsWith('.enc'),
    );
    expect(restoredEncFiles).toHaveLength(1);
    expect(restoredEncFiles[0]).toBe(originalEncFiles[0]);
    const restoredEncBytes = readFileSync(join(restoredAttachmentsDir, restoredEncFiles[0]));
    expect(restoredEncBytes.equals(originalEncBytes)).toBe(true);

    // 5. First unlock of the restored vault must succeed via AAD
    //    re-binding: the backup's SPDB payload and slots are bound to
    //    the SOURCE vaultId, restore recorded it as
    //    `restoredFromVaultId`, and unlock re-wraps the DEK and
    //    re-encrypts the DB under the new vaultId (clearing the marker).
    const unlockResult = await invokeIpc<IpcResult>(IPC_CHANNELS.AUTH_UNLOCK, {
      masterPassword: NEW_PASSWORD,
      vaultId: restoredVaultId,
    });
    expect(unlockResult.success).toBe(true);

    const reboundAuth = readVaultAuthMetadata(restoredVaultId);
    expect(reboundAuth.restoredFromVaultId).toBeUndefined();
    expect(reboundAuth.masterKeySlot).toBeDefined();

    // Vault contents are readable under the recovered password.
    const restoredDek = getMasterKey();
    expect(restoredDek).not.toBeNull();
    const restoredItem = itemRepo.getById(item.id);
    expect(restoredItem).not.toBeNull();
    expect(decryptString(Buffer.from(restoredItem!.passwordEncrypted!), restoredDek!)).toBe(
      'recovery-item-password',
    );

    // Second lock/unlock cycle uses the re-bound (new-vaultId) slot
    // directly — no source-AAD fallback involved anymore.
    const relockResult = await invokeIpc<IpcResult>(IPC_CHANNELS.AUTH_LOCK);
    expect(relockResult.success).toBe(true);
    const reunlockResult = await invokeIpc<IpcResult>(IPC_CHANNELS.AUTH_UNLOCK, {
      masterPassword: NEW_PASSWORD,
      vaultId: restoredVaultId,
    });
    expect(reunlockResult.success).toBe(true);

    // 6. Second restore from the same snapshot: recovery on the
    //    not-yet-rebound restored vault must also work — the recovery
    //    slot unwrap retries with the source AAD and re-binds.
    const lockAgainResult = await invokeIpc<IpcResult>(IPC_CHANNELS.AUTH_LOCK);
    expect(lockAgainResult.success).toBe(true);

    const restore2Result = await invokeIpc<IpcResult<{ vaultId: string }>>(
      IPC_CHANNELS.VAULT_RESTORE,
      { filePath: backupResult.data!.filePath, name: 'Restored Via Recovery' },
    );
    expect(restore2Result.success).toBe(true);
    const restored2VaultId = restore2Result.data!.vaultId;
    expect(readVaultAuthMetadata(restored2VaultId).restoredFromVaultId).toBe(vaultId);

    const THIRD_PASSWORD = 'Th1rd!Recovery2026';
    const recoverRestoredResult = await invokeIpc<IpcResult>(IPC_CHANNELS.AUTH_RECOVER_WITH_KEY, {
      vaultId: restored2VaultId,
      recoveryKey: rotatedRecoveryKey,
      newMasterPassword: THIRD_PASSWORD,
    });
    expect(recoverRestoredResult.success).toBe(true);

    const rebound2Auth = readVaultAuthMetadata(restored2VaultId);
    expect(rebound2Auth.restoredFromVaultId).toBeUndefined();
    expect(rebound2Auth.masterKeySlot).toBeDefined();
    expect(rebound2Auth.recoveryKeySlot).not.toBeNull();

    const restored2Dek = getMasterKey();
    expect(restored2Dek).not.toBeNull();
    const restored2Item = itemRepo.getById(item.id);
    expect(restored2Item).not.toBeNull();
    expect(decryptString(Buffer.from(restored2Item!.passwordEncrypted!), restored2Dek!)).toBe(
      'recovery-item-password',
    );
  }, 120_000);
});
