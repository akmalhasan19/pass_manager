import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { createTestDatabase, destroyTestDatabase } from '../../helpers/testDatabase';
import { CustomFieldRepository } from '@main/database/repositories/CustomFieldRepository';
import { ItemRepository } from '@main/database/repositories/ItemRepository';
import { FolderRepository } from '@main/database/repositories/FolderRepository';
import { encryptString, decryptString } from '@main/crypto/encryption';
import { CUSTOM_FIELD_LIMITS } from '@shared/constants';
import {
  validateCustomFieldCount,
  validateCustomFieldLabel,
  validateCustomFieldType,
  validateCustomFieldValue,
} from '@shared/validation';
import type { CustomFieldType } from '@shared/types';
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

const customFieldRepo = new CustomFieldRepository();
const itemRepo = new ItemRepository();
const folderRepo = new FolderRepository();

function fakeCiphertext(label: string): ArrayBuffer {
  // Production code stores Buffer instances (encryptString returns Buffer);
  // mirror that here because sql.js binds Uint8Array views, not raw ArrayBuffers.
  return Buffer.from(`cipher:${label}`, 'utf-8') as unknown as ArrayBuffer;
}

function clearTables(): void {
  if (!testDb) return;
  testDb.run('DELETE FROM item_custom_fields');
  testDb.run('DELETE FROM item_password_history');
  testDb.run('DELETE FROM item_tags');
  testDb.run('DELETE FROM attachments');
  testDb.run('DELETE FROM items');
  testDb.run('DELETE FROM folders');
}

function createItem(folderId: string, title: string) {
  return itemRepo.create(folderId, { title });
}

