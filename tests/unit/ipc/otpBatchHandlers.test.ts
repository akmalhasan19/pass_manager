import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import type { Database as SqlJsDatabase } from 'sql.js';
import { createTestDatabase, destroyTestDatabase } from '../../helpers/testDatabase';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import { OTP_BATCH_MAX_ITEMS } from '@shared/constants';
import type { AuthenticatorItemSummary, BatchOtpCodeEntry } from '@shared/types';
import { encryptString } from '@main/crypto/encryption';
import { secureClearString, secureClear } from '@shared/secureMemory';

const hoisted = vi.hoisted(() => ({
  handlers: new Map<string, (_event: unknown, ...args: unknown[]) => unknown>(),
  db: null as SqlJsDatabase | null,
  dbOpen: true,
  key: Buffer.alloc(32, 7),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (_event: unknown, ...args: unknown[]) => unknown) => {
      hoisted.handlers.set(channel, handler);
    },
  },
}));

vi.mock('@main/ipc/authHandlers', () => ({
  getMasterKey: () => hoisted.key,
}));

vi.mock('@main/database/connection', () => ({
  getDatabase: () => hoisted.db,
  isDatabaseOpen: () => hoisted.dbOpen,
}));

vi.mock('@shared/secureMemory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shared/secureMemory')>();
  return {
    ...actual,
    secureClear: vi.fn(actual.secureClear),
    secureClearString: vi.fn(actual.secureClearString),
  };
});

import { registerOtpHandlers } from '@main/ipc/otpHandlers';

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

/** RFC 6238 Appendix B test vector: SHA1 at T=59 => 94287082 (8 digits). */
const RFC_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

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

interface InsertItemOptions {
  id: string;
  folderId?: string | null;
  title?: string;
  username?: string;
  url?: string;
  emoji?: string | null;
  isFavorite?: boolean;
  otpSecret?: string | Buffer | null;
  otpPeriod?: number;
  otpDigits?: number;
  otpAlgorithm?: string;
  updatedAt?: number;
}

