import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import type { Database as SqlJsDatabase } from 'sql.js';
import { createTestDatabase, destroyTestDatabase } from '../../helpers/testDatabase';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import { BULK_OTP_EXPORT_CONFIG } from '@shared/constants';
import type { BulkOtpExportResult } from '@shared/types';
import { parseOtpauthMigrationUri } from '@shared/parseOtpauthMigration';
import { encryptString } from '@main/crypto/encryption';
import { secureClearString, secureClear } from '@shared/secureMemory';

const hoisted = vi.hoisted(() => ({
  handlers: new Map<string, (_event: unknown, ...args: unknown[]) => unknown>(),
  db: null as SqlJsDatabase | null,
  dbOpen: true,
  hasKey: true,
  key: Buffer.alloc(32, 7),
  verifySpy: null as null | ((...args: unknown[]) => unknown),
  verifyMasterPassword: async (
    _password: string,
  ): Promise<{ valid: boolean; error?: string; retryAfterMs?: number }> => ({ valid: true }),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (_event: unknown, ...args: unknown[]) => unknown) => {
      hoisted.handlers.set(channel, handler);
    },
  },
}));

vi.mock('@main/ipc/authHandlers', () => {
  const spy = vi.fn((password: string) => hoisted.verifyMasterPassword(password));
  hoisted.verifySpy = spy as unknown as (...args: unknown[]) => unknown;
  return {
    getMasterKey: () => (hoisted.hasKey ? hoisted.key : null),
    verifyActiveVaultMasterPassword: spy,
  };
});

vi.mock('@main/database/connection', () => ({
  getDatabase: () => hoisted.db,
  isDatabaseOpen: () => hoisted.dbOpen,
  saveDatabase: vi.fn(),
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
  throttled?: boolean;
  retryAfterMs?: number;
}

async function invokeIpc<T>(channel: string, ...args: unknown[]): Promise<T> {
  const handler = hoisted.handlers.get(channel);
  if (!handler) throw new Error(`No IPC handler registered for channel: ${channel}`);
  return handler(null, ...args) as T;
}

const MASTER_PASSWORD = 'correct-horse-battery-staple';
const RFC_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const SHA256_SECRET = 'JBSWY3DPEHPK3PXP';
const SHA512_SECRET = 'MFRGGZDFMZTWQ2LK';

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
  title?: string;
  username?: string;
  otpSecret?: string | Buffer | null;
  otpPeriod?: number;
  otpDigits?: number;
  otpAlgorithm?: string;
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
      null,
      opts.title ?? opts.id,
      opts.username ?? '',
      '',
      null,
      0,
      1000,
      1000,
      secretBlob,
      opts.otpPeriod ?? 30,
      opts.otpDigits ?? 6,
      opts.otpAlgorithm ?? 'SHA1',
    ],
  );
}

