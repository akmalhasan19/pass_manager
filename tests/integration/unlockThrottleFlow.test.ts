import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import { registerAuthHandlers, clearKeys } from '@main/ipc/authHandlers';
import { registerVaultHandlers } from '@main/ipc/vaultHandlers';
import { closeDatabase } from '@main/database/connection';
import { invalidateRegistryCache } from '@main/file-system/vaultRegistry';
import { clearSearchIndex } from '@main/services/searchIndexService';
import { clearAllThrottles, checkThrottle } from '@main/services/unlockThrottleService';

/**
 * Fase 1 (v0.8.0) — Unlock Throttle integration flow:
 * 4x wrong AUTH_UNLOCK → throttled before KDF, shared bucket with
 * AUTH_RECOVER_WITH_KEY, non-credential errors do not increment, and a
 * successful unlock resets the counter.
 */

const testDataDir = join(process.cwd(), 'test-data', 'unlock-throttle-flow');
const MASTER_PASSWORD = 'Thr0ttle!Master2026';
const WRONG_PASSWORD = 'Wr0ng!Password2026';
const NEW_PASSWORD = 'Rec0vered!Master2026';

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

interface VaultCreateResult {
  success: boolean;
  data?: { id: string };
  error?: string;
}

interface UnlockResult {
  success: boolean;
  error?: string;
  throttled?: boolean;
  retryAfterMs?: number;
  failedAttempts?: number;
  vaultId?: string;
}

interface ThrottleStatusResult {
  success: boolean;
  data?: {
    isThrottled: boolean;
    retryAfterMs: number;
    failedAttempts: number;
    lockedUntil: number | null;
  };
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
  clearAllThrottles();
  invalidateRegistryCache();
  if (existsSync(testDataDir)) {
    rmSync(testDataDir, { recursive: true, force: true });
  }
  mkdirSync(testDataDir, { recursive: true });
}

async function createVault(): Promise<string> {
  const result = await invokeIpc<VaultCreateResult>(IPC_CHANNELS.VAULT_CREATE, {
    name: 'Throttle Vault',
    masterPassword: MASTER_PASSWORD,
  });
  expect(result.success).toBe(true);
  return result.data!.id;
}

