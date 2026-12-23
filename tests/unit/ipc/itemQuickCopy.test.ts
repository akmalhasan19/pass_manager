import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import type { Database as SqlJsDatabase } from 'sql.js';
import { createTestDatabase, destroyTestDatabase } from '../../helpers/testDatabase';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import type { ItemQuickCopyResult, SearchResultItem } from '@shared/types';
import { encryptString } from '@main/crypto/encryption';
import { secureClearString, secureClear } from '@shared/secureMemory';

const hoisted = vi.hoisted(() => ({
  handlers: new Map<string, (_event: unknown, ...args: unknown[]) => unknown>(),
  db: null as SqlJsDatabase | null,
  dbOpen: true,
  key: Buffer.alloc(32, 7) as Buffer | null,
  clipboardText: null as string | null,
  clipboardCalls: [] as Array<{ text: string; options: Record<string, unknown> }>,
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
  saveDatabase: vi.fn(),
}));

vi.mock('@main/services/searchIndexService', () => ({
  querySearchIndex: () => [],
  readSearchSettingsFromDb: () => ({
    searchIncludeNotes: true,
    searchIncludeCustomFields: true,
  }),
}));

vi.mock('@main/services/clipboardService', () => ({
  writeToClipboard: (text: string, options: Record<string, unknown>) => {
    hoisted.clipboardText = text;
    hoisted.clipboardCalls.push({ text, options });
    return {
      clearAfterSeconds: (options.clearAfterSeconds as number | null) ?? 0,
    };
  },
}));

vi.mock('@main/ipc/settingsHandlers', () => ({
  getConfiguredClipboardAutoClearSeconds: () => 25,
}));

vi.mock('@main/services/autoLockService', () => ({
  recordVaultActivity: vi.fn(),
}));

vi.mock('@shared/secureMemory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shared/secureMemory')>();
  return {
    ...actual,
    secureClear: vi.fn(actual.secureClear),
    secureClearString: vi.fn(actual.secureClearString),
  };
});

import { registerSearchHandlers } from '@main/ipc/searchHandlers';
import { recordVaultActivity } from '@main/services/autoLockService';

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

const FOLDER_ID = 'folder-work';
const ITEM_ID = 'item-bank';
const EMPTY_ITEM_ID = 'item-empty';
const PASSWORD = 'S0urce!P@ssw0rd';
const OTP_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const USERNAME = 'alice@example.com';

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

function seedItems(): void {
  const db = hoisted.db!;
  const key = hoisted.key!;
  db.run(
    `INSERT INTO folders (id, parent_id, name, created_at, updated_at, sort_order)
     VALUES (?, NULL, 'Work', 1, 1, 0)`,
    [FOLDER_ID],
  );
  db.run(
    `INSERT INTO items
       (id, folder_id, title, username, password_encrypted, password_updated_at, url,
        notes_encrypted, emoji, cover_image, created_at, updated_at, is_favorite, sort_order,
        otp_secret, otp_period, otp_digits, otp_algorithm)
     VALUES (?, ?, 'Bank Login', ?, ?, 1500, 'https://example.com', NULL, '🔑', NULL, 1000, 2000, 0, 0, ?, 30, 6, 'SHA1')`,
    [ITEM_ID, FOLDER_ID, USERNAME, encryptString(PASSWORD, key), encryptString(OTP_SECRET, key)],
  );
  db.run(
    `INSERT INTO items
       (id, folder_id, title, username, password_encrypted, password_updated_at, url,
        notes_encrypted, emoji, cover_image, created_at, updated_at, is_favorite, sort_order,
        otp_secret, otp_period, otp_digits, otp_algorithm)
     VALUES (?, ?, 'Empty Note', NULL, NULL, NULL, NULL, NULL, '📝', NULL, 1000, 2000, 0, 1, NULL, NULL, NULL, NULL)`,
    [EMPTY_ITEM_ID, FOLDER_ID],
  );
}

