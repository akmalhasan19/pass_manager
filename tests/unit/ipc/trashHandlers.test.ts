import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import type { Database as SqlJsDatabase } from 'sql.js';
import { createTestDatabase, destroyTestDatabase } from '../../helpers/testDatabase';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import { TRASH_RESTORE_FALLBACK_FOLDER_NAME } from '@shared/constants';
import type { TrashEntryView, TrashPurgeResult } from '@shared/types';
import { encryptString } from '@main/crypto/encryption';

const hoisted = vi.hoisted(() => ({
  handlers: new Map<string, (_event: unknown, ...args: unknown[]) => unknown>(),
  db: null as SqlJsDatabase | null,
  dbOpen: true,
  key: Buffer.alloc(32, 7),
  unlinked: [] as string[],
  upserted: [] as string[],
  saveCount: 0,
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (_event: unknown, ...args: unknown[]) => unknown) => {
      hoisted.handlers.set(channel, handler);
    },
  },
  app: {
    getPath: () => process.cwd(),
  },
}));

vi.mock('@main/ipc/authHandlers', () => ({
  getMasterKey: () => hoisted.key,
}));

vi.mock('@main/database/connection', () => ({
  getDatabase: () => hoisted.db,
  isDatabaseOpen: () => hoisted.dbOpen,
  getActiveVaultId: () => 'vault-test',
  saveDatabase: vi.fn(() => {
    hoisted.saveCount += 1;
  }),
}));

vi.mock('@main/ipc/fileHandlers', () => ({
  secureOverwriteAndUnlink: (filePath: string) => {
    hoisted.unlinked.push(filePath);
  },
}));

vi.mock('@main/file-system/vaultPathResolver', () => ({
  resolveAttachmentFilePath: (_vaultId: string, storedPath: string) => storedPath,
}));

vi.mock('@main/services/searchIndexService', () => ({
  upsertIndexedItem: (itemId: string) => {
    hoisted.upserted.push(itemId);
  },
}));

import { registerTrashHandlers } from '@main/ipc/trashHandlers';
import { TrashRepository } from '@main/database/repositories/TrashRepository';
import { FolderRepository } from '@main/database/repositories/FolderRepository';
import { ItemRepository } from '@main/database/repositories/ItemRepository';
import { TagRepository } from '@main/database/repositories/TagRepository';
import { CustomFieldRepository } from '@main/database/repositories/CustomFieldRepository';
import { PasswordHistoryRepository } from '@main/database/repositories/PasswordHistoryRepository';

interface IpcResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
}

async function invokeIpc<T>(channel: string, ...args: unknown[]): Promise<T> {
  const handler = hoisted.handlers.get(channel);
  if (!handler) throw new Error(`No IPC handler registered for channel: ${channel}`);
  return handler(null, ...args) as T;
}

const trashRepo = new TrashRepository();
const folderRepo = new FolderRepository();
const itemRepo = new ItemRepository();
const tagRepo = new TagRepository();
const customFieldRepo = new CustomFieldRepository();
const historyRepo = new PasswordHistoryRepository();

function clearTables(db: SqlJsDatabase): void {
  db.run('DELETE FROM item_password_history');
  db.run('DELETE FROM item_custom_fields');
  db.run('DELETE FROM item_tags');
  db.run('DELETE FROM attachments');
  db.run('DELETE FROM items');
  db.run('DELETE FROM trash');
  db.run('DELETE FROM tags');
  db.run('DELETE FROM folders');
  db.run("UPDATE settings SET value = '30' WHERE key = 'trash_auto_purge_days'");
}

function addEncryptedTrash(
  type: 'folder' | 'item',
  originalId: string,
  parentId: string | null,
  payload: Record<string, unknown>,
): void {
  const encrypted = encryptString(JSON.stringify(payload), hoisted.key);
  trashRepo.add(type, originalId, parentId, encrypted as unknown as ArrayBuffer);
}