function insertItem(opts: InsertItemOptions): void {
  const db = hoisted.db!;
  let secretBlob: Buffer | null = null;
  if (typeof opts.otpSecret === 'string') {
    secretBlob = encryptString(opts.otpSecret, hoisted.key);
  } else if (Buffer.isBuffer(opts.otpSecret)) {
    secretBlob = opts.otpSecret;
  }
  db.run(
    `INSERT INTO items
      (id, folder_id, title, username, url, emoji, is_favorite, created_at, updated_at,
       otp_secret, otp_period, otp_digits, otp_algorithm)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      opts.id,
      opts.folderId ?? null,
      opts.title ?? opts.id,
      opts.username ?? '',
      opts.url ?? '',
      opts.emoji ?? null,
      opts.isFavorite ? 1 : 0,
      opts.updatedAt ?? 1000,
      opts.updatedAt ?? 1000,
      secretBlob,
      opts.otpPeriod ?? 30,
      opts.otpDigits ?? 6,
      opts.otpAlgorithm ?? 'SHA1',
    ],
  );
}

describe('otp batch handlers (Fase 3)', () => {
  beforeAll(() => {
    registerOtpHandlers();
  });

  beforeEach(async () => {
    if (!hoisted.db) {
      hoisted.db = await createTestDatabase();
    }
    clearTables(hoisted.db);
    hoisted.dbOpen = true;
    vi.mocked(secureClear).mockClear();
    vi.mocked(secureClearString).mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(() => {
    hoisted.db = null;
    destroyTestDatabase();
  });

  it('otp:listConfigured returns display metadata only and never leaks the secret', async () => {
    const db = hoisted.db!;
    db.run(
      `INSERT INTO folders (id, parent_id, name, created_at, updated_at, sort_order)
       VALUES ('folder-work', NULL, 'Work', 1, 1, 0)`,
    );
    insertItem({
      id: 'item-bank',
      folderId: 'folder-work',
      title: 'Bank Account',
      username: 'alice@example.com',
      url: 'https://bank.example.com',
      emoji: '🏦',
      isFavorite: true,
      otpSecret: RFC_SECRET,
      otpPeriod: 30,
      otpDigits: 8,
      otpAlgorithm: 'SHA1',
      updatedAt: 12345,
    });
    // Item without OTP must never appear in the list.
    insertItem({ id: 'item-plain', folderId: 'folder-work', title: 'Plain Login' });

    const result = await invokeIpc<IpcResult<AuthenticatorItemSummary[]>>(
      IPC_CHANNELS.OTP_LIST_CONFIGURED,
    );
    expect(result.success, result.error).toBe(true);
    expect(result.data).toHaveLength(1);

    const summary = result.data![0];
    expect(summary).toEqual({
      itemId: 'item-bank',
      folderId: 'folder-work',
      folderName: 'Work',
      title: 'Bank Account',
      username: 'alice@example.com',
      url: 'https://bank.example.com',
      emoji: '🏦',
      isFavorite: true,
      updatedAt: 12345,
      otpPeriod: 30,
      otpDigits: 8,
      otpAlgorithm: 'SHA1',
    });

    const serialized = JSON.stringify(result.data);
    expect(serialized).not.toContain(RFC_SECRET);
    expect(serialized).not.toContain('otpSecret');
    expect(serialized).not.toContain('otp_secret');
    expect(serialized).not.toContain('otpSecretEncrypted');
  });

  it('otp:listConfigured fails when the database is closed', async () => {
    hoisted.dbOpen = false;
    const result = await invokeIpc<IpcResult<AuthenticatorItemSummary[]>>(
      IPC_CHANNELS.OTP_LIST_CONFIGURED,
    );
    expect(result.success).toBe(false);
    expect(result.data).toBeUndefined();
  });

  it('otp:generateBatch generates accurate codes and handles items without OTP', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(59 * 1000);

    insertItem({
      id: 'item-bank',
      title: 'Bank Account',
      otpSecret: RFC_SECRET,
      otpPeriod: 30,
      otpDigits: 8,
      otpAlgorithm: 'SHA1',
    });
    insertItem({ id: 'item-plain', title: 'No OTP' });
    // Malformed encrypted secret: must be skipped rather than failing the batch.
    insertItem({ id: 'item-corrupt', title: 'Corrupt', otpSecret: Buffer.from('not-valid') });

    const result = await invokeIpc<IpcResult<BatchOtpCodeEntry[]>>(
      IPC_CHANNELS.OTP_GENERATE_BATCH,
      { itemIds: ['item-bank', 'item-plain', 'item-corrupt', 'item-missing'] },
    );
    expect(result.success, result.error).toBe(true);
    expect(result.data).toEqual([
      { itemId: 'item-bank', code: '94287082', remaining: 1, period: 30 },
    ]);

    const serialized = JSON.stringify(result.data);
    expect(serialized).not.toContain(RFC_SECRET);
    expect(serialized).not.toContain('secret');
  });

  it('otp:generateBatch wipes decrypted secret buffers and strings', async () => {
    insertItem({
      id: 'item-bank',
      title: 'Bank Account',
      otpSecret: RFC_SECRET,
      otpDigits: 6,
    });

    const result = await invokeIpc<IpcResult<BatchOtpCodeEntry[]>>(
      IPC_CHANNELS.OTP_GENERATE_BATCH,
      { itemIds: ['item-bank'] },
    );
    expect(result.success, result.error).toBe(true);
    expect(result.data).toHaveLength(1);
    expect(vi.mocked(secureClear)).toHaveBeenCalled();
    expect(vi.mocked(secureClearString)).toHaveBeenCalled();
    // Every call to secureClearString wiped a non-empty plaintext secret.
    for (const [value] of vi.mocked(secureClearString).mock.calls) {
      expect(typeof value).toBe('string');
      expect(value.length).toBeGreaterThan(0);
    }
  });

  it('otp:generateBatch enforces the maximum batch size and ID validation', async () => {
    const tooMany = Array.from({ length: OTP_BATCH_MAX_ITEMS + 1 }, (_, i) => `item-${i}`);
    const tooManyResult = await invokeIpc<IpcResult<BatchOtpCodeEntry[]>>(
      IPC_CHANNELS.OTP_GENERATE_BATCH,
      { itemIds: tooMany },
    );
    expect(tooManyResult.success).toBe(false);
    expect(tooManyResult.error).toMatch(/100/);

    const notArray = await invokeIpc<IpcResult<BatchOtpCodeEntry[]>>(
      IPC_CHANNELS.OTP_GENERATE_BATCH,
      { itemIds: 'item-bank' },
    );
    expect(notArray.success).toBe(false);

    const badId = await invokeIpc<IpcResult<BatchOtpCodeEntry[]>>(IPC_CHANNELS.OTP_GENERATE_BATCH, {
      itemIds: ['bad id!'],
    });
    expect(badId.success).toBe(false);

    const exactlyMax = Array.from({ length: OTP_BATCH_MAX_ITEMS }, (_, i) => `item-${i}`);
    const atLimit = await invokeIpc<IpcResult<BatchOtpCodeEntry[]>>(
      IPC_CHANNELS.OTP_GENERATE_BATCH,
      { itemIds: exactlyMax },
    );
    expect(atLimit.success, atLimit.error).toBe(true);
    expect(atLimit.data).toEqual([]);
  });
});
