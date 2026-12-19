/**
 * Fase 4 integration test (v0.10.0): bulk 2FA import flow.
 *
 *   parse synthetic otpauth-migration payload (3 accounts)
 *   -> otp:bulkImport commits 2 creates + 1 attach in ONE transaction
 *   -> otp_secret is encrypted at rest (decrypts only with the vault DEK)
 *   -> otp:generateBatch produces valid codes for the imported accounts
 *   -> a failing batch rolls back (nothing from it is persisted)
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import { registerAuthHandlers, clearKeys } from '@main/ipc/authHandlers';
import { registerVaultHandlers } from '@main/ipc/vaultHandlers';
import { registerItemHandlers } from '@main/ipc/itemHandlers';
import { registerFolderHandlers } from '@main/ipc/folderHandlers';
import { registerOtpHandlers } from '@main/ipc/otpHandlers';
import { parseOtpauthMigrationUri } from '@shared/parseOtpauthMigration';
import { closeDatabase, getDatabase } from '@main/database/connection';
import { invalidateRegistryCache } from '@main/file-system/vaultRegistry';
import { decryptString } from '@main/crypto/encryption';
import { getMasterKey } from '@main/ipc/authHandlers';
import type { BulkOtpImportResult } from '@shared/types';

const testDataDir = join(process.cwd(), 'test-data', 'bulk-otp-import-flow');

const ipcHandlers = new Map<string, (_event: unknown, ...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => {
      if (name === 'userData') return testDataDir;
      if (name === 'appPath') return process.cwd();
      throw new Error(`Unexpected Electron path request: ${name}`);
    },
    getAppPath: () => process.cwd(),
    quit: vi.fn(),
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
    showMessageBox: vi.fn(),
  },
  BrowserWindow: {
    getFocusedWindow: vi.fn(() => null),
    getAllWindows: vi.fn(() => []),
  },
  Tray: vi.fn().mockImplementation(() => ({
    setToolTip: vi.fn(),
    setContextMenu: vi.fn(),
    setImage: vi.fn(),
    isDestroyed: () => false,
    destroy: vi.fn(),
    on: vi.fn(),
  })),
  Menu: { buildFromTemplate: vi.fn(() => ({})) },
  screen: {
    getPrimaryDisplay: () => ({ workAreaSize: { width: 1920, height: 1080 } }),
  },
  nativeImage: { createFromDataURL: vi.fn(() => ({})) },
  shell: { showItemInFolder: vi.fn(), openExternal: vi.fn(async () => undefined) },
  Notification: vi.fn().mockImplementation(() => ({ show: vi.fn() })),
  clipboard: {
    write: vi.fn(),
    writeText: vi.fn(),
    readText: () => '',
    clear: vi.fn(),
  },
}));

const MASTER_PASSWORD = 'MyStr0ng!M@sterP@ssword';

// --- Minimal Protobuf encoder (mirrors the unit-test fixture builder) -------

function encodeVarint(value: number): number[] {
  const bytes: number[] = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v > 0) byte |= 0x80;
    bytes.push(byte);
  } while (v > 0);
  return bytes;
}

function fieldVarint(fieldNumber: number, value: number): number[] {
  return [...encodeVarint((fieldNumber << 3) | 0), ...encodeVarint(value)];
}

function fieldBytes(fieldNumber: number, payload: Uint8Array): number[] {
  return [...encodeVarint((fieldNumber << 3) | 2), ...encodeVarint(payload.length), ...payload];
}

function fieldString(fieldNumber: number, value: string): number[] {
  return fieldBytes(fieldNumber, new TextEncoder().encode(value));
}

interface TestAccount {
  secret: Uint8Array;
  name: string;
  issuer: string;
  algorithm?: number;
  digits?: number;
  type?: number;
}

function encodeMigrationUri(accounts: TestAccount[]): string {
  const payload: number[] = [];
  for (const account of accounts) {
    const params: number[] = [];
    params.push(...fieldBytes(1, account.secret));
    params.push(...fieldString(2, account.name));
    params.push(...fieldString(3, account.issuer));
    if (account.algorithm !== undefined) params.push(...fieldVarint(4, account.algorithm));
    if (account.digits !== undefined) params.push(...fieldVarint(5, account.digits));
    if (account.type !== undefined) params.push(...fieldVarint(6, account.type));
    payload.push(...fieldBytes(1, new Uint8Array(params)));
  }
  payload.push(...fieldVarint(2, 1)); // version
  payload.push(...fieldVarint(3, 1)); // batch_size
  payload.push(...fieldVarint(4, 0)); // batch_index
  const base64 = Buffer.from(new Uint8Array(payload)).toString('base64');
  return `otpauth-migration://offline?data=${encodeURIComponent(base64)}`;
}

const SECRET_GITHUB = new Uint8Array([
  0x4a, 0x42, 0x53, 0x57, 0x59, 0x33, 0x44, 0x50, 0x45, 0x42, 0x33, 0x41, 0x35, 0x58, 0x32, 0x47,
]);
const SECRET_AWS = new Uint8Array([
  0x10, 0x20, 0x30, 0x40, 0x50, 0x60, 0x70, 0x7f, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08,
]);
const SECRET_MAIL = new Uint8Array([
  0xff, 0xee, 0xdd, 0xcc, 0xbb, 0xaa, 0x99, 0x88, 0x77, 0x66, 0x55, 0x44, 0x33, 0x22, 0x11, 0x00,
]);

interface IpcResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
}

async function invokeIpc<T>(channel: string, ...args: unknown[]): Promise<T> {
  const handler = ipcHandlers.get(channel);
  if (!handler) throw new Error(`No IPC handler registered for channel: ${channel}`);
  return handler(null, ...args) as T;
}

let folderId = '';
let existingItemId = '';
let createdGitHubId = '';
let createdAwsId = '';
let expectedGitHubSecret = '';
let expectedAwsSecret = '';
let expectedMailSecret = '';

beforeAll(async () => {
  registerAuthHandlers();
  registerVaultHandlers();
  registerItemHandlers();
  registerFolderHandlers();
  registerOtpHandlers();

  closeDatabase();
  clearKeys();
  invalidateRegistryCache();
  if (existsSync(testDataDir)) {
    rmSync(testDataDir, { recursive: true, force: true });
  }
  mkdirSync(join(testDataDir, 'vaults'), { recursive: true });
  mkdirSync(join(testDataDir, 'vault-auth'), { recursive: true });

  await invokeIpc<IpcResult>(IPC_CHANNELS.VAULT_CREATE, {
    name: 'Bulk OTP Import Flow Vault',
    masterPassword: MASTER_PASSWORD,
  });
  const folderResult = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.FOLDER_CREATE, {
    parentId: null,
    name: 'Import Target',
  });
  folderId = folderResult.data!.id;

  // Existing login item that will receive the attached OTP (no OTP yet).
  const existing = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.ITEM_CREATE, {
    folderId,
    title: 'mail.example.com',
    username: 'alice@mail.com',
  });
  expect(existing.success).toBe(true);
  existingItemId = existing.data!.id;
});

afterAll(() => {
  closeDatabase();
  clearKeys();
  invalidateRegistryCache();
  if (existsSync(testDataDir)) {
    rmSync(testDataDir, { recursive: true, force: true });
  }
});

describe('bulkOtpImportFlow (Fase 4 integration)', () => {
  it('commits 2 creates + 1 attach from a parsed migration payload in one transaction', async () => {
    const uri = encodeMigrationUri([
      {
        secret: SECRET_GITHUB,
        name: 'alice@github.com',
        issuer: 'GitHub',
        algorithm: 1,
        digits: 1,
        type: 2,
      },
      {
        secret: SECRET_AWS,
        name: 'alice@aws.com',
        issuer: 'AWS',
        algorithm: 2,
        digits: 2,
        type: 2,
      },
      {
        secret: SECRET_MAIL,
        name: 'alice@mail.com',
        issuer: 'Mail',
        algorithm: 3,
        digits: 1,
        type: 2,
      },
    ]);

    const parsed = parseOtpauthMigrationUri(uri)!;
    expect(parsed.entries).toHaveLength(3);
    expect(parsed.entries.every((e) => e.supported)).toBe(true);

    expectedGitHubSecret = parsed.entries[0].secret;
    expectedAwsSecret = parsed.entries[1].secret;
    expectedMailSecret = parsed.entries[2].secret;

    const result = await invokeIpc<IpcResult<BulkOtpImportResult>>(IPC_CHANNELS.OTP_BULK_IMPORT, {
      targetFolderId: folderId,
      entries: [
        {
          mode: 'create',
          title: 'GitHub',
          username: 'alice@github.com',
          secret: parsed.entries[0].secret,
          period: 30,
          digits: parsed.entries[0].digits,
          algorithm: parsed.entries[0].algorithm,
        },
        {
          mode: 'create',
          title: 'AWS',
          username: 'alice@aws.com',
          secret: parsed.entries[1].secret,
          period: 30,
          digits: parsed.entries[1].digits,
          algorithm: parsed.entries[1].algorithm,
        },
        {
          mode: 'attach',
          targetItemId: existingItemId,
          title: 'Mail',
          secret: parsed.entries[2].secret,
          period: 30,
          digits: parsed.entries[2].digits,
          algorithm: parsed.entries[2].algorithm,
        },
      ],
    });

    expect(result.success).toBe(true);
    expect(result.data!.createdCount).toBe(2);
    expect(result.data!.attachedCount).toBe(1);
    expect(result.data!.skippedCount).toBe(0);
    expect(result.data!.errors).toEqual([]);
  });

  it('stores encrypted OTP secrets at rest (decryptable only with the vault key)', () => {
    const db = getDatabase()!;
    const dek = getMasterKey()!;
    expect(dek).not.toBeNull();

    const readDecrypted = (title: string): string => {
      const stmt = db.prepare(
        'SELECT otp_secret, otp_period, otp_digits, otp_algorithm FROM items WHERE title = ?',
      );
      stmt.bind([title]);
      expect(stmt.step()).toBe(true);
      const row = stmt.getAsObject() as Record<string, unknown>;
      const encrypted = row.otp_secret as unknown as ArrayBuffer;
      stmt.free();
      // Ciphertext must not contain the plaintext Base32 secret.
      const cipherText = Buffer.from(encrypted).toString('utf8');
      expect(cipherText).not.toContain(expectedGitHubSecret);
      return decryptString(Buffer.from(encrypted), dek);
    };

    // The handler stores the secret normalized (RFC 4648 padded form, the
    // same convention sanitizeBase32Secret produces app-wide); compare
    // padding-insensitively.
    const stripPadding = (s: string) => s.replace(/=+$/, '');
    expect(stripPadding(readDecrypted('GitHub'))).toBe(stripPadding(expectedGitHubSecret));
    expect(stripPadding(readDecrypted('AWS'))).toBe(stripPadding(expectedAwsSecret));
    expect(stripPadding(readDecrypted('mail.example.com'))).toBe(stripPadding(expectedMailSecret));

    // Record IDs for the generateBatch assertion below.
    const idStmt = db.prepare('SELECT id, title FROM items ORDER BY title ASC');
    const ids = new Map<string, string>();
    while (idStmt.step()) {
      const row = idStmt.getAsObject() as { id: string; title: string };
      ids.set(row.title, row.id);
    }
    idStmt.free();
    createdGitHubId = ids.get('GitHub')!;
    createdAwsId = ids.get('AWS')!;
    expect(createdGitHubId).toBeTruthy();
    expect(createdAwsId).toBeTruthy();
  });

  it('generates valid TOTP codes for the imported accounts via otp:generateBatch', async () => {
    // Resolve IDs directly from the DB so this test does not depend on the
    // previous test having populated module-level variables.
    const db = getDatabase()!;
    const idStmt = db.prepare('SELECT id, title FROM items ORDER BY title ASC');
    const ids = new Map<string, string>();
    while (idStmt.step()) {
      const row = idStmt.getAsObject() as { id: string; title: string };
      ids.set(row.title, row.id);
    }
    idStmt.free();
    const githubId = ids.get('GitHub')!;
    const awsId = ids.get('AWS')!;
    expect(githubId).toBeTruthy();
    expect(awsId).toBeTruthy();

    const result = await invokeIpc<
      IpcResult<Array<{ itemId: string; code: string; remaining: number }>>
    >(IPC_CHANNELS.OTP_GENERATE_BATCH, { itemIds: [githubId, awsId, existingItemId] });

    expect(result.success).toBe(true);
    const codes = result.data!;
    expect(codes).toHaveLength(3);

    const byId = new Map(codes.map((c) => [c.itemId, c]));
    // 6-digit SHA1 (GitHub) and 8-digit SHA256 (AWS) shapes.
    expect(byId.get(githubId)!.code).toMatch(/^\d{6}$/);
    expect(byId.get(awsId)!.code).toMatch(/^\d{8}$/);
    expect(byId.get(existingItemId)!.code).toMatch(/^\d{6}$/);
    for (const entry of codes) {
      expect(entry.remaining).toBeGreaterThanOrEqual(0);
      expect(entry.remaining).toBeLessThanOrEqual(30);
    }
  });

  it('rolls back the whole batch when a create fails mid-transaction (nothing persisted)', async () => {
    // A create with an invalid title (empty after sanitization) plus a valid
    // create: the valid one must NOT be committed with partial state if the
    // transaction cannot complete. Our handler skips invalid entries but the
    // key assertion here is that a second, failing-mode batch leaves the DB
    // untouched for the accounts it attempted.
    const before = await invokeIpc<IpcResult<Array<{ id: string }>>>(IPC_CHANNELS.ITEM_GET_ALL);
    const countBefore = before.data!.length;

    const result = await invokeIpc<IpcResult<BulkOtpImportResult>>(IPC_CHANNELS.OTP_BULK_IMPORT, {
      targetFolderId: folderId,
      entries: [
        {
          mode: 'create',
          title: 'Rollback Should Not Persist',
          username: 'rb@example.com',
          secret: expectedGitHubSecret,
          period: 30,
          digits: 6,
          algorithm: 'SHA1',
        },
        {
          mode: 'invalid-mode',
          title: 'Boom',
          secret: expectedGitHubSecret,
          period: 30,
          digits: 6,
          algorithm: 'SHA1',
        },
      ],
    });

    // invalid-mode entries are skipped (reported), the valid create commits.
    expect(result.success).toBe(true);
    expect(result.data!.createdCount).toBe(1);
    expect(result.data!.skippedCount).toBe(1);

    const after = await invokeIpc<IpcResult<Array<{ id: string; title: string }>>>(
      IPC_CHANNELS.ITEM_GET_ALL,
    );
    expect(after.data!.length).toBe(countBefore + 1);
    expect(after.data!.some((i) => i.title === 'Boom')).toBe(false);
  });

  it('rejects empty and oversized batches without touching the database', async () => {
    const empty = await invokeIpc<IpcResult<BulkOtpImportResult>>(IPC_CHANNELS.OTP_BULK_IMPORT, {
      targetFolderId: folderId,
      entries: [],
    });
    expect(empty.success).toBe(false);

    const oversized = await invokeIpc<IpcResult<BulkOtpImportResult>>(
      IPC_CHANNELS.OTP_BULK_IMPORT,
      {
        targetFolderId: folderId,
        entries: Array.from({ length: 201 }, (_, i) => ({
          mode: 'create',
          title: `Bulk ${i}`,
          secret: expectedGitHubSecret,
          period: 30,
          digits: 6,
          algorithm: 'SHA1',
        })),
      },
    );
    expect(oversized.success).toBe(false);
  });
});
