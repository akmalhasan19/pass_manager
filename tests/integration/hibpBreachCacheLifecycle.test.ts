import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import { HIBP_CACHE_KEY } from '@shared/constants';
import type { BreachCheckReport, PersistedBreachCache } from '@shared/types';
import { registerAuthHandlers, clearKeys, getMasterKey } from '@main/ipc/authHandlers';
import { registerVaultHandlers } from '@main/ipc/vaultHandlers';
import { registerItemHandlers } from '@main/ipc/itemHandlers';
import { registerHealthHandlers } from '@main/ipc/healthHandlers';
import { computeSha1PrefixSuffix } from '@main/services/hibpService';
import { buildSearchIndex, clearSearchIndex } from '@main/services/searchIndexService';
import { closeDatabase, getDatabase } from '@main/database/connection';
import { invalidateRegistryCache } from '@main/file-system/vaultRegistry';
import { clearAllThrottles } from '@main/services/unlockThrottleService';
import { clearPreUnlockAuditBuffer } from '@main/services/auditLogService';
import { FolderRepository } from '@main/database/repositories/FolderRepository';
import { AuditLogRepository } from '@main/database/repositories/AuditLogRepository';

/**
 * Fase 4 / Task 4.1.2 — HIBP breach cache lifecycle over the real vault DB:
 * opt-in breach check -> metadata-only cache persisted in settings ->
 * lock & unlock -> cache still readable -> change the breached item's
 * password -> item is pruned from the breached list -> clear cache.
 *
 * Network is stubbed deterministically via `globalThis.fetch` (k-anonymity
 * range API); no real network calls are made.
 */

const testDataDir = join(process.cwd(), 'test-data', 'hibp-cache-lifecycle');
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
    showMessageBox: vi.fn(),
  },
  BrowserWindow: {
    getFocusedWindow: vi.fn(() => null),
    getAllWindows: vi.fn(() => []),
  },
  shell: {
    showItemInFolder: vi.fn(),
  },
}));

vi.mock('@shared/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

const senderEvent = {
  sender: {
    isDestroyed: () => true,
    send: () => undefined,
  },
};

async function invokeIpc<T>(channel: string, ...args: unknown[]): Promise<T> {
  const handler = ipcHandlers.get(channel);
  if (!handler) throw new Error(`No IPC handler registered for channel: ${channel}`);
  return handler(senderEvent, ...args) as T;
}

interface IpcResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
}

const folderRepo = new FolderRepository();
const auditRepo = new AuditLogRepository();

const MASTER_PASSWORD = 'Fase4!HibpLifecycle2026';
const BREACHED_PASSWORD = 'BreachedLifecycle!2026';
const CLEAN_PASSWORD = 'CleanLifecycle!2026';
const NEW_PASSWORD = 'RotatedClean!Pass2026';
const BREACH_COUNT = 1337;

function resetTestData(): void {
  try {
    closeDatabase();
  } catch {
    // Ignore close errors during cleanup.
  }
  clearKeys();
  clearSearchIndex();
  clearAllThrottles();
  clearPreUnlockAuditBuffer();
  invalidateRegistryCache();
  rmSync(testDataDir, { recursive: true, force: true });
  mkdirSync(testDataDir, { recursive: true });
}

function readCacheRaw(): string | null {
  const db = getDatabase();
  if (!db) return null;
  const stmt = db.prepare('SELECT value FROM settings WHERE key = ?');
  try {
    stmt.bind([HIBP_CACHE_KEY]);
    if (!stmt.step()) return null;
    const row = stmt.getAsObject() as { value?: unknown };
    return typeof row.value === 'string' ? row.value : null;
  } finally {
    stmt.free();
  }
}

