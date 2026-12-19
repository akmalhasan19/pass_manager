import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import type { AuditLogQueryResult, SecurityAuditEvent } from '@shared/types';
import { registerAuthHandlers, clearKeys, getMasterKey } from '@main/ipc/authHandlers';
import { registerVaultHandlers } from '@main/ipc/vaultHandlers';
import { registerAuditHandlers } from '@main/ipc/auditHandlers';
import { closeDatabase, saveDatabase } from '@main/database/connection';
import { invalidateRegistryCache } from '@main/file-system/vaultRegistry';
import { getVaultAuthPath, readVaultAuthMetadata } from '@main/file-system/vaultAuthStorage';
import { clearSearchIndex } from '@main/services/searchIndexService';
import { clearAllThrottles } from '@main/services/unlockThrottleService';
import {
  clearPreUnlockAuditBuffer,
  getPendingPreUnlockAuditEventCount,
} from '@main/services/auditLogService';
import { readAndDigestKeyfile } from '@main/crypto/keyfile';
import { decryptString, encryptString } from '@main/crypto/encryption';
import { FolderRepository } from '@main/database/repositories/FolderRepository';
import { ItemRepository } from '@main/database/repositories/ItemRepository';

/**
 * Fase 3 (v0.12.0) - Optional Keyfile Support (2-Factor Encryption at Rest):
 * create/unlock with keyfile, wrong-keyfile rejection + throttle, enable /
 * rotate / remove without re-encrypting item data, and recovery via Recovery
 * Kit when the keyfile is lost.
 */

const testDataDir = join(process.cwd(), 'test-data', 'keyfile-auth-flow');
const keyfileDir = join(testDataDir, 'keyfiles');

