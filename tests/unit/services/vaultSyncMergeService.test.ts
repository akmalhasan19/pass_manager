import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach, vi } from 'vitest';
import type { Database as SqlJsDatabase } from 'sql.js';
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { inspectVaultMerge, executeSmartMerge } from '@main/services/vaultSyncMergeService';
import { encryptDatabaseBlob, initializeSqlJs, createDatabase } from '@main/database/connection';

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => {
      if (name === 'userData') return join(process.cwd(), 'test-data', 'smart-merge-unit');
      if (name === 'appPath') return process.cwd();
      throw new Error(`Unexpected Electron path request: ${name}`);
    },
    getAppPath: () => process.cwd(),
  },
  ipcMain: {
    handle: vi.fn(),
    on: vi.fn(),
    once: vi.fn(),
    removeHandler: vi.fn(),
    removeAllListeners: vi.fn(),
  },
  BrowserWindow: {
    getFocusedWindow: vi.fn(() => null),
    getAllWindows: vi.fn(() => []),
  },
}));
import { deriveDbSubkey } from '@main/crypto/envelopeCrypto';
import { encryptString, decryptString } from '@main/crypto/encryption';
import { secureClear, secureClearString } from '@shared/secureMemory';

vi.mock('@shared/secureMemory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shared/secureMemory')>();
  return {
    ...actual,
    secureClear: vi.fn(actual.secureClear),
    secureClearString: vi.fn(actual.secureClearString),
  };
});

const WORK_DIR = join(process.cwd(), 'test-data', 'smart-merge-unit');
const DEK = Buffer.alloc(32, 9);
const VAULT_ID = 'vault-smart-merge-unit';

let schemaStatements: string[] = [];

function createDb(): SqlJsDatabase {
  const db = createDatabase();
  db.run('PRAGMA foreign_keys = ON');
  for (const stmt of schemaStatements) {
    try {
      db.run(stmt);
    } catch {
      // Skip statements requiring FTS5 in this environment.
    }
  }
  return db;
}

function enc(value: string): Buffer {
  return encryptString(value, DEK);
}

function dec(value: unknown): string {
  return decryptString(Buffer.from(value as Uint8Array), DEK);
}

function queryAll(db: SqlJsDatabase, sql: string): Record<string, unknown>[] {
  const stmt = db.prepare(sql);
  const rows: Record<string, unknown>[] = [];
  try {
    while (stmt.step()) rows.push(stmt.getAsObject());
  } finally {
    stmt.free();
  }
  return rows;
}

interface FolderOpts {
  id: string;
  parentId?: string | null;
  name?: string;
  updatedAt?: number;
}
function insertFolder(db: SqlJsDatabase, opts: FolderOpts): void {
  db.run(
    `INSERT INTO folders (id, parent_id, name, emoji, cover_image, created_at, updated_at, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      opts.id,
      opts.parentId ?? null,
      opts.name ?? opts.id,
      null,
      null,
      opts.updatedAt ?? 1000,
      opts.updatedAt ?? 1000,
      0,
    ],
  );
}

function insertTag(db: SqlJsDatabase, id: string, name: string, color = '#6366f1'): void {
  db.run('INSERT INTO tags (id, name, color) VALUES (?, ?, ?)', [id, name, color]);
}

interface ItemOpts {
  id: string;
  folderId?: string | null;
  title?: string;
  username?: string;
  password?: string;
  passwordUpdatedAt?: number | null;
  url?: string;
  notes?: string;
  otp?: string;
  updatedAt?: number;
}
function insertItem(db: SqlJsDatabase, opts: ItemOpts): void {
  const updatedAt = opts.updatedAt ?? 1000;
  const passwordBlob = opts.password !== undefined ? enc(opts.password) : null;
  const notesBlob = opts.notes !== undefined ? enc(opts.notes) : null;
  const otpBlob = opts.otp !== undefined ? enc(opts.otp) : null;
  db.run(
    `INSERT INTO items
      (id, folder_id, title, username, password_encrypted, password_updated_at, url,
       notes_encrypted, emoji, cover_image, created_at, updated_at, is_favorite, sort_order,
       otp_secret, otp_period, otp_digits, otp_algorithm)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      opts.id,
      opts.folderId ?? null,
      opts.title ?? opts.id,
      opts.username ?? '',
      passwordBlob,
      opts.passwordUpdatedAt !== undefined
        ? opts.passwordUpdatedAt
        : opts.password !== undefined
          ? updatedAt
          : null,
      opts.url ?? '',
      notesBlob,
      null,
      null,
      updatedAt,
      updatedAt,
      0,
      0,
      otpBlob,
      30,
      6,
      'SHA1',
    ],
  );
}

