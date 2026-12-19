/**
 * Fase 3 integration test (v0.11.0): bulk 2FA export -> import round trip.
 *
 *   Vault A: create 12 TOTP items (mixed SHA1/SHA256/SHA512, 6/8 digits)
 *   -> otp:bulkExport (2 batches sharing one batchId)
 *   -> parse both batch URIs with parseOtpauthMigrationUri()
 *   -> Vault B: otp:bulkImport creates 12 items from the decoded entries
 *   -> otp:generateBatch produces identical TOTP codes in both vaults
 */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import { registerAuthHandlers, clearKeys } from '@main/ipc/authHandlers';
import { registerVaultHandlers } from '@main/ipc/vaultHandlers';
import { registerItemHandlers } from '@main/ipc/itemHandlers';
import { registerFolderHandlers } from '@main/ipc/folderHandlers';
import { registerOtpHandlers } from '@main/ipc/otpHandlers';
import {
  parseOtpauthMigrationUri,
  type ParsedMigrationAccount,
} from '@shared/parseOtpauthMigration';
import { closeDatabase } from '@main/database/connection';
import { invalidateRegistryCache } from '@main/file-system/vaultRegistry';
import type { BulkOtpExportResult, BulkOtpImportResult } from '@shared/types';

const testDataDir = join(process.cwd(), 'test-data', 'bulk-otp-export-import-round-trip');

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
const EXPORT_ITEM_COUNT = 12;

interface IpcResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
  throttled?: boolean;
  retryAfterMs?: number;
}

async function invokeIpc<T>(channel: string, ...args: unknown[]): Promise<T> {
  const handler = ipcHandlers.get(channel);
  if (!handler) throw new Error(`No IPC handler registered for channel: ${channel}`);
  return handler(null, ...args) as T;
}

/** RFC 4648 Base32 (no padding) for deterministic test secrets. */
function base32NoPadding(data: Uint8Array): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let out = '';
  let buffer = 0;
  let bitsLeft = 0;
  for (const byte of data) {
    buffer = (buffer << 8) | byte;
    bitsLeft += 8;
    while (bitsLeft >= 5) {
      bitsLeft -= 5;
      out += alphabet[(buffer >>> bitsLeft) & 0x1f];
    }
  }
  if (bitsLeft > 0) {
    out += alphabet[(buffer << (5 - bitsLeft)) & 0x1f];
  }
  return out;
}

const ALGORITHMS = ['SHA1', 'SHA256', 'SHA512'] as const;

interface SeedItem {
  title: string;
  username: string;
  secret: string;
  algorithm: (typeof ALGORITHMS)[number];
  digits: 6 | 8;
}

function buildSeedItems(): SeedItem[] {
  return Array.from({ length: EXPORT_ITEM_COUNT }, (_, i) => {
    const secretBytes = new Uint8Array(20);
    for (let b = 0; b < secretBytes.length; b++) {
      secretBytes[b] = ((i + 1) * 31 + b * 17) & 0xff;
    }
    return {
      title: `Service ${i + 1}`,
      username: `user${i + 1}@example.com`,
      secret: base32NoPadding(secretBytes),
      algorithm: ALGORITHMS[i % ALGORITHMS.length],
      digits: i % 2 === 0 ? 6 : 8,
    };
  });
}

async function listItemIdsByTitle(): Promise<Map<string, string>> {
  const result = await invokeIpc<IpcResult<Array<{ id: string; title: string }>>>(
    IPC_CHANNELS.ITEM_GET_ALL,
  );
  expect(result.success, result.error).toBe(true);
  return new Map((result.data ?? []).map((item) => [item.title, item.id]));
}