describe('item:quickCopy handler (Fase 1)', () => {
  beforeAll(() => {
    registerSearchHandlers();
  });

  beforeEach(async () => {
    if (!hoisted.db) {
      hoisted.db = await createTestDatabase();
    }
    clearTables(hoisted.db);
    hoisted.dbOpen = true;
    hoisted.key = Buffer.alloc(32, 7);
    seedItems();
    hoisted.clipboardText = null;
    hoisted.clipboardCalls = [];
    vi.mocked(secureClear).mockClear();
    vi.mocked(secureClearString).mockClear();
    vi.mocked(recordVaultActivity).mockClear();
  });

  afterAll(() => {
    hoisted.db = null;
    destroyTestDatabase();
  });

  it('copies username without returning plaintext to the renderer', async () => {
    const result = await invokeIpc<IpcResult<ItemQuickCopyResult>>(IPC_CHANNELS.ITEM_QUICK_COPY, {
      itemId: ITEM_ID,
      field: 'username',
    });

    expect(result.success, result.error).toBe(true);
    expect(result.data).toEqual({ field: 'username', autoClearSeconds: 25 });
    expect(hoisted.clipboardText).toBe(USERNAME);
    expect(hoisted.clipboardCalls[0].options).toMatchObject({
      type: 'username',
      clearAfterSeconds: 25,
      showToast: true,
    });
    expect(JSON.stringify(result)).not.toContain(USERNAME);
    expect(recordVaultActivity).toHaveBeenCalledWith('desktop');
  });

  it('decrypts and copies password, then wipes transient buffers', async () => {
    const result = await invokeIpc<IpcResult<ItemQuickCopyResult>>(IPC_CHANNELS.ITEM_QUICK_COPY, {
      itemId: ITEM_ID,
      field: 'password',
    });

    expect(result.success, result.error).toBe(true);
    expect(result.data).toEqual({ field: 'password', autoClearSeconds: 25 });
    expect(hoisted.clipboardText).toBe(PASSWORD);
    expect(hoisted.clipboardCalls[0].options).toMatchObject({
      type: 'password',
      clearAfterSeconds: 25,
    });
    expect(JSON.stringify(result)).not.toContain(PASSWORD);
    expect(JSON.stringify(result)).not.toContain('passwordEncrypted');
    expect(vi.mocked(secureClearString)).toHaveBeenCalled();
    expect(vi.mocked(secureClear)).toHaveBeenCalled();
    expect(recordVaultActivity).toHaveBeenCalledWith('desktop');
  });

  it('generates and copies a 2FA code without leaking the secret', async () => {
    const result = await invokeIpc<IpcResult<ItemQuickCopyResult>>(IPC_CHANNELS.ITEM_QUICK_COPY, {
      itemId: ITEM_ID,
      field: 'otp',
    });

    expect(result.success, result.error).toBe(true);
    expect(result.data).toEqual({ field: 'otp', autoClearSeconds: 25 });
    expect(hoisted.clipboardText).toMatch(/^\d{6}$/);
    expect(JSON.stringify(result)).not.toContain(OTP_SECRET);
    expect(JSON.stringify(result)).not.toContain(hoisted.clipboardText!);
    expect(vi.mocked(secureClearString)).toHaveBeenCalled();
    expect(vi.mocked(secureClear)).toHaveBeenCalled();
    expect(recordVaultActivity).toHaveBeenCalledWith('desktop');
  });

  it('rejects when the vault is locked (no master key)', async () => {
    hoisted.key = null;
    const result = await invokeIpc<IpcResult<ItemQuickCopyResult>>(IPC_CHANNELS.ITEM_QUICK_COPY, {
      itemId: ITEM_ID,
      field: 'password',
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/master key/i);
    expect(hoisted.clipboardCalls).toHaveLength(0);
    expect(recordVaultActivity).not.toHaveBeenCalled();
  });

  it('rejects when the database is closed', async () => {
    hoisted.dbOpen = false;
    const result = await invokeIpc<IpcResult<ItemQuickCopyResult>>(IPC_CHANNELS.ITEM_QUICK_COPY, {
      itemId: ITEM_ID,
      field: 'password',
    });

    expect(result.success).toBe(false);
    expect(hoisted.clipboardCalls).toHaveLength(0);
  });

  it('rejects invalid field, invalid item id, missing item, and missing field data', async () => {
    const badField = await invokeIpc<IpcResult<ItemQuickCopyResult>>(IPC_CHANNELS.ITEM_QUICK_COPY, {
      itemId: ITEM_ID,
      field: 'notes',
    });
    expect(badField.success).toBe(false);
    expect(badField.error).toMatch(/Invalid quick-copy field/i);

    const badId = await invokeIpc<IpcResult<ItemQuickCopyResult>>(IPC_CHANNELS.ITEM_QUICK_COPY, {
      itemId: 'bad id!',
      field: 'password',
    });
    expect(badId.success).toBe(false);

    const missing = await invokeIpc<IpcResult<ItemQuickCopyResult>>(IPC_CHANNELS.ITEM_QUICK_COPY, {
      itemId: 'item-missing',
      field: 'password',
    });
    expect(missing.success).toBe(false);
    expect(missing.error).toMatch(/Item not found/i);

    const noPassword = await invokeIpc<IpcResult<ItemQuickCopyResult>>(
      IPC_CHANNELS.ITEM_QUICK_COPY,
      { itemId: EMPTY_ITEM_ID, field: 'password' },
    );
    expect(noPassword.success).toBe(false);
    expect(noPassword.error).toMatch(/no password/i);

    const noOtp = await invokeIpc<IpcResult<ItemQuickCopyResult>>(IPC_CHANNELS.ITEM_QUICK_COPY, {
      itemId: EMPTY_ITEM_ID,
      field: 'otp',
    });
    expect(noOtp.success).toBe(false);
    expect(noOtp.error).toMatch(/no OTP/i);

    const noUsername = await invokeIpc<IpcResult<ItemQuickCopyResult>>(
      IPC_CHANNELS.ITEM_QUICK_COPY,
      { itemId: EMPTY_ITEM_ID, field: 'username' },
    );
    expect(noUsername.success).toBe(false);
    expect(noUsername.error).toMatch(/no username/i);
  });

  it('item:search returns presence booleans and never secret values', async () => {
    const result = await invokeIpc<IpcResult<SearchResultItem[]>>(IPC_CHANNELS.ITEM_SEARCH, {
      query: 'Bank',
    });

    expect(result.success, result.error).toBe(true);
    const item = result.data!.find((entry) => entry.id === ITEM_ID);
    expect(item).toBeDefined();
    expect(item!.hasPassword).toBe(true);
    expect(item!.hasOtp).toBe(true);
    expect(item!.username).toBe(USERNAME);

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(PASSWORD);
    expect(serialized).not.toContain(OTP_SECRET);
    expect(serialized).not.toContain('passwordEncrypted');
    expect(serialized).not.toContain('otpSecretEncrypted');
    expect((item as unknown as Record<string, unknown>).password).toBeUndefined();
    expect((item as unknown as Record<string, unknown>).otp).toBeUndefined();
  });
});
