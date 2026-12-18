import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { Database as SqlJsDatabase } from 'sql.js';
import { createTestDatabase, destroyTestDatabase } from '../../helpers/testDatabase';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import { registerItemHandlers } from '@main/ipc/itemHandlers';
import { FolderRepository } from '@main/database/repositories/FolderRepository';
import { ItemRepository } from '@main/database/repositories/ItemRepository';
import { TagRepository } from '@main/database/repositories/TagRepository';
import { TrashRepository } from '@main/database/repositories/TrashRepository';
import type { BulkOperationResult } from '@shared/types';

const { getTestDb, setTestDb, saveDatabaseMock, upsertIndexedItemMock, removeIndexedItemMock } =
  vi.hoisted(() => {
    let db: SqlJsDatabase | null = null;
    return {
      getTestDb: () => db,
      setTestDb: (d: SqlJsDatabase | null) => {
        db = d;
      },
      saveDatabaseMock: vi.fn(),
      upsertIndexedItemMock: vi.fn(),
      removeIndexedItemMock: vi.fn(),
    };
  });

vi.mock('electron', () => ({
  app: { getPath: () => process.cwd(), getAppPath: () => process.cwd() },
  ipcMain: {
    handle: (channel: string, handler: (_event: unknown, ...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, handler);
    },
    on: vi.fn(),
    once: vi.fn(),
    removeHandler: vi.fn(),
    removeAllListeners: vi.fn(),
  },
  BrowserWindow: { getFocusedWindow: vi.fn(() => null), getAllWindows: vi.fn(() => []) },
}));

vi.mock('@main/database/connection', () => ({
  getDatabase: () => getTestDb(),
  isDatabaseOpen: () => getTestDb() !== null,
  initializeSqlJs: vi.fn().mockResolvedValue(undefined),
  saveDatabase: saveDatabaseMock,
  closeDatabase: vi.fn(),
  openDatabase: vi.fn(),
}));

vi.mock('@main/ipc/authHandlers', () => ({
  getMasterKey: () => Buffer.from('0123456789abcdef0123456789abcdef', 'utf-8'),
}));

vi.mock('@main/services/searchIndexService', () => ({
  upsertIndexedItem: upsertIndexedItemMock,
  removeIndexedItem: removeIndexedItemMock,
}));

const ipcHandlers = new Map<string, (_event: unknown, ...args: unknown[]) => unknown>();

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

const folderRepo = new FolderRepository();
const itemRepo = new ItemRepository();
const tagRepo = new TagRepository();
const trashRepo = new TrashRepository();

const encryptedBlob = new Uint8Array([1, 2, 3, 4, 5]) as unknown as ArrayBuffer;

function clearTables(db: SqlJsDatabase): void {
  db.run('DELETE FROM trash');
  db.run('DELETE FROM item_tags');
  db.run('DELETE FROM items');
  db.run('DELETE FROM tags');
  db.run('DELETE FROM folders');
}