let vaultAId = '';
let vaultBId = '';
const seedItems = buildSeedItems();
const vaultAItemIds: string[] = [];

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

  const vaultA = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.VAULT_CREATE, {
    name: 'Round Trip Vault A',
    masterPassword: MASTER_PASSWORD,
  });
  expect(vaultA.success, vaultA.error).toBe(true);
  vaultAId = vaultA.data!.id;

  await invokeIpc<IpcResult>(IPC_CHANNELS.VAULT_SELECT, {
    vaultId: vaultAId,
    masterPassword: MASTER_PASSWORD,
  });

  const folderA = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.FOLDER_CREATE, {
    parentId: null,
    name: 'Vault A Accounts',
  });
  expect(folderA.success, folderA.error).toBe(true);

  for (const item of seedItems) {
    const created = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.ITEM_CREATE, {
      folderId: folderA.data!.id,
      title: item.title,
      username: item.username,
      otpConfig: {
        secret: item.secret,
        period: 30,
        digits: item.digits,
        algorithm: item.algorithm,
      },
    });
    expect(created.success, created.error).toBe(true);
    vaultAItemIds.push(created.data!.id);
  }
  expect(vaultAItemIds).toHaveLength(EXPORT_ITEM_COUNT);

  const vaultB = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.VAULT_CREATE, {
    name: 'Round Trip Vault B',
    masterPassword: MASTER_PASSWORD,
  });
  expect(vaultB.success, vaultB.error).toBe(true);
  vaultBId = vaultB.data!.id;

  // Ensure Vault A is active for the export step.
  await invokeIpc<IpcResult>(IPC_CHANNELS.VAULT_SELECT, {
    vaultId: vaultAId,
    masterPassword: MASTER_PASSWORD,
  });
  expect(vaultBId).toBeTruthy();
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(() => {
  closeDatabase();
  clearKeys();
  invalidateRegistryCache();
  if (existsSync(testDataDir)) {
    rmSync(testDataDir, { recursive: true, force: true });
  }
});

