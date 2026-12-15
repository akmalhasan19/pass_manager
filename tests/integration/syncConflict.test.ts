import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { existsSync, readFileSync, rmSync, mkdirSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import { DatabaseConflictError } from '@shared/types';
import { registerAuthHandlers, clearKeys } from '@main/ipc/authHandlers';
import { registerVaultHandlers } from '@main/ipc/vaultHandlers';
import {
  atomicWriteFile,
  closeDatabase,
  exportEncryptedDatabaseBytes,
  getDatabase,
  isDatabaseOpen,
  saveDatabase,
} from '@main/database/connection';
import { invalidateRegistryCache } from '@main/file-system/vaultRegistry';
import { listVaultSnapshots } from '@main/services/autoBackupService';

/**
 * Integration coverage for cloud-drive sync-conflict detection and the
 * VAULT_RESOLVE_CONFLICT resolutions (Fase 4, Task 4.3):
 *  - saveDatabase() refuses to overwrite externally-modified vault files
 *  - overwrite_disk preserves the external file as a pre_conflict snapshot
 *  - reload_disk snapshots local state, then loads the disk version
 *  - save_as_copy writes a .conflict copy, then loads the disk version
 */

const testDataDir = join(process.cwd(), 'test-data', 'sync-conflict');
const MASTER_PASSWORD = 'MyStr0ng!M@sterP@ssword';

const ipcHandlers = new Map<string, (_event: unknown, ...args: unknown[]) => unknown>();

/** Captures push events sent to renderer windows (e.g. VAULT_CONFLICT_DETECTED). */
const windowSendMock = vi.fn();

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
    getAllWindows: vi.fn(() => [{ webContents: { send: windowSendMock } }]),
  },
  shell: {
    showItemInFolder: vi.fn(),
  },
}));

async function invokeIpc<T>(channel: string, ...args: unknown[]): Promise<T> {
  const handler = ipcHandlers.get(channel);
  if (!handler) {
    throw new Error(`No IPC handler registered for channel: ${channel}`);
  }
  return handler(null, ...args) as T;
}

function resetTestData(): void {
  try {
    closeDatabase();
  } catch {
    // A previous test may have left an unresolved conflict behind.
  }
  clearKeys();
  invalidateRegistryCache();

  if (existsSync(testDataDir)) {
    rmSync(testDataDir, { recursive: true, force: true });
  }
  mkdirSync(testDataDir, { recursive: true });
}

interface IpcResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
  vaultId?: string;
}

async function createUnlockedVault(): Promise<{ vaultId: string; databasePath: string }> {
  const result = await invokeIpc<IpcResult<{ id: string; databasePath: string }>>(
    IPC_CHANNELS.VAULT_CREATE,
    { name: 'Sync Conflict Vault', masterPassword: MASTER_PASSWORD },
  );
  expect(result.success).toBe(true);
  return { vaultId: result.data!.id, databasePath: result.data!.databasePath };
}

function setSetting(key: string, value: string): void {
  getDatabase().run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', [key, value]);
}

function getSetting(key: string): string | null {
  const stmt = getDatabase().prepare('SELECT value FROM settings WHERE key = ?');
  try {
    stmt.bind([key]);
    if (!stmt.step()) return null;
    return (stmt.getAsObject() as { value: string }).value;
  } finally {
    stmt.free();
  }
}

/** Simulates a cloud-drive client replacing the vault file on disk. */
function simulateExternalChange(databasePath: string, bytes: Buffer): void {
  atomicWriteFile(databasePath, bytes);
  const future = new Date(Date.now() + 10_000);
  utimesSync(databasePath, future, future);
}

function expectPreConflictSnapshot(vaultId: string): void {
  const snapshots = listVaultSnapshots(vaultId);
  expect(snapshots.some((s) => s.trigger === 'pre_conflict')).toBe(true);
}

