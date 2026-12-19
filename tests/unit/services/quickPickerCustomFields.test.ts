/**
 * Fase 3 (v0.10.0) — Quick Picker custom fields (unit):
 * - non-login items (API Key / Card) appear in the picker list
 * - `getQuickPickerCustomFields` returns metadata ONLY (no value/ciphertext)
 * - `copy_custom_field` copies via clipboardService and wipes material
 * - IDOR: a field belonging to another item is rejected
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import { registerAuthHandlers, clearKeys } from '@main/ipc/authHandlers';
import { registerVaultHandlers } from '@main/ipc/vaultHandlers';
import { registerItemHandlers } from '@main/ipc/itemHandlers';
import { registerFolderHandlers } from '@main/ipc/folderHandlers';
import {
  getQuickPickerAllItems,
  getQuickPickerCustomFields,
  handleQuickPickerAction,
  handleQuickPickerSearch,
  setQuickPickerVaultState,
} from '@main/quickPicker/quickPickerManager';
import { CustomFieldRepository } from '@main/database/repositories/CustomFieldRepository';
import { closeDatabase } from '@main/database/connection';
import { invalidateRegistryCache } from '@main/file-system/vaultRegistry';
import type { CustomFieldInput } from '@shared/types';

const testDataDir = join(process.cwd(), 'test-data', 'quickpicker-custom-fields-unit');

const ipcHandlers = new Map<string, (_event: unknown, ...args: unknown[]) => unknown>();
const clipboardWrites: Array<{ text: string; options: unknown }> = [];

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
    getAllWindows: vi.fn(() => []),
  },
  Tray: vi.fn().mockImplementation(() => ({
    setToolTip: vi.fn(),
    setContextMenu: vi.fn(),
    setImage: vi.fn(),
    isDestroyed: () => false,
    destroy: vi.fn(),
    on: vi.fn(),
  })),
  Menu: { buildFromTemplate: vi.fn(() => ({})) },
  screen: {
    getPrimaryDisplay: () => ({
      workAreaSize: { width: 1920, height: 1080 },
    }),
  },
  nativeImage: { createFromDataURL: vi.fn(() => ({})) },
  shell: { showItemInFolder: vi.fn(), openExternal: vi.fn(async () => undefined) },
  Notification: vi.fn().mockImplementation(() => ({ show: vi.fn() })),
  clipboard: {
    writeText: (text: string) => {
      clipboardWrites.push({ text, options: undefined });
    },
    write: ({ text }: { text: string }) => {
      clipboardWrites.push({ text, options: undefined });
    },
    readText: () => clipboardWrites[clipboardWrites.length - 1]?.text ?? '',
    clear: vi.fn(),
  },
}));

const MASTER_PASSWORD = 'MyStr0ng!M@sterP@ssword';
const API_SECRET_VALUE = 'sk-testunit-secret-0001';

interface IpcResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
}

const customFieldRepo = new CustomFieldRepository();

async function invokeIpc<T>(channel: string, ...args: unknown[]): Promise<T> {
  const handler = ipcHandlers.get(channel);
  if (!handler) throw new Error(`No IPC handler registered for channel: ${channel}`);
  return handler(null, ...args) as T;
}

let apiKeyItemId = '';
let apiSecretFieldId = '';

beforeAll(async () => {
  registerAuthHandlers();
  registerVaultHandlers();
  registerItemHandlers();
  registerFolderHandlers();

  closeDatabase();
  clearKeys();
  invalidateRegistryCache();
  if (existsSync(testDataDir)) {
    rmSync(testDataDir, { recursive: true, force: true });
  }
  mkdirSync(join(testDataDir, 'vaults'), { recursive: true });
  mkdirSync(join(testDataDir, 'vault-auth'), { recursive: true });

  const vaultResult = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.VAULT_CREATE, {
    name: 'Quick Picker Unit Vault',
    masterPassword: MASTER_PASSWORD,
  });
  expect(vaultResult.success).toBe(true);

  const folderResult = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.FOLDER_CREATE, {
    parentId: null,
    name: 'Keys Folder',
  });
  const folderId = folderResult.data!.id;

  // API Key item from the preset shape: NO username, NO standard password.
  const customFields: CustomFieldInput[] = [
    { label: 'API Secret', fieldType: 'hidden', value: API_SECRET_VALUE, sortOrder: 0 },
    { label: 'Endpoint URL', fieldType: 'url', value: 'https://api.example.test/v1', sortOrder: 1 },
  ];
  const itemResult = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.ITEM_CREATE, {
    folderId,
    title: 'Example API Key',
    customFields,
  });
  expect(itemResult.success).toBe(true);
  apiKeyItemId = itemResult.data!.id;

  const fields = customFieldRepo.getByItemId(apiKeyItemId);
  expect(fields).toHaveLength(2);
  apiSecretFieldId = fields.find((f) => f.label === 'API Secret')!.id;

  setQuickPickerVaultState(false);
});

afterAll(() => {
  setQuickPickerVaultState(true);
  closeDatabase();
  clearKeys();
  invalidateRegistryCache();
  if (existsSync(testDataDir)) {
    rmSync(testDataDir, { recursive: true, force: true });
  }
});

describe('quickPickerCustomFields (Fase 3 unit)', () => {
  beforeEach(() => {
    clipboardWrites.length = 0;
  });

  it('shows the non-login API Key item in the picker list without a password or username', () => {
    const items = getQuickPickerAllItems();
    const found = items.find((i) => i.id === apiKeyItemId);
    expect(found).toBeDefined();
    expect(found!.hasPassword).toBe(false);
    expect(found!.hasOtp).toBe(false);
    expect(found!.customFieldCount).toBe(2);
  });

  it('finds the API Key item through search as well (empty query keeps non-login items)', () => {
    const results = handleQuickPickerSearch('');
    expect(results.some((i) => i.id === apiKeyItemId)).toBe(true);
  });

  it('getQuickPickerCustomFields returns metadata only — no value, no ciphertext', async () => {
    const meta = getQuickPickerCustomFields(apiKeyItemId);
    expect(meta).toHaveLength(2);
    for (const entry of meta) {
      expect(Object.keys(entry).sort()).toEqual(['fieldType', 'id', 'label']);
      expect(entry).not.toHaveProperty('value');
      expect(entry).not.toHaveProperty('valueEncrypted');
    }
    expect(meta.map((m) => m.label)).toEqual(['API Secret', 'Endpoint URL']);
    expect(meta.find((m) => m.id === apiSecretFieldId)?.fieldType).toBe('hidden');
  });

  it('copy_custom_field copies the decrypted value through the clipboard', async () => {
    const result = await handleQuickPickerAction(
      apiKeyItemId,
      'copy_custom_field',
      apiSecretFieldId,
    );
    expect(result).not.toBeNull();
    expect(result!.action).toBe('copy_custom_field');
    expect(result!.clipboard).toBeDefined();
    // Native clipboard mock captured the plaintext via clipboardService.
    expect(clipboardWrites.some((w) => w.text === API_SECRET_VALUE)).toBe(true);
  });

  it('rejects IDOR: a fieldId belonging to another item is not copied', async () => {
    const folderResult = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.FOLDER_CREATE, {
      parentId: null,
      name: 'Other Folder',
    });
    const otherResult = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.ITEM_CREATE, {
      folderId: folderResult.data!.id,
      title: 'Other Item',
      username: 'other@example.test',
      password: 'Other!Pass1234',
    });
    const otherItemId = otherResult.data!.id;

    const result = await handleQuickPickerAction(
      otherItemId,
      'copy_custom_field',
      apiSecretFieldId,
    );
    expect(result).toBeNull();
    expect(clipboardWrites.some((w) => w.text === API_SECRET_VALUE)).toBe(false);
  });

  it('copy_custom_field without a fieldId is a safe no-op', async () => {
    const result = await handleQuickPickerAction(apiKeyItemId, 'copy_custom_field');
    expect(result).toBeNull();
  });
});
