import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import type { Database as SqlJsDatabase } from 'sql.js';
import { createTestDatabase, destroyTestDatabase } from '../../helpers/testDatabase';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import { MAX_FIELD_LENGTHS } from '@shared/constants';
import type { ItemDecrypted } from '@shared/types';
import { encryptString, decryptString } from '@main/crypto/encryption';
import { secureClearString, secureClear } from '@shared/secureMemory';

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
  getActiveVaultId: () => 'vault-test',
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

vi.mock('@shared/secureMemory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shared/secureMemory')>();
  return {
    ...actual,
    secureClear: vi.fn(actual.secureClear),
    secureClearString: vi.fn(actual.secureClearString),
  };
});

import { registerItemHandlers, buildUniqueDuplicateTitle } from '@main/ipc/itemHandlers';
import { ItemRepository } from '@main/database/repositories/ItemRepository';
import { CustomFieldRepository } from '@main/database/repositories/CustomFieldRepository';
import { PasswordHistoryRepository } from '@main/database/repositories/PasswordHistoryRepository';
import { FileAttachmentRepository } from '@main/database/repositories/FileAttachmentRepository';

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

const itemRepo = new ItemRepository();
const customFieldRepo = new CustomFieldRepository();
const historyRepo = new PasswordHistoryRepository();
const attachmentRepo = new FileAttachmentRepository();

const FOLDER_ID = 'folder-work';
const SOURCE_ID = 'item-source';
const SOURCE_PASSWORD = 'S0urce!P@ssw0rd';
const SOURCE_NOTES = 'source notes';
const SOURCE_OTP = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const FIELD_VALUE = 'field-secret-value';

function clearTables(db: SqlJsDatabase): void {
  db.run('DELETE FROM item_password_history');
  db.run('DELETE FROM item_custom_fields');
  db.run('DELETE FROM item_tags');
  db.run('DELETE FROM attachments');
  db.run('DELETE FROM items');
  db.run('DELETE FROM trash');
  db.run('DELETE FROM tags');
  db.run('DELETE FROM folders');
}

function seedSource(extra: { title?: string; isFavorite?: boolean } = {}): void {
  const db = hoisted.db!;
  db.run(
    `INSERT INTO folders (id, parent_id, name, created_at, updated_at, sort_order)
     VALUES (?, NULL, 'Work', 1, 1, 0)`,
    [FOLDER_ID],
  );

  const passwordEncrypted = encryptString(SOURCE_PASSWORD, hoisted.key);
  const notesEncrypted = encryptString(SOURCE_NOTES, hoisted.key);
  const otpEncrypted = encryptString(SOURCE_OTP, hoisted.key);
  const fieldEncrypted = encryptString(FIELD_VALUE, hoisted.key);

  db.run(
    `INSERT INTO items
       (id, folder_id, title, username, password_encrypted, password_updated_at, url,
        notes_encrypted, emoji, cover_image, created_at, updated_at, is_favorite, sort_order,
        otp_secret, otp_period, otp_digits, otp_algorithm)
     VALUES (?, ?, ?, 'alice@example.com', ?, ?, 'https://example.com', ?, '🔑', NULL, 1000, 2000, ?, 0, ?, 30, 6, 'SHA1')`,
    [
      SOURCE_ID,
      FOLDER_ID,
      extra.title ?? 'Bank Login',
      passwordEncrypted,
      1500,
      notesEncrypted,
      extra.isFavorite === false ? 0 : 1,
      otpEncrypted,
    ],
  );

  db.run(
    `INSERT INTO item_custom_fields (id, item_id, label, field_type, value_encrypted, sort_order, created_at, updated_at)
     VALUES ('field-1', ?, 'API Secret', 'hidden', ?, 0, 1000, 1000)`,
    [SOURCE_ID, fieldEncrypted],
  );

  db.run(`INSERT INTO tags (id, name, color) VALUES ('tag-1', 'Finance', '#6366f1')`);
  db.run(`INSERT INTO item_tags (item_id, tag_id) VALUES (?, 'tag-1')`, [SOURCE_ID]);

  db.run(
    `INSERT INTO item_password_history (id, item_id, password_encrypted, changed_at)
     VALUES ('hist-1', ?, ?, 1200)`,
    [SOURCE_ID, encryptString('Old!Passw0rd', hoisted.key)],
  );

  db.run(
    `INSERT INTO attachments (id, item_id, folder_id, file_name, mime_type, file_size, storage_path, created_at)
     VALUES ('att-1', ?, NULL, 'doc.pdf', 'application/pdf', 1234, 'doc.pdf.enc', 1000)`,
    [SOURCE_ID],
  );
}