describe('HIBP breach cache lifecycle (Fase 4)', () => {
  let vaultId: string;
  let breachedItemId: string;
  let cleanItemId: string;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeAll(() => {
    registerAuthHandlers();
    registerVaultHandlers();
    registerItemHandlers();
    registerHealthHandlers();
  });

  beforeEach(async () => {
    resetTestData();

    const breached = computeSha1PrefixSuffix(BREACHED_PASSWORD);
    const clean = computeSha1PrefixSuffix(CLEAN_PASSWORD);
    fetchMock = vi.fn(async (input: unknown) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : typeof (input as { url?: unknown })?.url === 'string'
              ? (input as { url: string }).url
              : '';
      const prefix = url.split('/').pop() ?? '';
      const lines = ['0000000000000000000000000000000000:5'];
      if (prefix === breached.prefix) {
        lines.push(`${breached.suffix}:${BREACH_COUNT}`);
      }
      if (prefix === clean.prefix) {
        // Keep padding-only response: clean password is not breached.
        lines.push('FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF:0');
      }
      return new Response(`${lines.join('\r\n')}\r\n`, { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const createResult = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.VAULT_CREATE, {
      name: 'HIBP Cache Vault',
      masterPassword: MASTER_PASSWORD,
    });
    expect(createResult.success).toBe(true);
    vaultId = createResult.data!.id;

    const dek = getMasterKey();
    expect(dek).not.toBeNull();
    buildSearchIndex(dek!);

    const folder = folderRepo.create(null, 'Accounts');

    const breachedItem = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.ITEM_CREATE, {
      folderId: folder.id,
      title: 'Breached Mail',
      username: 'user@example.com',
      password: BREACHED_PASSWORD,
      url: 'https://mail.example',
    });
    expect(breachedItem.success).toBe(true);
    breachedItemId = breachedItem.data!.id;

    const cleanItem = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.ITEM_CREATE, {
      folderId: folder.id,
      title: 'Clean Bank',
      username: 'user@example.com',
      password: CLEAN_PASSWORD,
      url: 'https://bank.example',
    });
    expect(cleanItem.success).toBe(true);
    cleanItemId = cleanItem.data!.id;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  afterAll(() => {
    resetTestData();
    rmSync(testDataDir, { recursive: true, force: true });
  });

  it('persists metadata-only cache, survives lock/unlock, prunes on password change, and clears', async () => {
    // 1. Opt-in breach check (network stubbed with deterministic range data).
    const checkResult = await invokeIpc<IpcResult<BreachCheckReport>>(
      IPC_CHANNELS.HEALTH_CHECK_BREACHES,
    );
    expect(checkResult.success).toBe(true);
    const report = checkResult.data!;
    expect(report.totalChecked).toBe(2);
    expect(report.failedCount).toBe(0);
    expect(report.breachedCount).toBe(1);
    expect(report.breachedItems).toEqual([
      { itemId: breachedItemId, title: 'Breached Mail', breachCount: BREACH_COUNT },
    ]);
    expect(report.breachedItems.some((entry) => entry.itemId === cleanItemId)).toBe(false);

    // Only k-anonymity prefixes left the device and Add-Padding was sent.
    expect(fetchMock).toHaveBeenCalled();
    const allowedPrefixes = new Set([
      computeSha1PrefixSuffix(BREACHED_PASSWORD).prefix,
      computeSha1PrefixSuffix(CLEAN_PASSWORD).prefix,
    ]);
    for (const call of fetchMock.mock.calls) {
      const [url, init] = call as [string, RequestInit];
      expect(url).toMatch(/^https:\/\/api\.pwnedpasswords\.com\/range\/[0-9A-F]{5}$/);
      const headers = init.headers as Record<string, string>;
      expect(headers['Add-Padding']).toBe('true');
      const prefix = url.split('/').pop() as string;
      expect(allowedPrefixes.has(prefix)).toBe(true);
      expect(url).not.toContain(BREACHED_PASSWORD);
      expect(url).not.toContain(CLEAN_PASSWORD);
    }

    // Audit event stores counts only, never passwords.
    const audit = auditRepo.query({ eventType: 'hibp_breach_check_completed' });
    expect(audit.total).toBe(1);
    expect(audit.events[0]!.metadata).toMatchObject({ itemCount: 2, breachedCount: 1 });
    const auditJson = JSON.stringify(audit.events);
    expect(auditJson).not.toContain(BREACHED_PASSWORD);
    expect(auditJson).not.toContain(CLEAN_PASSWORD);

    // 2. Cache persisted in SPDB settings with metadata only.
    const rawCache = readCacheRaw();
    expect(rawCache).not.toBeNull();
    const persisted = JSON.parse(rawCache as string) as PersistedBreachCache;
    expect(persisted.version).toBe(1);
    expect(persisted.totalChecked).toBe(2);
    expect(persisted.breachedItems[breachedItemId]).toMatchObject({ breachCount: BREACH_COUNT });
    expect(Object.keys(persisted.breachedItems[breachedItemId]!).sort()).toEqual([
      'breachCount',
      'passwordUpdatedAt',
    ]);
    expect(Object.keys(persisted.breachedItems)).toEqual([breachedItemId]);
    expect(rawCache).not.toContain(BREACHED_PASSWORD);
    expect(rawCache).not.toContain(CLEAN_PASSWORD);
    expect(rawCache).not.toMatch(/[0-9a-f]{40}/i);

    // Cached report is readable while unlocked.
    const cached = await invokeIpc<IpcResult<BreachCheckReport | null>>(
      IPC_CHANNELS.HEALTH_GET_CACHED_BREACHES,
    );
    expect(cached.success).toBe(true);
    expect(cached.data?.breachedCount).toBe(1);
    expect(cached.data?.breachedItems).toEqual([
      { itemId: breachedItemId, title: 'Breached Mail', breachCount: BREACH_COUNT },
    ]);

    // 3. Lock -> cache IPC refused; unlock -> cache still readable from SPDB.
    const lockResult = await invokeIpc<IpcResult>(IPC_CHANNELS.AUTH_LOCK);
    expect(lockResult.success).toBe(true);

    const lockedRead = await invokeIpc<IpcResult<BreachCheckReport | null>>(
      IPC_CHANNELS.HEALTH_GET_CACHED_BREACHES,
    );
    expect(lockedRead.success).toBe(false);
    expect(lockedRead.error).toContain('Database is not open');

    const unlockResult = await invokeIpc<IpcResult>(IPC_CHANNELS.AUTH_UNLOCK, {
      vaultId,
      masterPassword: MASTER_PASSWORD,
    });
    expect(unlockResult.success).toBe(true);

    const afterUnlock = await invokeIpc<IpcResult<BreachCheckReport | null>>(
      IPC_CHANNELS.HEALTH_GET_CACHED_BREACHES,
    );
    expect(afterUnlock.success).toBe(true);
    expect(afterUnlock.data?.breachedCount).toBe(1);
    expect(afterUnlock.data?.breachedItems[0]?.itemId).toBe(breachedItemId);

    // 4. Change the breached item's password -> snapshot mismatch prunes it.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const updateResult = await invokeIpc<IpcResult<{ passwordUpdatedAt?: number | null }>>(
      IPC_CHANNELS.ITEM_UPDATE,
      { id: breachedItemId, password: NEW_PASSWORD },
    );
    expect(updateResult.success).toBe(true);
    expect(typeof updateResult.data?.passwordUpdatedAt).toBe('number');

    const afterChange = await invokeIpc<IpcResult<BreachCheckReport | null>>(
      IPC_CHANNELS.HEALTH_GET_CACHED_BREACHES,
    );
    expect(afterChange.success).toBe(true);
    expect(afterChange.data?.breachedCount).toBe(0);
    expect(afterChange.data?.breachedItems).toEqual([]);
    expect(afterChange.data?.totalChecked).toBe(2);

    const pruned = JSON.parse(readCacheRaw() as string) as PersistedBreachCache;
    expect(pruned.breachedItems).toEqual({});

    // 5. Explicit clear removes the persisted cache entirely.
    const clearResult = await invokeIpc<IpcResult>(IPC_CHANNELS.HEALTH_CLEAR_CACHED_BREACHES);
    expect(clearResult.success).toBe(true);
    expect(readCacheRaw()).toBeNull();

    const afterClear = await invokeIpc<IpcResult<BreachCheckReport | null>>(
      IPC_CHANNELS.HEALTH_GET_CACHED_BREACHES,
    );
    expect(afterClear.success).toBe(true);
    expect(afterClear.data).toBeNull();
  });
});