function insertField(
  db: SqlJsDatabase,
  opts: { id: string; itemId: string; label: string; value: string; sortOrder?: number },
): void {
  db.run(
    `INSERT INTO item_custom_fields
      (id, item_id, label, field_type, value_encrypted, sort_order, created_at, updated_at)
     VALUES (?, ?, ?, 'text', ?, ?, ?, ?)`,
    [opts.id, opts.itemId, opts.label, enc(opts.value), opts.sortOrder ?? 0, 1000, 1000],
  );
}

function insertHistory(
  db: SqlJsDatabase,
  opts: { id: string; itemId: string; password: string; changedAt: number },
): void {
  db.run(
    'INSERT INTO item_password_history (id, item_id, password_encrypted, changed_at) VALUES (?, ?, ?, ?)',
    [opts.id, opts.itemId, enc(opts.password), opts.changedAt],
  );
}

function insertTrash(
  db: SqlJsDatabase,
  opts: { id: string; type?: 'item' | 'folder'; originalId: string; deletedAt: number },
): void {
  db.run(
    `INSERT INTO trash (id, original_type, original_id, original_parent_id, data_encrypted, deleted_at)
     VALUES (?, ?, ?, NULL, NULL, ?)`,
    [opts.id, opts.type ?? 'item', opts.originalId, opts.deletedAt],
  );
}

function writeDiskDb(db: SqlJsDatabase, diskPath: string): void {
  const raw = Buffer.from(db.export());
  const subkey = deriveDbSubkey(DEK);
  try {
    const spdb = encryptDatabaseBlob(raw, subkey, VAULT_ID);
    writeFileSync(diskPath, spdb);
  } finally {
    secureClear(raw);
    secureClear(subkey);
  }
}

