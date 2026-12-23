import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import { HostRequestType, ExtensionResponseType } from '@shared/protocols/nativeMessaging';
import type {
  DormantAccountEntry,
  HealthReport,
  ItemDecrypted,
  VaultRegistryEntry,
} from '@shared/types';
import { registerAuthHandlers, clearKeys, getActiveAuthVaultId } from '@main/ipc/authHandlers';
import { registerVaultHandlers } from '@main/ipc/vaultHandlers';
import { registerItemHandlers } from '@main/ipc/itemHandlers';
import { registerFolderHandlers } from '@main/ipc/folderHandlers';
import { registerSearchHandlers } from '@main/ipc/searchHandlers';
import { registerHealthHandlers } from '@main/ipc/healthHandlers';
import { registerSettingsHandlers } from '@main/ipc/settingsHandlers';
import { registerAuditHandlers } from '@main/ipc/auditHandlers';
import {
  closeDatabase,
  getDatabase,
  initializeSqlJs,
  isDatabaseOpen,
} from '@main/database/connection';
import { invalidateRegistryCache } from '@main/file-system/vaultRegistry';
import { clearSearchIndex } from '@main/services/searchIndexService';
import { clearUsageTrackingState, flushUsageUpdates } from '@main/services/usageTrackingService';
import { handleExtensionRequest } from '@main/services/extensionService';
import type { SessionState } from '@main/crypto/handshake';
import {
  getQuickPickerAllItems,
  handleQuickPickerAction,
  setQuickPickerVaultState,
  cleanupQuickPicker,
} from '@main/quickPicker/quickPickerManager';
import { cleanupClipboardService } from '@main/services/clipboardService';
import { stopAutoLockWatchdog } from '@main/services/autoLockService';
import type { AuditLogQueryResult } from '@shared/types';

/**
 * Fase 4 / Task 4.2 (v0.16.0) — Local usage tracking lifecycle over the real
 * encrypted vault DB:
 * desktop copy + dedup -> quick picker -> browser extension -> ranking ->
 * lock/unlock persistence -> dormant audit -> reset + audit -> privacy toggle.
 */

const testDataDir = join(process.cwd(), 'test-data', 'usage-tracking-lifecycle-flow');
const clipboardState = vi.hoisted(() => ({ text: '' }));

const ipcHandlers = new Map<string, (_event: unknown, ...args: unknown[]) => unknown>();

vi.mock('electron', () => {
  class MockNotification {
    static isSupported = () => false;
    show = vi.fn();
    close = vi.fn();
    constructor(_options?: unknown) {}
  }
  class MockTray {
    isDestroyed() {
      return true;
    }
    setContextMenu() {}
    setImage() {}
    setToolTip() {}
    on() {}
    destroy() {}
  }
  return {
    app: {
      getPath: (name: string) => {
        if (name === 'userData') return testDataDir;
        if (name === 'appPath') return process.cwd();
        if (name === 'temp') return join(testDataDir, 'temp');
        throw new Error(`Unexpected Electron path request: ${name}`);
      },
      getAppPath: () => process.cwd(),
      getVersion: () => '0.16.0',
      getName: () => 'SecurePass Manager',
      isPackaged: false,
      on: vi.fn(),
      once: vi.fn(),
      whenReady: vi.fn(async () => undefined),
      quit: vi.fn(),
      requestSingleInstanceLock: vi.fn(() => true),
      releaseSingleInstanceLock: vi.fn(),
      setLoginItemSettings: vi.fn(),
      getLoginItemSettings: vi.fn(() => ({ openAtLogin: false })),
      setAppUserModelId: vi.fn(),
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
      showErrorBox: vi.fn(),
    },
    BrowserWindow: {
      getFocusedWindow: vi.fn(() => null),
      getAllWindows: vi.fn(() => []),
      fromWebContents: vi.fn(() => null),
    },
    powerMonitor: {
      getSystemIdleTime: vi.fn(() => 0),
      on: vi.fn(),
    },
    shell: {
      showItemInFolder: vi.fn(),
      openExternal: vi.fn(async () => undefined),
      openPath: vi.fn(async () => ''),
      trashItem: vi.fn(async () => undefined),
    },
    clipboard: {
      write: (data: { text?: string }) => {
        clipboardState.text = data?.text ?? '';
      },
      writeText: (text: string) => {
        clipboardState.text = text;
      },
      readText: () => clipboardState.text,
      writeBuffer: vi.fn(),
      clear: () => {
        clipboardState.text = '';
      },
    },
    Notification: MockNotification,
    Tray: MockTray,
    Menu: {
      buildFromTemplate: vi.fn(() => ({})),
      setApplicationMenu: vi.fn(),
    },
    screen: {
      getPrimaryDisplay: () => ({
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        workAreaSize: { width: 1920, height: 1040 },
        scaleFactor: 1,
      }),
      getAllDisplays: () => [],
      getCursorScreenPoint: () => ({ x: 0, y: 0 }),
      on: vi.fn(),
    },
    nativeImage: {
      createFromDataURL: vi.fn(() => ({ resize: () => ({}), isEmpty: () => false })),
      createEmpty: vi.fn(() => ({})),
      createFromPath: vi.fn(() => ({})),
    },
    globalShortcut: {
      register: vi.fn(() => true),
      unregister: vi.fn(),
      unregisterAll: vi.fn(),
      isRegistered: vi.fn(() => false),
    },
  };
});

