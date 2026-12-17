import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import {
  HostRequestType,
  ExtensionResponseType,
  type ExtensionResponse,
  type UpdateItemRequest,
  type SearchItemsRequest,
  type UpdateItemResponse,
  type SearchItemsResponse,
} from '@shared/protocols/nativeMessaging';
import { validateIncomingRequest } from '@shared/protocols/validation';
import { registerAuthHandlers, clearKeys, getMasterKey } from '@main/ipc/authHandlers';
import { registerVaultHandlers } from '@main/ipc/vaultHandlers';
import { registerItemHandlers } from '@main/ipc/itemHandlers';
import { handleExtensionRequest } from '@main/services/extensionService';
import { buildSearchIndex, clearSearchIndex } from '@main/services/searchIndexService';
import { closeDatabase } from '@main/database/connection';
import { invalidateRegistryCache } from '@main/file-system/vaultRegistry';
import { FolderRepository } from '@main/database/repositories/FolderRepository';
import { ItemRepository } from '@main/database/repositories/ItemRepository';
import { PasswordHistoryRepository } from '@main/database/repositories/PasswordHistoryRepository';
import { encryptString, decryptString } from '@main/crypto/encryption';
import type { SessionState } from '@main/crypto/handshake';

/**
 * Fase 5 / Sub-Task 5.4.1 — extensionService UPDATE_ITEM & SEARCH_ITEMS:
 * password rotation archives the old secret to history, refreshes the
 * search index, broadcasts vault:itemsChanged, and search stays
 * metadata-only (zero password/notes leakage).
 */

const testDataDir = join(process.cwd(), 'test-data', 'extension-service-update-search');

const ipcHandlers = new Map<string, (_event: unknown, ...args: unknown[]) => unknown>();
const windowSendCalls: Array<{ channel: string; payload: unknown }> = [];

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
    getAllWindows: vi.fn(() => [
      {
        isDestroyed: () => false,
        webContents: {
          getURL: () => 'app://main/index.html',
          send: (channel: string, payload: unknown) => {
            windowSendCalls.push({ channel, payload });
          },
        },
      },
    ]),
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

const folderRepo = new FolderRepository();
const itemRepo = new ItemRepository();
const historyRepo = new PasswordHistoryRepository();

const MASTER_PASSWORD = 'Fase5!Update2026';
const OLD_PASSWORD = 'OldPass!1';
const NEW_PASSWORD = 'NewPass!2';
const SECRET_NOTE = 'SECRET-NOTE-SHOULD-NOT-LEAK';

function resetTestDir(): void {
  try {
    closeDatabase();
  } catch {}
  clearKeys();
  clearSearchIndex();
  invalidateRegistryCache();
  rmSync(testDataDir, { recursive: true, force: true });
  mkdirSync(testDataDir, { recursive: true });
}

