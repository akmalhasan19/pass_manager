import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import type { AuditLogQueryResult, SecurityAuditEvent } from '@shared/types';
import { registerAuthHandlers, clearKeys, lockCurrentVault } from '@main/ipc/authHandlers';
import { registerVaultHandlers } from '@main/ipc/vaultHandlers';
import { registerExportHandlers } from '@main/ipc/exportHandlers';
import { registerAuditHandlers } from '@main/ipc/auditHandlers';
import { closeDatabase } from '@main/database/connection';
import { invalidateRegistryCache } from '@main/file-system/vaultRegistry';
import { clearSearchIndex } from '@main/services/searchIndexService';
import { clearAllThrottles } from '@main/services/unlockThrottleService';
import {
  clearPreUnlockAuditBuffer,
  getPendingPreUnlockAuditEventCount,
} from '@main/services/auditLogService';

/**
 * Fase 2 (v0.12.0) - Vault Security & Activity Audit Log lifecycle flow:
 * failed unlock (buffered in RAM) -> successful unlock (flush) ->
 * export -> clear log -> lock reason recorded.
 */

const testDataDir = join(process.cwd(), 'test-data', 'audit-log-lifecycle');
const MASTER_PASSWORD = 'Aud1t!MasterPass2026';
const WRONG_PASSWORD = 'Wr0ng!AuditPass2026';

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

async function createVault(): Promise<string> {
  const result = await invokeIpc<VaultCreateResult>(IPC_CHANNELS.VAULT_CREATE, {
    name: 'Audit Vault',
    masterPassword: MASTER_PASSWORD,
  });
  expect(result.success).toBe(true);
  return result.data!.id;
}

async function unlock(vaultId: string, masterPassword: string): Promise<UnlockResult> {
  return invokeIpc<UnlockResult>(IPC_CHANNELS.AUTH_UNLOCK, {
    vaultId,
    masterPassword,
  });
}

async function lock(): Promise<void> {
  const result = await invokeIpc<IpcResult>(IPC_CHANNELS.AUTH_LOCK);
  expect(result.success).toBe(true);
}

async function getAuditEvents(options?: Record<string, unknown>): Promise<AuditLogQueryResult> {
  const result = await invokeIpc<IpcResult<AuditLogQueryResult>>(
    IPC_CHANNELS.AUDIT_GET_EVENTS,
    options ?? {},
  );
  expect(result.success).toBe(true);
  return result.data!;
}

function findLatest(
  events: SecurityAuditEvent[],
  eventType: SecurityAuditEvent['eventType'],
): SecurityAuditEvent | undefined {
  return events.find((event) => event.eventType === eventType);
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
  mkdirSync(testDataDir, { recursive: true });
}

