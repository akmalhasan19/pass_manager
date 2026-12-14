import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { createTestDatabase, destroyTestDatabase } from '../../helpers/testDatabase';
import { PasswordHistoryRepository } from '@main/database/repositories/PasswordHistoryRepository';
import { ItemRepository } from '@main/database/repositories/ItemRepository';
import { FolderRepository } from '@main/database/repositories/FolderRepository';
import { PASSWORD_HISTORY_MAX_ENTRIES } from '@shared/constants';
import type { Database as SqlJsDatabase } from 'sql.js';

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

const historyRepo = new PasswordHistoryRepository();
const itemRepo = new ItemRepository();
const folderRepo = new FolderRepository();

function fakeCiphertext(label: string): ArrayBuffer {
  // Production code stores Buffer instances (encryptString returns Buffer);
  // mirror that here because sql.js binds Uint8Array views, not raw ArrayBuffers.
  return Buffer.from(`cipher:${label}`, 'utf-8') as unknown as ArrayBuffer;
}

function clearTables(): void {
  if (!testDb) return;
  testDb.run('DELETE FROM item_password_history');
  testDb.run('DELETE FROM item_tags');
  testDb.run('DELETE FROM attachments');
  testDb.run('DELETE FROM items');
  testDb.run('DELETE FROM folders');
}

function createItemWithPassword(
  folderId: string,
  title: string,
  passwordUpdatedAt?: number | null,
) {
  return itemRepo.create(folderId, {
    title,
    passwordEncrypted: fakeCiphertext(title),
    ...(passwordUpdatedAt !== undefined ? { passwordUpdatedAt } : {}),
  });
}

describe('PasswordHistoryRepository', () => {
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

  it('add persists an entry and returns it with generated id and default changedAt', () => {
    const folder = folderRepo.create(null, 'History Folder');
    const item = createItemWithPassword(folder.id, 'History Item');
    const before = Date.now();

    const entry = historyRepo.add(item.id, fakeCiphertext('old-password'));

    expect(entry.id).toBeTruthy();
    expect(entry.itemId).toBe(item.id);
    expect(entry.changedAt).toBeGreaterThanOrEqual(before);
    expect(Buffer.from(entry.passwordEncrypted).toString('utf-8')).toBe('cipher:old-password');

    const fetched = historyRepo.getById(entry.id);
    expect(fetched).not.toBeNull();
    expect(fetched!.itemId).toBe(item.id);
    expect(fetched!.changedAt).toBe(entry.changedAt);
  });

  it('add preserves an explicit changedAt timestamp', () => {
    const folder = folderRepo.create(null, 'History Folder');
    const item = createItemWithPassword(folder.id, 'History Item');

    const entry = historyRepo.add(item.id, fakeCiphertext('old'), 123456789);

    expect(entry.changedAt).toBe(123456789);
    expect(historyRepo.getById(entry.id)!.changedAt).toBe(123456789);
  });

  it('getByItemId returns entries newest first and respects the limit', () => {
    const folder = folderRepo.create(null, 'History Folder');
    const item = createItemWithPassword(folder.id, 'History Item');
    historyRepo.add(item.id, fakeCiphertext('a'), 1000);
    historyRepo.add(item.id, fakeCiphertext('b'), 3000);
    historyRepo.add(item.id, fakeCiphertext('c'), 2000);

    const all = historyRepo.getByItemId(item.id);
    expect(all.map((e) => e.changedAt)).toEqual([3000, 2000, 1000]);

    const limited = historyRepo.getByItemId(item.id, 2);
    expect(limited.map((e) => e.changedAt)).toEqual([3000, 2000]);
  });

  it('getLatestByItemId returns the newest entry or null when empty', () => {
    const folder = folderRepo.create(null, 'History Folder');
    const item = createItemWithPassword(folder.id, 'History Item');

    expect(historyRepo.getLatestByItemId(item.id)).toBeNull();

    historyRepo.add(item.id, fakeCiphertext('a'), 1000);
    const newest = historyRepo.add(item.id, fakeCiphertext('b'), 5000);
    historyRepo.add(item.id, fakeCiphertext('c'), 2000);

    const latest = historyRepo.getLatestByItemId(item.id);
    expect(latest).not.toBeNull();
    expect(latest!.id).toBe(newest.id);
    expect(latest!.changedAt).toBe(5000);
  });

  it('prune keeps only the newest PASSWORD_HISTORY_MAX_ENTRIES entries (FIFO eviction)', () => {
    const folder = folderRepo.create(null, 'History Folder');
    const item = createItemWithPassword(folder.id, 'History Item');

    const total = PASSWORD_HISTORY_MAX_ENTRIES + 5;
    for (let i = 0; i < total; i++) {
      historyRepo.add(item.id, fakeCiphertext(`pw-${i}`), 1000 + i * 1000);
    }
    expect(historyRepo.getByItemId(item.id, 100)).toHaveLength(total);

    historyRepo.prune(item.id);

    const remaining = historyRepo.getByItemId(item.id, 100);
    expect(remaining).toHaveLength(PASSWORD_HISTORY_MAX_ENTRIES);
    // Oldest 5 entries evicted; newest entry retained.
    expect(Math.min(...remaining.map((e) => e.changedAt))).toBe(1000 + 5 * 1000);
    expect(Math.max(...remaining.map((e) => e.changedAt))).toBe(1000 + (total - 1) * 1000);
  });

  it('clearByItemId removes only that item entries', () => {
    const folder = folderRepo.create(null, 'History Folder');
    const itemA = createItemWithPassword(folder.id, 'Item A');
    const itemB = createItemWithPassword(folder.id, 'Item B');
    historyRepo.add(itemA.id, fakeCiphertext('a1'), 1000);
    historyRepo.add(itemB.id, fakeCiphertext('b1'), 1000);

    historyRepo.clearByItemId(itemA.id);

    expect(historyRepo.getByItemId(itemA.id)).toHaveLength(0);
    expect(historyRepo.getByItemId(itemB.id)).toHaveLength(1);
  });

  it('deleteByItemId removes all entries for the item', () => {
    const folder = folderRepo.create(null, 'History Folder');
    const item = createItemWithPassword(folder.id, 'History Item');
    historyRepo.add(item.id, fakeCiphertext('a'), 1000);
    historyRepo.add(item.id, fakeCiphertext('b'), 2000);

    historyRepo.deleteByItemId(item.id);

    expect(historyRepo.getByItemId(item.id)).toHaveLength(0);
  });

  it('deleteById removes a single entry', () => {
    const folder = folderRepo.create(null, 'History Folder');
    const item = createItemWithPassword(folder.id, 'History Item');
    const first = historyRepo.add(item.id, fakeCiphertext('a'), 1000);
    historyRepo.add(item.id, fakeCiphertext('b'), 2000);

    historyRepo.deleteById(first.id);

    const remaining = historyRepo.getByItemId(item.id);
    expect(remaining).toHaveLength(1);
    expect(remaining[0].changedAt).toBe(2000);
    expect(historyRepo.getById(first.id)).toBeNull();
  });

  it('history is removed when the owning item is deleted', () => {
    const folder = folderRepo.create(null, 'History Folder');
    const item = createItemWithPassword(folder.id, 'History Item');
    historyRepo.add(item.id, fakeCiphertext('a'), 1000);
    historyRepo.add(item.id, fakeCiphertext('b'), 2000);
    expect(historyRepo.getByItemId(item.id)).toHaveLength(2);

    itemRepo.delete(item.id);

    expect(historyRepo.getByItemId(item.id)).toHaveLength(0);
  });
});

