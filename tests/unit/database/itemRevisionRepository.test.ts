import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { Database as SqlJsDatabase } from 'sql.js';
import { createTestDatabase, destroyTestDatabase } from '../../helpers/testDatabase';
import { ItemRevisionRepository } from '@main/database/repositories/ItemRevisionRepository';
import { ItemRepository } from '@main/database/repositories/ItemRepository';
import { FolderRepository } from '@main/database/repositories/FolderRepository';
import { ITEM_REVISION_CONFIG } from '@shared/constants';
import type { ItemRevisionFieldKey } from '@shared/types';

let testDb: SqlJsDatabase | null = null;

vi.mock('@main/database/connection', () => ({
  getDatabase: () => testDb,
  isDatabaseOpen: () => testDb !== null,
  initializeSqlJs: vi.fn().mockResolvedValue(undefined),
  saveDatabase: vi.fn(),
  closeDatabase: vi.fn(),
  openDatabase: vi.fn(),
  runQuery: vi.fn(),
  runMany: vi.fn(),
  prepare: vi.fn(),
}));

const revisionRepo = new ItemRevisionRepository();
const itemRepo = new ItemRepository();
const folderRepo = new FolderRepository();

function fakeCiphertext(label: string): ArrayBuffer {
  // Production code stores Buffer instances (encryptString returns Buffer);
  // mirror that here because sql.js binds Uint8Array views, not raw ArrayBuffers.
  return Buffer.from(`cipher:${label}`, 'utf-8') as unknown as ArrayBuffer;
}

function clearTables(): void {
  if (!testDb) return;
  testDb.run('DELETE FROM item_revisions');
  testDb.run('DELETE FROM item_tags');
  testDb.run('DELETE FROM attachments');
  testDb.run('DELETE FROM items');
  testDb.run('DELETE FROM folders');
}

function createItem(folderId: string, title: string) {
  return itemRepo.create(folderId, {
    title,
    passwordEncrypted: fakeCiphertext(title),
  });
}