describe('extensionService UPDATE_ITEM & SEARCH_ITEMS (Fase 5)', () => {
  let vaultId: string;
  let itemId: string;
  let session: SessionState;

  beforeAll(() => {
    registerAuthHandlers();
    registerVaultHandlers();
    registerItemHandlers();
  });

  beforeEach(async () => {
    resetTestDir();
    windowSendCalls.length = 0;

    const createResult = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.VAULT_CREATE, {
      name: 'Extension Test Vault',
      masterPassword: MASTER_PASSWORD,
    });
    expect(createResult.success).toBe(true);
    vaultId = createResult.data!.id;

    const dek = getMasterKey();
    expect(dek).not.toBeNull();

    const folder = folderRepo.create(null, 'Main');
    const item = itemRepo.create(folder.id, {
      title: 'GitHub',
      username: 'dev@example.com',
      url: 'https://github.com',
      passwordEncrypted: encryptString(OLD_PASSWORD, dek!) as unknown as ArrayBuffer,
      notesEncrypted: encryptString(SECRET_NOTE, dek!) as unknown as ArrayBuffer,
    });
    itemId = item.id;

    buildSearchIndex(dek!);

    session = {
      sessionId: 'test-session',
      extensionId: 'test-extension-id',
      extensionPublicKey: '',
      vaultId,
      sharedKey: Buffer.alloc(32),
    } as SessionState;
  });

  afterAll(() => {
    try {
      closeDatabase();
    } catch {}
    clearKeys();
    clearSearchIndex();
    rmSync(testDataDir, { recursive: true, force: true });
  });

  it('UPDATE_ITEM archives the old password, stores the new one, and broadcasts the change', () => {
    const request: UpdateItemRequest = {
      type: HostRequestType.UPDATE_ITEM,
      itemId,
      password: NEW_PASSWORD,
      requestId: 'update-1',
      timestamp: Date.now(),
      protocolVersion: 1,
    };

    const response = handleExtensionRequest(request, session) as UpdateItemResponse;
    expect(response.type).toBe(ExtensionResponseType.UPDATE_ITEM_RESPONSE);
    expect(response.success).toBe(true);
    expect(response.itemId).toBe(itemId);

    const dek = getMasterKey()!;
    const updated = itemRepo.getById(itemId)!;
    expect(decryptString(Buffer.from(updated.passwordEncrypted!), dek)).toBe(NEW_PASSWORD);
    expect(updated.passwordUpdatedAt).not.toBeNull();

    // Previous password archived to history (newest first).
    const history = historyRepo.getByItemId(itemId);
    expect(history).toHaveLength(1);
    expect(decryptString(Buffer.from(history[0].passwordEncrypted), dek)).toBe(OLD_PASSWORD);

    // Desktop renderer notified for list refresh.
    expect(windowSendCalls).toContainEqual({
      channel: IPC_CHANNELS.VAULT_ITEMS_CHANGED,
      payload: { reason: 'extension_update', itemId },
    });
  });

  it('UPDATE_ITEM fails cleanly for an unknown item', () => {
    const request: UpdateItemRequest = {
      type: HostRequestType.UPDATE_ITEM,
      itemId: 'missing-item-id',
      password: NEW_PASSWORD,
      requestId: 'update-missing',
      timestamp: Date.now(),
      protocolVersion: 1,
    };

    const response = handleExtensionRequest(request, session) as ExtensionResponse;
    expect(response.type).toBe(ExtensionResponseType.ERROR);
  });

  it('SEARCH_ITEMS returns metadata only (no password, notes, or ciphertext leakage)', () => {
    const dek = getMasterKey()!;
    const request: SearchItemsRequest = {
      type: HostRequestType.SEARCH_ITEMS,
      query: 'git',
      requestId: 'search-1',
      timestamp: Date.now(),
      protocolVersion: 1,
    };

    const response = handleExtensionRequest(request, session) as SearchItemsResponse;
    expect(response.type).toBe(ExtensionResponseType.SEARCH_ITEMS_RESPONSE);
    expect(response.totalCount).toBeGreaterThanOrEqual(1);

    const found = response.items.find((item) => item.id === itemId);
    expect(found).toBeDefined();
    expect(found!.title).toBe('GitHub');
    expect(found!.username).toBe('dev@example.com');
    expect(found!.url).toBe('https://github.com');
    expect(found!.hasOtp).toBe(false);

    const serialized = JSON.stringify(response);
    expect(serialized).not.toContain(OLD_PASSWORD);
    expect(serialized).not.toContain(SECRET_NOTE);
    expect(serialized).not.toContain('passwordEncrypted');
    expect(serialized).not.toContain('notesEncrypted');

    // Username/domain search reaches the same item through the index.
    const byUsername = handleExtensionRequest(
      { ...request, query: 'example.com', requestId: 'search-2' },
      session,
    ) as SearchItemsResponse;
    expect(byUsername.items.map((item) => item.id)).toContain(itemId);

    // Sanity: the stored item really carries the secret note (fixture check).
    const stored = itemRepo.getById(itemId)!;
    expect(decryptString(Buffer.from(stored.notesEncrypted!), dek)).toBe(SECRET_NOTE);
    expect(existsSync(testDataDir)).toBe(true);
  });
});

describe('protocol validation for UPDATE_ITEM / SEARCH_ITEMS (Fase 5)', () => {
  const base = {
    requestId: 'validate-1',
    timestamp: Date.now(),
    protocolVersion: 1,
  };

  it('accepts well-formed UPDATE_ITEM and SEARCH_ITEMS requests', () => {
    const update = validateIncomingRequest({
      ...base,
      type: HostRequestType.UPDATE_ITEM,
      itemId: 'item-1',
      password: 'NewPass!2',
    });
    expect(update.ok).toBe(true);

    const search = validateIncomingRequest({
      ...base,
      type: HostRequestType.SEARCH_ITEMS,
      query: 'git',
      limit: 999,
    });
    expect(search.ok).toBe(true);
    if (search.ok && search.value.type === HostRequestType.SEARCH_ITEMS) {
      // Limit is clamped to the protocol maximum.
      expect(search.value.limit).toBeLessThanOrEqual(50);
    }
  });

  it('rejects UPDATE_ITEM without a password and SEARCH_ITEMS without a string query', () => {
    const noPassword = validateIncomingRequest({
      ...base,
      type: HostRequestType.UPDATE_ITEM,
      itemId: 'item-1',
    });
    expect(noPassword.ok).toBe(false);

    const badQuery = validateIncomingRequest({
      ...base,
      type: HostRequestType.SEARCH_ITEMS,
      query: 42,
    });
    expect(badQuery.ok).toBe(false);
  });
});