describe('otp:bulkExport handler (Fase 3)', () => {
  beforeAll(() => {
    registerOtpHandlers();
  });

  beforeEach(async () => {
    if (!hoisted.db) {
      hoisted.db = await createTestDatabase();
    }
    clearTables(hoisted.db);
    hoisted.dbOpen = true;
    hoisted.hasKey = true;
    hoisted.verifyMasterPassword = async (password: string) =>
      password === MASTER_PASSWORD
        ? { valid: true }
        : { valid: false, error: 'Invalid current master password.' };
    vi.mocked(hoisted.verifySpy!).mockClear();
    vi.mocked(secureClear).mockClear();
    vi.mocked(secureClearString).mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(() => {
    hoisted.db = null;
    destroyTestDatabase();
  });

  it('rejects when the database is closed or no master key is available', async () => {
    hoisted.dbOpen = false;
    const closed = await invokeIpc<IpcResult<BulkOtpExportResult>>(IPC_CHANNELS.OTP_BULK_EXPORT, {
      masterPassword: MASTER_PASSWORD,
      itemIds: ['item-1'],
    });
    expect(closed.success).toBe(false);
    expect(hoisted.verifySpy).not.toHaveBeenCalled();

    hoisted.dbOpen = true;
    hoisted.hasKey = false;
    const locked = await invokeIpc<IpcResult<BulkOtpExportResult>>(IPC_CHANNELS.OTP_BULK_EXPORT, {
      masterPassword: MASTER_PASSWORD,
      itemIds: ['item-1'],
    });
    expect(locked.success).toBe(false);
    expect(hoisted.verifySpy).not.toHaveBeenCalled();
  });

  it('validates itemIds: non-array, empty, non-string, invalid format, and max entries', async () => {
    const notArray = await invokeIpc<IpcResult<BulkOtpExportResult>>(IPC_CHANNELS.OTP_BULK_EXPORT, {
      masterPassword: MASTER_PASSWORD,
      itemIds: 'item-1',
    });
    expect(notArray.success).toBe(false);

    const empty = await invokeIpc<IpcResult<BulkOtpExportResult>>(IPC_CHANNELS.OTP_BULK_EXPORT, {
      masterPassword: MASTER_PASSWORD,
      itemIds: [],
    });
    expect(empty.success).toBe(false);

    const nonString = await invokeIpc<IpcResult<BulkOtpExportResult>>(
      IPC_CHANNELS.OTP_BULK_EXPORT,
      { masterPassword: MASTER_PASSWORD, itemIds: [123] },
    );
    expect(nonString.success).toBe(false);

    const badId = await invokeIpc<IpcResult<BulkOtpExportResult>>(IPC_CHANNELS.OTP_BULK_EXPORT, {
      masterPassword: MASTER_PASSWORD,
      itemIds: ['bad id!'],
    });
    expect(badId.success).toBe(false);

    const tooMany = await invokeIpc<IpcResult<BulkOtpExportResult>>(IPC_CHANNELS.OTP_BULK_EXPORT, {
      masterPassword: MASTER_PASSWORD,
      itemIds: Array.from(
        { length: BULK_OTP_EXPORT_CONFIG.MAX_ENTRIES_PER_EXPORT + 1 },
        (_, i) => `item-${i}`,
      ),
    });
    expect(tooMany.success).toBe(false);
    expect(tooMany.error).toMatch(String(BULK_OTP_EXPORT_CONFIG.MAX_ENTRIES_PER_EXPORT));
    // Master password must not even be verified for invalid requests.
    expect(hoisted.verifySpy).not.toHaveBeenCalled();
  });

  it('rejects a wrong master password without touching items or returning data', async () => {
    insertItem({ id: 'item-ok', title: 'GitHub', username: 'alice', otpSecret: RFC_SECRET });

    const result = await invokeIpc<IpcResult<BulkOtpExportResult>>(IPC_CHANNELS.OTP_BULK_EXPORT, {
      masterPassword: 'wrong-password',
      itemIds: ['item-ok'],
    });
    expect(result.success).toBe(false);
    expect(result.data).toBeUndefined();
    expect(result.error).toBeTruthy();
    expect(JSON.stringify(result)).not.toContain(RFC_SECRET);
    expect(JSON.stringify(result)).not.toContain('otpauth-migration');
  });

  it('propagates active throttle state with retryAfterMs', async () => {
    hoisted.verifyMasterPassword = async () => ({
      valid: false,
      error: 'Too many failed attempts. Please try again later.',
      retryAfterMs: 30_000,
    });

    const result = await invokeIpc<IpcResult<BulkOtpExportResult>>(IPC_CHANNELS.OTP_BULK_EXPORT, {
      masterPassword: MASTER_PASSWORD,
      itemIds: ['item-1'],
    });
    expect(result.success).toBe(false);
    expect(result.throttled).toBe(true);
    expect(result.retryAfterMs).toBe(30_000);
    expect(result.data).toBeUndefined();
  });

  it('exports standard-period items into parsable migration batches and skips others explicitly', async () => {
    insertItem({
      id: 'item-sha1',
      title: 'GitHub',
      username: 'alice@example.com',
      otpSecret: RFC_SECRET,
      otpAlgorithm: 'SHA1',
      otpDigits: 6,
    });
    insertItem({
      id: 'item-sha256',
      title: 'AWS',
      username: 'bob',
      otpSecret: SHA256_SECRET,
      otpAlgorithm: 'SHA256',
      otpDigits: 8,
    });
    insertItem({
      id: 'item-sha512',
      title: 'Bank',
      otpSecret: SHA512_SECRET,
      otpAlgorithm: 'SHA512',
      otpDigits: 6,
    });
    insertItem({
      id: 'item-period-60',
      title: 'NonStandard',
      otpSecret: RFC_SECRET,
      otpPeriod: 60,
    });
    insertItem({ id: 'item-no-otp', title: 'Plain Login' });
    insertItem({
      id: 'item-corrupt',
      title: 'Corrupt',
      otpSecret: Buffer.from('not-valid-ciphertext'),
    });

    const result = await invokeIpc<IpcResult<BulkOtpExportResult>>(IPC_CHANNELS.OTP_BULK_EXPORT, {
      masterPassword: MASTER_PASSWORD,
      itemIds: [
        'item-sha1',
        'item-sha1',
        'item-sha256',
        'item-sha512',
        'item-period-60',
        'item-no-otp',
        'item-corrupt',
        'item-missing',
      ],
    });

    expect(result.success, result.error).toBe(true);
    expect(hoisted.verifySpy).toHaveBeenCalledWith(MASTER_PASSWORD);

    const data = result.data!;
    expect(data.exportedCount).toBe(3);
    expect(data.skippedCount).toBe(4);
    expect(data.batches).toHaveLength(1);
    expect(data.batches[0].accountCount).toBe(3);

    const skippedReasons = new Map(data.skipped.map((s) => [s.itemId, s.reason]));
    expect(skippedReasons.get('item-period-60')).toBe('non-standard-period');
    expect(skippedReasons.get('item-no-otp')).toBe('no-otp');
    expect(skippedReasons.get('item-corrupt')).toBe('decrypt-failed');
    expect(skippedReasons.get('item-missing')).toBe('item-not-found');

    const parsed = parseOtpauthMigrationUri(data.batches[0].uri)!;
    expect(parsed).not.toBeNull();
    expect(parsed.entries).toHaveLength(3);
    expect(parsed.entries.every((e) => e.supported)).toBe(true);
    expect(parsed.entries.map((e) => e.algorithm)).toEqual(['SHA1', 'SHA256', 'SHA512']);
    expect(parsed.entries.map((e) => e.digits)).toEqual([6, 8, 6]);
    expect(parsed.entries.map((e) => e.issuer)).toEqual(['GitHub', 'AWS', 'Bank']);
    expect(parsed.entries.map((e) => e.account)).toEqual(['alice@example.com', 'bob', 'Bank']);
  });

  it('wipes masterPassword and decrypted secret material in finally', async () => {
    insertItem({ id: 'item-sha1', title: 'GitHub', otpSecret: RFC_SECRET });

    const request = { masterPassword: MASTER_PASSWORD, itemIds: ['item-sha1'] };
    const result = await invokeIpc<IpcResult<BulkOtpExportResult>>(
      IPC_CHANNELS.OTP_BULK_EXPORT,
      request,
    );
    expect(result.success, result.error).toBe(true);

    expect(vi.mocked(secureClear)).toHaveBeenCalled();
    expect(vi.mocked(secureClearString)).toHaveBeenCalled();
    const wipedStrings = vi.mocked(secureClearString).mock.calls.map(([value]) => value);
    expect(wipedStrings).toContain(MASTER_PASSWORD);
    expect(wipedStrings.some((value) => typeof value === 'string' && value === RFC_SECRET)).toBe(
      true,
    );
    // Request object's password is zeroed in place.
    expect(request.masterPassword).toBe('');
  });

  it('never logs secrets, URIs, or the master password', async () => {
    insertItem({
      id: 'item-sha1',
      title: 'GitHub',
      username: 'alice',
      otpSecret: RFC_SECRET,
    });

    const spies = [
      vi.spyOn(console, 'log').mockImplementation(() => {}),
      vi.spyOn(console, 'info').mockImplementation(() => {}),
      vi.spyOn(console, 'debug').mockImplementation(() => {}),
      vi.spyOn(console, 'warn').mockImplementation(() => {}),
      vi.spyOn(console, 'error').mockImplementation(() => {}),
    ];

    const result = await invokeIpc<IpcResult<BulkOtpExportResult>>(IPC_CHANNELS.OTP_BULK_EXPORT, {
      masterPassword: MASTER_PASSWORD,
      itemIds: ['item-sha1'],
    });
    expect(result.success, result.error).toBe(true);

    const logged = spies.flatMap((spy) => spy.mock.calls.map((args) => JSON.stringify(args)));
    for (const line of logged) {
      expect(line).not.toContain(RFC_SECRET);
      expect(line).not.toContain(MASTER_PASSWORD);
      expect(line).not.toContain('otpauth-migration');
    }
  });
});
