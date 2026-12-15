import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import { logger } from '@shared/logger';
import { registerAuthHandlers, clearKeys, getMasterKey } from '@main/ipc/authHandlers';
import { registerVaultHandlers } from '@main/ipc/vaultHandlers';
import { registerBackupHandlers } from '@main/ipc/backupHandlers';
import { closeDatabase } from '@main/database/connection';
import { invalidateRegistryCache } from '@main/file-system/vaultRegistry';
import { FolderRepository } from '@main/database/repositories/FolderRepository';
import { ItemRepository } from '@main/database/repositories/ItemRepository';
import { encryptString } from '@main/crypto/encryption';
import { clearSearchIndex } from '@main/services/searchIndexService';
import { getVaultAuthPath } from '@main/file-system/vaultAuthStorage';

/**
 * Fase 6 / Sub-Task 6.2.2 — Vault-hardening security invariants:
 *  1. No sensitive logging: master password, Recovery Key, and DEK
 *     encodings must never appear in logger/console output across the
 *     create → generate-recovery → lock → unlock → backup flows.
 *  2. `auth.json` (v3) never stores plaintext key material: only the
 *     Argon2id-wrapped DEK slot, KDF params, and a SHA-256 verification
 *     hash are persisted.
 *  3. The `.db` file at rest is SPDB-encrypted: no plaintext metadata
 *     (titles, usernames, passwords) leaks into the raw file bytes.
 */

const testDataDir = join(process.cwd(), 'test-data', 'vault-hardening-security');
const MASTER_PASSWORD = 'Secur1ty!Master2026';
const SECRET_ITEM_PASSWORD = 'sensitive-item-password-value';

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
  if (!handler) throw new Error(`No IPC handler registered for channel: ${channel}`);
  return handler(null, ...args) as T;
}

interface IpcResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
}

function resetTestData(): void {
  try {
    closeDatabase();
  } catch {
    // Ignore close errors during cleanup
  }
  clearKeys();
  clearSearchIndex();
  invalidateRegistryCache();
  if (existsSync(testDataDir)) {
    rmSync(testDataDir, { recursive: true, force: true });
  }
  mkdirSync(testDataDir, { recursive: true });
}

async function createVault(): Promise<{ vaultId: string; databasePath: string }> {
  const result = await invokeIpc<IpcResult<{ id: string; databasePath: string }>>(
    IPC_CHANNELS.VAULT_CREATE,
    { name: 'Security Invariants Vault', masterPassword: MASTER_PASSWORD },
  );
  expect(result.success).toBe(true);
  return { vaultId: result.data!.id, databasePath: result.data!.databasePath };
}

function serializeLogCalls(spies: Array<{ mock: { calls: unknown[][] } }>): string {
  const parts: string[] = [];
  for (const spy of spies) {
    for (const call of spy.mock.calls) {
      for (const arg of call) {
        parts.push(typeof arg === 'string' ? arg : (JSON.stringify(arg) ?? String(arg)));
      }
    }
  }
  return parts.join('\n');
}

