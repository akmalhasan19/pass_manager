/**
 * Fase 3 integration test (v0.8.0): quick-create from template -> fill
 * fields -> duplicate -> verify decryption, item:search visibility and
 * IV isolation. Drives the real IPC handlers against a real on-disk
 * vault in a temp test-data directory.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import { registerAuthHandlers, clearKeys } from '@main/ipc/authHandlers';
import { registerVaultHandlers } from '@main/ipc/vaultHandlers';
import { registerItemHandlers } from '@main/ipc/itemHandlers';
import { registerFolderHandlers } from '@main/ipc/folderHandlers';
import { registerSearchHandlers } from '@main/ipc/searchHandlers';
import { ItemRepository } from '@main/database/repositories/ItemRepository';
import { CustomFieldRepository } from '@main/database/repositories/CustomFieldRepository';
import { closeDatabase, initializeSqlJs } from '@main/database/connection';
import { invalidateRegistryCache } from '@main/file-system/vaultRegistry';
import {
  ITEM_TEMPLATES,
  buildPresetCustomFields,
  getCustomFieldPreset,
  getItemTemplate,
} from '@renderer/utils/customFieldPresets';
import type { ItemDecrypted } from '@shared/types';

const testDataDir = join(process.cwd(), 'test-data', 'duplicate-template-flow');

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
  },
  shell: {
    showItemInFolder: vi.fn(),
  },
}));

const MASTER_PASSWORD = 'MyStr0ng!M@sterP@ssword';

interface IpcResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
}

const itemRepo = new ItemRepository();
const customFieldRepo = new CustomFieldRepository();

async function invokeIpc<T>(channel: string, ...args: unknown[]): Promise<T> {
  const handler = ipcHandlers.get(channel);
  if (!handler) throw new Error(`No IPC handler registered for channel: ${channel}`);
  return handler(null, ...args) as T;
}

function resetTestData(): void {
  closeDatabase();
  clearKeys();
  invalidateRegistryCache();

  if (existsSync(testDataDir)) {
    rmSync(testDataDir, { recursive: true, force: true });
  }
  mkdirSync(join(testDataDir, 'vaults'), { recursive: true });
  mkdirSync(join(testDataDir, 'vault-auth'), { recursive: true });
}

async function createVaultAndFolder(): Promise<string> {
  const vaultResult = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.VAULT_CREATE, {
    name: 'Duplicate Flow Vault',
    masterPassword: MASTER_PASSWORD,
  });
  expect(vaultResult.success).toBe(true);

  const folderResult = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.FOLDER_CREATE, {
    parentId: null,
    name: 'Flow Folder',
  });
  expect(folderResult.success).toBe(true);
  return folderResult.data!.id;
}

async function getItemById(itemId: string): Promise<ItemDecrypted> {
  const result = await invokeIpc<IpcResult<ItemDecrypted>>(IPC_CHANNELS.ITEM_GET_BY_ID, {
    id: itemId,
  });
  expect(result.success).toBe(true);
  return result.data!;
}

describe('Fase 3: template quick-create + duplicate flow (integration)', () => {
  beforeAll(async () => {
    registerAuthHandlers();
    registerVaultHandlers();
    registerItemHandlers();
    registerFolderHandlers();
    registerSearchHandlers();
    await initializeSqlJs();
  });

  afterAll(() => {
    closeDatabase();
    clearKeys();
  });

  beforeEach(() => {
    resetTestData();
  });

  it('creates an api-key item from template, fills fields, duplicates it, and stays searchable', async () => {
    const folderId = await createVaultAndFolder();

    // 1) Quick-create from the 'api-key' template (mirrors the renderer).
    const template = getItemTemplate('api-key')!;
    expect(template.presetId).toBe('api-key');
    const preset = getCustomFieldPreset(template.presetId!)!;
    const templateFields = buildPresetCustomFields(preset, 0);
    expect(templateFields).toHaveLength(5);
    expect(templateFields.map((f) => f.label)).toEqual([
      'Environment',
      'Client ID',
      'API Secret',
      'Endpoint URL',
      'Expiry Date',
    ]);

    const createResult = await invokeIpc<IpcResult<ItemDecrypted>>(IPC_CHANNELS.ITEM_CREATE, {
      folderId,
      title: 'API Key',
      emoji: template.emoji,
      customFields: templateFields,
    });
    expect(createResult.success, createResult.error).toBe(true);
    const source = createResult.data!;
    expect(source.emoji).toBe('🔑');
    expect(source.customFields).toHaveLength(5);
    expect(source.customFields!.every((f) => f.value === '')).toBe(true);

    // 2) Fill the custom fields through ITEM_UPDATE.
    const filledFields = templateFields.map((field) => ({
      ...field,
      value:
        field.label === 'API Secret'
          ? 'live-secret-123'
          : field.label === 'Client ID'
            ? 'client-42'
            : field.value,
    }));
    const updateResult = await invokeIpc<IpcResult<ItemDecrypted>>(IPC_CHANNELS.ITEM_UPDATE, {
      id: source.id,
      customFields: filledFields,
    });
    expect(updateResult.success, updateResult.error).toBe(true);
    const sourceFilled = await getItemById(source.id);
    expect(sourceFilled.customFields!.find((f) => f.label === 'API Secret')!.value).toBe(
      'live-secret-123',
    );

    // 3) Duplicate the item.
    const duplicateResult = await invokeIpc<IpcResult<ItemDecrypted>>(IPC_CHANNELS.ITEM_DUPLICATE, {
      itemId: source.id,
    });
    expect(duplicateResult.success, duplicateResult.error).toBe(true);
    const copy = duplicateResult.data!;
    expect(copy.id).not.toBe(source.id);
    expect(copy.title).toBe('API Key (Copy)');
    expect(copy.customFields).toHaveLength(5);
    expect(copy.customFields!.find((f) => f.label === 'API Secret')!.value).toBe('live-secret-123');
    expect(copy.customFields!.find((f) => f.label === 'Client ID')!.value).toBe('client-42');

    // 4) IV isolation: ciphertexts differ, plaintexts decrypt identically.
    const sourceRow = itemRepo.getById(source.id)!;
    const copyRow = itemRepo.getById(copy.id)!;
    expect(sourceRow).not.toBeNull();
    expect(copyRow).not.toBeNull();

    const sourceSecretField = customFieldRepo
      .getByItemId(source.id)
      .find((f) => f.label === 'API Secret')!;
    const copySecretField = customFieldRepo
      .getByItemId(copy.id)
      .find((f) => f.label === 'API Secret')!;
    expect(
      Buffer.from(copySecretField.valueEncrypted).equals(
        Buffer.from(sourceSecretField.valueEncrypted),
      ),
    ).toBe(false);

    // 5) Both items are decryptable independently and the copy is searchable.
    const copyFetched = await getItemById(copy.id);
    expect(copyFetched.customFields!.find((f) => f.label === 'API Secret')!.value).toBe(
      'live-secret-123',
    );

    const searchResult = await invokeIpc<IpcResult<Array<{ id: string }>>>(
      IPC_CHANNELS.ITEM_SEARCH,
      { query: 'API Key' },
    );
    expect(searchResult.success, searchResult.error).toBe(true);
    const foundIds = (searchResult.data ?? []).map((entry) => entry.id);
    expect(foundIds).toContain(copy.id);
  });

  it('exposes all six templates through the shared renderer definitions', async () => {
    await createVaultAndFolder();
    expect(ITEM_TEMPLATES.map((t) => t.id)).toEqual([
      'login',
      'api-key',
      'card',
      'recovery-codes',
      'server-db',
      'secure-note',
    ]);
  });

  it('decrypts duplicated password/notes values identical to the source', async () => {
    const folderId = await createVaultAndFolder();

    const createResult = await invokeIpc<IpcResult<ItemDecrypted>>(IPC_CHANNELS.ITEM_CREATE, {
      folderId,
      title: 'Login Item',
      username: 'bob@example.com',
      password: 'B0b!Passw0rd#42',
      url: 'https://example.com',
      notes: 'remember the milk',
    });
    expect(createResult.success, createResult.error).toBe(true);
    const source = createResult.data!;

    const duplicateResult = await invokeIpc<IpcResult<ItemDecrypted>>(IPC_CHANNELS.ITEM_DUPLICATE, {
      itemId: source.id,
    });
    expect(duplicateResult.success, duplicateResult.error).toBe(true);
    const copy = duplicateResult.data!;
    expect(copy.password).toBe('B0b!Passw0rd#42');
    expect(copy.notes).toBe('remember the milk');

    const sourceRow = itemRepo.getById(source.id)!;
    const copyRow = itemRepo.getById(copy.id)!;
    // Fresh-IV: ciphertext blobs differ but decrypt to the same plaintext.
    expect(
      Buffer.from(copyRow.passwordEncrypted!).equals(Buffer.from(sourceRow.passwordEncrypted!)),
    ).toBe(false);
  });
});