const MASTER_PASSWORD = 'Keyf1le!MasterPass2026';
const NEW_MASTER_PASSWORD = 'Rec0vered!MasterPass2026';
const ITEM_TITLE = 'Keyfile Protected Account';
const ITEM_USERNAME = 'keyfile.user@example.com';
const ITEM_PASSWORD = 'Sup3r!SecretItemPass2026';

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
    getFocusedWindow: vi.fn(() => ({ webContents: { send: vi.fn() } })),
    getAllWindows: vi.fn(() => []),
  },
  shell: {
    showItemInFolder: vi.fn(),
  },
  Notification: vi.fn(),
  clipboard: {
    writeText: vi.fn(),
    clear: vi.fn(),
  },
  powerMonitor: {
    on: vi.fn(),
    removeListener: vi.fn(),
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

interface VaultCreateResult {
  success: boolean;
  data?: { id: string; databasePath?: string };
  error?: string;
}

interface UnlockResult {
  success: boolean;
  error?: string;
  throttled?: boolean;
  failedAttempts?: number;
  vaultId?: string;
}

interface KeyfileStatus {
  enabled: boolean;
  fingerprint: string | null;
}

interface RecoveryKeyResult {
  success: boolean;
  error?: string;
  vaultId?: string;
  data?: {
    recoveryKey: string;
    keyHint: string;
    createdAt: number;
    vaultName: string;
    vaultId: string;
  };
}

interface StoredItemSeed {
  folderId: string;
  itemId: string;
  cipherHex: string;
  dekHex: string;
}

function writeKeyfile(name: string): { path: string; fingerprint: string } {
  const filePath = join(keyfileDir, name);
  writeFileSync(filePath, Buffer.concat([Buffer.from('keyfile-\n'), randomBytes(128)]));
  return { path: filePath, fingerprint: readAndDigestKeyfile(filePath).fingerprint };
}

async function createVault(keyfilePath?: string): Promise<string> {
  const result = await invokeIpc<VaultCreateResult>(IPC_CHANNELS.VAULT_CREATE, {
    name: 'Keyfile Vault',
    masterPassword: MASTER_PASSWORD,
    ...(keyfilePath ? { keyfilePath } : {}),
  });
  expect(result.success, result.error).toBe(true);
  return result.data!.id;
}

async function unlock(
  vaultId: string,
  masterPassword: string,
  keyfilePath?: string,
): Promise<UnlockResult> {
  return invokeIpc<UnlockResult>(IPC_CHANNELS.AUTH_UNLOCK, {
    vaultId,
    masterPassword,
    ...(keyfilePath ? { keyfilePath } : {}),
  });
}

async function lock(): Promise<void> {
  const result = await invokeIpc<IpcResult>(IPC_CHANNELS.AUTH_LOCK);
  expect(result.success).toBe(true);
}

async function getKeyfileStatus(vaultId: string): Promise<KeyfileStatus> {
  const result = await invokeIpc<IpcResult<KeyfileStatus>>(IPC_CHANNELS.AUTH_GET_KEYFILE_STATUS, {
    vaultId,
  });
  expect(result.success).toBe(true);
  return result.data!;
}

async function getAuditEvents(): Promise<AuditLogQueryResult> {
  const result = await invokeIpc<IpcResult<AuditLogQueryResult>>(IPC_CHANNELS.AUDIT_GET_EVENTS, {});
  expect(result.success).toBe(true);
  return result.data!;
}

function metadataOf(event: SecurityAuditEvent): Record<string, unknown> {
  const value = event.metadata as unknown;
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function seedItem(): StoredItemSeed {
  const dek = getMasterKey();
  if (!dek) throw new Error('Vault must be unlocked to seed an item');
  const folderRepo = new FolderRepository();
  const itemRepo = new ItemRepository();
  const folder = folderRepo.create(null, 'Keyfile Folder');
  const passwordEncrypted = encryptString(ITEM_PASSWORD, dek) as unknown as ArrayBuffer;
  const item = itemRepo.create(folder.id, {
    title: ITEM_TITLE,
    username: ITEM_USERNAME,
    passwordEncrypted,
  });
  saveDatabase();
  return {
    folderId: folder.id,
    itemId: item.id,
    cipherHex: Buffer.from(item.passwordEncrypted!).toString('hex'),
    dekHex: Buffer.from(dek).toString('hex'),
  };
}

function expectItemIntact(seed: StoredItemSeed): void {
  const dek = getMasterKey();
  expect(dek).not.toBeNull();
  expect(Buffer.from(dek!).toString('hex')).toBe(seed.dekHex);

  const itemRepo = new ItemRepository();
  const item = itemRepo.getById(seed.itemId);
  expect(item).not.toBeNull();
  expect(item!.title).toBe(ITEM_TITLE);
  expect(item!.username).toBe(ITEM_USERNAME);
  expect(Buffer.from(item!.passwordEncrypted!).toString('hex')).toBe(seed.cipherHex);
  expect(decryptString(Buffer.from(item!.passwordEncrypted!), dek!)).toBe(ITEM_PASSWORD);
}

function resetTestData(): void {
  try {
    closeDatabase();
  } catch {
    // Ignore close errors during cleanup
  }
  clearKeys();
  clearSearchIndex();
  clearAllThrottles();
  clearPreUnlockAuditBuffer();
  invalidateRegistryCache();
  if (existsSync(testDataDir)) {
    rmSync(testDataDir, { recursive: true, force: true });
  }
  mkdirSync(keyfileDir, { recursive: true });
}

describe('Keyfile Auth Flow (Fase 3)', () => {
  beforeAll(() => {
    registerAuthHandlers();
    registerVaultHandlers();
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
    clearAllThrottles();
    clearPreUnlockAuditBuffer();
  });

  beforeEach(() => {
    resetTestData();
  });

  it('creates a vault with a keyfile, unlocks with password + keyfile, and rejects missing/wrong keyfiles with throttle + audit', async () => {
    const keyfile = writeKeyfile('vault-key.bin');
    const wrongKeyfile = writeKeyfile('wrong-key.bin');
    const vaultId = await createVault(keyfile.path);

    // Auth metadata records only keyfileRequired + fingerprint, never the path.
    const authMetadata = readVaultAuthMetadata(vaultId);
    expect(authMetadata.masterKeySlot?.keyfileRequired).toBe(true);
    expect(authMetadata.masterKeySlot?.keyfileFingerprint).toBe(keyfile.fingerprint);

    const rawAuth = readFileSync(getVaultAuthPath(vaultId), 'utf-8');
    expect(rawAuth).not.toContain('keyfilePath');
    expect(rawAuth).not.toContain(keyfile.path);
    expect(rawAuth).not.toContain('vault-key.bin');
    expect(rawAuth).not.toContain(keyfile.fingerprint.toUpperCase());

    const status = await getKeyfileStatus(vaultId);
    expect(status).toEqual({ enabled: true, fingerprint: keyfile.fingerprint });

    const seed = seedItem();
    const dekBefore = getMasterKey()!.toString('hex');
    await lock();
    expect(getMasterKey()).toBeNull();

    // 1) Missing keyfile -> rejected before KDF.
    const missing = await unlock(vaultId, MASTER_PASSWORD);
    expect(missing.success).toBe(false);
    expect(missing.error).toContain('Keyfile is required');
    expect(missing.failedAttempts).toBe(1);
    expect(getPendingPreUnlockAuditEventCount(vaultId)).toBe(1);

    // 2) Wrong keyfile -> fingerprint mismatch rejection.
    const mismatch = await unlock(vaultId, MASTER_PASSWORD, wrongKeyfile.path);
    expect(mismatch.success).toBe(false);
    expect(mismatch.error).toContain('does not match');
    expect(mismatch.failedAttempts).toBe(2);
    expect(getPendingPreUnlockAuditEventCount(vaultId)).toBe(2);

    // 3) Continue wrong-keyfile attempts until brute-force throttle kicks in.
    let throttledResult: UnlockResult | null = null;
    for (let attempt = 3; attempt <= 5; attempt++) {
      const result = await unlock(vaultId, MASTER_PASSWORD, wrongKeyfile.path);
      expect(result.success).toBe(false);
      expect(result.failedAttempts).toBe(attempt);
      if (result.throttled) {
        throttledResult = result;
        break;
      }
    }
    expect(throttledResult).not.toBeNull();

    const throttleStatus = await invokeIpc<IpcResult<{ isThrottled: boolean }>>(
      IPC_CHANNELS.AUTH_GET_THROTTLE_STATUS,
      { vaultId },
    );
    expect(throttleStatus.success).toBe(true);
    expect(throttleStatus.data!.isThrottled).toBe(true);

    // Even correct credentials are blocked while throttled.
    const blocked = await unlock(vaultId, MASTER_PASSWORD, keyfile.path);
    expect(blocked.success).toBe(false);
    expect(blocked.throttled).toBe(true);

    // Clear throttle and unlock with the correct keyfile.
    clearAllThrottles();
    const unlocked = await unlock(vaultId, MASTER_PASSWORD, keyfile.path);
    expect(unlocked.success, unlocked.error).toBe(true);
    expect(getPendingPreUnlockAuditEventCount(vaultId)).toBe(0);
    expect(getMasterKey()!.toString('hex')).toBe(dekBefore);
    expectItemIntact(seed);

    // Flushed pre-unlock audit events record the keyfile failure reasons.
    const audit = await getAuditEvents();
    const failedEvents = audit.events.filter((event) => event.eventType === 'unlock_failed');
    const reasons = failedEvents.map((event) => metadataOf(event).reason);
    expect(reasons).toContain('keyfile_invalid');
    expect(reasons).toContain('keyfile_mismatch');
    expect(audit.events.some((event) => event.eventType === 'vault_unlocked')).toBe(true);

    const serializedAudit = JSON.stringify(audit.events);
    expect(serializedAudit).not.toContain(MASTER_PASSWORD);
    expect(serializedAudit).not.toContain(keyfile.path);
    expect(serializedAudit).not.toContain(wrongKeyfile.path);
    expect(serializedAudit).not.toContain('keyfilePath');
  }, 90_000);

  it('enables, rotates, and removes keyfile protection without re-encrypting item data', async () => {
    const firstKeyfile = writeKeyfile('first.spkey');
    const secondKeyfile = writeKeyfile('second.spkey');
    const vaultId = await createVault();

    // Baseline: password-only vault.
    const initialMetadata = readVaultAuthMetadata(vaultId);
    expect(initialMetadata.masterKeySlot?.keyfileRequired).toBeUndefined();
    expect(await getKeyfileStatus(vaultId)).toEqual({ enabled: false, fingerprint: null });

    const seed = seedItem();

    // Removing a keyfile from a password-only vault is rejected.
    const removeBeforeEnable = await invokeIpc<IpcResult>(IPC_CHANNELS.AUTH_REMOVE_KEYFILE, {
      currentMasterPassword: MASTER_PASSWORD,
      currentKeyfilePath: firstKeyfile.path,
    });
    expect(removeBeforeEnable.success).toBe(false);
    expect(removeBeforeEnable.error).toContain('not enabled');

    // --- Enable keyfile protection (re-wrap DEK only).
    const enabled = await invokeIpc<IpcResult<KeyfileStatus>>(IPC_CHANNELS.AUTH_SET_KEYFILE, {
      currentMasterPassword: MASTER_PASSWORD,
      newKeyfilePath: firstKeyfile.path,
    });
    expect(enabled.success, enabled.error).toBe(true);
    expect(enabled.data).toEqual({ enabled: true, fingerprint: firstKeyfile.fingerprint });

    const afterEnableMetadata = readVaultAuthMetadata(vaultId);
    expect(afterEnableMetadata.masterKeySlot?.keyfileRequired).toBe(true);
    expect(afterEnableMetadata.masterKeySlot?.keyfileFingerprint).toBe(firstKeyfile.fingerprint);
    expect(getMasterKey()!.toString('hex')).toBe(seed.dekHex);
    expectItemIntact(seed);
    expect(readFileSync(getVaultAuthPath(vaultId), 'utf-8')).not.toContain('keyfilePath');

    await lock();
    const unlockFirst = await unlock(vaultId, MASTER_PASSWORD, firstKeyfile.path);
    expect(unlockFirst.success, unlockFirst.error).toBe(true);
    expectItemIntact(seed);

    // --- Rotate requires the current keyfile when keyfile protection is active.
    const rotateMissingCurrent = await invokeIpc<IpcResult>(IPC_CHANNELS.AUTH_SET_KEYFILE, {
      currentMasterPassword: MASTER_PASSWORD,
      newKeyfilePath: secondKeyfile.path,
    });
    expect(rotateMissingCurrent.success).toBe(false);
    expect(rotateMissingCurrent.error).toContain('Current keyfile is required');

    const rotated = await invokeIpc<IpcResult<KeyfileStatus>>(IPC_CHANNELS.AUTH_SET_KEYFILE, {
      currentMasterPassword: MASTER_PASSWORD,
      currentKeyfilePath: firstKeyfile.path,
      newKeyfilePath: secondKeyfile.path,
    });
    expect(rotated.success, rotated.error).toBe(true);
    expect(rotated.data).toEqual({ enabled: true, fingerprint: secondKeyfile.fingerprint });

    const afterRotateMetadata = readVaultAuthMetadata(vaultId);
    expect(afterRotateMetadata.masterKeySlot?.keyfileFingerprint).toBe(secondKeyfile.fingerprint);
    expect(getMasterKey()!.toString('hex')).toBe(seed.dekHex);
    expectItemIntact(seed);

    await lock();
    const oldKeyRejected = await unlock(vaultId, MASTER_PASSWORD, firstKeyfile.path);
    expect(oldKeyRejected.success).toBe(false);
    expect(oldKeyRejected.error).toContain('does not match');
    const unlockSecond = await unlock(vaultId, MASTER_PASSWORD, secondKeyfile.path);
    expect(unlockSecond.success, unlockSecond.error).toBe(true);
    expectItemIntact(seed);

    // --- Remove keyfile protection (re-wrap DEK to password-only).
    const removed = await invokeIpc<IpcResult<KeyfileStatus>>(IPC_CHANNELS.AUTH_REMOVE_KEYFILE, {
      currentMasterPassword: MASTER_PASSWORD,
      currentKeyfilePath: secondKeyfile.path,
    });
    expect(removed.success, removed.error).toBe(true);
    expect(removed.data).toEqual({ enabled: false, fingerprint: null });

    const afterRemoveMetadata = readVaultAuthMetadata(vaultId);
    expect(afterRemoveMetadata.masterKeySlot?.keyfileRequired).toBeUndefined();
    expect(afterRemoveMetadata.masterKeySlot?.keyfileFingerprint).toBeUndefined();
    expect(getMasterKey()!.toString('hex')).toBe(seed.dekHex);
    expectItemIntact(seed);
    expect(await getKeyfileStatus(vaultId)).toEqual({ enabled: false, fingerprint: null });

    await lock();
    const unlockPasswordOnly = await unlock(vaultId, MASTER_PASSWORD);
    expect(unlockPasswordOnly.success, unlockPasswordOnly.error).toBe(true);
    expectItemIntact(seed);

    // Audit log records the full keyfile lifecycle (fingerprint hints only).
    const audit = await getAuditEvents();
    const findEvent = (type: SecurityAuditEvent['eventType']) =>
      audit.events.find((event) => event.eventType === type);
    const enabledEvent = findEvent('keyfile_enabled');
    const rotatedEvent = findEvent('keyfile_rotated');
    const removedEvent = findEvent('keyfile_removed');
    expect(enabledEvent?.severity).toBe('critical');
    expect(metadataOf(enabledEvent!).keyfileFingerprint).toBe(firstKeyfile.fingerprint);
    expect(metadataOf(rotatedEvent!).keyfileFingerprint).toBe(secondKeyfile.fingerprint);
    expect(metadataOf(removedEvent!).keyfileFingerprint).toBe(secondKeyfile.fingerprint);

    const serializedAudit = JSON.stringify(audit.events);
    expect(serializedAudit).not.toContain(MASTER_PASSWORD);
    expect(serializedAudit).not.toContain(firstKeyfile.path);
    expect(serializedAudit).not.toContain(secondKeyfile.path);
    expect(serializedAudit).not.toContain('keyfilePath');
  }, 90_000);

  it('recovers a keyfile-protected vault via Recovery Kit when the keyfile is lost (password-only reset)', async () => {
    const keyfile = writeKeyfile('lost-key.spkey');
    const vaultId = await createVault(keyfile.path);
    const seed = seedItem();

    // Generating a Recovery Kit while unlocked uses the cached session keyfile
    // digest (no second keyfile prompt).
    const generated = await invokeIpc<RecoveryKeyResult>(IPC_CHANNELS.AUTH_GENERATE_RECOVERY_KEY, {
      masterPassword: MASTER_PASSWORD,
    });
    expect(generated.success, generated.error).toBe(true);
    const recoveryKey = generated.data!.recoveryKey;
    expect(recoveryKey.length).toBeGreaterThan(0);

    // Simulate losing the keyfile: delete it from disk and lock the vault.
    await lock();
    rmSync(keyfile.path, { force: true });
    const failedUnlock = await unlock(vaultId, MASTER_PASSWORD, keyfile.path);
    expect(failedUnlock.success).toBe(false);
    expect(getPendingPreUnlockAuditEventCount(vaultId)).toBeGreaterThanOrEqual(1);

    // Recover without the keyfile.
    const recovered = await invokeIpc<RecoveryKeyResult>(IPC_CHANNELS.AUTH_RECOVER_WITH_KEY, {
      vaultId,
      recoveryKey,
      newMasterPassword: NEW_MASTER_PASSWORD,
    });
    expect(recovered.success, recovered.error).toBe(true);
    expect(recovered.data?.recoveryKey).toBeTruthy();
    expect(recovered.data?.recoveryKey).not.toBe(recoveryKey);

    // Recovery resets masterKeySlot to password-only (no keyfileRequired).
    const afterRecoveryMetadata = readVaultAuthMetadata(vaultId);
    expect(afterRecoveryMetadata.masterKeySlot?.keyfileRequired).toBeUndefined();
    expect(afterRecoveryMetadata.masterKeySlot?.keyfileFingerprint).toBeUndefined();

    // Data and DEK survive recovery intact.
    expect(getMasterKey()!.toString('hex')).toBe(seed.dekHex);
    expectItemIntact(seed);

    // Recovered vault unlocks with the new password only.
    await lock();
    const unlockedNewPassword = await unlock(vaultId, NEW_MASTER_PASSWORD);
    expect(unlockedNewPassword.success, unlockedNewPassword.error).toBe(true);
    expectItemIntact(seed);

    const audit = await getAuditEvents();
    const recoveryEvent = audit.events.find((event) => event.eventType === 'recovery_key_used');
    expect(recoveryEvent?.severity).toBe('critical');
    expect(metadataOf(recoveryEvent!).keyHint).toBeTruthy();

    const serializedAudit = JSON.stringify(audit.events);
    expect(serializedAudit).not.toContain(recoveryKey);
    expect(serializedAudit).not.toContain(NEW_MASTER_PASSWORD);
    expect(serializedAudit).not.toContain('keyfilePath');
  }, 90_000);
});