describe('ItemRevisionRepository', () => {
  beforeAll(async () => {
    testDb = await createTestDatabase();
  });

  afterAll(() => {
    destroyTestDatabase();
    testDb = null;
  });

  beforeEach(() => {
    clearTables();
  });

  it('add persists a revision and getById returns the encrypted snapshot', () => {
    const folder = folderRepo.create(null, 'Revision Folder');
    const item = createItem(folder.id, 'Revision Item');
    const fields: ItemRevisionFieldKey[] = ['title', 'notes'];

    const meta = revisionRepo.add(item.id, fakeCiphertext('snapshot'), fields, 'edit', 123456789);

    expect(meta.id).toBeTruthy();
    expect(meta.itemId).toBe(item.id);
    expect(meta.changedFields).toEqual(fields);
    expect(meta.reason).toBe('edit');
    expect(meta.createdAt).toBe(123456789);

    const fetched = revisionRepo.getById(meta.id);
    expect(fetched).not.toBeNull();
    expect(fetched!.itemId).toBe(item.id);
    expect(fetched!.changedFields).toEqual(fields);
    expect(fetched!.reason).toBe('edit');
    expect(fetched!.createdAt).toBe(123456789);
    expect(Buffer.from(fetched!.snapshotEncrypted).toString('utf-8')).toBe('cipher:snapshot');
  });

  it('add normalizes changedFields to canonical order and drops invalid keys', () => {
    const folder = folderRepo.create(null, 'Revision Folder');
    const item = createItem(folder.id, 'Revision Item');

    const meta = revisionRepo.add(
      item.id,
      fakeCiphertext('snapshot'),
      ['notes', 'bogus' as ItemRevisionFieldKey, 'title', 'notes'],
      'restore',
      1000,
    );

    expect(meta.changedFields).toEqual(['title', 'notes']);
    expect(revisionRepo.getById(meta.id)!.changedFields).toEqual(['title', 'notes']);
  });

  it('getMetaByItemId returns metadata newest first, respects limit and exposes no snapshot', () => {
    const folder = folderRepo.create(null, 'Revision Folder');
    const item = createItem(folder.id, 'Revision Item');
    revisionRepo.add(item.id, fakeCiphertext('a'), ['title'], 'edit', 1000);
    revisionRepo.add(item.id, fakeCiphertext('b'), ['notes'], 'edit', 3000);
    revisionRepo.add(item.id, fakeCiphertext('c'), ['username'], 'edit', 2000);

    const all = revisionRepo.getMetaByItemId(item.id);
    expect(all.map((entry) => entry.createdAt)).toEqual([3000, 2000, 1000]);
    expect(all.map((entry) => entry.changedFields[0])).toEqual(['notes', 'username', 'title']);
    for (const entry of all) {
      expect(Object.prototype.hasOwnProperty.call(entry, 'snapshotEncrypted')).toBe(false);
    }

    const limited = revisionRepo.getMetaByItemId(item.id, 2);
    expect(limited.map((entry) => entry.createdAt)).toEqual([3000, 2000]);
  });

  it('getLatestByItemId returns the newest revision or null when empty', () => {
    const folder = folderRepo.create(null, 'Revision Folder');
    const item = createItem(folder.id, 'Revision Item');

    expect(revisionRepo.getLatestByItemId(item.id)).toBeNull();

    revisionRepo.add(item.id, fakeCiphertext('a'), ['title'], 'edit', 1000);
    const newest = revisionRepo.add(item.id, fakeCiphertext('b'), ['url'], 'edit', 5000);
    revisionRepo.add(item.id, fakeCiphertext('c'), ['notes'], 'edit', 2000);

    const latest = revisionRepo.getLatestByItemId(item.id);
    expect(latest).not.toBeNull();
    expect(latest!.id).toBe(newest.id);
    expect(latest!.createdAt).toBe(5000);
    expect(latest!.changedFields).toEqual(['url']);
  });

  it('updateCoalesced updates changedFields union and normalizes invalid keys', () => {
    const folder = folderRepo.create(null, 'Revision Folder');
    const item = createItem(folder.id, 'Revision Item');
    const meta = revisionRepo.add(item.id, fakeCiphertext('a'), ['title'], 'edit', 1000);

    revisionRepo.updateCoalesced(meta.id, [
      'notes',
      'invalid' as ItemRevisionFieldKey,
      'title',
      'url',
    ]);

    const fetched = revisionRepo.getById(meta.id)!;
    expect(fetched.changedFields).toEqual(['title', 'url', 'notes']);
    expect(fetched.createdAt).toBe(1000);
  });

  it('prune keeps only the newest MAX_REVISIONS_PER_ITEM entries (FIFO eviction)', () => {
    const folder = folderRepo.create(null, 'Revision Folder');
    const item = createItem(folder.id, 'Revision Item');

    const total = ITEM_REVISION_CONFIG.MAX_REVISIONS_PER_ITEM + 5;
    for (let i = 0; i < total; i++) {
      revisionRepo.add(item.id, fakeCiphertext(`rev-${i}`), ['notes'], 'edit', 1000 + i * 1000);
    }
    expect(revisionRepo.getMetaByItemId(item.id, 100)).toHaveLength(total);

    revisionRepo.prune(item.id, ITEM_REVISION_CONFIG.MAX_REVISIONS_PER_ITEM);

    const remaining = revisionRepo.getMetaByItemId(item.id, 100);
    expect(remaining).toHaveLength(ITEM_REVISION_CONFIG.MAX_REVISIONS_PER_ITEM);
    // Oldest 5 entries evicted; newest entry retained.
    expect(Math.min(...remaining.map((entry) => entry.createdAt))).toBe(1000 + 5 * 1000);
    expect(Math.max(...remaining.map((entry) => entry.createdAt))).toBe(1000 + (total - 1) * 1000);
  });

  it('clearByItemId removes only that item revisions', () => {
    const folder = folderRepo.create(null, 'Revision Folder');
    const itemA = createItem(folder.id, 'Item A');
    const itemB = createItem(folder.id, 'Item B');
    revisionRepo.add(itemA.id, fakeCiphertext('a1'), ['notes'], 'edit', 1000);
    revisionRepo.add(itemB.id, fakeCiphertext('b1'), ['notes'], 'edit', 1000);

    revisionRepo.clearByItemId(itemA.id);

    expect(revisionRepo.getMetaByItemId(itemA.id)).toHaveLength(0);
    expect(revisionRepo.getMetaByItemId(itemB.id)).toHaveLength(1);
  });

  it('deleteByItemId removes all revisions for the item', () => {
    const folder = folderRepo.create(null, 'Revision Folder');
    const item = createItem(folder.id, 'Revision Item');
    revisionRepo.add(item.id, fakeCiphertext('a'), ['notes'], 'edit', 1000);
    revisionRepo.add(item.id, fakeCiphertext('b'), ['title'], 'edit', 2000);

    revisionRepo.deleteByItemId(item.id);

    expect(revisionRepo.getMetaByItemId(item.id)).toHaveLength(0);
  });

  it('revisions are removed when the owning item is deleted through the repository', () => {
    const folder = folderRepo.create(null, 'Revision Folder');
    const item = createItem(folder.id, 'Revision Item');
    revisionRepo.add(item.id, fakeCiphertext('a'), ['notes'], 'edit', 1000);
    revisionRepo.add(item.id, fakeCiphertext('b'), ['title'], 'edit', 2000);
    expect(revisionRepo.getMetaByItemId(item.id)).toHaveLength(2);

    itemRepo.delete(item.id);

    expect(revisionRepo.getMetaByItemId(item.id)).toHaveLength(0);
  });

  it('cascade deletes revisions when the owning item row is deleted directly', () => {
    const folder = folderRepo.create(null, 'Revision Folder');
    const item = createItem(folder.id, 'Revision Item');
    revisionRepo.add(item.id, fakeCiphertext('a'), ['notes'], 'edit', 1000);

    testDb!.run('PRAGMA foreign_keys = ON');
    testDb!.run('DELETE FROM items WHERE id = ?', [item.id]);

    expect(revisionRepo.getMetaByItemId(item.id)).toHaveLength(0);
  });

  it('rejects invalid item and revision IDs', () => {
    const folder = folderRepo.create(null, 'Revision Folder');
    const item = createItem(folder.id, 'Revision Item');

    expect(() =>
      revisionRepo.add('bad id!', fakeCiphertext('x'), ['notes'], 'edit', 1000),
    ).toThrow();
    expect(() => revisionRepo.getMetaByItemId('bad id!')).toThrow();
    expect(() => revisionRepo.getById('bad id!')).toThrow();
    expect(() => revisionRepo.getById('')).toThrow();
    expect(() => revisionRepo.updateCoalesced('bad id!', ['notes'])).toThrow();
    expect(() => revisionRepo.prune('bad id!')).toThrow();
    expect(() => revisionRepo.clearByItemId('bad id!')).toThrow();
    expect(() =>
      revisionRepo.add(item.id, fakeCiphertext('x'), ['notes'], 'edit', 1000),
    ).not.toThrow();
  });
});