interface IpcResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
  code?: string;
}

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

const MASTER_PASSWORD = 'Usage!Lifecycle2026#Master';
const DAY_MS = 24 * 60 * 60 * 1000;

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function resetTestData(): void {
  try {
    stopAutoLockWatchdog();
  } catch {
    // ignore
  }
  try {
    cleanupClipboardService();
  } catch {
    // ignore
  }
  try {
    cleanupQuickPicker();
  } catch {
    // ignore
  }
  setQuickPickerVaultState(true);
  clearUsageTrackingState();
  try {
    closeDatabase();
  } catch {
    // ignore
  }
  clearKeys();
  clearSearchIndex();
  invalidateRegistryCache();
  clipboardState.text = '';
  if (existsSync(testDataDir)) {
    rmSync(testDataDir, { recursive: true, force: true });
  }
  mkdirSync(join(testDataDir, 'vaults'), { recursive: true });
  mkdirSync(join(testDataDir, 'vault-auth'), { recursive: true });
}

async function createVaultAndFolder(): Promise<{ vaultId: string; folderId: string }> {
  const vaultResult = await invokeIpc<IpcResult<VaultRegistryEntry>>(IPC_CHANNELS.VAULT_CREATE, {
    name: 'Usage Tracking Vault',
    masterPassword: MASTER_PASSWORD,
  });
  expect(vaultResult.success, vaultResult.error).toBe(true);
  const vaultId = vaultResult.data!.id;

  const folderResult = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.FOLDER_CREATE, {
    parentId: null,
    name: 'Accounts',
  });
  expect(folderResult.success, folderResult.error).toBe(true);
  return { vaultId, folderId: folderResult.data!.id };
}

async function createItem(
  folderId: string,
  fields: {
    title: string;
    username?: string;
    password?: string;
    url?: string;
    notes?: string;
  },
): Promise<ItemDecrypted> {
  const created = await invokeIpc<IpcResult<ItemDecrypted>>(IPC_CHANNELS.ITEM_CREATE, {
    folderId,
    ...fields,
  });
  expect(created.success, created.error).toBe(true);
  return created.data!;
}

async function getDecryptedItem(itemId: string): Promise<ItemDecrypted> {
  const result = await invokeIpc<IpcResult<ItemDecrypted>>(IPC_CHANNELS.ITEM_GET_BY_ID, {
    id: itemId,
  });
  expect(result.success, result.error).toBe(true);
  return result.data!;
}

async function quickCopy(itemId: string, field: 'username' | 'password' | 'otp'): Promise<void> {
  const result = await invokeIpc<IpcResult>(IPC_CHANNELS.ITEM_QUICK_COPY, { itemId, field });
  expect(result.success, result.error).toBe(true);
}

async function setSetting(key: string, value: string): Promise<void> {
  const result = await invokeIpc<IpcResult>(IPC_CHANNELS.SETTINGS_SET, { key, value });
  expect(result.success, result.error).toBe(true);
}