describe('Audit Log Lifecycle Flow (Fase 2)', () => {
  beforeAll(() => {
    registerAuthHandlers();
    registerVaultHandlers();
    registerExportHandlers();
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

  it('flushes failed unlock events on unlock, records export and lock reasons, and clears the log', async () => {
    const vaultId = await createVault();

    // The freshly created vault is unlocked; an initial vault_unlocked was
    // flushed at creation time.
    const initial = await getAuditEvents();
    expect(findLatest(initial.events, 'vault_unlocked')).toBeDefined();
    const initialCount = initial.total;

    // Lock the vault manually. No audit log must be readable while locked.
    await lock();
    expect(getPendingPreUnlockAuditEventCount(vaultId)).toBe(0);

    const closedQuery = await invokeIpc<IpcResult<AuditLogQueryResult>>(
      IPC_CHANNELS.AUDIT_GET_EVENTS,
      {},
    );
    expect(closedQuery.success).toBe(false);

    // Failed unlock while locked -> buffered in RAM only, never persisted.
    const failed = await unlock(vaultId, WRONG_PASSWORD);
    expect(failed.success).toBe(false);
    expect(failed.failedAttempts).toBe(1);
    expect(getPendingPreUnlockAuditEventCount(vaultId)).toBe(1);

    // Successful unlock flushes the RAM buffer + vault_unlocked.
    const unlocked = await unlock(vaultId, MASTER_PASSWORD);
    expect(unlocked.success).toBe(true);
    expect(getPendingPreUnlockAuditEventCount(vaultId)).toBe(0);

    const afterUnlock = await getAuditEvents();
    expect(afterUnlock.total).toBe(initialCount + 3);
    expect(afterUnlock.events[0].eventType).toBe('vault_unlocked');
    expect(afterUnlock.events[0].severity).toBe('info');
    expect(afterUnlock.events[0].source).toBe('desktop');

    expect(afterUnlock.events[1].eventType).toBe('unlock_failed');
    expect(afterUnlock.events[1].severity).toBe('warning');
    expect(afterUnlock.events[1].source).toBe('desktop');
    expect(afterUnlock.events[1].metadata).toMatchObject({
      failedAttempts: 1,
      reason: 'invalid_password',
    });
    // No plaintext password material may leak into the audit log.
    expect(JSON.stringify(afterUnlock.events)).not.toContain(WRONG_PASSWORD);
    expect(JSON.stringify(afterUnlock.events)).not.toContain(MASTER_PASSWORD);

    expect(afterUnlock.events[2].eventType).toBe('vault_locked');
    expect(afterUnlock.events[2].severity).toBe('info');
    expect(afterUnlock.events[2].source).toBe('desktop');
    expect(afterUnlock.events[2].metadata).toMatchObject({ reason: 'manual' });

    // Export -> vault_exported warning with metadata-only details.
    const exportPath = join(testDataDir, 'audit-export.json');
    const { dialog } = await import('electron');
    vi.mocked(dialog.showSaveDialog).mockResolvedValue({ canceled: false, filePath: exportPath });

    const exported = await invokeIpc<IpcResult<{ filePath: string }>>(IPC_CHANNELS.EXPORT_DATA, {
      format: 'json-plain',
    });
    expect(exported.success).toBe(true);
    expect(existsSync(exportPath)).toBe(true);

    const afterExport = await getAuditEvents();
    expect(afterExport.events[0].eventType).toBe('vault_exported');
    expect(afterExport.events[0].severity).toBe('warning');
    expect(afterExport.events[0].source).toBe('desktop');
    expect(afterExport.events[0].metadata).toEqual({
      format: 'json-plain',
      scope: 'all',
      itemCount: 0,
    });

    // Clear log -> only a single audit_log_cleared warning remains.
    const cleared = await invokeIpc<IpcResult>(IPC_CHANNELS.AUDIT_CLEAR);
    expect(cleared.success).toBe(true);

    const afterClear = await getAuditEvents();
    expect(afterClear.total).toBe(1);
    expect(afterClear.events[0].eventType).toBe('audit_log_cleared');
    expect(afterClear.events[0].severity).toBe('warning');
    expect(afterClear.events[0].source).toBe('desktop');

    // Manual lock -> unlock -> the lock reason (manual, desktop) is recorded.
    await lock();
    expect((await unlock(vaultId, MASTER_PASSWORD)).success).toBe(true);

    const afterManualLock = await getAuditEvents();
    expect(afterManualLock.events[0].eventType).toBe('vault_unlocked');
    const manualLocked = findLatest(afterManualLock.events, 'vault_locked');
    expect(manualLocked?.source).toBe('desktop');
    expect(manualLocked?.metadata).toMatchObject({ reason: 'manual' });
    expect(findLatest(afterManualLock.events, 'audit_log_cleared')).toBeDefined();

    // Auto-lock / OS lock reason -> recorded with source 'system'.
    expect(lockCurrentVault('os_lock_screen')).toBe(vaultId);
    expect((await unlock(vaultId, MASTER_PASSWORD)).success).toBe(true);

    const afterOsLock = await getAuditEvents();
    expect(afterOsLock.events[0].eventType).toBe('vault_unlocked');
    const osLocked = afterOsLock.events[1];
    expect(osLocked.eventType).toBe('vault_locked');
    expect(osLocked.severity).toBe('info');
    expect(osLocked.source).toBe('system');
    expect(osLocked.metadata).toMatchObject({ reason: 'os_lock_screen' });

    // Throttled unlock (5th failure) is buffered as a critical event and
    // flushed on the next successful unlock.
    await lock();
    for (let attempt = 1; attempt <= 4; attempt++) {
      const result = await unlock(vaultId, WRONG_PASSWORD);
      expect(result.success).toBe(false);
    }
    const throttled = await unlock(vaultId, WRONG_PASSWORD);
    expect(throttled.success).toBe(false);
    expect(throttled.throttled).toBe(true);
    // 4 failed attempts + 1 throttled guard event buffered; each of the 4
    // failures with retryAfterMs > 0 also buffers a critical throttle event.
    expect(getPendingPreUnlockAuditEventCount(vaultId)).toBeGreaterThanOrEqual(5);

    clearPreUnlockAuditBuffer();
  });
});
