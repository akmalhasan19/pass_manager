/**
 * Fase 2 integration test: password history lifecycle end-to-end.
 *
 * Drives the real IPC handlers (auth, vault, item, folder, import) against a
 * real on-disk vault in a temp test-data directory:
 *   ITEM_UPDATE capture -> debounce -> restore -> clear ->
 *   AUTH_CHANGE_PASSWORD re-encryption -> trash delete/restore ->
 *   encrypted export (.spm) -> import commit.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import { registerAuthHandlers, clearKeys, getMasterKey } from '@main/ipc/authHandlers';
import { registerVaultHandlers } from '@main/ipc/vaultHandlers';
import { registerItemHandlers } from '@main/ipc/itemHandlers';
import { registerFolderHandlers } from '@main/ipc/folderHandlers';
import { registerImportHandlers } from '@main/ipc/importHandlers';
import { buildEncryptedPayload, serializeEncryptedExport } from '@main/ipc/exportHandlers';
import { EncryptedJsonImporter } from '@main/import-export/parsers/encryptedJsonParser';
import { ItemRepository } from '@main/database/repositories/ItemRepository';
import { PasswordHistoryRepository } from '@main/database/repositories/PasswordHistoryRepository';
import { closeDatabase, getDatabase, initializeSqlJs } from '@main/database/connection';
import { invalidateRegistryCache } from '@main/file-system/vaultRegistry';
import { decryptString } from '@main/crypto/encryption';
import type { ItemDecrypted, PasswordHistoryEntryDecrypted } from '@shared/types';

const testDataDir = join(process.cwd(), 'test-data', 'password-history-flow');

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
  },
  shell: {
    showItemInFolder: vi.fn(),
  },
}));

const MASTER_PASSWORD = 'MyStr0ng!M@sterP@ssword';
const NEW_MASTER_PASSWORD = 'Br@ndNew!M@sterP@ss99';

interface IpcResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
}

const itemRepo = new ItemRepository();
const historyRepo = new PasswordHistoryRepository();

async function invokeIpc<T>(channel: string, ...args: unknown[]): Promise<T> {
  const handler = ipcHandlers.get(channel);
  if (!handler) {
    throw new Error(`No IPC handler registered for channel: ${channel}`);
  }
  return handler(null, ...args) as T;
}

function resetTestData(): void {
  closeDatabase();
  clearKeys();
  invalidateRegistryCache();

  if (existsSync(testDataDir)) {
    rmSync(testDataDir, { recursive: true, force: true });
  }
  mkdirSync(join(testDataDir, 'vaults'), { recursive: true });
  mkdirSync(join(testDataDir, 'vault-auth'), { recursive: true });
}

async function createVaultAndFolder(): Promise<{ vaultId: string; folderId: string }> {
  const vaultResult = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.VAULT_CREATE, {
    name: 'History Flow Vault',
    masterPassword: MASTER_PASSWORD,
  });
  expect(vaultResult.success).toBe(true);
  const vaultId = vaultResult.data!.id;

  const folderResult = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.FOLDER_CREATE, {
    parentId: null,
    name: 'History Folder',
  });
  expect(folderResult.success).toBe(true);

  return { vaultId, folderId: folderResult.data!.id };
}

async function createItem(folderId: string, password: string): Promise<ItemDecrypted> {
  const result = await invokeIpc<IpcResult<ItemDecrypted>>(IPC_CHANNELS.ITEM_CREATE, {
    folderId,
    title: 'History Flow Item',
    username: 'user@example.com',
    password,
    url: 'https://example.com',
    notes: 'notes',
    emoji: null,
  });
  expect(result.success).toBe(true);
  return result.data!;
}

async function updatePassword(itemId: string, password: string): Promise<void> {
  // ITEM_UPDATE receives a flat payload ({ id, ...fields }) via preload.
  const result = await invokeIpc<IpcResult<ItemDecrypted>>(IPC_CHANNELS.ITEM_UPDATE, {
    id: itemId,
    password,
  });
  expect(result.success).toBe(true);
}

async function getItem(itemId: string): Promise<ItemDecrypted> {
  const result = await invokeIpc<IpcResult<ItemDecrypted>>(IPC_CHANNELS.ITEM_GET_BY_ID, {
    id: itemId,
  });
  expect(result.success).toBe(true);
  return result.data!;
}

async function getHistoryEntries(itemId: string): Promise<PasswordHistoryEntryDecrypted[]> {
  const result = await invokeIpc<IpcResult<PasswordHistoryEntryDecrypted[]>>(
    IPC_CHANNELS.ITEM_GET_PASSWORD_HISTORY,
    { itemId },
  );
  expect(result.success).toBe(true);
  return result.data ?? [];
}

async function getHistoryPasswords(itemId: string): Promise<string[]> {
  const entries = await getHistoryEntries(itemId);
  return entries.map((e) => e.password);
}

function backdatePasswordUpdatedAt(itemId: string, timestamp: number): void {
  const db = getDatabase();
  if (!db) throw new Error('Database not available');
  db.run('UPDATE items SET password_updated_at = ? WHERE id = ?', [timestamp, itemId]);
}

describe('Fase 2: Password history flow (integration)', () => {
  beforeAll(async () => {
    registerAuthHandlers();
    registerVaultHandlers();
    registerItemHandlers();
    registerFolderHandlers();
    registerImportHandlers();
    await initializeSqlJs();
  });

  afterAll(() => {
    closeDatabase();
    clearKeys();
  });

  beforeEach(() => {
    resetTestData();
  });

  it('captures previous passwords on update, debounces bursts, restores and clears history', async () => {
    const { folderId } = await createVaultAndFolder();
    const item = await createItem(folderId, 'Alpha!Pass123');
    expect(item.passwordUpdatedAt).toBeTruthy();

    // Simulate a password that was set a minute ago so the first archive
    // is not swallowed by the 5s debounce guard.
    const t0 = Date.now() - 60000;
    backdatePasswordUpdatedAt(item.id, t0);

    await updatePassword(item.id, 'Bravo!Pass123');
    expect(await getHistoryPasswords(item.id)).toEqual(['Alpha!Pass123']);

    let current = await getItem(item.id);
    expect(current.password).toBe('Bravo!Pass123');
    expect(current.passwordUpdatedAt).not.toBeNull();
    expect(current.passwordUpdatedAt!).toBeGreaterThan(t0);

    // Re-saving the same password must not create a duplicate entry.
    await updatePassword(item.id, 'Bravo!Pass123');
    expect(await getHistoryPasswords(item.id)).toEqual(['Alpha!Pass123']);

    // Second genuine change archives Bravo (latest entry is old enough).
    await updatePassword(item.id, 'Charlie!Pass123');
    expect(await getHistoryPasswords(item.id)).toEqual(['Bravo!Pass123', 'Alpha!Pass123']);

    // Immediate third change is debounced: Charlie is not archived.
    await updatePassword(item.id, 'Delta!Pass123');
    expect(await getHistoryPasswords(item.id)).toEqual(['Bravo!Pass123', 'Alpha!Pass123']);
    current = await getItem(item.id);
    expect(current.password).toBe('Delta!Pass123');

    // Simulate >5s elapsing since the last archive (the debounce guard
    // compares against the newest entry's changedAt), then the next
    // change archives Delta again.
    const db = getDatabase();
    if (!db) throw new Error('Database not available');
    db.run('UPDATE item_password_history SET changed_at = changed_at - 60000 WHERE item_id = ?', [
      item.id,
    ]);
    await updatePassword(item.id, 'Echo!Pass123');
    expect(await getHistoryPasswords(item.id)).toEqual([
      'Delta!Pass123',
      'Bravo!Pass123',
      'Alpha!Pass123',
    ]);

    // Restore Alpha: current password (Echo) is archived, Alpha becomes
    // current and its history entry is consumed.
    const entries = await getHistoryEntries(item.id);
    const alphaEntry = entries.find((e) => e.password === 'Alpha!Pass123');
    expect(alphaEntry).toBeDefined();

    const restoreResult = await invokeIpc<IpcResult<ItemDecrypted>>(
      IPC_CHANNELS.ITEM_RESTORE_PASSWORD_HISTORY,
      { itemId: item.id, historyId: alphaEntry!.id },
    );
    expect(restoreResult.success).toBe(true);
    expect(restoreResult.data!.password).toBe('Alpha!Pass123');

    current = await getItem(item.id);
    expect(current.password).toBe('Alpha!Pass123');
    expect(current.passwordUpdatedAt).toBeGreaterThan(Date.now() - 5000);

    const afterRestore = await getHistoryPasswords(item.id);
    expect(afterRestore).not.toContain('Alpha!Pass123');
    expect(afterRestore).toContain('Echo!Pass123');
    expect(afterRestore).toHaveLength(3);

    // Clear history removes every archived password.
    const clearResult = await invokeIpc<IpcResult>(IPC_CHANNELS.ITEM_CLEAR_PASSWORD_HISTORY, {
      itemId: item.id,
    });
    expect(clearResult.success).toBe(true);
    expect(await getHistoryPasswords(item.id)).toEqual([]);
  }, 30000);

  it('re-encrypts password history on AUTH_CHANGE_PASSWORD master password change', async () => {
    const { vaultId, folderId } = await createVaultAndFolder();
    const item = await createItem(folderId, 'Alpha!Pass123');
    backdatePasswordUpdatedAt(item.id, Date.now() - 60000);
    await updatePassword(item.id, 'Bravo!Pass123');
    expect(await getHistoryPasswords(item.id)).toEqual(['Alpha!Pass123']);

    const beforeCiphertext = historyRepo.getByItemId(item.id)[0].passwordEncrypted;

    const changeResult = await invokeIpc<IpcResult>(IPC_CHANNELS.AUTH_CHANGE_PASSWORD, {
      vaultId,
      oldPassword: MASTER_PASSWORD,
      newPassword: NEW_MASTER_PASSWORD,
    });
    expect(changeResult.success, changeResult.error).toBe(true);

    const afterCiphertext = historyRepo.getByItemId(item.id)[0].passwordEncrypted;
    // Ciphertext must have been rewritten under the new key (fresh IV).
    // Fase 1 envelope: password change is O(1) re-wrap; DEK (and thus
    // item ciphertexts) are unchanged.
    expect(Buffer.from(afterCiphertext).equals(Buffer.from(beforeCiphertext))).toBe(true);
    expect(decryptString(Buffer.from(afterCiphertext), getMasterKey()!)).toBe('Alpha!Pass123');

    // And the full IPC surface still decrypts correctly with the new key.
    expect(await getHistoryPasswords(item.id)).toEqual(['Alpha!Pass123']);
    const current = await getItem(item.id);
    expect(current.password).toBe('Bravo!Pass123');
  }, 30000);

  it('preserves passwordUpdatedAt and history across trash delete/restore', async () => {
    const { folderId } = await createVaultAndFolder();
    const item = await createItem(folderId, 'Alpha!Pass123');
    backdatePasswordUpdatedAt(item.id, Date.now() - 60000);
    await updatePassword(item.id, 'Bravo!Pass123');

    const before = await getItem(item.id);
    const passwordUpdatedAtBefore = before.passwordUpdatedAt;
    expect(passwordUpdatedAtBefore).toBeTruthy();

    const deleteResult = await invokeIpc<IpcResult>(IPC_CHANNELS.ITEM_DELETE, { id: item.id });
    expect(deleteResult.success).toBe(true);
    expect(itemRepo.getById(item.id)).toBeNull();
    expect(historyRepo.getByItemId(item.id)).toEqual([]);

    const restoreResult = await invokeIpc<IpcResult>(IPC_CHANNELS.ITEM_RESTORE, { id: item.id });
    expect(restoreResult.success).toBe(true);

    const after = await getItem(item.id);
    expect(after.password).toBe('Bravo!Pass123');
    expect(after.passwordUpdatedAt).toBe(passwordUpdatedAtBefore);
    expect(await getHistoryPasswords(item.id)).toEqual(['Alpha!Pass123']);
  }, 30000);

  it('preserves passwordUpdatedAt and history across encrypted .spm export/import', async () => {
    const { folderId } = await createVaultAndFolder();
    const item = await createItem(folderId, 'Alpha!Pass123');
    const t0 = Date.now() - 60000;
    backdatePasswordUpdatedAt(item.id, t0);
    await updatePassword(item.id, 'Bravo!Pass123');

    const before = await getItem(item.id);
    const passwordUpdatedAtBefore = before.passwordUpdatedAt;
    expect(passwordUpdatedAtBefore).toBeTruthy();
    const historyBefore = await getHistoryEntries(item.id);
    expect(historyBefore).toHaveLength(1);
    expect(historyBefore[0].password).toBe('Alpha!Pass123');

    const payload = buildEncryptedPayload();
    expect(payload.items).toHaveLength(1);
    const exportedItem = payload.items[0];
    expect(exportedItem.passwordUpdatedAt).toBe(passwordUpdatedAtBefore);
    expect(exportedItem.passwordHistory).toHaveLength(1);
    expect(exportedItem.passwordHistory![0].changedAt).toBe(historyBefore[0].changedAt);

    const sessionKey = getMasterKey()!;
    const serialized = serializeEncryptedExport(payload, sessionKey);
    const content = JSON.stringify(serialized);

    // Simulate importing into a fresh target: permanently remove the item.
    itemRepo.delete(item.id);
    expect(itemRepo.getById(item.id)).toBeNull();

    const parsed = new EncryptedJsonImporter().parse(content);
    expect(parsed.items).toHaveLength(1);
    expect(parsed.items[0].password).toBe('Bravo!Pass123');
    expect(parsed.items[0].passwordUpdatedAt).toBe(passwordUpdatedAtBefore);
    expect(parsed.items[0].passwordHistory).toHaveLength(1);
    expect(parsed.items[0].passwordHistory![0].password).toBe('Alpha!Pass123');
    expect(parsed.items[0].passwordHistory![0].changedAt).toBe(historyBefore[0].changedAt);

    const commitResult = await invokeIpc<
      IpcResult<{ importedCount: number; replacedCount: number }>
    >(IPC_CHANNELS.IMPORT_COMMIT, {
      payload: parsed,
      resolutionMap: {
        items: [],
        globalResolution: 'skip',
        perItemResolutions: {},
      },
    });
    expect(commitResult.success).toBe(true);
    expect(commitResult.data!.importedCount).toBe(1);

    const imported = itemRepo.getAll().find((i) => i.title === item.title);
    expect(imported).toBeDefined();
    expect(decryptString(Buffer.from(imported!.passwordEncrypted!), getMasterKey()!)).toBe(
      'Bravo!Pass123',
    );
    expect(imported!.passwordUpdatedAt).toBe(passwordUpdatedAtBefore);

    const importedHistory = historyRepo.getByItemId(imported!.id);
    expect(importedHistory).toHaveLength(1);
    expect(importedHistory[0].changedAt).toBe(historyBefore[0].changedAt);
    expect(decryptString(Buffer.from(importedHistory[0].passwordEncrypted), getMasterKey()!)).toBe(
      'Alpha!Pass123',
    );
  }, 30000);
});