describe('vaultSyncMergeService (Fase 4)', () => {
  let localDb: SqlJsDatabase;
  let diskDb: SqlJsDatabase;
  let diskPath: string;

  beforeAll(async () => {
    await initializeSqlJs();
    const schemaPath = join(process.cwd(), 'src', 'main', 'database', 'schema.sql');
    const schema = readFileSync(schemaPath, 'utf-8');
    const noComments = schema
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');
    schemaStatements = noComments
      .split(';')
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
      .filter((s) => !/items_fts|fts5/i.test(s))
      .map((s) => `${s};`);
  });

  beforeEach(async () => {
    if (existsSync(WORK_DIR)) rmSync(WORK_DIR, { recursive: true, force: true });
    mkdirSync(WORK_DIR, { recursive: true });
    diskPath = join(WORK_DIR, 'vault.db');
    localDb = createDb();
    diskDb = createDb();
    vi.mocked(secureClear).mockClear();
    vi.mocked(secureClearString).mockClear();
  });

  afterEach(() => {
    try {
      localDb.close();
    } catch {}
    try {
      diskDb.close();
    } catch {}
  });

  it('auto-merges non-conflicting folders, tags, and items with tag name dedup', () => {
    insertTag(localDb, 'tag-local', 'Work', '#111111');
    insertFolder(localDb, { id: 'f-local', name: 'Local Folder' });
    insertItem(localDb, {
      id: 'item-local',
      folderId: 'f-local',
      title: 'Local Only',
      password: 'local-pass',
    });
    localDb.run('INSERT INTO item_tags (item_id, tag_id) VALUES (?, ?)', [
      'item-local',
      'tag-local',
    ]);

    insertFolder(diskDb, { id: 'f-disk-parent', name: 'Parent' });
    insertFolder(diskDb, { id: 'f-disk-child', parentId: 'f-disk-parent', name: 'Child' });
    insertTag(diskDb, 'tag-disk-work', 'work', '#222222');
    insertTag(diskDb, 'tag-disk-other', 'Other', '#333333');
    insertItem(diskDb, {
      id: 'item-disk',
      folderId: 'f-disk-child',
      title: 'Disk Only',
      password: 'disk-pass',
    });
    diskDb.run('INSERT INTO item_tags (item_id, tag_id) VALUES (?, ?)', [
      'item-disk',
      'tag-disk-work',
    ]);
    diskDb.run('INSERT INTO item_tags (item_id, tag_id) VALUES (?, ?)', [
      'item-disk',
      'tag-disk-other',
    ]);
    writeDiskDb(diskDb, diskPath);

    const preview = inspectVaultMerge(localDb, diskPath, DEK, VAULT_ID);
    expect(preview.vaultId).toBe(VAULT_ID);
    expect(preview.canAutoMergeCleanly).toBe(true);
    expect(preview.conflicts).toEqual([]);
    expect(preview.autoMergeable).toMatchObject({
      foldersAddedFromDisk: 2,
      itemsAddedFromDisk: 1,
      itemsAddedLocally: 1,
      tagsMerged: 2,
    });

    executeSmartMerge(localDb, diskPath, DEK, VAULT_ID, { itemChoices: {} });

    const folderRows = queryAll(localDb, 'SELECT id, parent_id FROM folders ORDER BY id');
    expect(folderRows.map((r) => r.id)).toEqual(['f-disk-child', 'f-disk-parent', 'f-local']);
    expect(folderRows.find((r) => r.id === 'f-disk-child')?.parent_id).toBe('f-disk-parent');

    const itemIds = queryAll(localDb, 'SELECT id FROM items ORDER BY id').map((r) => r.id);
    expect(itemIds).toEqual(['item-disk', 'item-local']);

    // Case-insensitive tag dedup remaps the disk link onto the local "Work" tag.
    const tags = queryAll(localDb, 'SELECT id, name FROM tags ORDER BY LOWER(name)');
    expect(tags).toHaveLength(2);
    expect(tags.map((t) => String(t.name).toLowerCase())).toEqual(['other', 'work']);
    const diskItemTags = queryAll(
      localDb,
      "SELECT tag_id FROM item_tags WHERE item_id = 'item-disk' ORDER BY tag_id",
    ).map((r) => r.tag_id);
    expect(diskItemTags).toEqual(['tag-disk-other', 'tag-local']);
  });

  it('detects conflicts and differingFields without leaking plaintext secrets', () => {
    insertItem(localDb, {
      id: 'conflict-1',
      title: 'Shared',
      username: 'alice',
      password: 'LocalSecret!1',
      notes: 'local private note',
      url: 'https://local.example',
      otp: 'JBSWY3DPEHPK3PXP',
      updatedAt: 2000,
    });
    insertField(localDb, {
      id: 'field-local',
      itemId: 'conflict-1',
      label: 'Hobby',
      value: 'local-field-value',
    });

    insertItem(diskDb, {
      id: 'conflict-1',
      title: 'Shared',
      username: 'alice',
      password: 'DiskSecret!2',
      notes: 'disk private note',
      url: 'https://disk.example',
      otp: 'KRSXG5CTMVRXEZLU',
      updatedAt: 3000,
    });
    insertField(diskDb, {
      id: 'field-disk',
      itemId: 'conflict-1',
      label: 'Hobby',
      value: 'disk-field-value',
    });
    writeDiskDb(diskDb, diskPath);

    const preview = inspectVaultMerge(localDb, diskPath, DEK, VAULT_ID);
    expect(preview.canAutoMergeCleanly).toBe(false);
    expect(preview.conflicts).toHaveLength(1);
    const conflict = preview.conflicts[0];
    expect(conflict.itemId).toBe('conflict-1');
    expect(conflict.differingFields).toEqual(
      expect.arrayContaining(['password', 'notes', 'url', 'otp', 'customFields']),
    );
    expect(conflict.differingFields).not.toContain('title');
    expect(conflict.local.updatedAt).toBe(2000);
    expect(conflict.disk.updatedAt).toBe(3000);
    expect(conflict.local.hasOtp).toBe(true);
    expect(conflict.local.customFieldCount).toBe(1);

    const serialized = JSON.stringify(preview);
    for (const secret of [
      'LocalSecret!1',
      'DiskSecret!2',
      'local private note',
      'disk private note',
      'local-field-value',
      'disk-field-value',
      'JBSWY3DPEHPK3PXP',
      'KRSXG5CTMVRXEZLU',
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('resolves local/disk/both choices and archives unselected passwords to history', () => {
    insertItem(localDb, {
      id: 'c-local',
      title: 'Keep Local',
      password: 'LocalPass1',
      passwordUpdatedAt: 2000,
      updatedAt: 2000,
    });
    insertItem(diskDb, {
      id: 'c-local',
      title: 'Keep Local',
      password: 'DiskPass1',
      passwordUpdatedAt: 3000,
      updatedAt: 3000,
    });
    insertHistory(diskDb, {
      id: 'hist-disk-old',
      itemId: 'c-local',
      password: 'DiskOlder0',
      changedAt: 500,
    });

    insertItem(localDb, {
      id: 'c-disk',
      title: 'Use Disk',
      password: 'LocalPass2',
      passwordUpdatedAt: 4000,
      updatedAt: 4000,
    });
    insertItem(diskDb, {
      id: 'c-disk',
      title: 'Use Disk',
      password: 'DiskPass2',
      passwordUpdatedAt: 3000,
      updatedAt: 3000,
    });

    insertItem(localDb, {
      id: 'c-both',
      title: 'Keep Both',
      password: 'LocalPass3',
      passwordUpdatedAt: 1000,
      updatedAt: 1000,
    });
    insertItem(diskDb, {
      id: 'c-both',
      title: 'Keep Both',
      password: 'DiskPass3',
      passwordUpdatedAt: 2000,
      updatedAt: 2000,
    });
    insertHistory(diskDb, {
      id: 'hist-both-old',
      itemId: 'c-both',
      password: 'DiskPass3Old',
      changedAt: 500,
    });
    writeDiskDb(diskDb, diskPath);

    const preview = inspectVaultMerge(localDb, diskPath, DEK, VAULT_ID);
    expect(preview.conflicts.map((c) => c.itemId).sort()).toEqual(['c-both', 'c-disk', 'c-local']);

    executeSmartMerge(localDb, diskPath, DEK, VAULT_ID, {
      itemChoices: { 'c-local': 'local', 'c-disk': 'disk', 'c-both': 'both' },
    });

    const items = queryAll(localDb, 'SELECT id, title, password_encrypted FROM items');
    expect(items).toHaveLength(4);
    const byId = new Map(items.map((row) => [row.id, row]));
    expect(dec(byId.get('c-local')!.password_encrypted)).toBe('LocalPass1');
    expect(dec(byId.get('c-disk')!.password_encrypted)).toBe('DiskPass2');
    expect(dec(byId.get('c-both')!.password_encrypted)).toBe('LocalPass3');

    const copy = items.find((row) => row.title === 'Keep Both (Conflict Copy)');
    expect(copy).toBeDefined();
    expect(dec(copy!.password_encrypted)).toBe('DiskPass3');

    const historyFor = (itemId: string): string[] =>
      queryAll(
        localDb,
        `SELECT password_encrypted FROM item_password_history
         WHERE item_id = '${itemId}' ORDER BY changed_at ASC`,
      ).map((row) => dec(row.password_encrypted));

    // Unselected disk password archived when local wins (+ disk history unioned).
    expect(historyFor('c-local')).toEqual(expect.arrayContaining(['DiskPass1', 'DiskOlder0']));
    // Unselected local password archived when disk wins.
    expect(historyFor('c-disk')).toEqual(['LocalPass2']);
    // Copy receives the disk item's password and history.
    expect(historyFor(copy!.id as string)).toEqual(['DiskPass3Old']);
  });

  it('applies trash-vs-edit precedence in both directions', () => {
    // Local deletion is newer than the disk item -> disk item must not return.
    insertTrash(localDb, { id: 'trash-local', originalId: 'item-del-local', deletedAt: 5000 });
    insertItem(diskDb, { id: 'item-del-local', title: 'Deleted Locally', updatedAt: 4000 });

    // Disk deletion is newer than the local item -> local item is removed.
    insertItem(localDb, { id: 'item-del-disk', title: 'Deleted On Disk', updatedAt: 4000 });
    insertTrash(diskDb, { id: 'trash-disk', originalId: 'item-del-disk', deletedAt: 5000 });

    // Local edit is newer than the disk deletion -> item survives.
    insertItem(localDb, { id: 'item-edited', title: 'Edited After Delete', updatedAt: 6000 });
    insertTrash(diskDb, { id: 'trash-stale', originalId: 'item-edited', deletedAt: 5000 });

    writeDiskDb(diskDb, diskPath);

    const preview = inspectVaultMerge(localDb, diskPath, DEK, VAULT_ID);
    expect(preview.autoMergeable.itemsAddedFromDisk).toBe(0);
    expect(preview.autoMergeable.itemsAddedLocally).toBe(1);

    executeSmartMerge(localDb, diskPath, DEK, VAULT_ID, { itemChoices: {} });

    const ids = queryAll(localDb, 'SELECT id FROM items ORDER BY id').map((r) => r.id);
    expect(ids).toEqual(['item-edited']);

    const trash = queryAll(localDb, 'SELECT original_id FROM trash ORDER BY original_id').map(
      (r) => r.original_id,
    );
    expect(trash).toContain('item-del-local');
    expect(trash).toContain('item-del-disk');
    expect(trash).not.toContain('item-edited');
  });

  it('wipes temporary decrypted buffers/strings and caps history at 20 entries', () => {
    insertItem(localDb, {
      id: 'item-1',
      title: 'Wipe Test',
      password: 'LocalWipePass',
      updatedAt: 2000,
    });
    insertItem(diskDb, {
      id: 'item-1',
      title: 'Wipe Test',
      password: 'DiskWipePass',
      updatedAt: 3000,
    });
    for (let i = 0; i < 25; i++) {
      insertHistory(diskDb, {
        id: `hist-${i}`,
        itemId: 'item-1',
        password: `OldPass-${i}`,
        changedAt: 100 + i,
      });
    }
    writeDiskDb(diskDb, diskPath);
    vi.mocked(secureClear).mockClear();
    vi.mocked(secureClearString).mockClear();

    inspectVaultMerge(localDb, diskPath, DEK, VAULT_ID);
    expect(vi.mocked(secureClear).mock.calls.length).toBeGreaterThan(0);
    expect(vi.mocked(secureClearString).mock.calls.length).toBeGreaterThan(0);

    executeSmartMerge(localDb, diskPath, DEK, VAULT_ID, {
      itemChoices: { 'item-1': 'local' },
    });
    expect(vi.mocked(secureClear).mock.calls.length).toBeGreaterThan(0);
    expect(vi.mocked(secureClearString).mock.calls.length).toBeGreaterThan(0);

    const historyCount = queryAll(
      localDb,
      "SELECT COUNT(*) AS count FROM item_password_history WHERE item_id = 'item-1'",
    )[0].count;
    expect(Number(historyCount)).toBe(20);
  });
});
