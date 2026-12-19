import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import { logger } from '@shared/logger';
import * as secureMemory from '@shared/secureMemory';
import { registerAuthHandlers, clearKeys, getMasterKey } from '@main/ipc/authHandlers';
import { registerVaultHandlers } from '@main/ipc/vaultHandlers';
import { registerBackupHandlers } from '@main/ipc/backupHandlers';
import { registerAuditHandlers } from '@main/ipc/auditHandlers';
import { closeDatabase } from '@main/database/connection';
import { invalidateRegistryCache } from '@main/file-system/vaultRegistry';
import { FolderRepository } from '@main/database/repositories/FolderRepository';
import { ItemRepository } from '@main/database/repositories/ItemRepository';
import { AuditLogRepository } from '@main/database/repositories/AuditLogRepository';
import { encryptString } from '@main/crypto/encryption';
import { generateKeyfile } from '@main/crypto/keyfile';
import { recordAuditEvent, clearPreUnlockAuditBuffer } from '@main/services/auditLogService';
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
  clearPreUnlockAuditBuffer();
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
    registerAuditHandlers();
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

  // -------------------------------------------------------------------------
  // v0.12.0 (Fase 5.1) — Security invariant assertions
  // -------------------------------------------------------------------------

  it('never persists secrets in security_audit_log (metadata whitelist only)', async () => {
    const { vaultId, databasePath } = await createVault();
    const dek = getMasterKey();
    expect(dek).not.toBeNull();
    const dekHex = dek!.toString('hex');
    const dekBase64 = dek!.toString('base64');

    const sensitivePath = join(testDataDir, 'secret-keyfile-path-do-not-log.spkey');
    const sensitiveMetadata = {
      password: MASTER_PASSWORD,
      secret: SECRET_ITEM_PASSWORD,
      dek: dekHex,
      keyfilePath: sensitivePath,
      format: 'csv',
    };

    // Attempt to record an audit event carrying sensitive keys: the whitelist
    // must strip them structurally, keeping only allowed metadata.
    const recorded = recordAuditEvent({
      eventType: 'vault_exported',
      severity: 'warning',
      source: 'desktop',
      metadata: sensitiveMetadata,
    });
    expect(recorded).not.toBeNull();
    expect(recorded!.metadata).toEqual({ format: 'csv' });

    // Pull events through the IPC handler too and inspect every field.
    const queryResult = await invokeIpc<IpcResult<{ events: unknown[]; total: number }>>(
      IPC_CHANNELS.AUDIT_GET_EVENTS,
      { limit: 100 },
    );
    expect(queryResult.success).toBe(true);
    const events = queryResult.data!.events;
    expect(events.length).toBeGreaterThan(0);

    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain(MASTER_PASSWORD);
    expect(serialized).not.toContain(SECRET_ITEM_PASSWORD);
    expect(serialized).not.toContain(dekHex);
    expect(serialized).not.toContain(dekBase64);
    expect(serialized).not.toContain(sensitivePath);
    expect(serialized).not.toContain('keyfilePath');
    expect(serialized).not.toContain('"password"');
    expect(serialized).not.toContain('"secret"');
    expect(serialized).not.toContain('"dek"');

    // Every stored row in security_audit_log likewise carries no secrets.
    const repo = new AuditLogRepository();
    const rawRows = repo.query({ limit: 500 });
    const rawSerialized = JSON.stringify(rawRows.events);
    expect(rawSerialized).not.toContain(MASTER_PASSWORD);
    expect(rawSerialized).not.toContain(SECRET_ITEM_PASSWORD);
    expect(rawSerialized).not.toContain(dekHex);
    expect(rawSerialized).not.toContain(sensitivePath);

    // The encrypted .db file at rest never leaks audit secrets either.
    await invokeIpc<IpcResult>(IPC_CHANNELS.AUTH_LOCK);
    const rawDb = readFileSync(databasePath);
    expect(rawDb.includes(Buffer.from(MASTER_PASSWORD))).toBe(false);
    expect(rawDb.includes(Buffer.from(SECRET_ITEM_PASSWORD))).toBe(false);
    expect(rawDb.includes(Buffer.from(dekHex))).toBe(false);
    expect(rawDb.includes(Buffer.from(sensitivePath))).toBe(false);
    expect(vaultId).toBeTruthy();
  }, 120_000);

  it('never writes keyfilePath into vault.auth.json (only keyfileRequired + fingerprint)', async () => {
    const keyfileDir = join(testDataDir, 'keyfiles');
    mkdirSync(keyfileDir, { recursive: true });
    const keyfilePath = join(keyfileDir, 'vault-keyfile.spkey');
    const generated = generateKeyfile(keyfilePath);
    const keyfileRaw = readFileSync(keyfilePath, 'utf-8');

    const createResult = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.VAULT_CREATE, {
      name: 'Keyfile Invariants Vault',
      masterPassword: MASTER_PASSWORD,
      keyfilePath,
    });
    expect(createResult.success).toBe(true);
    const vaultId = createResult.data!.id;

    const authRaw = readFileSync(getVaultAuthPath(vaultId), 'utf-8');
    const auth = JSON.parse(authRaw) as {
      masterKeySlot: Record<string, unknown>;
    };

    expect(auth.masterKeySlot.keyfileRequired).toBe(true);
    expect(auth.masterKeySlot.keyfileFingerprint).toBe(generated.fingerprint);
    expect(String(auth.masterKeySlot.keyfileFingerprint)).toMatch(/^[0-9a-f]{8}$/);

    // The local keyfile path, filename, and contents must never be persisted.
    expect(authRaw).not.toContain(keyfilePath);
    expect(authRaw).not.toContain('vault-keyfile.spkey');
    expect(authRaw).not.toContain(keyfileRaw.trim());
    expect(authRaw).not.toContain('keyfilePath');
    expect(authRaw).not.toContain(MASTER_PASSWORD);
  }, 120_000);

  it('calls secureClear() on keyfile buffers throughout create and unlock flows', async () => {
    const clearSpy = vi.spyOn(secureMemory, 'secureClear');
    const keyfileDir = join(testDataDir, 'keyfiles-secureclear');
    mkdirSync(keyfileDir, { recursive: true });
    const keyfilePath = join(keyfileDir, 'wipe-keyfile.spkey');
    generateKeyfile(keyfilePath);

    const createResult = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.VAULT_CREATE, {
      name: 'Keyfile SecureClear Vault',
      masterPassword: MASTER_PASSWORD,
      keyfilePath,
    });
    expect(createResult.success).toBe(true);
    const vaultId = createResult.data!.id;

    // Creating with a keyfile must wipe raw bytes + 32-byte digest/KEK buffers.
    expect(clearSpy.mock.calls.length).toBeGreaterThan(0);
    const createBufferLengths = clearSpy.mock.calls
      .map(([value]) => (Buffer.isBuffer(value) ? value.length : -1))
      .filter((length) => length > 0);
    expect(createBufferLengths).toContain(32);

    const lockResult = await invokeIpc<IpcResult>(IPC_CHANNELS.AUTH_LOCK);
    expect(lockResult.success).toBe(true);

    clearSpy.mockClear();

    const unlockResult = await invokeIpc<IpcResult>(IPC_CHANNELS.AUTH_UNLOCK, {
      masterPassword: MASTER_PASSWORD,
      vaultId,
      keyfilePath,
    });
    expect(unlockResult.success).toBe(true);

    // Unlock with a keyfile must wipe digest, derived KEKs, and combined KEK.
    expect(clearSpy.mock.calls.length).toBeGreaterThan(0);
    const unlockBufferLengths = clearSpy.mock.calls
      .map(([value]) => (Buffer.isBuffer(value) ? value.length : -1))
      .filter((length) => length > 0);
    expect(unlockBufferLengths).toContain(32);

    clearSpy.mockRestore();
  }, 120_000);
});