function countRows(table: string, where: string, params: unknown[]): number {
  const db = hoisted.db!;
  const stmt = db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE ${where}`);
  stmt.bind(params as never[]);
  stmt.step();
  const count = (stmt.getAsObject() as { c: number }).c;
  stmt.free();
  return count;
}

describe('buildUniqueDuplicateTitle (Fase 3)', () => {
  it('produces (Copy), (Copy 2), … with case-insensitive comparison', () => {
    expect(buildUniqueDuplicateTitle('Bank', [])).toBe('Bank (Copy)');
    expect(buildUniqueDuplicateTitle('Bank', ['Bank (Copy)'])).toBe('Bank (Copy 2)');
    expect(buildUniqueDuplicateTitle('Bank', ['bank (copy)', 'BANK (COPY 2)'])).toBe(
      'Bank (Copy 3)',
    );
  });

  it('truncates the base title safely to ITEM_TITLE limit', () => {
    const base = 'A'.repeat(MAX_FIELD_LENGTHS.ITEM_TITLE);
    const result = buildUniqueDuplicateTitle(base, [base]);
    expect(result.length).toBeLessThanOrEqual(MAX_FIELD_LENGTHS.ITEM_TITLE);
    expect(result.endsWith('(Copy)')).toBe(true);
  });
});

describe('item:duplicate handler (Fase 3 Task 3.1)', () => {
  beforeAll(() => {
    registerItemHandlers();
  });

  beforeEach(async () => {
    if (!hoisted.db) {
      hoisted.db = await createTestDatabase();
    }
    clearTables(hoisted.db);
    hoisted.dbOpen = true;
    hoisted.upserted = [];
    hoisted.saveCount = 0;
    vi.mocked(secureClear).mockClear();
    vi.mocked(secureClearString).mockClear();
  });

  afterAll(() => {
    hoisted.db = null;
    destroyTestDatabase();
  });

  it('duplicates with fresh IVs, copies tags/custom fields, skips history & attachments', async () => {
    seedSource();
    const sourceBefore = itemRepo.getById(SOURCE_ID)!;

    const result = await invokeIpc<IpcResult<ItemDecrypted>>(IPC_CHANNELS.ITEM_DUPLICATE, {
      itemId: SOURCE_ID,
    });
    expect(result.success, result.error).toBe(true);

    const copy = result.data!;
    expect(copy.id).not.toBe(SOURCE_ID);
    expect(copy.folderId).toBe(FOLDER_ID);
    expect(copy.title).toBe('Bank Login (Copy)');
    expect(copy.username).toBe('alice@example.com');
    expect(copy.url).toBe('https://example.com');
    expect(copy.password).toBe(SOURCE_PASSWORD);
    expect(copy.notes).toBe(SOURCE_NOTES);
    expect(copy.isFavorite).toBe(false);
    expect(copy.passwordUpdatedAt).toBeGreaterThan(0);

    // OTP secret is NOT copied by default.
    expect(copy.otp).toBeNull();

    // Custom fields and tags are copied with fresh ciphertext.
    expect(copy.customFields).toHaveLength(1);
    expect(copy.customFields![0].label).toBe('API Secret');
    expect(copy.customFields![0].value).toBe(FIELD_VALUE);
    expect(copy.customFields![0].id).not.toBe('field-1');
    expect(copy.tags?.map((tag) => tag.id)).toEqual(['tag-1']);

    const copyRow = itemRepo.getById(copy.id)!;
    expect(
      Buffer.from(copyRow.passwordEncrypted!).equals(Buffer.from(sourceBefore.passwordEncrypted!)),
    ).toBe(false);
    expect(
      Buffer.from(copyRow.notesEncrypted!).equals(Buffer.from(sourceBefore.notesEncrypted!)),
    ).toBe(false);

    const sourceField = customFieldRepo.getByItemId(SOURCE_ID)[0];
    const copyField = customFieldRepo.getByItemId(copy.id)[0];
    expect(
      Buffer.from(copyField.valueEncrypted).equals(Buffer.from(sourceField.valueEncrypted)),
    ).toBe(false);
    expect(decryptString(Buffer.from(copyField.valueEncrypted), hoisted.key)).toBe(FIELD_VALUE);

    // History and attachments are intentionally not copied.
    expect(historyRepo.getByItemId(copy.id, 10)).toHaveLength(0);
    expect(attachmentRepo.getByItem(copy.id)).toHaveLength(0);
    expect(countRows('item_password_history', 'item_id = ?', [copy.id])).toBe(0);

    // Persistence + search index refresh.
    expect(hoisted.saveCount).toBe(1);
    expect(hoisted.upserted).toContain(copy.id);
  });

  it('copies the OTP secret only when includeOtp is true, with a fresh IV', async () => {
    seedSource();
    const sourceBefore = itemRepo.getById(SOURCE_ID)!;

    const result = await invokeIpc<IpcResult<ItemDecrypted>>(IPC_CHANNELS.ITEM_DUPLICATE, {
      itemId: SOURCE_ID,
      options: { includeOtp: true },
    });
    expect(result.success, result.error).toBe(true);
    expect(result.data!.otp).not.toBeNull();
    expect(result.data!.otp!.secret).toBe('');

    const copyRow = itemRepo.getById(result.data!.id)!;
    expect(copyRow.otpSecretEncrypted).not.toBeNull();
    expect(
      Buffer.from(copyRow.otpSecretEncrypted!).equals(
        Buffer.from(sourceBefore.otpSecretEncrypted!),
      ),
    ).toBe(false);
    expect(decryptString(Buffer.from(copyRow.otpSecretEncrypted!), hoisted.key)).toBe(SOURCE_OTP);
  });

  it('honours includePassword/includeNotes/includeCustomFields/includeTags = false', async () => {
    seedSource();

    const result = await invokeIpc<IpcResult<ItemDecrypted>>(IPC_CHANNELS.ITEM_DUPLICATE, {
      itemId: SOURCE_ID,
      options: {
        includePassword: false,
        includeNotes: false,
        includeCustomFields: false,
        includeTags: false,
      },
    });
    expect(result.success, result.error).toBe(true);

    const copy = result.data!;
    expect(copy.password).toBe('');
    expect(copy.notes).toBeNull();
    expect(copy.customFields).toEqual([]);
    expect(copy.tags).toBeUndefined();
    expect(copy.passwordUpdatedAt).toBeNull();
  });

  it('generates the next unique title on repeated duplication', async () => {
    seedSource();

    const first = await invokeIpc<IpcResult<ItemDecrypted>>(IPC_CHANNELS.ITEM_DUPLICATE, {
      itemId: SOURCE_ID,
    });
    const second = await invokeIpc<IpcResult<ItemDecrypted>>(IPC_CHANNELS.ITEM_DUPLICATE, {
      itemId: SOURCE_ID,
    });

    expect(first.data!.title).toBe('Bank Login (Copy)');
    expect(second.data!.title).toBe('Bank Login (Copy 2)');
  });

  it('rejects invalid IDs, non-boolean options, and missing items', async () => {
    seedSource();

    const badId = await invokeIpc<IpcResult>(IPC_CHANNELS.ITEM_DUPLICATE, { itemId: 'bad id!' });
    expect(badId.success).toBe(false);

    const badOptions = await invokeIpc<IpcResult>(IPC_CHANNELS.ITEM_DUPLICATE, {
      itemId: SOURCE_ID,
      options: { includeOtp: 'yes' },
    });
    expect(badOptions.success).toBe(false);
    expect(badOptions.error).toMatch(/includeOtp/);

    const missing = await invokeIpc<IpcResult>(IPC_CHANNELS.ITEM_DUPLICATE, {
      itemId: 'item-missing',
    });
    expect(missing.success).toBe(false);
    expect(missing.error).toMatch(/Item not found/);
  });

  it('fails when the database is closed', async () => {
    hoisted.dbOpen = false;
    const result = await invokeIpc<IpcResult>(IPC_CHANNELS.ITEM_DUPLICATE, { itemId: SOURCE_ID });
    expect(result.success).toBe(false);
  });

  it('wipes transient plaintext material via secureClearString', async () => {
    seedSource();

    const result = await invokeIpc<IpcResult<ItemDecrypted>>(IPC_CHANNELS.ITEM_DUPLICATE, {
      itemId: SOURCE_ID,
      options: { includeOtp: true },
    });
    expect(result.success, result.error).toBe(true);
    expect(vi.mocked(secureClearString)).toHaveBeenCalled();
    for (const [value] of vi.mocked(secureClearString).mock.calls) {
      expect(typeof value).toBe('string');
      expect(value.length).toBeGreaterThan(0);
    }
  });
});