describe('Usage tracking lifecycle flow (Fase 4 / Task 4.2)', () => {
  beforeAll(async () => {
    registerAuthHandlers();
    registerVaultHandlers();
    registerFolderHandlers();
    registerItemHandlers();
    registerSearchHandlers();
    registerHealthHandlers();
    registerSettingsHandlers();
    registerAuditHandlers();
    await initializeSqlJs();
  });

  afterAll(() => {
    try {
      stopAutoLockWatchdog();
    } catch {
      // ignore
    }
    try {
      cleanupClipboardService();
    } catch {
      // ignore
    }
    try {
      cleanupQuickPicker();
    } catch {
      // ignore
    }
    clearUsageTrackingState();
    try {
      closeDatabase();
    } catch {
      // ignore
    }
    clearKeys();
    clearSearchIndex();
    invalidateRegistryCache();
    rmSync(testDataDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    resetTestData();
  });

  it('records and dedups desktop copy, quick picker and extension usage, persists across lock/unlock and ranks by recency', async () => {
    const { vaultId, folderId } = await createVaultAndFolder();

    const alpha = await createItem(folderId, {
      title: 'Alpha Login',
      username: 'alice@example.com',
      password: 'Alpha!Pass123456',
      url: 'https://alpha.example.com',
    });
    const beta = await createItem(folderId, {
      title: 'Beta Login',
      username: 'bob@example.com',
      password: 'Beta!Pass123456',
      url: 'https://beta.example.com',
    });
    const gamma = await createItem(folderId, {
      title: 'Gamma Login',
      username: 'carol@example.com',
      password: 'Gamma!Pass123456',
      url: 'https://gamma.example.com',
    });
    const note = await createItem(folderId, {
      title: 'Plain Note',
      notes: 'Only notes, no password or OTP',
    });
    const favorite = await createItem(folderId, {
      title: 'Favorite Login',
      username: 'fav@example.com',
      password: 'Favorite!Pass123456',
      url: 'https://fav.example.com',
    });
    const extensionItem = await createItem(folderId, {
      title: 'Extension Login',
      username: 'ext@example.com',
      password: 'Extension!Pass123456',
      url: 'https://ext.example.com',
    });
    const lockItem = await createItem(folderId, {
      title: 'Lock Persist Login',
      username: 'lock@example.com',
      password: 'LockPersist!Pass123456',
      url: 'https://lock.example.com',
    });

    const favResult = await invokeIpc<IpcResult>(IPC_CHANNELS.ITEM_TOGGLE_FAVORITE, {
      id: favorite.id,
    });
    expect(favResult.success, favResult.error).toBe(true);

    // --- Desktop quick copy: username + password within 10s dedup as 1 use ---
    clipboardState.text = '';
    await quickCopy(alpha.id, 'username');
    expect(clipboardState.text).toBe('alice@example.com');
    await quickCopy(alpha.id, 'password');
    expect(clipboardState.text).toBe('Alpha!Pass123456');

    expect(flushUsageUpdates()).toBe(1);
    expect(flushUsageUpdates()).toBe(0);

    const alphaAfterDesktop = await getDecryptedItem(alpha.id);
    expect(alphaAfterDesktop.useCount).toBe(1);
    expect(alphaAfterDesktop.lastUsedAt).toBeGreaterThan(0);
    expect(alphaAfterDesktop.lastUsedAt!).toBeLessThanOrEqual(Date.now());

    // --- Quick picker: locked ignores actions, unlocked records + copies ---
    setQuickPickerVaultState(true);
    await expect(handleQuickPickerAction(beta.id, 'copy_password')).resolves.toBeNull();

    setQuickPickerVaultState(false);
    await delay(15);
    const betaAction = await handleQuickPickerAction(beta.id, 'copy_password');
    expect(betaAction).not.toBeNull();
    expect(clipboardState.text).toBe('Beta!Pass123456');

    await delay(15);
    const gammaAction = await handleQuickPickerAction(gamma.id, 'copy_username');
    expect(gammaAction).not.toBeNull();
    expect(clipboardState.text).toBe('carol@example.com');

    expect(flushUsageUpdates()).toBe(2);
    expect((await getDecryptedItem(beta.id)).useCount).toBe(1);
    expect((await getDecryptedItem(gamma.id)).useCount).toBe(1);

    // --- Ranking: favorites first, then most recently used ---
    const rankedTitles = getQuickPickerAllItems().map((entry) => entry.title);
    expect(rankedTitles[0]).toBe('Favorite Login');
    expect(rankedTitles.indexOf('Gamma Login')).toBeLessThan(rankedTitles.indexOf('Beta Login'));
    expect(rankedTitles.indexOf('Beta Login')).toBeLessThan(rankedTitles.indexOf('Alpha Login'));
    expect(rankedTitles.indexOf('Alpha Login')).toBeLessThan(rankedTitles.indexOf('Plain Note'));
    expect(rankedTitles.indexOf('Alpha Login')).toBeLessThan(
      rankedTitles.indexOf('Extension Login'),
    );

    // --- Browser extension credential fetch records usage (no plaintext leak) ---
    await delay(15);
    const session: SessionState = {
      sessionId: 'session-usage-test',
      extensionPublicKey: 'test-extension-public-key',
      extensionId: 'test-extension-id',
      vaultId: getActiveAuthVaultId(),
      sharedKey: Buffer.alloc(32, 7),
      tokenSigningKey: Buffer.alloc(32, 8),
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    };
    expect(session.vaultId).toBe(vaultId);
    const response = handleExtensionRequest(
      {
        requestId: 'req-usage-1',
        timestamp: Date.now(),
        protocolVersion: 1,
        type: HostRequestType.GET_CREDENTIALS,
        itemId: extensionItem.id,
        includeOtp: false,
      },
      session,
    );
    expect(response.type).toBe(ExtensionResponseType.CREDENTIALS_RESPONSE);
    const serializedResponse = JSON.stringify(response);
    // The password is re-encrypted under the session key; plaintext never leaves main.
    expect(serializedResponse).not.toContain('Extension!Pass123456');
    expect(serializedResponse).toContain('passwordEncrypted');

    expect(flushUsageUpdates()).toBe(1);
    expect((await getDecryptedItem(extensionItem.id)).useCount).toBe(1);

    // --- Pending usage is flushed on lock, survives unlock, ranked persisted ---
    await delay(15);
    const recordResult = await invokeIpc<IpcResult>(IPC_CHANNELS.ITEM_RECORD_USAGE, {
      itemId: lockItem.id,
    });
    expect(recordResult.success, recordResult.error).toBe(true);

    // Not flushed yet: DB still shows zero while buffered.
    expect((await getDecryptedItem(lockItem.id)).useCount).toBe(0);

    const locked = await invokeIpc<IpcResult>(IPC_CHANNELS.AUTH_LOCK);
    expect(locked.success, locked.error).toBe(true);
    expect(isDatabaseOpen()).toBe(false);

    const unlocked = await invokeIpc<IpcResult>(IPC_CHANNELS.AUTH_UNLOCK, {
      masterPassword: MASTER_PASSWORD,
      vaultId,
    });
    expect(unlocked.success, unlocked.error).toBe(true);
    expect(isDatabaseOpen()).toBe(true);
    expect(flushUsageUpdates()).toBe(0);

    const lockItemAfter = await getDecryptedItem(lockItem.id);
    expect(lockItemAfter.useCount).toBe(1);
    expect(lockItemAfter.lastUsedAt).toBeGreaterThan(0);
    expect((await getDecryptedItem(alpha.id)).useCount).toBe(1);
    expect((await getDecryptedItem(beta.id)).useCount).toBe(1);
    expect((await getDecryptedItem(gamma.id)).useCount).toBe(1);
    expect((await getDecryptedItem(extensionItem.id)).useCount).toBe(1);
    expect((await getDecryptedItem(note.id)).useCount).toBe(0);
    expect((await getDecryptedItem(note.id)).lastUsedAt).toBeNull();

    const rankedAfterUnlock = getQuickPickerAllItems().map((entry) => entry.title);
    expect(rankedAfterUnlock[0]).toBe('Favorite Login');
    expect(rankedAfterUnlock.indexOf('Lock Persist Login')).toBeLessThan(
      rankedAfterUnlock.indexOf('Extension Login'),
    );
    expect(rankedAfterUnlock.indexOf('Extension Login')).toBeLessThan(
      rankedAfterUnlock.indexOf('Gamma Login'),
    );
    expect(rankedAfterUnlock.indexOf('Gamma Login')).toBeLessThan(
      rankedAfterUnlock.indexOf('Beta Login'),
    );
    expect(rankedAfterUnlock.indexOf('Beta Login')).toBeLessThan(
      rankedAfterUnlock.indexOf('Alpha Login'),
    );
  });

  it('reports dormant accounts using the configured threshold and excludes recent/notes-only items', async () => {
    const { folderId } = await createVaultAndFolder();

    const dormantNever = await createItem(folderId, {
      title: 'Dormant Never Used',
      username: 'never@example.com',
      password: 'DormantNever!Pass123',
      url: 'https://never.example.com',
    });
    const dormantOldUse = await createItem(folderId, {
      title: 'Dormant Long Ago',
      username: 'old@example.com',
      password: 'DormantOld!Pass123',
      url: 'https://old.example.com',
    });
    const recentUse = await createItem(folderId, {
      title: 'Recently Used',
      username: 'recent@example.com',
      password: 'RecentlyUsed!Pass123',
      url: 'https://recent.example.com',
    });
    const recentCreated = await createItem(folderId, {
      title: 'Recently Created',
      username: 'new@example.com',
      password: 'RecentlyCreated!Pass123',
      url: 'https://new.example.com',
    });
    const noteOnly = await createItem(folderId, {
      title: 'Old Note Only',
      notes: 'Old secure note without password or OTP',
    });

    await setSetting('dormantAccountDays', '90');

    const now = Date.now();
    const db = getDatabase();
    // Never used, created 200 days ago.
    db.run('UPDATE items SET created_at = ?, last_used_at = NULL WHERE id = ?', [
      now - 200 * DAY_MS,
      dormantNever.id,
    ]);
    // Used 350 days ago, created 500 days ago.
    db.run('UPDATE items SET created_at = ?, last_used_at = ? WHERE id = ?', [
      now - 500 * DAY_MS,
      now - 350 * DAY_MS,
      dormantOldUse.id,
    ]);
    // Created long ago but used yesterday -> not dormant.
    db.run('UPDATE items SET created_at = ?, last_used_at = ? WHERE id = ?', [
      now - 400 * DAY_MS,
      now - 1 * DAY_MS,
      recentUse.id,
    ]);
    // Created 5 days ago, never used -> not dormant.
    db.run('UPDATE items SET created_at = ?, last_used_at = NULL WHERE id = ?', [
      now - 5 * DAY_MS,
      recentCreated.id,
    ]);
    // Notes-only item created 600 days ago -> excluded entirely.
    db.run('UPDATE items SET created_at = ?, last_used_at = NULL WHERE id = ?', [
      now - 600 * DAY_MS,
      noteOnly.id,
    ]);

    const analysis = await invokeIpc<IpcResult<HealthReport>>(IPC_CHANNELS.HEALTH_ANALYZE, {
      oldDays: 365,
    });
    expect(analysis.success, analysis.error).toBe(true);
    const dormant = analysis.data!.dormantAccounts;
    expect(dormant.map((entry) => entry.itemId)).toEqual([dormantOldUse.id, dormantNever.id]);

    const [oldEntry, neverEntry] = dormant as [DormantAccountEntry, DormantAccountEntry];
    expect(oldEntry.title).toBe('Dormant Long Ago');
    expect(oldEntry.username).toBe('old@example.com');
    expect(oldEntry.url).toBe('https://old.example.com');
    expect(oldEntry.folderId).toBe(folderId);
    expect(oldEntry.lastUsedAt).toBe(now - 350 * DAY_MS);
    expect(oldEntry.referenceTimestamp).toBe(now - 350 * DAY_MS);
    expect(oldEntry.daysInactive).toBeGreaterThanOrEqual(349);
    expect(oldEntry.daysInactive).toBeLessThanOrEqual(351);

    expect(neverEntry.title).toBe('Dormant Never Used');
    expect(neverEntry.lastUsedAt).toBeNull();
    expect(neverEntry.referenceTimestamp).toBe(now - 200 * DAY_MS);
    expect(neverEntry.daysInactive).toBeGreaterThanOrEqual(199);
    expect(neverEntry.daysInactive).toBeLessThanOrEqual(201);

    const ids = dormant.map((entry) => entry.itemId);
    expect(ids).not.toContain(recentUse.id);
    expect(ids).not.toContain(recentCreated.id);
    expect(ids).not.toContain(noteOnly.id);
  });

  it('resets all usage stats with an audit event and honors the trackItemUsage privacy toggle', async () => {
    const { folderId } = await createVaultAndFolder();
    const itemA = await createItem(folderId, {
      title: 'Reset Alpha',
      username: 'reset.a@example.com',
      password: 'ResetAlpha!Pass123',
      url: 'https://reset-a.example.com',
    });
    const itemB = await createItem(folderId, {
      title: 'Reset Beta',
      username: 'reset.b@example.com',
      password: 'ResetBeta!Pass123',
      url: 'https://reset-b.example.com',
    });

    await quickCopy(itemA.id, 'password');
    await quickCopy(itemB.id, 'username');
    expect(flushUsageUpdates()).toBe(2);
    expect((await getDecryptedItem(itemA.id)).useCount).toBe(1);
    expect((await getDecryptedItem(itemB.id)).useCount).toBe(1);

    // --- Reset usage stats ---
    const reset = await invokeIpc<IpcResult>(IPC_CHANNELS.ITEM_RESET_USAGE);
    expect(reset.success, reset.error).toBe(true);

    const aAfterReset = await getDecryptedItem(itemA.id);
    const bAfterReset = await getDecryptedItem(itemB.id);
    expect(aAfterReset.useCount).toBe(0);
    expect(aAfterReset.lastUsedAt).toBeNull();
    expect(bAfterReset.useCount).toBe(0);
    expect(bAfterReset.lastUsedAt).toBeNull();

    const audit = await invokeIpc<IpcResult<AuditLogQueryResult>>(IPC_CHANNELS.AUDIT_GET_EVENTS, {
      eventType: 'usage_stats_reset',
    });
    expect(audit.success, audit.error).toBe(true);
    const resetEvents = (audit.data?.events ?? []).filter(
      (event) => event.eventType === 'usage_stats_reset',
    );
    expect(resetEvents).toHaveLength(1);

    // --- Privacy toggle off: recording becomes a silent no-op ---
    await setSetting('trackItemUsage', 'false');

    const recordDisabled = await invokeIpc<IpcResult>(IPC_CHANNELS.ITEM_RECORD_USAGE, {
      itemId: itemA.id,
    });
    expect(recordDisabled.success, recordDisabled.error).toBe(true);
    expect(flushUsageUpdates()).toBe(0);
    expect((await getDecryptedItem(itemA.id)).useCount).toBe(0);
    expect((await getDecryptedItem(itemA.id)).lastUsedAt).toBeNull();

    // Desktop copy still works while tracking is off, but does not record.
    await quickCopy(itemB.id, 'password');
    expect(clipboardState.text).toBe('ResetBeta!Pass123');
    expect(flushUsageUpdates()).toBe(0);
    expect((await getDecryptedItem(itemB.id)).useCount).toBe(0);
    expect((await getDecryptedItem(itemB.id)).lastUsedAt).toBeNull();

    // --- Re-enable tracking: recording resumes ---
    await setSetting('trackItemUsage', 'true');
    const recordEnabled = await invokeIpc<IpcResult>(IPC_CHANNELS.ITEM_RECORD_USAGE, {
      itemId: itemA.id,
    });
    expect(recordEnabled.success, recordEnabled.error).toBe(true);
    expect(flushUsageUpdates()).toBe(1);
    expect((await getDecryptedItem(itemA.id)).useCount).toBe(1);
    expect((await getDecryptedItem(itemA.id)).lastUsedAt).toBeGreaterThan(0);
    expect((await getDecryptedItem(itemB.id)).useCount).toBe(0);
  });
});