describe('bulkOtpExport -> bulkOtpImport round trip (Fase 3 integration)', () => {
  let exportedBatches: Array<{
    batchIndex: number;
    batchSize: number;
    batchId: number;
    uri: string;
  }> = [];
  let parsedEntries: ParsedMigrationAccount[] = [];

  it('rejects otp:bulkExport with a wrong master password and accepts the correct one', async () => {
    const wrong = await invokeIpc<IpcResult<BulkOtpExportResult>>(IPC_CHANNELS.OTP_BULK_EXPORT, {
      masterPassword: 'definitely-wrong-password',
      itemIds: vaultAItemIds,
    });
    expect(wrong.success).toBe(false);
    expect(wrong.data).toBeUndefined();

    const result = await invokeIpc<IpcResult<BulkOtpExportResult>>(IPC_CHANNELS.OTP_BULK_EXPORT, {
      masterPassword: MASTER_PASSWORD,
      itemIds: vaultAItemIds,
    });
    expect(result.success, result.error).toBe(true);
    const data = result.data!;
    expect(data.exportedCount).toBe(EXPORT_ITEM_COUNT);
    expect(data.skippedCount).toBe(0);
    expect(data.skipped).toEqual([]);
    expect(data.batches).toHaveLength(2);
    expect(data.batches.map((b) => b.accountCount)).toEqual([10, 2]);
    expect(data.batches.map((b) => b.batchIndex)).toEqual([0, 1]);
    expect(new Set(data.batches.map((b) => b.batchId)).size).toBe(1);
    exportedBatches = data.batches.map((b) => ({
      batchIndex: b.batchIndex,
      batchSize: b.batchSize,
      batchId: b.batchId,
      uri: b.uri,
    }));
  });

  it('decodes both batch URIs into 12 supported TOTP entries with intact metadata', () => {
    expect(exportedBatches).toHaveLength(2);
    parsedEntries = [];
    for (const batch of exportedBatches) {
      const parsed = parseOtpauthMigrationUri(batch.uri);
      expect(parsed).not.toBeNull();
      expect(parsed!.version).toBe(1);
      expect(parsed!.batchSize).toBe(2);
      expect(parsed!.batchIndex).toBe(batch.batchIndex);
      expect(parsed!.batchId).toBe(batch.batchId);
      for (const entry of parsed!.entries) {
        expect(entry.supported).toBe(true);
        parsedEntries.push(entry);
      }
    }
    expect(parsedEntries).toHaveLength(EXPORT_ITEM_COUNT);
    expect(parsedEntries.map((e) => e.issuer)).toEqual(seedItems.map((s) => s.title));
    expect(parsedEntries.map((e) => e.account)).toEqual(seedItems.map((s) => s.username));
    expect(parsedEntries.map((e) => e.algorithm)).toEqual(seedItems.map((s) => s.algorithm));
    expect(parsedEntries.map((e) => e.digits)).toEqual(seedItems.map((s) => s.digits));
    expect(parsedEntries.map((e) => e.secret)).toEqual(seedItems.map((s) => s.secret));
  });

  it('imports all 12 accounts into Vault B via otp:bulkImport', async () => {
    const switchToB = await invokeIpc<IpcResult>(IPC_CHANNELS.VAULT_SELECT, {
      vaultId: vaultBId,
      masterPassword: MASTER_PASSWORD,
    });
    expect(switchToB.success, switchToB.error).toBe(true);

    const folderB = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.FOLDER_CREATE, {
      parentId: null,
      name: 'Vault B Imported',
    });
    expect(folderB.success, folderB.error).toBe(true);

    const result = await invokeIpc<IpcResult<BulkOtpImportResult>>(IPC_CHANNELS.OTP_BULK_IMPORT, {
      targetFolderId: folderB.data!.id,
      entries: parsedEntries.map((entry) => ({
        mode: 'create',
        title: entry.issuer,
        username: entry.account,
        secret: entry.secret,
        period: 30,
        digits: entry.digits,
        algorithm: entry.algorithm,
      })),
    });
    expect(result.success, result.error).toBe(true);
    expect(result.data!.createdCount).toBe(EXPORT_ITEM_COUNT);
    expect(result.data!.attachedCount).toBe(0);
    expect(result.data!.skippedCount).toBe(0);
    expect(result.data!.errors).toEqual([]);

    const vaultBIds = await listItemIdsByTitle();
    expect(vaultBIds.size).toBe(EXPORT_ITEM_COUNT);
  });

  it('generates identical TOTP codes in both vaults via otp:generateBatch', async () => {
    // Freeze time at a fixed TOTP step so both vaults compute the same code.
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_010_000);

    // Vault B is active: generate codes for all imported items.
    const vaultBIds = await listItemIdsByTitle();
    const vaultBIdList = seedItems.map((item) => vaultBIds.get(item.title)!);
    expect(vaultBIdList.every(Boolean)).toBe(true);

    const codesB = await invokeIpc<
      IpcResult<Array<{ itemId: string; code: string; remaining: number; period: number }>>
    >(IPC_CHANNELS.OTP_GENERATE_BATCH, { itemIds: vaultBIdList });
    expect(codesB.success, codesB.error).toBe(true);
    expect(codesB.data).toHaveLength(EXPORT_ITEM_COUNT);

    // Switch back to Vault A: generate codes for the original items.
    const switchToA = await invokeIpc<IpcResult>(IPC_CHANNELS.VAULT_SELECT, {
      vaultId: vaultAId,
      masterPassword: MASTER_PASSWORD,
    });
    expect(switchToA.success, switchToA.error).toBe(true);

    const vaultAIdsByTitle = await listItemIdsByTitle();
    const vaultAIdList = seedItems.map((item) => vaultAIdsByTitle.get(item.title)!);
    expect(vaultAIdList.every(Boolean)).toBe(true);

    const codesA = await invokeIpc<
      IpcResult<Array<{ itemId: string; code: string; remaining: number; period: number }>>
    >(IPC_CHANNELS.OTP_GENERATE_BATCH, { itemIds: vaultAIdList });
    expect(codesA.success, codesA.error).toBe(true);
    expect(codesA.data).toHaveLength(EXPORT_ITEM_COUNT);

    const codeByTitleA = new Map(
      seedItems.map((item, index) => {
        const entry = codesA.data!.find((c) => c.itemId === vaultAIdList[index]);
        return [item.title, entry?.code];
      }),
    );
    const codeByTitleB = new Map(
      seedItems.map((item, index) => {
        const entry = codesB.data!.find((c) => c.itemId === vaultBIdList[index]);
        return [item.title, entry?.code];
      }),
    );

    for (const item of seedItems) {
      const codeA = codeByTitleA.get(item.title)!;
      const codeB = codeByTitleB.get(item.title)!;
      expect(codeA).toMatch(item.digits === 8 ? /^\d{8}$/ : /^\d{6}$/);
      expect(codeB).toBe(codeA);
    }
  });
});