describe('Vault hardening security invariants (Fase 6.2.2)', () => {
  const folderRepo = new FolderRepository();
  const itemRepo = new ItemRepository();

  beforeAll(() => {
    registerAuthHandlers();
    registerVaultHandlers();
    registerBackupHandlers();
  });

  afterAll(() => {
    try {
      closeDatabase();
    } catch {
      // Ignore cleanup errors
    }
    clearKeys();
    clearSearchIndex();
  });

  beforeEach(() => {
    resetTestData();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('never logs master password, Recovery Key, or DEK across create/recovery/lock/unlock/backup flows', async () => {
    const logSpies = [
      vi.spyOn(logger, 'info').mockImplementation(() => undefined),
      vi.spyOn(logger, 'warn').mockImplementation(() => undefined),
      vi.spyOn(logger, 'error').mockImplementation(() => undefined),
      vi.spyOn(logger, 'debug').mockImplementation(() => undefined),
    ];
    const consoleSpies = [
      vi.spyOn(console, 'log').mockImplementation(() => undefined),
      vi.spyOn(console, 'info').mockImplementation(() => undefined),
      vi.spyOn(console, 'warn').mockImplementation(() => undefined),
      vi.spyOn(console, 'error').mockImplementation(() => undefined),
    ];
    const allSpies = [...logSpies, ...consoleSpies];

    const { vaultId } = await createVault();

    const dek = getMasterKey();
    expect(dek).not.toBeNull();
    const dekHex = dek!.toString('hex');
    const dekBase64 = dek!.toString('base64');

    const generateResult = await invokeIpc<IpcResult<{ recoveryKey: string }>>(
      IPC_CHANNELS.AUTH_GENERATE_RECOVERY_KEY,
      { masterPassword: MASTER_PASSWORD },
    );
    expect(generateResult.success).toBe(true);
    const recoveryKey = generateResult.data!.recoveryKey;

    const lockResult = await invokeIpc<IpcResult>(IPC_CHANNELS.AUTH_LOCK);
    expect(lockResult.success).toBe(true);

    const unlockResult = await invokeIpc<IpcResult>(IPC_CHANNELS.AUTH_UNLOCK, {
      masterPassword: MASTER_PASSWORD,
      vaultId,
    });
    expect(unlockResult.success).toBe(true);

    const backupResult = await invokeIpc<IpcResult>(IPC_CHANNELS.BACKUP_CREATE_NOW, {});
    expect(backupResult.success).toBe(true);

    const logs = serializeLogCalls(allSpies);
    expect(logs).not.toContain(MASTER_PASSWORD);
    expect(logs).not.toContain(recoveryKey);
    expect(logs).not.toContain(dekHex);
    expect(logs).not.toContain(dekBase64);
  }, 120_000);

  it('stores no plaintext key material in auth.json (v3 envelope only)', async () => {
    const { vaultId } = await createVault();

    const dek = getMasterKey();
    expect(dek).not.toBeNull();
    const dekHex = dek!.toString('hex');
    const dekBase64 = dek!.toString('base64');

    const authRaw = readFileSync(getVaultAuthPath(vaultId), 'utf-8');
    const auth = JSON.parse(authRaw) as Record<string, unknown>;

    // v3 envelope present after creation/unlock.
    expect(auth.masterKeySlot).toBeDefined();
    const slot = auth.masterKeySlot as Record<string, unknown>;
    expect(typeof slot.wrappedDek).toBe('string');
    expect((slot.wrappedDek as string).length).toBeGreaterThanOrEqual(44);

    // Verification hash is a SHA-256 hex digest, not key material.
    expect(String(auth.verificationHash)).toMatch(/^[0-9a-f]{64}$/);

    // No plaintext secrets anywhere in the persisted auth file.
    expect(authRaw).not.toContain(MASTER_PASSWORD);
    expect(authRaw).not.toContain(dekHex);
    expect(authRaw).not.toContain(dekBase64);
    expect(authRaw).not.toContain(Buffer.from(MASTER_PASSWORD, 'utf-8').toString('base64'));
  }, 120_000);

  it('encrypts the .db file at rest with SPDB (no plaintext metadata in raw bytes)', async () => {
    const { databasePath } = await createVault();

    const dek = getMasterKey();
    expect(dek).not.toBeNull();
    const folder = folderRepo.create(null, 'Main');
    itemRepo.create(folder.id, {
      title: 'Plaintext Title Marker',
      username: 'marker@secret.example',
      passwordEncrypted: encryptString(SECRET_ITEM_PASSWORD, dek!) as unknown as ArrayBuffer,
    });

    const lockResult = await invokeIpc<IpcResult>(IPC_CHANNELS.AUTH_LOCK);
    expect(lockResult.success).toBe(true);

    const rawDb = readFileSync(databasePath);
    expect(rawDb.subarray(0, 4).toString('utf-8')).toBe('SPDB');
    expect(rawDb.includes(Buffer.from('Plaintext Title Marker'))).toBe(false);
    expect(rawDb.includes(Buffer.from('marker@secret.example'))).toBe(false);
    expect(rawDb.includes(Buffer.from(SECRET_ITEM_PASSWORD))).toBe(false);
    expect(rawDb.includes(Buffer.from(MASTER_PASSWORD))).toBe(false);
  }, 120_000);
});
