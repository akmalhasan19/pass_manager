import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import {
  HostRequestType,
  ExtensionResponseType,
  type FocusAppRequest,
  type FocusAppResponse,
} from '@shared/protocols/nativeMessaging';
import { validateIncomingRequest } from '@shared/protocols/validation';
import { registerAuthHandlers, clearKeys, getActiveAuthVaultId } from '@main/ipc/authHandlers';
import { registerVaultHandlers } from '@main/ipc/vaultHandlers';
import { registerItemHandlers } from '@main/ipc/itemHandlers';
import { handleExtensionRequest } from '@main/services/extensionService';
import { clearSearchIndex } from '@main/services/searchIndexService';
import { closeDatabase } from '@main/database/connection';
import { invalidateRegistryCache } from '@main/file-system/vaultRegistry';
import type { SessionState } from '@main/crypto/handshake';

/**
 * Fase 1 (v0.10.0) — FOCUS_APP deep-link:
 * - validator rejects javascript:/file: prefill URLs and over-long titles
 * - FOCUS_APP works while the vault is locked (window focus, no newItem push)
 * - FOCUS_APP while unlocked focuses the window and pushes app:navigate
 *   with a sanitized prefillTitle
 */

const testDataDir = join(process.cwd(), 'test-data', 'extension-service-focus-app');

const ipcHandlers = new Map<string, (_event: unknown, ...args: unknown[]) => unknown>();
const windowSendCalls: Array<{ channel: string; payload: unknown }> = [];
const windowFocusCalls = { restore: 0, show: 0, focus: 0 };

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
    getAllWindows: vi.fn(() => [
      {
        id: 1,
        isDestroyed: () => false,
        isMinimized: () => true,
        isVisible: () => false,
        restore: () => {
          windowFocusCalls.restore += 1;
        },
        show: () => {
          windowFocusCalls.show += 1;
        },
        focus: () => {
          windowFocusCalls.focus += 1;
        },
        webContents: {
          getURL: () => 'app://main/index.html',
          send: (channel: string, payload: unknown) => {
            windowSendCalls.push({ channel, payload });
          },
        },
      },
    ]),
  },
  Tray: vi.fn(),
  Menu: { buildFromTemplate: vi.fn(() => ({})) },
  screen: { getPrimaryDisplay: vi.fn(() => ({ workAreaSize: { width: 1920, height: 1080 } })) },
  nativeImage: { createFromPath: vi.fn(() => ({ resize: vi.fn() })) },
  shell: { showItemInFolder: vi.fn() },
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

const MASTER_PASSWORD = 'Fase1!Focus2026';

function resetFocusCounters(): void {
  windowSendCalls.length = 0;
  windowFocusCalls.restore = 0;
  windowFocusCalls.show = 0;
  windowFocusCalls.focus = 0;
}

function resetTestDir(): void {
  try {
    closeDatabase();
  } catch {}
  clearKeys();
  clearSearchIndex();
  invalidateRegistryCache();
  rmSync(testDataDir, { recursive: true, force: true });
  mkdirSync(testDataDir, { recursive: true });
  resetFocusCounters();
}

function makeSession(vaultId: string | null): SessionState {
  return {
    sessionId: 'test-session-focus',
    extensionId: 'test-extension-id',
    extensionPublicKey: '',
    vaultId,
    sharedKey: Buffer.alloc(32),
  } as SessionState;
}

function makeFocusRequest(overrides: Partial<FocusAppRequest> = {}): FocusAppRequest {
  return {
    type: HostRequestType.FOCUS_APP,
    requestId: 'focus-1',
    timestamp: Date.now(),
    protocolVersion: 1,
    ...overrides,
  };
}

describe('validateFocusAppRequest (Fase 1)', () => {
  const base = { requestId: 'validate-focus', timestamp: Date.now(), protocolVersion: 1 };

  it('accepts a well-formed FOCUS_APP request with http prefill', () => {
    const result = validateIncomingRequest({
      ...base,
      type: HostRequestType.FOCUS_APP,
      route: 'newItem',
      prefillUrl: 'https://github.com/login',
      prefillTitle: 'github.com',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.type).toBe(HostRequestType.FOCUS_APP);
      expect(result.value.route).toBe('newItem');
      expect(result.value.prefillUrl).toBe('https://github.com/login');
    }
  });

  it('rejects javascript: and file: prefill URLs', () => {
    for (const badUrl of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,hi']) {
      const result = validateIncomingRequest({
        ...base,
        type: HostRequestType.FOCUS_APP,
        route: 'newItem',
        prefillUrl: badUrl,
      });
      expect(result.ok).toBe(false);
    }
  });

  it('rejects an unknown route and over-long prefill values', () => {
    const badRoute = validateIncomingRequest({
      ...base,
      type: HostRequestType.FOCUS_APP,
      route: 'vault/delete',
    });
    expect(badRoute.ok).toBe(false);

    const longUrl = validateIncomingRequest({
      ...base,
      type: HostRequestType.FOCUS_APP,
      prefillUrl: `https://example.com/${'a'.repeat(2100)}`,
    });
    expect(longUrl.ok).toBe(false);

    const longTitle = validateIncomingRequest({
      ...base,
      type: HostRequestType.FOCUS_APP,
      prefillTitle: 't'.repeat(201),
    });
    expect(longTitle.ok).toBe(false);
  });
});

