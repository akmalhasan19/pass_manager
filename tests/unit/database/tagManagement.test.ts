import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { Database as SqlJsDatabase } from 'sql.js';
import { createTestDatabase, destroyTestDatabase } from '../../helpers/testDatabase';
import { IPC_CHANNELS } from '@shared/ipcChannels';

const hoisted = vi.hoisted(() => ({
  handlers: new Map<string, (_event: unknown, ...args: unknown[]) => unknown>(),
  db: null as SqlJsDatabase | null,
  dbOpen: true,
  key: Buffer.alloc(32, 7),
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
  saveDatabase: vi.fn(() => {
    hoisted.saveCount += 1;
  }),
}));

vi.mock('@main/services/searchIndexService', () => ({
  upsertIndexedItem: (itemId: string) => {
    hoisted.upserted.push(itemId);
  },
  removeIndexedItem: vi.fn(),
}));

import { registerItemHandlers } from '@main/ipc/itemHandlers';
import { TagRepository } from '@main/database/repositories/TagRepository';
import { FolderRepository } from '@main/database/repositories/FolderRepository';
import { ItemRepository } from '@main/database/repositories/ItemRepository';
import { FileAttachmentRepository } from '@main/database/repositories/FileAttachmentRepository';

interface IpcResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
}

const tagRepo = new TagRepository();
const folderRepo = new FolderRepository();
const itemRepo = new ItemRepository();
const attachmentRepo = new FileAttachmentRepository();

function clearTables(db: SqlJsDatabase): void {
  db.run('DELETE FROM item_password_history');
  db.run('DELETE FROM item_custom_fields');
  db.run('DELETE FROM item_tags');
  db.run('DELETE FROM attachments');
  db.run('DELETE FROM items');
  db.run('DELETE FROM trash');
  db.run('DELETE FROM tags');
  db.run('DELETE FROM folders');
  db.run("DELETE FROM settings WHERE key != 'schema_version'");
}

describe('TagRepository.update & tag IP handlers (Fase 2)', () => {
  let db: SqlJsDatabase;

  beforeAll(async () => {
    db = await createTestDatabase();
    hoisted.db = db;
    registerItemHandlers();
  });

  afterAll(() => {
    hoisted.db = null;
    destroyTestDatabase();
  });

  beforeEach(() => {
    clearTables(db);
    hoisted.upserted = [];
    hoisted.saveCount = 0;
    hoisted.dbOpen = true;
  });

  it('renames a tag with trimmed name', () => {
    const tag = tagRepo.create('work');
    const updated = tagRepo.update(tag.id, { name: '  Work Projects  ' });
    expect(updated.name).toBe('Work Projects');
    expect(updated.color).toBe(tag.color);
    expect(tagRepo.getById(tag.id)?.name).toBe('Work Projects');
  });

  it('recolors a tag with a valid hex color', () => {
    const tag = tagRepo.create('work');
    const updated = tagRepo.update(tag.id, { color: '#22c55e' });
    expect(updated.color).toBe('#22c55e');
    expect(updated.name).toBe('work');
  });

  it('rejects a duplicate tag name case-insensitively', () => {
    tagRepo.create('Work');
    const other = tagRepo.create('Personal');
    expect(() => tagRepo.update(other.id, { name: 'wOrK' })).toThrow(/already exists/i);
  });

  it('allows renaming a tag to its own name with different casing', () => {
    const tag = tagRepo.create('Work');
    const updated = tagRepo.update(tag.id, { name: 'WORK' });
    expect(updated.name).toBe('WORK');
  });

  it('rejects invalid hex colors', () => {
    const tag = tagRepo.create('work');
    for (const color of ['red', '#fff', '#12345g', 'javascript:alert(1)', '']) {
      expect(() => tagRepo.update(tag.id, { color })).toThrow(/hex color/i);
    }
    expect(tagRepo.getById(tag.id)?.color).toBe('#6366f1');
  });

  it('rejects empty and too-long names', () => {
    const tag = tagRepo.create('work');
    expect(() => tagRepo.update(tag.id, { name: '   ' })).toThrow(/required/i);
    expect(() => tagRepo.update(tag.id, { name: 'a'.repeat(51) })).toThrow(/50 characters/i);
  });

  it('throws when the tag does not exist', () => {
    expect(() => tagRepo.update('missing-tag', { name: 'x' })).toThrow(/not found/i);
  });

  it('TAG_UPDATE persists, saves the DB, and refreshes the search index for tagged items', () => {
    const folder = folderRepo.create(null, 'Folder');
    const item = itemRepo.create(folder.id, { title: 'Account' });
    const tag = tagRepo.create('work');
    tagRepo.attachToItem(item.id, tag.id);

    const handler = hoisted.handlers.get(IPC_CHANNELS.TAG_UPDATE);
    expect(handler).toBeDefined();
    const result = handler!(null, { id: tag.id, name: 'Work', color: '#3b82f6' }) as {
      id: string;
      name: string;
      color: string;
    };

    expect(result.name).toBe('Work');
    expect(result.color).toBe('#3b82f6');
    expect(tagRepo.getById(tag.id)).toMatchObject({ name: 'Work', color: '#3b82f6' });
    expect(hoisted.saveCount).toBe(1);
    expect(hoisted.upserted).toContain(item.id);
  });

  it('TAG_UPDATE throws when the database is closed', () => {
    hoisted.dbOpen = false;
    const handler = hoisted.handlers.get(IPC_CHANNELS.TAG_UPDATE)!;
    expect(() => handler(null, { id: 'tag-1', name: 'x' })).toThrow(/not open/i);
  });

  it('ITEM_GET_ATTACHMENT_ITEM_IDS returns distinct item IDs with attachments', () => {
    const folder = folderRepo.create(null, 'Folder');
    const itemA = itemRepo.create(folder.id, { title: 'A' });
    const itemB = itemRepo.create(folder.id, { title: 'B' });
    attachmentRepo.create(itemA.id, null, 'a.txt', 'text/plain', 1, '/store/a.txt');
    attachmentRepo.create(itemA.id, null, 'a2.txt', 'text/plain', 1, '/store/a2.txt');
    attachmentRepo.create(itemB.id, null, 'b.txt', 'text/plain', 1, '/store/b.txt');
    attachmentRepo.create(null, folder.id, 'f.txt', 'text/plain', 1, '/store/f.txt');

    const handler = hoisted.handlers.get(IPC_CHANNELS.ITEM_GET_ATTACHMENT_ITEM_IDS);
    expect(handler).toBeDefined();
    const result = handler!(null) as IpcResult<string[]>;

    expect(result.success).toBe(true);
    expect(result.data).toHaveLength(2);
    expect(result.data).toContain(itemA.id);
    expect(result.data).toContain(itemB.id);
  });
});