describe('trashHandlers (Fase 1)', () => {
  beforeAll(() => {
    registerTrashHandlers();
  });

  beforeEach(async () => {
    if (!hoisted.db) {
      hoisted.db = await createTestDatabase();
    }
    clearTables(hoisted.db);
    hoisted.dbOpen = true;
    hoisted.unlinked = [];
    hoisted.upserted = [];
    hoisted.saveCount = 0;
  });

  afterAll(() => {
    hoisted.db = null;
    destroyTestDatabase();
  });

  it('trash:get returns display metadata only and never leaks secrets', async () => {
    addEncryptedTrash('item', 'item-1', 'folder-1', {
      id: 'item-1',
      folderId: 'folder-1',
      title: 'My Bank',
      username: 'alice@example.com',
      emoji: '🏦',
      passwordEncrypted: Buffer.from('SuperSecretPassword!').toString('base64'),
      notesEncrypted: Buffer.from('private notes text').toString('base64'),
      otpSecretEncrypted: Buffer.from('JBSWY3DPEHPK3PXP').toString('base64'),
    });
    // Legacy folder-delete entry without a payload must be marked corrupted.
    trashRepo.add('item', 'item-orphan', 'folder-1', null);

    const result = await invokeIpc<IpcResult<TrashEntryView[]>>(IPC_CHANNELS.TRASH_GET);
    expect(result.success).toBe(true);
    expect(result.data).toHaveLength(2);

    const view = result.data!.find((entry) => entry.originalId === 'item-1')!;
    expect(view.title).toBe('My Bank');
    expect(view.subtitle).toBe('alice@example.com');
    expect(view.emoji).toBe('🏦');
    expect(view.isCorrupted).toBeUndefined();

    const serialized = JSON.stringify(result.data);
    expect(serialized).not.toContain('SuperSecretPassword!');
    expect(serialized).not.toContain('private notes text');
    expect(serialized).not.toContain('JBSWY3DPEHPK3PXP');
    expect(serialized).not.toContain('passwordEncrypted');
    expect(serialized).not.toContain('dataEncrypted');

    const orphan = result.data!.find((entry) => entry.originalId === 'item-orphan')!;
    expect(orphan.isCorrupted).toBe(true);
    expect(orphan.title).toBe('Item');
  });

  it('trash:restore item creates the fallback folder when the original folder is gone', async () => {
    const tag = tagRepo.create('work', '#ef4444');
    const fieldValue = encryptString('1234', hoisted.key);
    const historyEntry = encryptString('old-password', hoisted.key);

    addEncryptedTrash('item', 'item-1', 'missing-folder', {
      id: 'item-1',
      folderId: 'missing-folder',
      title: 'Recovered Item',
      username: 'bob@example.com',
      passwordEncrypted: encryptString('current-password', hoisted.key).toString('base64'),
      notesEncrypted: null,
      emoji: '🔑',
      createdAt: 1000,
      isFavorite: true,
      sortOrder: 2,
      customFields: [
        {
          label: 'PIN',
          fieldType: 'text',
          valueEncrypted: fieldValue.toString('base64'),
          sortOrder: 0,
        },
      ],
      passwordHistory: [{ passwordEncrypted: historyEntry.toString('base64'), changedAt: 500 }],
      tags: [tag.id, 'unknown-tag-id'],
      attachments: [],
    });

    const result = await invokeIpc<IpcResult<{ id: string; folderId: string }>>(
      IPC_CHANNELS.TRASH_RESTORE,
      { originalId: 'item-1', originalType: 'item' },
    );
    expect(result.success, result.error).toBe(true);

    const restored = itemRepo.getById('item-1')!;
    expect(restored).not.toBeNull();
    expect(restored.title).toBe('Recovered Item');
    expect(restored.isFavorite).toBe(true);

    const fallbackFolder = folderRepo.getById(restored.folderId)!;
    expect(fallbackFolder).not.toBeNull();
    expect(fallbackFolder.name).toBe(TRASH_RESTORE_FALLBACK_FOLDER_NAME);
    expect(fallbackFolder.parentId).toBeNull();

    expect(customFieldRepo.getByItemId('item-1')).toHaveLength(1);
    expect(historyRepo.getByItemId('item-1', 20)).toHaveLength(1);
    expect(tagRepo.getByItem('item-1').map((t) => t.id)).toEqual([tag.id]);

    expect(trashRepo.getAll()).toHaveLength(0);
    expect(hoisted.upserted).toContain('item-1');
    expect(hoisted.saveCount).toBeGreaterThan(0);
  });

  it('trash:restore folder falls back to root parent and restores descendants', async () => {
    addEncryptedTrash('folder', 'folder-parent', 'gone-parent', {
      id: 'folder-parent',
      parentId: 'gone-parent',
      name: 'Projects',
      emoji: '📁',
      coverImage: null,
      createdAt: 100,
      updatedAt: 100,
      sortOrder: 0,
    });
    addEncryptedTrash('folder', 'folder-child', 'folder-parent', {
      id: 'folder-child',
      parentId: 'folder-parent',
      name: 'Archive',
      emoji: null,
      coverImage: null,
      createdAt: 200,
      updatedAt: 200,
      sortOrder: 0,
    });

    const result = await invokeIpc<IpcResult<unknown>>(IPC_CHANNELS.TRASH_RESTORE, {
      originalId: 'folder-parent',
      originalType: 'folder',
    });
    expect(result.success, result.error).toBe(true);

    const parent = folderRepo.getById('folder-parent')!;
    expect(parent).not.toBeNull();
    expect(parent.parentId).toBeNull();
    const child = folderRepo.getById('folder-child')!;
    expect(child).not.toBeNull();
    expect(child.parentId).toBe('folder-parent');
    expect(trashRepo.getAll()).toHaveLength(0);
  });

  it('trash:permanentDelete wipes attachment rows and encrypted blobs', async () => {
    const db = hoisted.db!;
    db.run(
      `INSERT INTO folders (id, parent_id, name, created_at, updated_at, sort_order)
       VALUES ('folder-1', NULL, 'F', 1, 1, 0)`,
    );
    db.run(
      `INSERT INTO items (id, folder_id, title, created_at, updated_at)
       VALUES ('item-1', 'folder-1', 'With Attachment', 1, 1)`,
    );
    db.run(
      `INSERT INTO attachments (id, item_id, folder_id, file_name, mime_type, file_size, storage_path, created_at)
       VALUES ('att-1', 'item-1', NULL, 'secret.pdf', 'application/pdf', 10, '/blobs/row.enc', 1)`,
    );
    addEncryptedTrash('item', 'item-1', 'folder-1', {
      id: 'item-1',
      folderId: 'folder-1',
      title: 'With Attachment',
      attachments: [{ storagePath: '/blobs/snapshot.enc' }],
    });

    const entry = trashRepo.getAll()[0];
    const result = await invokeIpc<IpcResult>(IPC_CHANNELS.TRASH_PERMANENT_DELETE, {
      id: entry.id,
    });
    expect(result.success, result.error).toBe(true);
    expect(hoisted.unlinked).toContain('/blobs/row.enc');
    expect(hoisted.unlinked).toContain('/blobs/snapshot.enc');
    expect(trashRepo.getAll()).toHaveLength(0);

    const stmt = db.prepare('SELECT COUNT(*) AS count FROM attachments');
    stmt.step();
    expect((stmt.getAsObject() as { count: number }).count).toBe(0);
    stmt.free();
    expect(hoisted.saveCount).toBeGreaterThan(0);
  });

  it('trash:empty removes every entry and cleans related blobs', async () => {
    addEncryptedTrash('item', 'item-a', null, {
      id: 'item-a',
      title: 'A',
      attachments: [{ storagePath: '/blobs/a.enc' }],
    });
    addEncryptedTrash('item', 'item-b', null, {
      id: 'item-b',
      title: 'B',
      attachments: [{ storagePath: '/blobs/b.enc' }],
    });

    const result = await invokeIpc<IpcResult>(IPC_CHANNELS.TRASH_EMPTY);
    expect(result.success, result.error).toBe(true);
    expect(trashRepo.getAll()).toHaveLength(0);
    expect(hoisted.unlinked).toEqual(expect.arrayContaining(['/blobs/a.enc', '/blobs/b.enc']));
  });

  it('trash:purge removes only entries older than trash_auto_purge_days', async () => {
    const db = hoisted.db!;
    db.run("UPDATE settings SET value = '7' WHERE key = 'trash_auto_purge_days'");

    addEncryptedTrash('item', 'item-old', null, {
      id: 'item-old',
      title: 'Old',
      attachments: [{ storagePath: '/blobs/old.enc' }],
    });
    addEncryptedTrash('item', 'item-new', null, { id: 'item-new', title: 'New' });

    const eightDaysAgo = Date.now() - 8 * 24 * 60 * 60 * 1000;
    db.run('UPDATE trash SET deleted_at = ? WHERE original_id = ?', [eightDaysAgo, 'item-old']);

    const result = await invokeIpc<IpcResult<TrashPurgeResult>>(IPC_CHANNELS.TRASH_PURGE);
    expect(result.success, result.error).toBe(true);
    expect(result.data).toEqual({ purgedCount: 1, retentionDays: 7 });
    expect(trashRepo.getAll().map((e) => e.originalId)).toEqual(['item-new']);
    expect(hoisted.unlinked).toContain('/blobs/old.enc');
    expect(hoisted.saveCount).toBeGreaterThan(0);

    // Non-positive retention disables the purge entirely.
    db.run("UPDATE settings SET value = '0' WHERE key = 'trash_auto_purge_days'");
    db.run('UPDATE trash SET deleted_at = ? WHERE original_id = ?', [eightDaysAgo, 'item-new']);
    const skipped = await invokeIpc<IpcResult<TrashPurgeResult>>(IPC_CHANNELS.TRASH_PURGE);
    expect(skipped.success).toBe(true);
    expect(skipped.data).toEqual({ purgedCount: 0, retentionDays: 0 });
    expect(trashRepo.getAll()).toHaveLength(1);
  });
});