describe('extensionService FOCUS_APP (Fase 1)', () => {
  let vaultId: string;

  beforeAll(() => {
    registerAuthHandlers();
    registerVaultHandlers();
    registerItemHandlers();
  });

  beforeEach(async () => {
    resetTestDir();
    const createResult = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.VAULT_CREATE, {
      name: 'Focus App Test Vault',
      masterPassword: MASTER_PASSWORD,
    });
    expect(createResult.success).toBe(true);
    vaultId = createResult.data!.id;
    expect(getActiveAuthVaultId()).toBe(vaultId);
  });

  afterAll(() => {
    try {
      closeDatabase();
    } catch {}
    clearKeys();
    clearSearchIndex();
    rmSync(testDataDir, { recursive: true, force: true });
  });

  it('FOCUS_APP while unlocked focuses the window and pushes a sanitized app:navigate', () => {
    const response = handleExtensionRequest(
      makeFocusRequest({
        route: 'newItem',
        prefillUrl: 'https://github.com/login',
        prefillTitle: '  github.com  ',
      }),
      makeSession(vaultId),
    ) as FocusAppResponse;

    expect(response.type).toBe(ExtensionResponseType.FOCUS_APP_RESPONSE);
    expect(response.focused).toBe(true);
    expect(response.vaultLocked).toBe(false);
    expect(windowFocusCalls.restore).toBeGreaterThanOrEqual(1);
    expect(windowFocusCalls.show).toBeGreaterThanOrEqual(1);
    expect(windowFocusCalls.focus).toBeGreaterThanOrEqual(1);

    expect(windowSendCalls).toContainEqual({
      channel: IPC_CHANNELS.APP_NAVIGATE,
      payload: {
        route: 'newItem',
        prefillUrl: 'https://github.com/login',
        prefillTitle: 'github.com',
      },
    });

    // Response carries no secrets / prefill payload at all.
    const serialized = JSON.stringify(response);
    expect(serialized).not.toContain('github.com');
    expect(serialized).not.toContain('password');
  });

  it('FOCUS_APP settings route pushes app:navigate without prefill fields', () => {
    const response = handleExtensionRequest(
      makeFocusRequest({ route: 'settings', requestId: 'focus-settings' }),
      makeSession(vaultId),
    ) as FocusAppResponse;

    expect(response.focused).toBe(true);
    expect(windowSendCalls).toContainEqual({
      channel: IPC_CHANNELS.APP_NAVIGATE,
      payload: { route: 'settings' },
    });
  });

  it('FOCUS_APP while locked focuses the window but never pushes newItem', async () => {
    // Lock the vault so validateVaultContext would reject other requests.
    const lockResult = await invokeIpc<IpcResult>(IPC_CHANNELS.AUTH_LOCK);
    expect(lockResult.success).toBe(true);
    expect(getActiveAuthVaultId()).toBeNull();
    resetFocusCounters();

    const response = handleExtensionRequest(
      makeFocusRequest({
        route: 'newItem',
        prefillUrl: 'https://github.com/login',
        prefillTitle: 'github.com',
        requestId: 'focus-locked',
      }),
      makeSession(null),
    ) as FocusAppResponse;

    expect(response.type).toBe(ExtensionResponseType.FOCUS_APP_RESPONSE);
    expect(response.focused).toBe(true);
    expect(response.vaultLocked).toBe(true);
    expect(windowFocusCalls.show).toBeGreaterThanOrEqual(1);
    expect(windowFocusCalls.focus).toBeGreaterThanOrEqual(1);

    // Critical: no deep-link push while locked — the Lock Screen is shown
    // purely because the window is raised.
    expect(windowSendCalls.some((call) => call.channel === IPC_CHANNELS.APP_NAVIGATE)).toBe(false);
  });
});
