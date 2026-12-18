import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import {
  HostRequestType,
  ExtensionResponseType,
  type ExtensionResponse,
  type GetMatchingItemsRequest,
  type MatchingItemsResponse,
  type NoMatchFoundResponse,
} from '@shared/protocols/nativeMessaging';
import { registerAuthHandlers, clearKeys, getMasterKey } from '@main/ipc/authHandlers';
import { registerVaultHandlers } from '@main/ipc/vaultHandlers';
import { registerItemHandlers } from '@main/ipc/itemHandlers';
import { handleExtensionRequest } from '@main/services/extensionService';
import {
  buildSearchIndex,
  clearSearchIndex,
  getIndexedCustomUrls,
} from '@main/services/searchIndexService';
import { closeDatabase } from '@main/database/connection';
import { invalidateRegistryCache } from '@main/file-system/vaultRegistry';
import { FolderRepository } from '@main/database/repositories/FolderRepository';
import { ItemRepository } from '@main/database/repositories/ItemRepository';
import { CustomFieldRepository } from '@main/database/repositories/CustomFieldRepository';
import { encryptString } from '@main/crypto/encryption';
import type { SessionState } from '@main/crypto/handshake';

/**
 * Fase 2 / Sub-Task 2.4.1 — extensionService multi-URL matching:
 * custom fields with field_type = 'url' match additional domains, while
 * hidden/text custom fields are never exposed as URLs.
 */

const testDataDir = join(process.cwd(), 'test-data', 'extension-service-multi-url');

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
const customFieldRepo = new CustomFieldRepository();

const MASTER_PASSWORD = 'Fase2!MultiUrl2026';
const PRIMARY_URL = 'https://github.com';
const ADDITIONAL_URL = 'https://accounts.google.com';
const HIDDEN_URL = 'https://hidden-secret.example.com';
const TEXT_URL = 'https://plain-text.example.com';

function resetTestDir(): void {
  try {
    closeDatabase();
  } catch {
    // Ignore close errors during reset.
  }
  clearKeys();
  clearSearchIndex();
  invalidateRegistryCache();
  rmSync(testDataDir, { recursive: true, force: true });
  mkdirSync(testDataDir, { recursive: true });
}

function matchingRequest(id: string, url: string): GetMatchingItemsRequest {
  return {
    type: HostRequestType.GET_MATCHING_ITEMS,
    url,
    requestId: id,
    timestamp: Date.now(),
    protocolVersion: 1,
  };
}