describe('Bulk item operations (Fase 3)', () => {
  let db: SqlJsDatabase;

  beforeAll(async () => {
    db = await createTestDatabase();
    setTestDb(db);
    registerItemHandlers();
  });

  afterAll(() => {
    setTestDb(null);
    destroyTestDatabase();
  });

  beforeEach(() => {
    clearTables(db);
    saveDatabaseMock.mockClear();
    upsertIndexedItemMock.mockClear();
    removeIndexedItemMock.mockClear();
  });

  it('rejects empty, malformed, and over-cap batches', async () => {
    const folder = folderRepo.create(null, 'F');
    const item = itemRepo.create(folder.id, { title: 'One' });

    const empty = await invokeIpc<IpcResult<BulkOperationResult>>(
      IPC_CHANNELS.ITEM_BULK_TOGGLE_FAVORITE,
      { itemIds: [], isFavorite: true },
    );
    expect(empty.success).toBe(false);

    const malformed = await invokeIpc<IpcResult<BulkOperationResult>>(
      IPC_CHANNELS.ITEM_BULK_DELETE,
      { itemIds: [item.id, 'bad id!'] },
    );
    expect(malformed.success).toBe(false);

    const tooMany = Array.from({ length: 501 }, (_, i) => `item-${i}`);
    const overCap = await invokeIpc<IpcResult<BulkOperationResult>>(
      IPC_CHANNELS.ITEM_BULK_TOGGLE_FAVORITE,
      { itemIds: tooMany, isFavorite: true },
    );
    expect(overCap.success).toBe(false);
    expect(overCap.error).toMatch(/500/);
    expect(saveDatabaseMock).not.toHaveBeenCalled();
  });

  it('bulkMove handles partial duplicate-title failures and saves once', async () => {
    const source = folderRepo.create(null, 'Source');
    const target = folderRepo.create(null, 'Target');

    const moveA = itemRepo.create(source.id, {
      title: 'Alpha',
      passwordEncrypted: encryptedBlob,
      passwordUpdatedAt: 1234,
    });
    const moveB = itemRepo.create(source.id, { title: 'Beta' });
    const already = itemRepo.create(target.id, { title: 'Existing' });
    itemRepo.create(target.id, { title: 'Beta' });

    const result = await invokeIpc<IpcResult<BulkOperationResult>>(IPC_CHANNELS.ITEM_BULK_MOVE, {
      itemIds: [moveA.id, moveA.id, moveB.id, already.id, 'missing-item'],
      targetFolderId: target.id,
    });

    expect(result.success, result.error).toBe(true);
    expect(result.data!.succeededIds.sort()).toEqual([moveA.id, already.id].sort());
    expect(result.data!.failed).toEqual(
      expect.arrayContaining([
        { itemId: moveB.id, reason: 'DUPLICATE_TITLE' },
        { itemId: 'missing-item', reason: 'ITEM_NOT_FOUND' },
      ]),
    );

    const movedA = itemRepo.getById(moveA.id)!;
    expect(movedA.folderId).toBe(target.id);
    // Move must not alter the password-change audit timestamp.
    expect(movedA.passwordUpdatedAt).toBe(1234);
    expect(itemRepo.getById(moveB.id)!.folderId).toBe(source.id);
    expect(saveDatabaseMock).toHaveBeenCalledTimes(1);
    expect(upsertIndexedItemMock).toHaveBeenCalledTimes(2);
  });

  it('bulkDelete archives items to Trash and can be restored', async () => {
    const folder = folderRepo.create(null, 'F');
    const a = itemRepo.create(folder.id, { title: 'A' });
    const b = itemRepo.create(folder.id, { title: 'B' });

    const result = await invokeIpc<IpcResult<BulkOperationResult>>(IPC_CHANNELS.ITEM_BULK_DELETE, {
      itemIds: [a.id, b.id, 'missing-item'],
    });

    expect(result.success, result.error).toBe(true);
    expect(result.data!.succeededIds.sort()).toEqual([a.id, b.id].sort());
    expect(result.data!.failed).toEqual([{ itemId: 'missing-item', reason: 'ITEM_NOT_FOUND' }]);
    expect(itemRepo.getById(a.id)).toBeNull();
    expect(itemRepo.getById(b.id)).toBeNull();
    expect(trashRepo.getAll()).toHaveLength(2);
    expect(saveDatabaseMock).toHaveBeenCalledTimes(1);
    expect(removeIndexedItemMock).toHaveBeenCalledTimes(2);

    const restore = await invokeIpc<IpcResult<{ id: string; title: string }>>(
      IPC_CHANNELS.ITEM_RESTORE,
      { id: a.id },
    );
    expect(restore.success, restore.error).toBe(true);
    expect(restore.data!.title).toBe('A');
    expect(itemRepo.getById(a.id)!.title).toBe('A');
    expect(trashRepo.getAll()).toHaveLength(1);
  });

  it('bulkAttachTag is idempotent and bulkDetachTag removes the relation', async () => {
    const folder = folderRepo.create(null, 'F');
    const a = itemRepo.create(folder.id, { title: 'A' });
    const b = itemRepo.create(folder.id, { title: 'B' });
    const tag = tagRepo.create('work', '#ef4444');

    const firstAttach = await invokeIpc<IpcResult<BulkOperationResult>>(
      IPC_CHANNELS.ITEM_BULK_ATTACH_TAG,
      { itemIds: [a.id, b.id], tagId: tag.id },
    );
    expect(firstAttach.success, firstAttach.error).toBe(true);
    expect(firstAttach.data!.succeededIds.sort()).toEqual([a.id, b.id].sort());
    expect(tagRepo.getByItem(a.id)).toHaveLength(1);
    expect(tagRepo.getByItem(b.id)).toHaveLength(1);
    expect(saveDatabaseMock).toHaveBeenCalledTimes(1);

    // Re-attaching the same tag is idempotent.
    const secondAttach = await invokeIpc<IpcResult<BulkOperationResult>>(
      IPC_CHANNELS.ITEM_BULK_ATTACH_TAG,
      { itemIds: [a.id, b.id], tagId: tag.id },
    );
    expect(secondAttach.success).toBe(true);
    expect(tagRepo.getByItem(a.id)).toHaveLength(1);
    expect(tagRepo.getByItem(b.id)).toHaveLength(1);

    const unknownTag = await invokeIpc<IpcResult<BulkOperationResult>>(
      IPC_CHANNELS.ITEM_BULK_ATTACH_TAG,
      { itemIds: [a.id], tagId: 'missing-tag' },
    );
    expect(unknownTag.success).toBe(false);

    saveDatabaseMock.mockClear();
    const detach = await invokeIpc<IpcResult<BulkOperationResult>>(
      IPC_CHANNELS.ITEM_BULK_DETACH_TAG,
      { itemIds: [a.id], tagId: tag.id },
    );
    expect(detach.success, detach.error).toBe(true);
    expect(tagRepo.getByItem(a.id)).toHaveLength(0);
    expect(tagRepo.getByItem(b.id)).toHaveLength(1);
    expect(saveDatabaseMock).toHaveBeenCalledTimes(1);
  });

  it('bulkToggleFavorite updates favorites and syncs the index', async () => {
    const folder = folderRepo.create(null, 'F');
    const a = itemRepo.create(folder.id, { title: 'A' });
    const b = itemRepo.create(folder.id, { title: 'B' });

    const on = await invokeIpc<IpcResult<BulkOperationResult>>(
      IPC_CHANNELS.ITEM_BULK_TOGGLE_FAVORITE,
      { itemIds: [a.id, b.id], isFavorite: true },
    );
    expect(on.success, on.error).toBe(true);
    expect(itemRepo.getById(a.id)!.isFavorite).toBe(true);
    expect(itemRepo.getById(b.id)!.isFavorite).toBe(true);
    expect(saveDatabaseMock).toHaveBeenCalledTimes(1);
    expect(upsertIndexedItemMock).toHaveBeenCalledTimes(2);

    saveDatabaseMock.mockClear();
    const off = await invokeIpc<IpcResult<BulkOperationResult>>(
      IPC_CHANNELS.ITEM_BULK_TOGGLE_FAVORITE,
      { itemIds: [a.id], isFavorite: false },
    );
    expect(off.success, off.error).toBe(true);
    expect(itemRepo.getById(a.id)!.isFavorite).toBe(false);
    expect(itemRepo.getById(b.id)!.isFavorite).toBe(true);
    expect(saveDatabaseMock).toHaveBeenCalledTimes(1);
  });
});
