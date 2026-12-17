import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { Database as SqlJsDatabase } from 'sql.js';
import { createTestDatabase, destroyTestDatabase } from '../../helpers/testDatabase';
import { FolderRepository } from '@main/database/repositories/FolderRepository';
import { ItemRepository } from '@main/database/repositories/ItemRepository';
import { TagRepository } from '@main/database/repositories/TagRepository';

/**
 * Fase 3 / Sub-Task 3.5.1 — Item move, favorites, and tag counts:
 * `move()` preserves `passwordUpdatedAt`, duplicate-title detection,
 * `getFavorites()`, and `TagRepository.getAllWithCounts()`.
 */

const { getTestDb, setTestDb } = vi.hoisted(() => {
  let db: SqlJsDatabase | null = null;
  return {
    getTestDb: () => db,
    setTestDb: (d: SqlJsDatabase | null) => {
      db = d;
    },
  };
});

vi.mock('@main/database/connection', () => ({
  getDatabase: () => getTestDb(),
  initializeSqlJs: vi.fn().mockResolvedValue(undefined),
  isDatabaseOpen: () => true,
  saveDatabase: vi.fn(),
  closeDatabase: vi.fn(),
  openDatabase: vi.fn(),
}));

const folderRepo = new FolderRepository();
const itemRepo = new ItemRepository();
const tagRepo = new TagRepository();

const encryptedBlob = new Uint8Array([1, 2, 3, 4, 5]) as unknown as ArrayBuffer;

function clearTables(db: SqlJsDatabase): void {
  db.run('DELETE FROM item_tags');
  db.run('DELETE FROM items');
  db.run('DELETE FROM tags');
  db.run('DELETE FROM folders');
}

describe('Item move / favorites / tag counts (Fase 3)', () => {
  let db: SqlJsDatabase;

  beforeAll(async () => {
    db = await createTestDatabase();
    setTestDb(db);
  });

  afterAll(() => {
    setTestDb(null);
    destroyTestDatabase();
  });

  beforeEach(() => {
    clearTables(db);
  });

  it('move() reparents the item, appends sort_order, and preserves passwordUpdatedAt', () => {
    const source = folderRepo.create(null, 'Source');
    const target = folderRepo.create(null, 'Target');
    itemRepo.create(target.id, { title: 'Existing A' });
    itemRepo.create(target.id, { title: 'Existing B' });

    const item = itemRepo.create(source.id, {
      title: 'Movable',
      passwordEncrypted: encryptedBlob,
      passwordUpdatedAt: 1000,
    });
    expect(item.passwordUpdatedAt).toBe(1000);

    const moved = itemRepo.move(item.id, target.id);

    expect(moved).not.toBeNull();
    expect(moved!.folderId).toBe(target.id);
    // Appended after the current maximum sort_order in the target folder.
    const targetItems = itemRepo.getByFolder(target.id).filter((i) => i.id !== item.id);
    const maxExisting = Math.max(...targetItems.map((i) => i.sortOrder));
    expect(moved!.sortOrder).toBe(maxExisting + 1);
    // Password age audit trail must survive a move untouched.
    expect(moved!.passwordUpdatedAt).toBe(1000);
    expect(moved!.updatedAt).toBeGreaterThanOrEqual(item.updatedAt);

    expect(itemRepo.getByFolder(source.id).map((i) => i.id)).not.toContain(item.id);
    expect(itemRepo.getByFolder(target.id).map((i) => i.id)).toContain(item.id);
  });

  it('move() assigns sort_order 0 in an empty target folder and null for unknown items', () => {
    const source = folderRepo.create(null, 'Source');
    const emptyTarget = folderRepo.create(null, 'Empty');
    const item = itemRepo.create(source.id, { title: 'Solo' });

    const moved = itemRepo.move(item.id, emptyTarget.id);
    expect(moved!.sortOrder).toBe(0);

    expect(itemRepo.move('missing-item-id', emptyTarget.id)).toBeNull();
  });

  it('duplicate-title detection backs the ITEM_MOVE conflict check', () => {
    const source = folderRepo.create(null, 'Source');
    const target = folderRepo.create(null, 'Target');
    const occupant = itemRepo.create(target.id, { title: 'Report' });
    const candidate = itemRepo.create(source.id, { title: 'report' });

    // Case-insensitive clash with the occupant blocks the move.
    expect(itemRepo.existsByFolderIdAndTitle(target.id, candidate.title, candidate.id)).toBe(true);
    // The occupant itself (excluded) and unique titles do not clash.
    expect(itemRepo.existsByFolderIdAndTitle(target.id, occupant.title, occupant.id)).toBe(false);
    expect(itemRepo.existsByFolderIdAndTitle(target.id, 'Unique', candidate.id)).toBe(false);
  });

  it('getFavorites() returns only favorite items', () => {
    const folder = folderRepo.create(null, 'Main');
    const favA = itemRepo.create(folder.id, { title: 'Fav A' });
    const plain = itemRepo.create(folder.id, { title: 'Plain' });
    const favB = itemRepo.create(folder.id, { title: 'Fav B' });
    itemRepo.update(favA.id, { isFavorite: true });
    itemRepo.update(favB.id, { isFavorite: true });
    itemRepo.update(plain.id, { isFavorite: false });

    const favorites = itemRepo.getFavorites();

    expect(favorites.map((i) => i.id).sort()).toEqual([favA.id, favB.id].sort());
    expect(favorites.every((i) => i.isFavorite)).toBe(true);
    expect(favorites.map((i) => i.id)).not.toContain(plain.id);
  });

  it('getAllWithCounts() includes zero-count tags with correct counts', () => {
    const folder = folderRepo.create(null, 'Main');
    const itemA = itemRepo.create(folder.id, { title: 'A' });
    const itemB = itemRepo.create(folder.id, { title: 'B' });
    const itemC = itemRepo.create(folder.id, { title: 'C' });

    const work = tagRepo.create('work', '#ef4444');
    const personal = tagRepo.create('personal', '#22c55e');
    tagRepo.create('empty', '#6366f1');

    tagRepo.attachToItem(itemA.id, work.id);
    tagRepo.attachToItem(itemB.id, work.id);
    tagRepo.attachToItem(itemC.id, personal.id);

    const tags = tagRepo.getAllWithCounts();
    const byName = new Map(tags.map((tag) => [tag.name, tag.itemCount]));

    expect(byName.get('work')).toBe(2);
    expect(byName.get('personal')).toBe(1);
    expect(byName.get('empty')).toBe(0);
    // Ordered by name case-insensitively.
    expect(tags.map((tag) => tag.name)).toEqual(['empty', 'personal', 'work']);
  });
});
