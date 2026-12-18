import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import { registerAuthHandlers, clearKeys } from '@main/ipc/authHandlers';
import { registerVaultHandlers } from '@main/ipc/vaultHandlers';
import { registerItemHandlers } from '@main/ipc/itemHandlers';
import { registerFolderHandlers } from '@main/ipc/folderHandlers';
import { registerFileHandlers } from '@main/ipc/fileHandlers';
import { registerTrashHandlers } from '@main/ipc/trashHandlers';
import { closeDatabase, initializeSqlJs, getDatabase } from '@main/database/connection';
import { invalidateRegistryCache } from '@main/file-system/vaultRegistry';
import { ItemRepository } from '@main/database/repositories/ItemRepository';
import { TrashRepository } from '@main/database/repositories/TrashRepository';
import { clearSearchIndex, getSearchIndexSize } from '@main/services/searchIndexService';
import type { TrashEntryView } from '@shared/types';

const testDataDir = join(process.cwd(), 'test-data', 'trash-lifecycle-flow');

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

interface IpcResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
}

async function invokeIpc<T>(channel: string, ...args: unknown[]): Promise<T> {
  const handler = ipcHandlers.get(channel);
  if (!handler) throw new Error(`No IPC handler registered for channel: ${channel}`);
  return handler(null, ...args) as T;
}

const itemRepo = new ItemRepository();
const trashRepo = new TrashRepository();
const MASTER_PASSWORD = 'Trash!Lifecycle2026#Master';

function resetTestData(): void {
  try {
    closeDatabase();
  } catch {
    // ignore
  }
  clearKeys();
  clearSearchIndex();
  invalidateRegistryCache();
  if (existsSync(testDataDir)) {
    rmSync(testDataDir, { recursive: true, force: true });
  }
  mkdirSync(join(testDataDir, 'vaults'), { recursive: true });
  mkdirSync(join(testDataDir, 'vault-auth'), { recursive: true });
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe('Trash lifecycle flow (Fase 1)', () => {
  beforeAll(async () => {
    registerAuthHandlers();
    registerVaultHandlers();
    registerFolderHandlers();
    registerItemHandlers();
    registerFileHandlers();
    registerTrashHandlers();
    await initializeSqlJs();
  });

  afterAll(() => {
    try {
      closeDatabase();
    } catch {
      // ignore
    }
    clearKeys();
    clearSearchIndex();
    invalidateRegistryCache();
    rmSync(testDataDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    resetTestData();
  });

  it('delete → trash:get → restore → search index → expired → unlock auto-purge cleans DB and blob', async () => {
    const vaultResult = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.VAULT_CREATE, {
      name: 'Trash Flow Vault',
      masterPassword: MASTER_PASSWORD,
    });
    expect(vaultResult.success, vaultResult.error).toBe(true);
    const vaultId = vaultResult.data!.id;

    const folderResult = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.FOLDER_CREATE, {
      parentId: null,
      name: 'Accounts',
    });
    expect(folderResult.success, folderResult.error).toBe(true);
    const folderId = folderResult.data!.id;

    const created = await invokeIpc<IpcResult<{ id: string; title: string }>>(
      IPC_CHANNELS.ITEM_CREATE,
      {
        folderId,
        title: 'Trash Flow Item',
        username: 'flow@example.com',
        password: 'FlowSecret!Pass2026',
      },
    );
    expect(created.success, created.error).toBe(true);
    const itemId = created.data!.id;

    // Attach a file so there is an encrypted blob on disk.
    const sourceFile = join(testDataDir, 'source.txt');
    writeFileSync(sourceFile, 'attachment blob content for trash flow', 'utf-8');
    const attachResult = await invokeIpc<IpcResult<{ id: string; storagePath: string }>>(
      IPC_CHANNELS.FILE_ATTACH,
      { itemId, filePath: sourceFile },
    );
    expect(attachResult.success, attachResult.error).toBe(true);
    const attachment = attachResult.data!;
    expect(existsSync(attachment.storagePath)).toBe(true);

    // --- Delete → trash:get ---
    const deleteResult = await invokeIpc<IpcResult>(IPC_CHANNELS.ITEM_DELETE, { id: itemId });
    expect(deleteResult.success, deleteResult.error).toBe(true);
    expect(itemRepo.getById(itemId)).toBeNull();
    expect(trashRepo.getAll()).toHaveLength(1);

    const trashGet = await invokeIpc<IpcResult<TrashEntryView[]>>(IPC_CHANNELS.TRASH_GET);
    expect(trashGet.success, trashGet.error).toBe(true);
    expect(trashGet.data).toHaveLength(1);
    expect(trashGet.data![0].title).toBe('Trash Flow Item');
    expect(trashGet.data![0].subtitle).toBe('flow@example.com');
    // Zero secret leak in the list payload.
    const payload = JSON.stringify(trashGet.data);
    expect(payload).not.toContain('FlowSecret!Pass2026');
    expect(payload).not.toContain('dataEncrypted');

    // --- Restore → search index active ---
    const restoreResult = await invokeIpc<IpcResult<unknown>>(IPC_CHANNELS.TRASH_RESTORE, {
      originalId: itemId,
      originalType: 'item',
    });
    expect(restoreResult.success, restoreResult.error).toBe(true);
    const restoredItem = itemRepo.getById(itemId)!;
    expect(restoredItem).not.toBeNull();
    expect(restoredItem.folderId).toBe(folderId);
    expect(getSearchIndexSize()).toBe(1);
    expect(trashRepo.getAll()).toHaveLength(0);

    // Attachment record is restored along with the item.
    const filesAfterRestore = await invokeIpc<IpcResult<Array<{ id: string }>>>(
      IPC_CHANNELS.FILE_GET_BY_ITEM,
      { itemId },
    );
    expect(filesAfterRestore.success).toBe(true);
    expect(filesAfterRestore.data).toHaveLength(1);
    expect(existsSync(attachment.storagePath)).toBe(true);

    // --- Delete again, simulate expired deleted_at ---
    const deleteAgain = await invokeIpc<IpcResult>(IPC_CHANNELS.ITEM_DELETE, { id: itemId });
    expect(deleteAgain.success, deleteAgain.error).toBe(true);
    const db = getDatabase()!;
    const expiredAt = Date.now() - 45 * 24 * 60 * 60 * 1000;
    db.run('UPDATE trash SET deleted_at = ? WHERE original_id = ?', [expiredAt, itemId]);
    expect(trashRepo.getAll()).toHaveLength(1);

    // --- Lock + unlock → non-blocking auto-purge removes trash row and blob ---
    const lockResult = await invokeIpc<IpcResult>(IPC_CHANNELS.AUTH_LOCK);
    expect(lockResult.success).toBe(true);
    const unlockResult = await invokeIpc<IpcResult>(IPC_CHANNELS.AUTH_UNLOCK, {
      masterPassword: MASTER_PASSWORD,
      vaultId,
    });
    expect(unlockResult.success, unlockResult.error).toBe(true);

    await waitFor(() => trashRepo.getAll().length === 0);
    expect(trashRepo.getAll()).toHaveLength(0);
    expect(existsSync(attachment.storagePath)).toBe(false);
    expect(itemRepo.getById(itemId)).toBeNull();
  });
});
