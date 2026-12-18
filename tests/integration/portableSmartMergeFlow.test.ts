import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { existsSync, mkdirSync, rmSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { Database as SqlJsDatabase } from 'sql.js';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import { DatabaseConflictError, type VaultMergePreview } from '@shared/types';
import { registerAuthHandlers, clearKeys, getMasterKey } from '@main/ipc/authHandlers';
import { registerVaultHandlers } from '@main/ipc/vaultHandlers';
import {
  atomicWriteFile,
  closeDatabase,
  encryptDatabaseBlob,
  getDatabase,
  initializeSqlJs,
  openEphemeralDiskDatabase,
  saveDatabase,
} from '@main/database/connection';
import { deriveDbSubkey } from '@main/crypto/envelopeCrypto';
import { encryptString, decryptString } from '@main/crypto/encryption';
import { invalidateRegistryCache } from '@main/file-system/vaultRegistry';
import { listVaultSnapshots } from '@main/services/autoBackupService';
import {
  clearSearchIndex,
  getSearchIndexSize,
  querySearchIndex,
} from '@main/services/searchIndexService';
import { secureClear } from '@shared/secureMemory';

/**
 * Integration coverage for the portable-vault Smart Merge flow (Fase 4, Task 4.5):
 *  - Device A (in-memory local edits) and Device B (external SPDB file edits)
 *    each add one distinct item and both edit one shared item.
 *  - `vault:inspectMerge` reports the conflict without leaking plaintext.
 *  - `vault:resolveConflict('smart_merge')` merges everything in one pass,
 *    preserves a pre_conflict snapshot, and rebuilds the search index.
 */

const testDataDir = join(process.cwd(), 'test-data', 'portable-smart-merge');
const portableVaultDir = join(testDataDir, 'cloud', 'SmartMergeVault');
const MASTER_PASSWORD = 'Portable!Merge2026#Master';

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

async function invokeIpc<T>(channel: string, ...args: unknown[]): Promise<T> {
  const handler = ipcHandlers.get(channel);
  if (!handler) {
    throw new Error(`No IPC handler registered for channel: ${channel}`);
  }
  return handler(null, ...args) as T;
}

interface IpcResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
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

function insertFolder(
  db: SqlJsDatabase,
  opts: { id: string; parentId?: string | null; name: string; updatedAt?: number },
): void {
  const ts = opts.updatedAt ?? 1000;
  db.run(
    `INSERT INTO folders (id, parent_id, name, emoji, cover_image, created_at, updated_at, sort_order)
     VALUES (?, ?, ?, NULL, NULL, ?, ?, 0)`,
    [opts.id, opts.parentId ?? null, opts.name, ts, ts],
  );
}

function insertTag(db: SqlJsDatabase, id: string, name: string, color = '#6366f1'): void {
  db.run('INSERT INTO tags (id, name, color) VALUES (?, ?, ?)', [id, name, color]);
}

function enc(value: string, dek: Buffer): Buffer {
  return encryptString(value, dek);
}

function dec(value: unknown, dek: Buffer): string {
  const plaintext = decryptString(Buffer.from(value as Uint8Array), dek);
  return plaintext;
}

interface InsertItemOptions {
  id: string;
  folderId?: string | null;
  title: string;
  username?: string;
  password?: string;
  notes?: string;
  url?: string;
  updatedAt?: number;
}

function insertItem(db: SqlJsDatabase, opts: InsertItemOptions, dek: Buffer): void {
  const ts = opts.updatedAt ?? 1000;
  db.run(
    `INSERT INTO items
      (id, folder_id, title, username, password_encrypted, password_updated_at, url,
       notes_encrypted, emoji, cover_image, created_at, updated_at, is_favorite, sort_order,
       otp_secret, otp_period, otp_digits, otp_algorithm)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, 0, 0, NULL, 30, 6, 'SHA1')`,
    [
      opts.id,
      opts.folderId ?? null,
      opts.title,
      opts.username ?? '',
      opts.password !== undefined ? enc(opts.password, dek) : null,
      opts.password !== undefined ? ts : null,
      opts.url ?? '',
      opts.notes !== undefined ? enc(opts.notes, dek) : null,
      ts,
      ts,
    ],
  );
}

function updateItemFields(
  db: SqlJsDatabase,
  opts: {
    id: string;
    username: string;
    password: string;
    notes: string;
    updatedAt: number;
  },
  dek: Buffer,
): void {
  db.run(
    `UPDATE items
        SET username = ?, password_encrypted = ?, password_updated_at = ?,
            notes_encrypted = ?, updated_at = ?
      WHERE id = ?`,
    [
      opts.username,
      enc(opts.password, dek),
      opts.updatedAt,
      enc(opts.notes, dek),
      opts.updatedAt,
      opts.id,
    ],
  );
}

/**
 * Simulates Device B writing a new encrypted SPDB database to the shared
 * portable-vault folder while Device A still holds its own local state.
 */
function simulateDeviceBWrite(
  diskPath: string,
  vaultId: string,
  dek: Buffer,
  mutate: (diskDb: SqlJsDatabase) => void,
): void {
  const ephemeral = openEphemeralDiskDatabase(diskPath, dek, vaultId);
  let rawSqlite: Buffer | null = null;
  let subkey: Buffer | null = null;
  try {
    mutate(ephemeral.database);
    rawSqlite = Buffer.from(ephemeral.database.export());
    subkey = deriveDbSubkey(dek);
    const spdb = encryptDatabaseBlob(rawSqlite, subkey, vaultId);
    atomicWriteFile(diskPath, spdb);
    const future = new Date(Date.now() + 10_000);
    utimesSync(diskPath, future, future);
  } finally {
    secureClear(rawSqlite);
    secureClear(subkey);
    ephemeral.close();
  }
}

function resetTestData(): void {
  try {
    closeDatabase();
  } catch {
    // Ignore close errors during cleanup.
  }
  clearKeys();
  clearSearchIndex();
  invalidateRegistryCache();
  if (existsSync(testDataDir)) {
    rmSync(testDataDir, { recursive: true, force: true });
  }
  mkdirSync(testDataDir, { recursive: true });
}

describe('Portable Smart Merge flow (Fase 4)', () => {
  beforeAll(async () => {
    await initializeSqlJs();
    registerAuthHandlers();
    registerVaultHandlers();
  });

  afterAll(() => {
    try {
      closeDatabase();
    } catch {
      // Ignore cleanup errors.
    }
    clearKeys();
    clearSearchIndex();
    invalidateRegistryCache();
    rmSync(testDataDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    resetTestData();
  });

  it('merges two-device edits of different items and one shared item, snapshots, and syncs search index', async () => {
    // --- Create a portable vault (Device A) ---
    const createResult = await invokeIpc<
      IpcResult<{ id: string; databasePath: string; storageMode?: string }>
    >(IPC_CHANNELS.VAULT_CREATE, {
      name: 'Smart Merge Vault',
      masterPassword: MASTER_PASSWORD,
      storageMode: 'portable',
      portableDirectory: portableVaultDir,
    });
    expect(createResult.success).toBe(true);
    const vaultId = createResult.data!.id;
    const databasePath = createResult.data!.databasePath;
    expect(createResult.data!.storageMode).toBe('portable');

    const dek = getMasterKey();
    expect(dek).not.toBeNull();

    // --- Baseline shared state saved to the portable folder ---
    const db = getDatabase();
    insertFolder(db, { id: 'f-base', name: 'Base' });
    insertItem(
      db,
      {
        id: 'item-shared',
        folderId: 'f-base',
        title: 'Shared Account',
        username: 'alice',
        password: 'BaseSecret!0',
        notes: 'base note',
        updatedAt: 3000,
      },
      dek!,
    );
    saveDatabase();

    // --- Device A (local, in-memory) edits: add an item + edit shared item ---
    insertFolder(db, { id: 'f-local', name: 'Local Projects' });
    insertTag(db, 'tag-work-local', 'Work');
    insertItem(
      db,
      {
        id: 'item-local',
        folderId: 'f-local',
        title: 'Local Only Entry',
        username: 'local-user',
        password: 'LocalOnlyPass!1',
        notes: 'local only note',
        updatedAt: 5000,
      },
      dek!,
    );
    db.run('INSERT INTO item_tags (item_id, tag_id) VALUES (?, ?)', [
      'item-local',
      'tag-work-local',
    ]);
    updateItemFields(
      db,
      {
        id: 'item-shared',
        username: 'alice-local',
        password: 'LocalSecret!1',
        notes: 'local note a',
        updatedAt: 5000,
      },
      dek!,
    );

    // --- Device B writes its own changes to the shared SPDB file ---
    simulateDeviceBWrite(databasePath, vaultId, dek!, (diskDb) => {
      insertFolder(diskDb, { id: 'f-disk', name: 'Disk Projects' });
      insertTag(diskDb, 'tag-work-disk', 'work');
      insertItem(
        diskDb,
        {
          id: 'item-disk',
          folderId: 'f-disk',
          title: 'Disk Only Entry',
          username: 'disk-user',
          password: 'DiskOnlyPass!2',
          notes: 'disk only note',
          updatedAt: 5000,
        },
        dek!,
      );
      diskDb.run('INSERT INTO item_tags (item_id, tag_id) VALUES (?, ?)', [
        'item-disk',
        'tag-work-disk',
      ]);
      updateItemFields(
        diskDb,
        {
          id: 'item-shared',
          username: 'alice-disk',
          password: 'DiskSecret!2',
          notes: 'disk note b',
          updatedAt: 6000,
        },
        dek!,
      );
    });

    // A regular save must still refuse to overwrite Device B's changes.
    expect(() => saveDatabase()).toThrow(DatabaseConflictError);

    // --- Inspect merge (metadata-only preview) ---
    const inspectResult = await invokeIpc<IpcResult<VaultMergePreview>>(
      IPC_CHANNELS.VAULT_INSPECT_MERGE,
      { vaultId },
    );
    expect(inspectResult.success).toBe(true);
    const preview = inspectResult.data!;
    expect(preview.vaultId).toBe(vaultId);
    expect(preview.canAutoMergeCleanly).toBe(false);
    expect(preview.autoMergeable.foldersAddedFromDisk).toBe(1);
    expect(preview.autoMergeable.itemsAddedFromDisk).toBe(1);
    expect(preview.autoMergeable.itemsAddedLocally).toBe(1);
    expect(preview.conflicts).toHaveLength(1);
    const conflict = preview.conflicts[0];
    expect(conflict.itemId).toBe('item-shared');
    expect(conflict.differingFields).toEqual(
      expect.arrayContaining(['username', 'password', 'notes']),
    );
    expect(conflict.local.updatedAt).toBe(5000);
    expect(conflict.disk.updatedAt).toBe(6000);

    // No plaintext secrets in the preview payload.
    const previewJson = JSON.stringify(preview);
    for (const secret of [
      'LocalSecret!1',
      'DiskSecret!2',
      'local note a',
      'disk note b',
      'LocalOnlyPass!1',
      'DiskOnlyPass!2',
    ]) {
      expect(previewJson).not.toContain(secret);
    }

    // --- Resolve with Smart Merge, keeping both versions of the shared item ---
    const resolveResult = await invokeIpc<IpcResult<{ mergedSummary: VaultMergePreview }>>(
      IPC_CHANNELS.VAULT_RESOLVE_CONFLICT,
      {
        vaultId,
        resolution: 'smart_merge',
        mergeChoices: { itemChoices: { 'item-shared': 'both' } },
      },
    );
    expect(resolveResult.success).toBe(true);
    expect(resolveResult.data?.mergedSummary.autoMergeable.itemsAddedFromDisk).toBe(1);

    // Pre-conflict snapshot of Device B's disk state exists.
    const snapshots = listVaultSnapshots(vaultId);
    expect(snapshots.some((snapshot) => snapshot.trigger === 'pre_conflict')).toBe(true);

    // --- Verify merged data in memory ---
    const readItems = (source: SqlJsDatabase, key: Buffer): Record<string, unknown>[] =>
      queryAll(
        source,
        `SELECT id, folder_id, title, username, password_encrypted, notes_encrypted, updated_at
           FROM items ORDER BY title`,
      ).map((row) => {
        const password = row.password_encrypted ? dec(row.password_encrypted, key) : null;
        const notes = row.notes_encrypted ? dec(row.notes_encrypted, key) : null;
        return { ...row, password, notes };
      });

    const mergedItems = readItems(getDatabase(), dek!);
    expect(mergedItems).toHaveLength(4);

    const byTitle = new Map(mergedItems.map((row) => [String(row.title), row]));
    expect(byTitle.get('Local Only Entry')).toMatchObject({
      id: 'item-local',
      folder_id: 'f-local',
      username: 'local-user',
      password: 'LocalOnlyPass!1',
      notes: 'local only note',
    });
    expect(byTitle.get('Disk Only Entry')).toMatchObject({
      id: 'item-disk',
      folder_id: 'f-disk',
      username: 'disk-user',
      password: 'DiskOnlyPass!2',
      notes: 'disk only note',
    });
    // Local side of the shared item is kept under its original id.
    expect(byTitle.get('Shared Account')).toMatchObject({
      id: 'item-shared',
      folder_id: 'f-base',
      username: 'alice-local',
      password: 'LocalSecret!1',
      notes: 'local note a',
    });
    // Disk side of the shared item is preserved as a conflict copy.
    const copy = byTitle.get('Shared Account (Conflict Copy)');
    expect(copy).toBeDefined();
    expect(copy!.id).not.toBe('item-shared');
    expect(copy).toMatchObject({
      folder_id: 'f-base',
      username: 'alice-disk',
      password: 'DiskSecret!2',
      notes: 'disk note b',
    });

    // Folders from both devices are present.
    const folderIds = queryAll(getDatabase(), 'SELECT id FROM folders ORDER BY id').map(
      (row) => row.id,
    );
    expect(folderIds).toEqual(['f-base', 'f-disk', 'f-local']);

    // Case-insensitive tag dedup: "Work" (local) and "work" (disk) become one tag.
    const workTags = queryAll(getDatabase(), 'SELECT id, name FROM tags').filter(
      (row) => String(row.name).toLowerCase() === 'work',
    );
    expect(workTags).toHaveLength(1);
    const workTagId = String(workTags[0].id);
    const linkedItems = queryAll(
      getDatabase(),
      `SELECT item_id FROM item_tags WHERE tag_id = '${workTagId}' ORDER BY item_id`,
    ).map((row) => row.item_id);
    expect(linkedItems).toEqual(['item-disk', 'item-local']);

    // Search index was rebuilt synchronously enough to match the merged DB.
    expect(getSearchIndexSize()).toBe(4);
    expect(querySearchIndex('Local Only Entry').map((r) => r.id)).toContain('item-local');
    expect(querySearchIndex('Disk Only Entry').map((r) => r.id)).toContain('item-disk');
    expect(querySearchIndex('Conflict Copy').map((r) => r.id)).toContain(String(copy!.id));
    expect(querySearchIndex('alice-disk').map((r) => r.id)).toContain(String(copy!.id));

    // --- Persistence: lock, unlock, and confirm the merged DB was saved ---
    const lockResult = await invokeIpc<IpcResult>(IPC_CHANNELS.AUTH_LOCK);
    expect(lockResult.success).toBe(true);
    const unlockResult = await invokeIpc<IpcResult>(IPC_CHANNELS.AUTH_UNLOCK, {
      masterPassword: MASTER_PASSWORD,
      vaultId,
    });
    expect(unlockResult.success).toBe(true);

    // Lock wiped the previously held DEK buffer; use the freshly unlocked key.
    const unlockedDek = getMasterKey();
    expect(unlockedDek).not.toBeNull();
    const persistedItems = readItems(getDatabase(), unlockedDek!);
    expect(persistedItems).toHaveLength(4);
    const persistedByTitle = new Map(persistedItems.map((row) => [String(row.title), row]));
    expect(persistedByTitle.get('Local Only Entry')?.password).toBe('LocalOnlyPass!1');
    expect(persistedByTitle.get('Disk Only Entry')?.password).toBe('DiskOnlyPass!2');
    expect(persistedByTitle.get('Shared Account')?.password).toBe('LocalSecret!1');
    expect(persistedByTitle.get('Shared Account (Conflict Copy)')?.password).toBe('DiskSecret!2');
  });
});