describe('CustomFieldRepository', () => {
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

  it('replaceForItem inserts new fields with generated ids and returns them in order', () => {
    const folder = folderRepo.create(null, 'Fields Folder');
    const item = createItem(folder.id, 'Fields Item');

    const persisted = customFieldRepo.replaceForItem(item.id, [
      { label: 'Second', fieldType: 'text', valueEncrypted: fakeCiphertext('b'), sortOrder: 1 },
      { label: 'First', fieldType: 'hidden', valueEncrypted: fakeCiphertext('a'), sortOrder: 0 },
    ]);

    expect(persisted).toHaveLength(2);
    expect(persisted[0].label).toBe('First');
    expect(persisted[1].label).toBe('Second');
    expect(persisted[0].id).toBeTruthy();
    expect(persisted[0].itemId).toBe(item.id);
    expect(persisted[0].fieldType).toBe('hidden');
    expect(Buffer.from(persisted[0].valueEncrypted).toString('utf-8')).toBe('cipher:a');
  });

  it('getByItemId orders by sort_order ASC then created_at ASC', () => {
    const folder = folderRepo.create(null, 'Fields Folder');
    const item = createItem(folder.id, 'Fields Item');

    customFieldRepo.replaceForItem(item.id, [
      { label: 'C', fieldType: 'text', valueEncrypted: fakeCiphertext('c'), sortOrder: 2 },
      { label: 'A', fieldType: 'url', valueEncrypted: fakeCiphertext('a'), sortOrder: 0 },
      { label: 'B', fieldType: 'date', valueEncrypted: fakeCiphertext('b'), sortOrder: 1 },
    ]);

    const fields = customFieldRepo.getByItemId(item.id);
    expect(fields.map((f) => f.label)).toEqual(['A', 'B', 'C']);
    expect(fields.map((f) => f.fieldType)).toEqual(['url', 'date', 'text']);
  });

  it('replaceForItem updates rows matched by id and deletes removed rows', () => {
    const folder = folderRepo.create(null, 'Fields Folder');
    const item = createItem(folder.id, 'Fields Item');

    const initial = customFieldRepo.replaceForItem(item.id, [
      { label: 'Keep', fieldType: 'text', valueEncrypted: fakeCiphertext('old'), sortOrder: 0 },
      { label: 'Drop', fieldType: 'text', valueEncrypted: fakeCiphertext('drop'), sortOrder: 1 },
    ]);

    const persisted = customFieldRepo.replaceForItem(item.id, [
      {
        id: initial[0].id,
        label: 'Keep Renamed',
        fieldType: 'hidden',
        valueEncrypted: fakeCiphertext('new'),
        sortOrder: 5,
      },
      { label: 'Added', fieldType: 'url', valueEncrypted: fakeCiphertext('added'), sortOrder: 6 },
    ]);

    expect(persisted).toHaveLength(2);
    const kept = persisted.find((f) => f.id === initial[0].id);
    expect(kept).toBeDefined();
    expect(kept!.label).toBe('Keep Renamed');
    expect(kept!.fieldType).toBe('hidden');
    expect(kept!.sortOrder).toBe(5);
    expect(kept!.createdAt).toBe(initial[0].createdAt);
    expect(Buffer.from(kept!.valueEncrypted).toString('utf-8')).toBe('cipher:new');
    expect(persisted.some((f) => f.label === 'Drop')).toBe(false);
    expect(persisted.some((f) => f.label === 'Added')).toBe(true);
  });

  it('replaceForItem with an empty list deletes all fields', () => {
    const folder = folderRepo.create(null, 'Fields Folder');
    const item = createItem(folder.id, 'Fields Item');
    customFieldRepo.replaceForItem(item.id, [
      { label: 'Only', fieldType: 'text', valueEncrypted: fakeCiphertext('x'), sortOrder: 0 },
    ]);

    const persisted = customFieldRepo.replaceForItem(item.id, []);

    expect(persisted).toEqual([]);
    expect(customFieldRepo.getByItemId(item.id)).toEqual([]);
  });

  it('replaceForItem ignores ids belonging to another item (treated as new)', () => {
    const folder = folderRepo.create(null, 'Fields Folder');
    const itemA = createItem(folder.id, 'Item A');
    const itemB = createItem(folder.id, 'Item B');
    const fieldsA = customFieldRepo.replaceForItem(itemA.id, [
      { label: 'A field', fieldType: 'text', valueEncrypted: fakeCiphertext('a'), sortOrder: 0 },
    ]);

    // Passing item A's field id for item B must not move or mutate A's row.
    const persistedB = customFieldRepo.replaceForItem(itemB.id, [
      {
        id: fieldsA[0].id,
        label: 'Hijack attempt',
        fieldType: 'hidden',
        valueEncrypted: fakeCiphertext('evil'),
        sortOrder: 0,
      },
    ]);

    expect(persistedB).toHaveLength(1);
    expect(persistedB[0].id).not.toBe(fieldsA[0].id);
    const stillA = customFieldRepo.getByItemId(itemA.id);
    expect(stillA).toHaveLength(1);
    expect(stillA[0].label).toBe('A field');
    expect(Buffer.from(stillA[0].valueEncrypted).toString('utf-8')).toBe('cipher:a');
  });

  it('replaceForItem rolls back the whole sync on constraint violation', () => {
    const folder = folderRepo.create(null, 'Fields Folder');
    const item = createItem(folder.id, 'Fields Item');
    const initial = customFieldRepo.replaceForItem(item.id, [
      {
        label: 'Stable',
        fieldType: 'text',
        valueEncrypted: fakeCiphertext('stable'),
        sortOrder: 0,
      },
    ]);

    expect(() =>
      customFieldRepo.replaceForItem(item.id, [
        {
          id: initial[0].id,
          label: 'Stable',
          fieldType: 'text',
          valueEncrypted: fakeCiphertext('changed'),
          sortOrder: 0,
        },
        {
          label: 'Broken',
          fieldType: 'bogus' as CustomFieldType,
          valueEncrypted: fakeCiphertext('broken'),
          sortOrder: 1,
        },
      ]),
    ).toThrow();

    const after = customFieldRepo.getByItemId(item.id);
    expect(after).toHaveLength(1);
    expect(after[0].label).toBe('Stable');
    expect(Buffer.from(after[0].valueEncrypted).toString('utf-8')).toBe('cipher:stable');
  });

  it('deleteByItemId removes only that item fields', () => {
    const folder = folderRepo.create(null, 'Fields Folder');
    const itemA = createItem(folder.id, 'Item A');
    const itemB = createItem(folder.id, 'Item B');
    customFieldRepo.replaceForItem(itemA.id, [
      { label: 'A', fieldType: 'text', valueEncrypted: fakeCiphertext('a'), sortOrder: 0 },
    ]);
    customFieldRepo.replaceForItem(itemB.id, [
      { label: 'B', fieldType: 'text', valueEncrypted: fakeCiphertext('b'), sortOrder: 0 },
    ]);

    customFieldRepo.deleteByItemId(itemA.id);

    expect(customFieldRepo.getByItemId(itemA.id)).toEqual([]);
    expect(customFieldRepo.getByItemId(itemB.id)).toHaveLength(1);
  });

  it('fields are removed when the owning item is deleted', () => {
    const folder = folderRepo.create(null, 'Fields Folder');
    const item = createItem(folder.id, 'Fields Item');
    customFieldRepo.replaceForItem(item.id, [
      { label: 'A', fieldType: 'text', valueEncrypted: fakeCiphertext('a'), sortOrder: 0 },
    ]);
    expect(customFieldRepo.getByItemId(item.id)).toHaveLength(1);

    itemRepo.delete(item.id);

    expect(customFieldRepo.getByItemId(item.id)).toEqual([]);
  });

  it('stores AES-256-GCM ciphertext that round-trips through decryptString', () => {
    const folder = folderRepo.create(null, 'Fields Folder');
    const item = createItem(folder.id, 'Fields Item');
    const key = randomBytes(32);

    const encrypted = encryptString('s3cret-value', key) as unknown as ArrayBuffer;
    customFieldRepo.replaceForItem(item.id, [
      { label: 'Secret', fieldType: 'hidden', valueEncrypted: encrypted, sortOrder: 0 },
    ]);

    const stored = customFieldRepo.getByItemId(item.id);
    expect(stored).toHaveLength(1);
    // Stored bytes are ciphertext, not the plaintext value.
    expect(Buffer.from(stored[0].valueEncrypted).toString('utf-8')).not.toContain('s3cret-value');
    expect(decryptString(Buffer.from(stored[0].valueEncrypted), key)).toBe('s3cret-value');
  });
});