async function lockVault(): Promise<void> {
  await invokeIpc(IPC_CHANNELS.AUTH_LOCK);
  clearKeys();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('Unlock Throttle Flow (Fase 1)', () => {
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
    clearSearchIndex();
    clearAllThrottles();
  });

  beforeEach(() => {
    resetTestData();
  });

  it('throttles the attempt after 4 wrong passwords and blocks before KDF', async () => {
    const vaultId = await createVault();
    await lockVault();

    for (let attempt = 1; attempt <= 4; attempt++) {
      const result = await invokeIpc<UnlockResult>(IPC_CHANNELS.AUTH_UNLOCK, {
        vaultId,
        masterPassword: WRONG_PASSWORD,
      });
      expect(result.success).toBe(false);
      expect(result.failedAttempts).toBe(attempt);
      if (attempt < 4) {
        expect(result.throttled).toBe(false);
        expect(result.retryAfterMs).toBe(0);
      } else {
        expect(result.throttled).toBe(true);
        expect(result.retryAfterMs).toBeGreaterThan(0);
        expect(result.retryAfterMs).toBeLessThanOrEqual(2_000);
      }
    }

    // 5th attempt: rejected by the throttle guard (even the correct
    // password is not verified) with the attempts count unchanged.
    const blockedCorrect = await invokeIpc<UnlockResult>(IPC_CHANNELS.AUTH_UNLOCK, {
      vaultId,
      masterPassword: MASTER_PASSWORD,
    });
    expect(blockedCorrect.success).toBe(false);
    expect(blockedCorrect.throttled).toBe(true);
    expect(blockedCorrect.retryAfterMs).toBeGreaterThan(0);
    expect(blockedCorrect.failedAttempts).toBe(4);
    expect(blockedCorrect.error).toMatch(/too many/i);

    const status = await invokeIpc<ThrottleStatusResult>(IPC_CHANNELS.AUTH_GET_THROTTLE_STATUS, {
      vaultId,
    });
    expect(status.success).toBe(true);
    expect(status.data?.isThrottled).toBe(true);
    expect(status.data?.failedAttempts).toBe(4);
  });

  it('shares the throttle bucket with AUTH_RECOVER_WITH_KEY', async () => {
    const vaultId = await createVault();
    await lockVault();

    for (let attempt = 0; attempt < 4; attempt++) {
      await invokeIpc<UnlockResult>(IPC_CHANNELS.AUTH_UNLOCK, {
        vaultId,
        masterPassword: WRONG_PASSWORD,
      });
    }
    expect(checkThrottle(vaultId).isThrottled).toBe(true);

    const recoverBlocked = await invokeIpc<UnlockResult>(IPC_CHANNELS.AUTH_RECOVER_WITH_KEY, {
      vaultId,
      recoveryKey: 'AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GGGG-HHHH',
      newMasterPassword: NEW_PASSWORD,
    });
    expect(recoverBlocked.success).toBe(false);
    expect(recoverBlocked.throttled).toBe(true);
    expect(recoverBlocked.failedAttempts).toBe(4);
  });

  it('does not increment the counter for non-credential errors', async () => {
    const vaultId = await createVault();
    await lockVault();

    // Missing vault id → no bucket is touched.
    const wrongVault = await invokeIpc<UnlockResult>(IPC_CHANNELS.AUTH_UNLOCK, {
      vaultId: 'nonexistent-vault-id',
      masterPassword: WRONG_PASSWORD,
    });
    expect(wrongVault.success).toBe(false);
    expect(wrongVault.failedAttempts).toBeUndefined();
    expect(checkThrottle(vaultId).failedAttempts).toBe(0);
    expect(checkThrottle('nonexistent-vault-id').failedAttempts).toBe(0);

    // Weak newMasterPassword on recovery → rejected before credential
    // verification (handler checks slot/config before strength), and the
    // counter stays untouched either way.
    const weakRecover = await invokeIpc<UnlockResult>(IPC_CHANNELS.AUTH_RECOVER_WITH_KEY, {
      vaultId,
      recoveryKey: 'AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GGGG-HHHH',
      newMasterPassword: 'weak',
    });
    expect(weakRecover.success).toBe(false);
    expect(checkThrottle(vaultId).failedAttempts).toBe(0);
  });

  it('resets the counter after a successful unlock', async () => {
    const vaultId = await createVault();
    await lockVault();

    for (let attempt = 0; attempt < 4; attempt++) {
      await invokeIpc<UnlockResult>(IPC_CHANNELS.AUTH_UNLOCK, {
        vaultId,
        masterPassword: WRONG_PASSWORD,
      });
    }
    expect(checkThrottle(vaultId).failedAttempts).toBe(4);

    // Wait out the 2s cooldown, then unlock with the correct password.
    await sleep(2_100);
    const success = await invokeIpc<UnlockResult>(IPC_CHANNELS.AUTH_UNLOCK, {
      vaultId,
      masterPassword: MASTER_PASSWORD,
    });
    expect(success.success).toBe(true);
    expect(checkThrottle(vaultId)).toEqual({
      isThrottled: false,
      retryAfterMs: 0,
      failedAttempts: 0,
      lockedUntil: null,
    });

    // A fresh wrong attempt starts the counter from 1 again.
    await lockVault();
    const wrongAgain = await invokeIpc<UnlockResult>(IPC_CHANNELS.AUTH_UNLOCK, {
      vaultId,
      masterPassword: WRONG_PASSWORD,
    });
    expect(wrongAgain.failedAttempts).toBe(1);
    expect(wrongAgain.throttled).toBe(false);
  });
});