describe('extensionService multi-URL matching (Fase 2)', () => {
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

    const createResult = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.VAULT_CREATE, {
      name: 'Multi URL Vault',
      masterPassword: MASTER_PASSWORD,
    });
    expect(createResult.success).toBe(true);
    vaultId = createResult.data!.id;

    const dek = getMasterKey();
    expect(dek).not.toBeNull();

    const folder = folderRepo.create(null, 'Main');
    const item = itemRepo.create(folder.id, {
      title: 'Google',
      username: 'dev@example.com',
      url: PRIMARY_URL,
      passwordEncrypted: encryptString('Secret!1', dek!) as unknown as ArrayBuffer,
    });
    itemId = item.id;

    customFieldRepo.replaceForItem(itemId, [
      {
        label: 'Alt Domain',
        fieldType: 'url',
        valueEncrypted: encryptString(ADDITIONAL_URL, dek!) as unknown as ArrayBuffer,
        sortOrder: 0,
      },
      {
        label: 'Recovery URL',
        fieldType: 'text',
        valueEncrypted: encryptString(TEXT_URL, dek!) as unknown as ArrayBuffer,
        sortOrder: 1,
      },
      {
        label: 'Hidden Token URL',
        fieldType: 'hidden',
        valueEncrypted: encryptString(HIDDEN_URL, dek!) as unknown as ArrayBuffer,
        sortOrder: 2,
      },
      {
        label: 'Deadline',
        fieldType: 'date',
        valueEncrypted: encryptString('2026-12-31', dek!) as unknown as ArrayBuffer,
        sortOrder: 3,
      },
    ]);

    await buildSearchIndex(dek!);

    session = {
      sessionId: 'multi-url-session',
      extensionId: 'test-extension-id',
      extensionPublicKey: '',
      vaultId,
      sharedKey: Buffer.alloc(32),
    } as SessionState;
  });

  afterAll(() => {
    try {
      closeDatabase();
    } catch {
      // Ignore close errors during cleanup.
    }
    clearKeys();
    clearSearchIndex();
    rmSync(testDataDir, { recursive: true, force: true });
  });

  it('indexes only URL custom fields in getIndexedCustomUrls', () => {
    expect(getIndexedCustomUrls(itemId)).toEqual([ADDITIONAL_URL]);
    expect(getIndexedCustomUrls('missing-item')).toEqual([]);
  });

  it('matches on an additional URL custom field and fills matchedUrl/additionalUrls', () => {
    const response = handleExtensionRequest(
      matchingRequest('match-alt', `${ADDITIONAL_URL}/login`),
      session,
    ) as MatchingItemsResponse;

    expect(response.type).toBe(ExtensionResponseType.MATCHING_ITEMS_RESPONSE);
    expect(response.items).toHaveLength(1);
    expect(response.items[0].id).toBe(itemId);
    expect(response.items[0].matchedUrl).toBe(ADDITIONAL_URL);
    expect(response.items[0].additionalUrls).toEqual([ADDITIONAL_URL]);

    const serialized = JSON.stringify(response);
    expect(serialized).not.toContain(HIDDEN_URL);
    expect(serialized).not.toContain(TEXT_URL);
  });

  it('still matches on the primary item URL', () => {
    const response = handleExtensionRequest(
      matchingRequest('match-primary', `${PRIMARY_URL}/login`),
      session,
    ) as MatchingItemsResponse;

    expect(response.type).toBe(ExtensionResponseType.MATCHING_ITEMS_RESPONSE);
    expect(response.items[0].id).toBe(itemId);
    expect(response.items[0].matchedUrl).toBe(PRIMARY_URL);
    expect(response.items[0].additionalUrls).toEqual([ADDITIONAL_URL]);
  });

  it('never uses hidden or text custom fields as URLs', () => {
    const hiddenResponse = handleExtensionRequest(
      matchingRequest('match-hidden', HIDDEN_URL),
      session,
    ) as NoMatchFoundResponse | ExtensionResponse;
    expect(hiddenResponse.type).toBe(ExtensionResponseType.NO_MATCH_FOUND);

    const textResponse = handleExtensionRequest(
      matchingRequest('match-text', TEXT_URL),
      session,
    ) as NoMatchFoundResponse | ExtensionResponse;
    expect(textResponse.type).toBe(ExtensionResponseType.NO_MATCH_FOUND);
  });

  it('falls back to encrypted DB query when the search index is not ready', () => {
    clearSearchIndex();

    const response = handleExtensionRequest(
      matchingRequest('match-fallback', `${ADDITIONAL_URL}/login`),
      session,
    ) as MatchingItemsResponse;

    expect(response.type).toBe(ExtensionResponseType.MATCHING_ITEMS_RESPONSE);
    expect(response.items).toHaveLength(1);
    expect(response.items[0].matchedUrl).toBe(ADDITIONAL_URL);
    expect(JSON.stringify(response)).not.toContain(HIDDEN_URL);
  });

  it('caps additionalUrls at 10 entries', async () => {
    const dek = getMasterKey()!;
    const fields = [
      {
        label: 'Alt Domain',
        fieldType: 'url' as const,
        valueEncrypted: encryptString(ADDITIONAL_URL, dek) as unknown as ArrayBuffer,
        sortOrder: 0,
      },
      ...Array.from({ length: 12 }, (_, index) => ({
        label: `Extra ${index}`,
        fieldType: 'url' as const,
        valueEncrypted: encryptString(
          `https://extra-${index}.example.com`,
          dek,
        ) as unknown as ArrayBuffer,
        sortOrder: index + 1,
      })),
    ];
    customFieldRepo.replaceForItem(itemId, fields);
    await buildSearchIndex(dek);

    const response = handleExtensionRequest(
      matchingRequest('match-cap', `${ADDITIONAL_URL}/login`),
      session,
    ) as MatchingItemsResponse;

    expect(response.type).toBe(ExtensionResponseType.MATCHING_ITEMS_RESPONSE);
    expect(response.items[0].additionalUrls).toHaveLength(10);
  });
});
