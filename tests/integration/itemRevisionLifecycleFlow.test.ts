/**
 * Fase 2 integration test: item-level encrypted revision history lifecycle.
 *
 * Part A: v9 -> v10 additive migration is idempotent.
 * Part B: drives the real IPC handlers (auth, vault, item, folder) against a
 * real on-disk vault in a temp test-data directory:
 *   ITEM_CREATE -> ITEM_UPDATE captures revision -> ITEM_GET_REVISIONS
 *   (metadata-only) -> ITEM_GET_REVISION_DETAIL (decrypt on demand, raw DB
 *   blob ciphertext-only) -> ITEM_RESTORE_REVISION (current state archived
 *   as a `restore` revision, undoable) -> search index excludes masked
 *   /secret spans -> ITEM_CLEAR_REVISIONS.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import { registerAuthHandlers, clearKeys } from '@main/ipc/authHandlers';
import { registerVaultHandlers } from '@main/ipc/vaultHandlers';
import { registerItemHandlers } from '@main/ipc/itemHandlers';
import { registerFolderHandlers } from '@main/ipc/folderHandlers';
import { closeDatabase, getDatabase, initializeSqlJs } from '@main/database/connection';
import { runMigrations } from '@main/database/migrations';
import { createIsolatedTestDatabase } from '../helpers/testDatabase';
import { invalidateRegistryCache } from '@main/file-system/vaultRegistry';
import { querySearchIndex } from '@main/services/searchIndexService';
import type { ItemDecrypted, ItemRevisionDetail, ItemRevisionMeta } from '@shared/types';

const testDataDir = join(process.cwd(), 'test-data', 'item-revision-flow');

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
  },
  shell: {
    showItemInFolder: vi.fn(),
  },
}));

const MASTER_PASSWORD = 'MyStr0ng!M@sterP@ssword';

const SECRET_NOTES =
  '<p>Public intro</p><span data-secret="true" class="notion-secret-span">TOP_SECRET_NOTE</span>';
const UPDATED_NOTES = '<p>Public intro updated</p>';
const OTP_SECRET = 'JBSWY3DPEHPK3PXP';
const HIDDEN_FIELD_VALUE = 'HIDDEN_FIELD_SECRET';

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

function resetTestData(): void {
  closeDatabase();
  clearKeys();
  invalidateRegistryCache();

  if (existsSync(testDataDir)) {
    rmSync(testDataDir, { recursive: true, force: true });
  }
  mkdirSync(join(testDataDir, 'vaults'), { recursive: true });
  mkdirSync(join(testDataDir, 'vault-auth'), { recursive: true });
}

async function createVaultAndFolder(): Promise<{ vaultId: string; folderId: string }> {
  const vaultResult = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.VAULT_CREATE, {
    name: 'Revision Flow Vault',
    masterPassword: MASTER_PASSWORD,
  });
  expect(vaultResult.success, vaultResult.error).toBe(true);
  const vaultId = vaultResult.data!.id;

  const folderResult = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.FOLDER_CREATE, {
    parentId: null,
    name: 'Revision Folder',
  });
  expect(folderResult.success).toBe(true);
  return { vaultId, folderId: folderResult.data!.id };
}

async function createItem(folderId: string): Promise<ItemDecrypted> {
  const result = await invokeIpc<IpcResult<ItemDecrypted>>(IPC_CHANNELS.ITEM_CREATE, {
    folderId,
    title: 'Revision Flow Item',
    username: 'user@example.com',
    password: 'Alpha!Pass123',
    url: 'https://example.com',
    notes: SECRET_NOTES,
    emoji: null,
    otpConfig: { secret: OTP_SECRET, period: 30, digits: 6, algorithm: 'SHA1' },
    customFields: [
      { label: 'API Key', fieldType: 'hidden', value: HIDDEN_FIELD_VALUE, sortOrder: 0 },
    ],
  });
  expect(result.success, result.error).toBe(true);
  return result.data!;
}

async function listRevisions(itemId: string): Promise<ItemRevisionMeta[]> {
  const result = await invokeIpc<IpcResult<ItemRevisionMeta[]>>(IPC_CHANNELS.ITEM_GET_REVISIONS, {
    itemId,
  });
  expect(result.success, result.error).toBe(true);
  return result.data ?? [];
}

async function getRevisionDetail(itemId: string, revisionId: string): Promise<ItemRevisionDetail> {
  const result = await invokeIpc<IpcResult<ItemRevisionDetail>>(
    IPC_CHANNELS.ITEM_GET_REVISION_DETAIL,
    { itemId, revisionId },
  );
  expect(result.success, result.error).toBe(true);
  return result.data!;
}

describe('Fase 2: Item revision history migration (v9 -> v10)', () => {
  it('migrates a v9 database additively and is idempotent', async () => {
    const db = await createIsolatedTestDatabase();
    try {
      // Simulate a v9 database: no item_revisions table, no setting row.
      db.run('DROP TABLE IF EXISTS item_revisions');
      db.run("DELETE FROM settings WHERE key IN ('itemRevisionsEnabled', 'schema_version')");
      db.run("INSERT INTO settings (key, value) VALUES ('schema_version', '9')");

      expect(() => runMigrations(db)).not.toThrow();

      const tables = db.exec(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'item_revisions'",
      );
      expect(tables).toHaveLength(1);
      expect(tables[0].values[0][0]).toBe('item_revisions');

      const indexes = db.exec(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_item_revisions_item'",
      );
      expect(indexes).toHaveLength(1);

      const setting = db.exec("SELECT value FROM settings WHERE key = 'itemRevisionsEnabled'");
      expect(setting[0].values[0][0]).toBe('true');

      const version = db.exec("SELECT value FROM settings WHERE key = 'schema_version'");
      expect(version[0].values[0][0]).toBe('10');

      // Force the v10 migration block to run a second time: must not throw
      // and must keep the setting/value intact.
      db.run("UPDATE settings SET value = '9' WHERE key = 'schema_version'");
      expect(() => runMigrations(db)).not.toThrow();
      const versionAfter = db.exec("SELECT value FROM settings WHERE key = 'schema_version'");
      expect(versionAfter[0].values[0][0]).toBe('10');
      const settingAfter = db.exec("SELECT value FROM settings WHERE key = 'itemRevisionsEnabled'");
      expect(settingAfter[0].values[0][0]).toBe('true');
    } finally {
      db.close();
    }
  });
});

describe('Fase 2: Item revision history lifecycle (integration)', () => {
  beforeAll(async () => {
    registerAuthHandlers();
    registerVaultHandlers();
    registerItemHandlers();
    registerFolderHandlers();
    await initializeSqlJs();
  });

  afterAll(() => {
    closeDatabase();
    clearKeys();
  });

  beforeEach(() => {
    resetTestData();
  });

  it('captures updates, previews encrypted revisions, restores with undo, and clears', async () => {
    const { folderId } = await createVaultAndFolder();
    const item = await createItem(folderId);

    expect(item.notes).toBe(SECRET_NOTES);
    expect(item.customFields?.[0]?.value).toBe(HIDDEN_FIELD_VALUE);
    expect(await listRevisions(item.id)).toHaveLength(0);

    // Editing notes captures the pre-update state as a revision.
    const updateResult = await invokeIpc<IpcResult<ItemDecrypted>>(IPC_CHANNELS.ITEM_UPDATE, {
      id: item.id,
      notes: UPDATED_NOTES,
    });
    expect(updateResult.success, updateResult.error).toBe(true);
    expect(updateResult.data!.notes).toBe(UPDATED_NOTES);

    const revisions = await listRevisions(item.id);
    expect(revisions).toHaveLength(1);
    expect(revisions[0].changedFields).toEqual(['notes']);
    expect(revisions[0].reason).toBe('edit');
    // Metadata-only list must not expose encrypted snapshot blobs.
    expect('snapshotEncrypted' in (revisions[0] as unknown as Record<string, unknown>)).toBe(false);

    // Detail decrypts on demand with the full pre-update snapshot.
    const detail = await getRevisionDetail(item.id, revisions[0].id);
    expect(detail.snapshot.notes).toBe(SECRET_NOTES);
    expect(detail.snapshot.title).toBe('Revision Flow Item');
    expect(detail.snapshot.username).toBe('user@example.com');
    expect(detail.snapshot.url).toBe('https://example.com');
    expect(detail.snapshot.otp).toEqual({
      secret: OTP_SECRET,
      period: 30,
      digits: 6,
      algorithm: 'SHA1',
    });
    expect(detail.snapshot.customFields).toEqual([
      { label: 'API Key', fieldType: 'hidden', value: HIDDEN_FIELD_VALUE, sortOrder: 0 },
    ]);

    // Raw DB blob must contain ciphertext only (zero plaintext secret leak).
    const db = getDatabase();
    if (!db) throw new Error('Database not available');
    const stmt = db.prepare('SELECT snapshot_encrypted FROM item_revisions WHERE id = ?');
    stmt.bind([revisions[0].id]);
    expect(stmt.step()).toBe(true);
    const rawBlob = stmt.getAsObject().snapshot_encrypted as Uint8Array;
    stmt.free();
    const rawText = Buffer.from(rawBlob).toString('utf-8');
    expect(rawText).not.toContain('TOP_SECRET_NOTE');
    expect(rawText).not.toContain(HIDDEN_FIELD_VALUE);
    expect(rawText).not.toContain(OTP_SECRET);

    // Move the existing revision outside the 60s coalescing window so the
    // restore archive below becomes a distinct revision.
    db.run('UPDATE item_revisions SET created_at = created_at - 70000 WHERE item_id = ?', [
      item.id,
    ]);

    // Restore notes only: the current state is archived as `restore` first so
    // the restore itself can be undone.
    const restoreResult = await invokeIpc<IpcResult<ItemDecrypted>>(
      IPC_CHANNELS.ITEM_RESTORE_REVISION,
      { itemId: item.id, revisionId: revisions[0].id, fields: ['notes'] },
    );
    expect(restoreResult.success, restoreResult.error).toBe(true);
    expect(restoreResult.data!.notes).toBe(SECRET_NOTES);
    expect(restoreResult.data!.password).toBe('Alpha!Pass123');

    const afterRestore = await listRevisions(item.id);
    expect(afterRestore).toHaveLength(2);
    const restoreRevision = afterRestore[0];
    expect(restoreRevision.reason).toBe('restore');
    expect(restoreRevision.changedFields).toEqual(['notes']);
    const restoreDetail = await getRevisionDetail(item.id, restoreRevision.id);
    expect(restoreDetail.snapshot.notes).toBe(UPDATED_NOTES);

    // Search index: masked /secret span text never leaks into the index, while
    // the public notes plaintext remains searchable.
    expect(querySearchIndex('TOP_SECRET_NOTE')).toEqual([]);
    expect(querySearchIndex('Public intro').map((result) => result.id)).toContain(item.id);

    // Undo the restore using the archived `restore` revision.
    const undoResult = await invokeIpc<IpcResult<ItemDecrypted>>(
      IPC_CHANNELS.ITEM_RESTORE_REVISION,
      { itemId: item.id, revisionId: restoreRevision.id, fields: ['notes'] },
    );
    expect(undoResult.success, undoResult.error).toBe(true);
    expect(undoResult.data!.notes).toBe(UPDATED_NOTES);
    expect(undoResult.data!.password).toBe('Alpha!Pass123');
    expect(await listRevisions(item.id)).toHaveLength(3);

    // Clear revisions removes every saved revision for the item.
    const clearResult = await invokeIpc<IpcResult>(IPC_CHANNELS.ITEM_CLEAR_REVISIONS, {
      itemId: item.id,
    });
    expect(clearResult.success, clearResult.error).toBe(true);
    expect(await listRevisions(item.id)).toEqual([]);
  }, 30000);

  it('rejects cross-item revision access through IPC (anti-IDOR)', async () => {
    const { folderId } = await createVaultAndFolder();
    const itemA = await createItem(folderId);

    const updateResult = await invokeIpc<IpcResult<ItemDecrypted>>(IPC_CHANNELS.ITEM_UPDATE, {
      id: itemA.id,
      notes: UPDATED_NOTES,
    });
    expect(updateResult.success).toBe(true);
    const revision = (await listRevisions(itemA.id))[0];
    expect(revision).toBeDefined();

    const itemBResult = await invokeIpc<IpcResult<ItemDecrypted>>(IPC_CHANNELS.ITEM_CREATE, {
      folderId,
      title: 'Second Item',
      username: '',
      password: null,
      url: '',
      notes: 'no notes',
      emoji: null,
    });
    expect(itemBResult.success, itemBResult.error).toBe(true);
    const itemB = itemBResult.data!;

    const detailResult = await invokeIpc<IpcResult<ItemRevisionDetail>>(
      IPC_CHANNELS.ITEM_GET_REVISION_DETAIL,
      { itemId: itemB.id, revisionId: revision.id },
    );
    expect(detailResult.success).toBe(false);
    expect(detailResult.error).toContain('Revision not found.');

    const restoreResult = await invokeIpc<IpcResult<ItemDecrypted>>(
      IPC_CHANNELS.ITEM_RESTORE_REVISION,
      { itemId: itemB.id, revisionId: revision.id },
    );
    expect(restoreResult.success).toBe(false);
    expect(restoreResult.error).toContain('Revision not found.');
  }, 30000);
});