describe('ItemRepository passwordUpdatedAt semantics', () => {
  beforeAll(async () => {
    if (!testDb) {
      testDb = await createTestDatabase();
    }
  });

  beforeEach(() => {
    clearTables();
  });

  it('create stamps passwordUpdatedAt when a password is present', () => {
    const folder = folderRepo.create(null, 'Folder');
    const before = Date.now();

    const item = createItemWithPassword(folder.id, 'With Password');

    expect(item.passwordUpdatedAt).not.toBeNull();
    expect(item.passwordUpdatedAt!).toBeGreaterThanOrEqual(before);
    expect(item.passwordUpdatedAt!).toBe(item.createdAt);
  });

  it('create leaves passwordUpdatedAt null when there is no password', () => {
    const folder = folderRepo.create(null, 'Folder');

    const item = itemRepo.create(folder.id, { title: 'No Password' });

    expect(item.passwordUpdatedAt).toBeNull();
  });

  it('create preserves an explicit passwordUpdatedAt (import path)', () => {
    const folder = folderRepo.create(null, 'Folder');

    const item = createItemWithPassword(folder.id, 'Imported', 42424242);

    expect(item.passwordUpdatedAt).toBe(42424242);
  });

  it('metadata-only update does not change passwordUpdatedAt', () => {
    const folder = folderRepo.create(null, 'Folder');
    const item = createItemWithPassword(folder.id, 'Original', 11111111);

    const updated = itemRepo.update(item.id, { title: 'Renamed' });

    expect(updated).not.toBeNull();
    expect(updated!.title).toBe('Renamed');
    expect(updated!.passwordUpdatedAt).toBe(11111111);
  });

  it('explicit passwordUpdatedAt update changes the timestamp', () => {
    const folder = folderRepo.create(null, 'Folder');
    const item = createItemWithPassword(folder.id, 'Item', 11111111);

    const updated = itemRepo.update(item.id, { passwordUpdatedAt: 99999999 });

    expect(updated!.passwordUpdatedAt).toBe(99999999);
  });

  it('explicit null passwordUpdatedAt clears the timestamp', () => {
    const folder = folderRepo.create(null, 'Folder');
    const item = createItemWithPassword(folder.id, 'Item', 11111111);

    const updated = itemRepo.update(item.id, { passwordUpdatedAt: null });

    expect(updated!.passwordUpdatedAt).toBeNull();
  });
});