describe('Custom field validation limits', () => {
  it('enforces the 30-fields-per-item cap', () => {
    expect(CUSTOM_FIELD_LIMITS.MAX_FIELDS_PER_ITEM).toBe(30);
    expect(validateCustomFieldCount(30)).toBeNull();
    expect(validateCustomFieldCount(31)).toBe('validation.maxCustomFields');
  });

  it('requires a non-empty label within 100 characters', () => {
    expect(validateCustomFieldLabel('API Secret')).toBeNull();
    expect(validateCustomFieldLabel('')).toBe('validation.required');
    expect(validateCustomFieldLabel('   ')).toBe('validation.required');
    expect(validateCustomFieldLabel('x'.repeat(101))).not.toBeNull();
    expect(validateCustomFieldLabel('x'.repeat(100))).toBeNull();
  });

  it('limits values to 10,000 characters', () => {
    expect(validateCustomFieldValue('v'.repeat(10000))).toBeNull();
    expect(validateCustomFieldValue('v'.repeat(10001))).not.toBeNull();
  });

  it('only allows the four field types', () => {
    for (const ok of ['text', 'hidden', 'url', 'date'] as const) {
      expect(validateCustomFieldType(ok)).toBeNull();
    }
    expect(validateCustomFieldType('bogus')).toBe('validation.invalidCustomFieldType');
    expect(validateCustomFieldType(undefined)).toBe('validation.invalidCustomFieldType');
    expect(validateCustomFieldType(1)).toBe('validation.invalidCustomFieldType');
  });
});
