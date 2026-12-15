/**
 * Fase 3 integration test: encrypted custom fields lifecycle end-to-end.
 *
 * Drives the real IPC handlers (auth, vault, item, folder, import) against a
 * real on-disk vault in a temp test-data directory:
 *   ITEM_CREATE/UPDATE with custom fields -> validation caps ->
 *   AUTH_CHANGE_PASSWORD re-encryption -> trash delete/restore ->
 *   encrypted export (.spm) -> import commit.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import { registerAuthHandlers, clearKeys, getMasterKey } from '@main/ipc/authHandlers';
import { registerVaultHandlers } from '@main/ipc/vaultHandlers';
import { registerItemHandlers } from '@main/ipc/itemHandlers';
import { registerFolderHandlers } from '@main/ipc/folderHandlers';
import { registerImportHandlers } from '@main/ipc/importHandlers';
import { buildEncryptedPayload, serializeEncryptedExport } from '@main/ipc/exportHandlers';
import { EncryptedJsonImporter } from '@main/import-export/parsers/encryptedJsonParser';
import { ItemRepository } from '@main/database/repositories/ItemRepository';
import { CustomFieldRepository } from '@main/database/repositories/CustomFieldRepository';
import { closeDatabase, initializeSqlJs } from '@main/database/connection';
import { invalidateRegistryCache } from '@main/file-system/vaultRegistry';
import { decryptString } from '@main/crypto/encryption';
import type { CustomFieldInput, Item, ItemDecrypted } from '@shared/types';

const testDataDir = join(process.cwd(), 'test-data', 'custom-fields-flow');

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
const NEW_MASTER_PASSWORD = 'Br@ndNew!M@sterP@ss99';

interface IpcResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
}

const itemRepo = new ItemRepository();
const customFieldRepo = new CustomFieldRepository();

async function invokeIpc<T>(channel: string, ...args: unknown[]): Promise<T> {
  const handler = ipcHandlers.get(channel);
  if (!handler) {
    throw new Error(`No IPC handler registered for channel: ${channel}`);
  }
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

async function createVaultAndFolder(): Promise<{ vaultId: string; folderId: string }> {
  const vaultResult = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.VAULT_CREATE, {
    name: 'Custom Fields Vault',
    masterPassword: MASTER_PASSWORD,
  });
  expect(vaultResult.success).toBe(true);
  const vaultId = vaultResult.data!.id;

  const folderResult = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.FOLDER_CREATE, {
    parentId: null,
    name: 'Fields Folder',
  });
  expect(folderResult.success).toBe(true);

  return { vaultId, folderId: folderResult.data!.id };
}

async function createItem(
  folderId: string,
  customFields?: CustomFieldInput[],
): Promise<IpcResult<ItemDecrypted>> {
  return invokeIpc<IpcResult<ItemDecrypted>>(IPC_CHANNELS.ITEM_CREATE, {
    folderId,
    title: 'Fields Flow Item',
    username: 'user@example.com',
    password: 'Alpha!Pass123',
    url: 'https://example.com',
    notes: 'notes',
    emoji: null,
    ...(customFields ? { customFields } : {}),
  });
}

async function getItemById(itemId: string): Promise<ItemDecrypted> {
  const result = await invokeIpc<IpcResult<ItemDecrypted>>(IPC_CHANNELS.ITEM_GET_BY_ID, {
    id: itemId,
  });
  expect(result.success).toBe(true);
  return result.data!;
}

async function updateItem(
  itemId: string,
  fields: Record<string, unknown>,
): Promise<IpcResult<ItemDecrypted>> {
  // ITEM_UPDATE receives a flat payload ({ id, ...fields }) via preload.
  return invokeIpc<IpcResult<ItemDecrypted>>(IPC_CHANNELS.ITEM_UPDATE, {
    id: itemId,
    ...fields,
  });
}

const SECRET_FIELD: CustomFieldInput = {
  label: 'API Secret',
  fieldType: 'hidden',
  value: 's3cret-value',
  sortOrder: 0,
};
const ENDPOINT_FIELD: CustomFieldInput = {
  label: 'Endpoint',
  fieldType: 'url',
  value: 'https://api.example.com',
  sortOrder: 1,
};

describe('Fase 3: Custom fields flow (integration)', () => {
  beforeAll(async () => {
    registerAuthHandlers();
    registerVaultHandlers();
    registerItemHandlers();
    registerFolderHandlers();
    registerImportHandlers();
    await initializeSqlJs();
  });

  afterAll(() => {
    closeDatabase();
    clearKeys();
  });

  beforeEach(() => {
    resetTestData();
  });

  it('creates, lists (without plaintext), and updates custom fields', async () => {
    const { folderId } = await createVaultAndFolder();

    const created = await createItem(folderId, [SECRET_FIELD, ENDPOINT_FIELD]);
    expect(created.success, created.error).toBe(true);
    const itemId = created.data!.id;
    expect(created.data!.customFields).toHaveLength(2);
    expect(created.data!.customFields![0].value).toBe('s3cret-value');
    expect(created.data!.customFields![0].fieldType).toBe('hidden');
    expect(created.data!.customFields![0].id).toBeTruthy();
    expect(created.data!.customFields![1].value).toBe('https://api.example.com');

    // List views must not carry decrypted custom fields.
    const byFolder = await invokeIpc<IpcResult<Item[]>>(IPC_CHANNELS.ITEM_GET_BY_FOLDER, {
      folderId,
    });
    expect(byFolder.success).toBe(true);
    expect(byFolder.data).toHaveLength(1);
    expect((byFolder.data![0] as ItemDecrypted).customFields).toBeUndefined();

    const all = await invokeIpc<IpcResult<Item[]>>(IPC_CHANNELS.ITEM_GET_ALL);
    expect(all.success).toBe(true);
    expect(all.data).toHaveLength(1);
    expect((all.data![0] as ItemDecrypted).customFields).toBeUndefined();

    // Stored rows are ciphertext that decrypts under the session key.
    const stored = customFieldRepo.getByItemId(itemId);
    expect(stored).toHaveLength(2);
    expect(decryptString(Buffer.from(stored[0].valueEncrypted), getMasterKey()!)).toBe(
      's3cret-value',
    );

    // Update: rotate the secret (same id), drop the endpoint, add a field.
    const secretId = created.data!.customFields![0].id;
    const updated = await updateItem(itemId, {
      customFields: [
        {
          id: secretId,
          label: 'API Secret',
          fieldType: 'hidden',
          value: 'rotated-secret',
          sortOrder: 0,
        },
        { label: 'Environment', fieldType: 'text', value: 'production', sortOrder: 1 },
      ],
    });
    expect(updated.success, updated.error).toBe(true);

    const after = await getItemById(itemId);
    expect(after.customFields).toHaveLength(2);
    expect(after.customFields![0].id).toBe(secretId);
    expect(after.customFields![0].value).toBe('rotated-secret');
    expect(after.customFields![1].label).toBe('Environment');
    expect(after.customFields![1].value).toBe('production');
    expect(customFieldRepo.getByItemId(itemId)).toHaveLength(2);
  }, 30000);

  it('rejects invalid custom field payloads without changing stored data', async () => {
    const { folderId } = await createVaultAndFolder();

    const tooMany = await createItem(
      folderId,
      Array.from({ length: 31 }, (_, i) => ({
        label: `Field ${i}`,
        fieldType: 'text' as const,
        value: `v${i}`,
        sortOrder: i,
      })),
    );
    expect(tooMany.success).toBe(false);

    const created = await createItem(folderId, [SECRET_FIELD]);
    expect(created.success, created.error).toBe(true);
    const itemId = created.data!.id;

    const cases: Array<{ name: string; fields: unknown }> = [
      {
        name: 'invalid fieldType',
        fields: [{ label: 'X', fieldType: 'bogus', value: 'v', sortOrder: 0 }],
      },
      {
        name: 'empty label',
        fields: [{ label: '', fieldType: 'text', value: 'v', sortOrder: 0 }],
      },
      {
        name: 'label too long',
        fields: [{ label: 'L'.repeat(101), fieldType: 'text', value: 'v', sortOrder: 0 }],
      },
      {
        name: 'value too long',
        fields: [{ label: 'X', fieldType: 'text', value: 'v'.repeat(10001), sortOrder: 0 }],
      },
      {
        name: 'too many fields',
        fields: Array.from({ length: 31 }, (_, i) => ({
          label: `F${i}`,
          fieldType: 'text',
          value: 'v',
          sortOrder: i,
        })),
      },
    ];

    for (const testCase of cases) {
      const result = await updateItem(itemId, { customFields: testCase.fields });
      expect(result.success, `${testCase.name} should be rejected`).toBe(false);
    }

    // None of the rejected payloads touched the stored field.
    const after = await getItemById(itemId);
    expect(after.customFields).toHaveLength(1);
    expect(after.customFields![0].value).toBe('s3cret-value');
  }, 30000);

  it('re-encrypts custom fields on AUTH_CHANGE_PASSWORD master password change', async () => {
    const { vaultId, folderId } = await createVaultAndFolder();
    const created = await createItem(folderId, [SECRET_FIELD]);
    expect(created.success, created.error).toBe(true);
    const itemId = created.data!.id;

    const beforeCiphertext = customFieldRepo.getByItemId(itemId)[0].valueEncrypted;

    const changeResult = await invokeIpc<IpcResult>(IPC_CHANNELS.AUTH_CHANGE_PASSWORD, {
      vaultId,
      oldPassword: MASTER_PASSWORD,
      newPassword: NEW_MASTER_PASSWORD,
    });
    expect(changeResult.success, changeResult.error).toBe(true);

    const afterCiphertext = customFieldRepo.getByItemId(itemId)[0].valueEncrypted;
    // Fase 1 envelope: password change is O(1) re-wrap; DEK (and thus
    // item ciphertexts) are unchanged.
    expect(Buffer.from(afterCiphertext).equals(Buffer.from(beforeCiphertext))).toBe(true);
    expect(decryptString(Buffer.from(afterCiphertext), getMasterKey()!)).toBe('s3cret-value');

    const after = await getItemById(itemId);
    expect(after.customFields).toHaveLength(1);
    expect(after.customFields![0].value).toBe('s3cret-value');
  }, 30000);

  it('preserves custom fields across trash delete/restore', async () => {
    const { folderId } = await createVaultAndFolder();
    const created = await createItem(folderId, [SECRET_FIELD, ENDPOINT_FIELD]);
    expect(created.success, created.error).toBe(true);
    const itemId = created.data!.id;

    const deleteResult = await invokeIpc<IpcResult>(IPC_CHANNELS.ITEM_DELETE, { id: itemId });
    expect(deleteResult.success).toBe(true);
    expect(itemRepo.getById(itemId)).toBeNull();
    expect(customFieldRepo.getByItemId(itemId)).toEqual([]);

    const restoreResult = await invokeIpc<IpcResult>(IPC_CHANNELS.ITEM_RESTORE, { id: itemId });
    expect(restoreResult.success).toBe(true);

    const after = await getItemById(itemId);
    expect(after.customFields).toHaveLength(2);
    expect(after.customFields!.map((f) => f.value)).toEqual([
      's3cret-value',
      'https://api.example.com',
    ]);
    expect(after.customFields!.map((f) => f.fieldType)).toEqual(['hidden', 'url']);
  }, 30000);

  it('preserves custom fields across encrypted .spm export/import', async () => {
    const { folderId } = await createVaultAndFolder();
    const created = await createItem(folderId, [SECRET_FIELD, ENDPOINT_FIELD]);
    expect(created.success, created.error).toBe(true);
    const itemId = created.data!.id;

    const payload = buildEncryptedPayload();
    expect(payload.items).toHaveLength(1);
    const exportedItem = payload.items[0];
    expect(exportedItem.customFields).toHaveLength(2);
    expect(exportedItem.customFields![0].label).toBe('API Secret');
    expect(exportedItem.customFields![0].fieldType).toBe('hidden');
    expect(exportedItem.customFields![1].valueEncrypted).toBeTruthy();

    const serialized = serializeEncryptedExport(payload, getMasterKey()!);

    // Simulate importing into a fresh target: permanently remove the item.
    itemRepo.delete(itemId);
    expect(itemRepo.getById(itemId)).toBeNull();

    const parsed = new EncryptedJsonImporter().parse(JSON.stringify(serialized));
    expect(parsed.items).toHaveLength(1);
    expect(parsed.items[0].customFields).toHaveLength(2);
    expect(parsed.items[0].customFields![0].value).toBe('s3cret-value');
    expect(parsed.items[0].customFields![1].value).toBe('https://api.example.com');

    const commitResult = await invokeIpc<
      IpcResult<{ importedCount: number; replacedCount: number }>
    >(IPC_CHANNELS.IMPORT_COMMIT, {
      payload: parsed,
      resolutionMap: {
        items: [],
        globalResolution: 'skip',
        perItemResolutions: {},
      },
    });
    expect(commitResult.success, commitResult.error).toBe(true);
    expect(commitResult.data!.importedCount).toBe(1);

    const imported = itemRepo.getAll().find((i) => i.title === 'Fields Flow Item');
    expect(imported).toBeDefined();

    const after = await getItemById(imported!.id);
    expect(after.customFields).toHaveLength(2);
    expect(after.customFields!.map((f) => f.value)).toEqual([
      's3cret-value',
      'https://api.example.com',
    ]);
    expect(after.customFields!.map((f) => f.fieldType)).toEqual(['hidden', 'url']);

    const stored = customFieldRepo.getByItemId(imported!.id);
    expect(decryptString(Buffer.from(stored[0].valueEncrypted), getMasterKey()!)).toBe(
      's3cret-value',
    );
  }, 30000);
});