describe('Sync conflict detection & resolution (Fase 4)', () => {
  beforeAll(() => {
    registerAuthHandlers();
    registerVaultHandlers();
  });

  afterAll(() => {
    try {
      closeDatabase();
    } catch {
      // Ignore cleanup errors
    }
    clearKeys();
  });

  beforeEach(() => {
    windowSendMock.mockClear();
    resetTestData();
  });

  it('refuses to overwrite an externally modified vault file and reports DatabaseConflictError', async () => {
    const { vaultId, databasePath } = await createUnlockedVault();

    setSetting('conflict_probe', 'local-v1');
    saveDatabase();

    // External process (cloud sync) replaces the file with different bytes.
    const externalBytes = Buffer.from(readFileSync(databasePath));
    externalBytes[externalBytes.length - 1] ^= 0xff;
    simulateExternalChange(databasePath, externalBytes);

    setSetting('conflict_probe', 'local-v2');

    let thrown: unknown = null;
    try {
      saveDatabase();
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(DatabaseConflictError);
    expect((thrown as DatabaseConflictError).conflictInfo.vaultId).toBe(vaultId);
    expect((thrown as DatabaseConflictError).conflictInfo.databasePath).toBe(databasePath);

    // The VAULT_CONFLICT_DETECTED push event must reach the renderer with
    // the same VaultConflictInfo payload (Fase 6.1.3).
    expect(windowSendMock).toHaveBeenCalledWith(
      IPC_CHANNELS.VAULT_CONFLICT_DETECTED,
      expect.objectContaining({
        vaultId,
        databasePath,
        vaultName: expect.any(String),
        localLastSavedAt: expect.any(Number),
        diskModifiedAt: expect.any(Number),
      }),
    );

    // The external file must not have been overwritten by the refused save.
    expect(readFileSync(databasePath).equals(externalBytes)).toBe(true);
  });

  it('overwrite_disk preserves the external file as pre_conflict snapshot and force-saves local state', async () => {
    const { vaultId, databasePath } = await createUnlockedVault();

    setSetting('conflict_probe', 'local-v1');
    saveDatabase();

    const externalBytes = Buffer.from(readFileSync(databasePath));
    externalBytes[externalBytes.length - 1] ^= 0xff;
    simulateExternalChange(databasePath, externalBytes);

    setSetting('conflict_probe', 'local-v2');
    expect(() => saveDatabase()).toThrow(DatabaseConflictError);

    const resolved = await invokeIpc<IpcResult>(IPC_CHANNELS.VAULT_RESOLVE_CONFLICT, {
      vaultId,
      resolution: 'overwrite_disk',
    });
    expect(resolved.success).toBe(true);

    expectPreConflictSnapshot(vaultId);

    // Force-overwrite updated the known state: a normal save works again.
    expect(() => saveDatabase()).not.toThrow();

    // Local state survived on disk: lock + unlock and re-read.
    const lockResult = await invokeIpc<IpcResult>(IPC_CHANNELS.AUTH_LOCK);
    expect(lockResult.success).toBe(true);
    const unlockResult = await invokeIpc<IpcResult>(IPC_CHANNELS.AUTH_UNLOCK, {
      masterPassword: MASTER_PASSWORD,
      vaultId,
    });
    expect(unlockResult.success).toBe(true);
    expect(getSetting('conflict_probe')).toBe('local-v2');
  });

  it('reload_disk snapshots local state as pre_conflict and loads the disk version', async () => {
    const { vaultId, databasePath } = await createUnlockedVault();

    // Capture the pristine on-disk state (no probe rows yet).
    const diskVersionBytes = exportEncryptedDatabaseBytes();

    setSetting('probe_a', 'present');
    saveDatabase();

    // Cloud sync reverts the file to the pristine version.
    simulateExternalChange(databasePath, diskVersionBytes);

    // Unsaved local change on top of the now-stale in-memory state.
    setSetting('probe_b', 'local-only');
    expect(() => saveDatabase()).toThrow(DatabaseConflictError);

    const resolved = await invokeIpc<IpcResult>(IPC_CHANNELS.VAULT_RESOLVE_CONFLICT, {
      vaultId,
      resolution: 'reload_disk',
    });
    expect(resolved.success).toBe(true);

    // Local (pre-reload) state was preserved as a pre_conflict snapshot.
    expectPreConflictSnapshot(vaultId);

    // The reloaded database matches the disk version: neither local row exists.
    expect(isDatabaseOpen()).toBe(true);
    expect(getSetting('probe_a')).toBeNull();
    expect(getSetting('probe_b')).toBeNull();
  });

  it('save_as_copy writes a conflict copy of local state and loads the disk version', async () => {
    const { vaultId, databasePath } = await createUnlockedVault();

    const diskVersionBytes = exportEncryptedDatabaseBytes();

    setSetting('probe_a', 'present');
    saveDatabase();

    simulateExternalChange(databasePath, diskVersionBytes);

    setSetting('probe_b', 'local-only');
    expect(() => saveDatabase()).toThrow(DatabaseConflictError);

    const resolved = await invokeIpc<IpcResult<{ copyPath?: string }>>(
      IPC_CHANNELS.VAULT_RESOLVE_CONFLICT,
      {
        vaultId,
        resolution: 'save_as_copy',
      },
    );
    expect(resolved.success).toBe(true);
    expect(resolved.data?.copyPath).toBeDefined();
    expect(existsSync(resolved.data!.copyPath!)).toBe(true);
    // The copy is an encrypted SPDB file (SPDB magic header).
    expect(readFileSync(resolved.data!.copyPath!).subarray(0, 4).toString('utf-8')).toBe('SPDB');

    // Disk version was reloaded into memory.
    expect(getSetting('probe_a')).toBeNull();
    expect(getSetting('probe_b')).toBeNull();
  });

  it('rejects conflict resolution when the vault is not open and for invalid resolutions', async () => {
    const { vaultId } = await createUnlockedVault();

    const invalid = await invokeIpc<IpcResult>(IPC_CHANNELS.VAULT_RESOLVE_CONFLICT, {
      vaultId,
      resolution: 'merge_magic',
    });
    expect(invalid.success).toBe(false);
    expect(invalid.error).toContain('Invalid conflict resolution');

    const lockResult = await invokeIpc<IpcResult>(IPC_CHANNELS.AUTH_LOCK);
    expect(lockResult.success).toBe(true);

    const locked = await invokeIpc<IpcResult>(IPC_CHANNELS.VAULT_RESOLVE_CONFLICT, {
      vaultId,
      resolution: 'reload_disk',
    });
    expect(locked.success).toBe(false);
    expect(locked.error).toContain('not currently open');
  });
});
