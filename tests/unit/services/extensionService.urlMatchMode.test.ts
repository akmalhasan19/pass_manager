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
import { handleExtensionRequest } from '@main/services/extensionService';
import { clearSearchIndex } from '@main/services/searchIndexService';
import { closeDatabase } from '@main/database/connection';
import { invalidateRegistryCache } from '@main/file-system/vaultRegistry';
import { FolderRepository } from '@main/database/repositories/FolderRepository';
import { ItemRepository } from '@main/database/repositories/ItemRepository';
import { CustomFieldRepository } from '@main/database/repositories/CustomFieldRepository';
import { encryptString } from '@main/crypto/encryption';
import type { SessionState } from '@main/crypto/handshake';
import type { UrlMatchMode } from '@shared/types';

/**
 * Fase 2 / Sub-Task 2.6.2 — extensionService precision URL matching:
 * GET_MATCHING_ITEMS honours per-item urlMatchMode (base_domain, host,
 * host_port, exact, never) and multi-URL custom fields.
 */

const testDataDir = join(process.cwd(), 'test-data', 'extension-service-url-match-mode');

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

const MASTER_PASSWORD = 'Fase2!UrlMatchMode2026';

const ids = {
  baseDomain: '',
  host: '',
  hostPort: '',
  exact: '',
  never: '',
  multiUrl: '',
  vercel: '',
  defaultMode: '',
};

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

function matchingRequest(id: string, url: string, domain?: string): GetMatchingItemsRequest {
  return {
    type: HostRequestType.GET_MATCHING_ITEMS,
    url,
    ...(domain ? { domain } : {}),
    requestId: id,
    timestamp: Date.now(),
    protocolVersion: 1,
  };
}

