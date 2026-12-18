import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import { registerAuthHandlers, clearKeys, getMasterKey } from '@main/ipc/authHandlers';
import { registerVaultHandlers } from '@main/ipc/vaultHandlers';
import { registerItemHandlers } from '@main/ipc/itemHandlers';
import { registerFolderHandlers } from '@main/ipc/folderHandlers';
import { closeDatabase, initializeSqlJs } from '@main/database/connection';
import { invalidateRegistryCache } from '@main/file-system/vaultRegistry';
import { ItemRepository } from '@main/database/repositories/ItemRepository';
import { TrashRepository } from '@main/database/repositories/TrashRepository';
import {
  buildSearchIndex,
  clearSearchIndex,
  getSearchIndexSize,
} from '@main/services/searchIndexService';
import type { BulkOperationResult } from '@shared/types';

const testDataDir = join(process.cwd(), 'test-data', 'bulk-operations-transaction');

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
  if (!handler) {
    throw new Error(`No IPC handler registered for channel: ${channel}`);
  }
  return handler(null, ...args) as T;
}

const itemRepo = new ItemRepository();
const trashRepo = new TrashRepository();
const MASTER_PASSWORD = 'Bulk!Ops2026#MasterPass';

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

describe('Bulk operations transaction flow (Fase 3)', () => {
  beforeAll(async () => {
    registerAuthHandlers();
    registerVaultHandlers();
    registerItemHandlers();
    registerFolderHandlers();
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

  it('bulk moves 50 items, keeps the search index consistent, then bulk deletes and restores from Trash', async () => {
    const vaultResult = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.VAULT_CREATE, {
      name: 'Bulk Vault',
      masterPassword: MASTER_PASSWORD,
    });
    expect(vaultResult.success, vaultResult.error).toBe(true);

    const sourceResult = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.FOLDER_CREATE, {
      parentId: null,
      name: 'Source',
    });
    expect(sourceResult.success, sourceResult.error).toBe(true);
    const targetResult = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.FOLDER_CREATE, {
      parentId: null,
      name: 'Target',
    });
    expect(targetResult.success, targetResult.error).toBe(true);
    const sourceId = sourceResult.data!.id;
    const targetId = targetResult.data!.id;

    const itemIds: string[] = [];
    for (let i = 0; i < 50; i++) {
      const created = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.ITEM_CREATE, {
        folderId: sourceId,
        title: `Bulk Item ${i}`,
        username: `user${i}@example.com`,
        password: `Str0ng!Pass${i}`,
      });
      expect(created.success, created.error).toBe(true);
      itemIds.push(created.data!.id);
    }

    const key = getMasterKey();
    expect(key).not.toBeNull();
    await buildSearchIndex(key!);
    expect(getSearchIndexSize()).toBe(50);

    // --- Bulk move 50 items ---
    const moveResult = await invokeIpc<IpcResult<BulkOperationResult>>(
      IPC_CHANNELS.ITEM_BULK_MOVE,
      { itemIds, targetFolderId: targetId },
    );
    expect(moveResult.success, moveResult.error).toBe(true);
    expect(moveResult.data!.succeededIds).toHaveLength(50);
    expect(moveResult.data!.failed).toHaveLength(0);

    expect(itemRepo.getByFolder(sourceId)).toHaveLength(0);
    const targetItems = itemRepo.getByFolder(targetId);
    expect(targetItems).toHaveLength(50);
    expect(new Set(targetItems.map((item) => item.id))).toEqual(new Set(itemIds));
    // Search index remains complete and in sync after the batch move.
    expect(getSearchIndexSize()).toBe(50);

    // --- Bulk delete 50 items ---
    const deleteResult = await invokeIpc<IpcResult<BulkOperationResult>>(
      IPC_CHANNELS.ITEM_BULK_DELETE,
      { itemIds },
    );
    expect(deleteResult.success, deleteResult.error).toBe(true);
    expect(deleteResult.data!.succeededIds).toHaveLength(50);
    expect(deleteResult.data!.failed).toHaveLength(0);

    expect(itemRepo.getByFolder(targetId)).toHaveLength(0);
    expect(trashRepo.getAll()).toHaveLength(50);
    expect(getSearchIndexSize()).toBe(0);

    // --- Verify one deleted item restores from Trash ---
    const restoreId = itemIds[0];
    const restoreResult = await invokeIpc<IpcResult<{ id: string; title: string }>>(
      IPC_CHANNELS.ITEM_RESTORE,
      { id: restoreId },
    );
    expect(restoreResult.success, restoreResult.error).toBe(true);
    expect(restoreResult.data!.id).toBe(restoreId);
    expect(restoreResult.data!.title).toBe('Bulk Item 0');
    expect(itemRepo.getById(restoreId)!.folderId).toBe(targetId);
    expect(trashRepo.getAll()).toHaveLength(49);
    expect(getSearchIndexSize()).toBe(1);
  });
});