describe('extensionService urlMatchMode matching (Fase 2)', () => {
  let session: SessionState;

  beforeAll(() => {
    registerAuthHandlers();
    registerVaultHandlers();
  });

  beforeEach(async () => {
    resetTestDir();

    const createResult = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.VAULT_CREATE, {
      name: 'URL Match Mode Vault',
      masterPassword: MASTER_PASSWORD,
    });
    expect(createResult.success).toBe(true);
    const vaultId = createResult.data!.id;

    const dek = getMasterKey();
    expect(dek).not.toBeNull();
    const folder = folderRepo.create(null, 'Main');

    const createItem = (title: string, url: string, urlMatchMode?: UrlMatchMode): string => {
      const item = itemRepo.create(folder.id, {
        title,
        username: 'user@example.com',
        url,
        ...(urlMatchMode !== undefined ? { urlMatchMode } : {}),
        passwordEncrypted: encryptString('Secret!1', dek!) as unknown as ArrayBuffer,
      });
      return item.id;
    };

    ids.baseDomain = createItem('BCA', 'https://ibank.bca.co.id', 'base_domain');
    ids.host = createItem('Corp Admin', 'https://admin.corp.com/login', 'host');
    ids.hostPort = createItem('Local Dev', 'http://localhost:3000/login', 'host_port');
    ids.exact = createItem('ERP Tenant A', 'https://erp.co.id/tenant-a/login', 'exact');
    ids.never = createItem('Never', 'https://never-mode.example.org', 'never');
    ids.multiUrl = createItem('Multi URL', 'https://primary.example.com', 'host');
    ids.vercel = createItem('Vercel A', 'https://tenant-a.vercel.app', 'base_domain');
    ids.defaultMode = createItem('Default Mode', 'https://default.example.com');

    customFieldRepo.replaceForItem(ids.multiUrl, [
      {
        label: 'Alt URL',
        fieldType: 'url',
        valueEncrypted: encryptString(
          'https://secondary.example.com/path',
          dek!,
        ) as unknown as ArrayBuffer,
        sortOrder: 0,
      },
    ]);

    session = {
      sessionId: 'url-match-mode-session',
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

  function matchedIds(url: string, domain?: string): Record<string, unknown>[] {
    const response = handleExtensionRequest(matchingRequest('match', url, domain), session) as
      | MatchingItemsResponse
      | NoMatchFoundResponse
      | ExtensionResponse;
    if (response.type === ExtensionResponseType.NO_MATCH_FOUND) return [];
    if (response.type !== ExtensionResponseType.MATCHING_ITEMS_RESPONSE) {
      throw new Error(`Unexpected response type: ${response.type}`);
    }
    return response.items as unknown as Record<string, unknown>[];
  }

  it('base_domain matches subdomains of the same registrable domain only', () => {
    const same = matchedIds('https://login.ibank.bca.co.id').map((i) => i.id);
    expect(same).toContain(ids.baseDomain);

    const other = matchedIds('https://mail.mandiri.co.id').map((i) => i.id);
    expect(other).not.toContain(ids.baseDomain);

    const vercelOwn = matchedIds('https://tenant-a.vercel.app/dashboard').map((i) => i.id);
    expect(vercelOwn).toContain(ids.vercel);

    const vercelOther = matchedIds('https://tenant-b.vercel.app').map((i) => i.id);
    expect(vercelOther).not.toContain(ids.vercel);
  });

  it('defaults items without an explicit mode to base_domain', () => {
    const response = handleExtensionRequest(
      matchingRequest('default', 'https://sub.default.example.com'),
      session,
    ) as MatchingItemsResponse;
    expect(response.type).toBe(ExtensionResponseType.MATCHING_ITEMS_RESPONSE);
    expect(response.items.map((i) => i.id)).toContain(ids.defaultMode);
  });

  it('host mode requires the exact hostname', () => {
    const exact = matchedIds('https://admin.corp.com/other-path').map((i) => i.id);
    expect(exact).toContain(ids.host);

    const sub = matchedIds('https://sub.admin.corp.com/login').map((i) => i.id);
    expect(sub).not.toContain(ids.host);
  });

  it('host_port mode compares effective port', () => {
    const samePort = matchedIds('http://localhost:3000/admin').map((i) => i.id);
    expect(samePort).toContain(ids.hostPort);

    const otherPort = matchedIds('http://localhost:8080/admin').map((i) => i.id);
    expect(otherPort).not.toContain(ids.hostPort);
  });

  it('exact mode compares scheme, host, port, and pathname (ignores query/hash)', () => {
    const samePath = matchedIds('https://erp.co.id/tenant-a/login?next=1#top').map((i) => i.id);
    expect(samePath).toContain(ids.exact);

    const otherPath = matchedIds('https://erp.co.id/tenant-b/login').map((i) => i.id);
    expect(otherPath).not.toContain(ids.exact);

    const otherScheme = matchedIds('http://erp.co.id/tenant-a/login').map((i) => i.id);
    expect(otherScheme).not.toContain(ids.exact);
  });

  it('never mode never matches', () => {
    const response = handleExtensionRequest(
      matchingRequest('never', 'https://never-mode.example.org/login'),
      session,
    ) as NoMatchFoundResponse | ExtensionResponse;
    expect(response.type).toBe(ExtensionResponseType.NO_MATCH_FOUND);
  });

  it('applies the item match mode to additional URL custom fields', () => {
    const exactAdditional = matchedIds('https://secondary.example.com/other').map((i) => i.id);
    expect(exactAdditional).toContain(ids.multiUrl);

    // host mode: a different subdomain of the additional URL must not match
    const otherSub = matchedIds('https://other.secondary.example.com/path').map((i) => i.id);
    expect(otherSub).not.toContain(ids.multiUrl);
  });

  it('falls back to request.domain when request.url is a bare domain', () => {
    const response = handleExtensionRequest(
      matchingRequest('domain-fallback', 'admin.corp.com', 'admin.corp.com'),
      session,
    ) as MatchingItemsResponse;
    expect(response.type).toBe(ExtensionResponseType.MATCHING_ITEMS_RESPONSE);
    expect(response.items.map((i) => i.id)).toContain(ids.host);
  });
});
