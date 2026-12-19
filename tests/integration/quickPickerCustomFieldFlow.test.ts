/**
 * Fase 3 integration test (v0.10.0): Quick Picker custom field flow.
 *
 *   create api-key template item (API Secret custom field)
 *   -> item appears in Quick Picker without username/password
 *   -> metadata-only fields via IPC `quickPicker:getCustomFields`
 *   -> `copy_custom_field` copies the secret via clipboardService
 *   -> auto-clear is scheduled (clipboard status reports it)
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import { registerAuthHandlers, clearKeys } from '@main/ipc/authHandlers';
import { registerVaultHandlers } from '@main/ipc/vaultHandlers';
import { registerItemHandlers } from '@main/ipc/itemHandlers';
import { registerFolderHandlers } from '@main/ipc/folderHandlers';
import {
  registerQuickPickerHandlers,
  cleanupQuickPickerHandlers,
} from '@main/ipc/quickPickerHandlers';
import { setQuickPickerVaultState } from '@main/quickPicker/quickPickerManager';
import {
  getItemTemplate,
  getCustomFieldPreset,
  buildPresetCustomFields,
} from '@renderer/utils/customFieldPresets';
import { closeDatabase } from '@main/database/connection';
import { invalidateRegistryCache } from '@main/file-system/vaultRegistry';
import { getClipboardStatus } from '@main/services/clipboardService';
import type { ItemDecrypted } from '@shared/types';

const testDataDir = join(process.cwd(), 'test-data', 'quickpicker-custom-field-flow');

const ipcHandlers = new Map<string, (_event: unknown, ...args: unknown[]) => unknown>();
const clipboardWrites: string[] = [];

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
    getPrimaryDisplay: () => ({ workAreaSize: { width: 1920, height: 1080 } }),
  },
  nativeImage: { createFromDataURL: vi.fn(() => ({})) },
  shell: { showItemInFolder: vi.fn(), openExternal: vi.fn(async () => undefined) },
  Notification: vi.fn().mockImplementation(() => ({ show: vi.fn() })),
  clipboard: {
    write: ({ text }: { text: string }) => {
      clipboardWrites.push(text);
    },
    writeText: (text: string) => {
      clipboardWrites.push(text);
    },
    readText: () => clipboardWrites[clipboardWrites.length - 1] ?? '',
    clear: vi.fn(),
  },
}));

const MASTER_PASSWORD = 'MyStr0ng!M@sterP@ssword';
const API_SECRET_VALUE = 'sk-integration-secret-4242';

interface IpcResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
}

async function invokeIpc<T>(channel: string, ...args: unknown[]): Promise<T> {
  const handler = ipcHandlers.get(channel);
  if (!handler) throw new Error(`No IPC handler registered for channel: ${channel}`);
  return handler(null, ...args) as T;
}

let apiKeyItemId = '';

beforeAll(async () => {
  registerAuthHandlers();
  registerVaultHandlers();
  registerItemHandlers();
  registerFolderHandlers();
  registerQuickPickerHandlers();

  closeDatabase();
  clearKeys();
  invalidateRegistryCache();
  if (existsSync(testDataDir)) {
    rmSync(testDataDir, { recursive: true, force: true });
  }
  mkdirSync(join(testDataDir, 'vaults'), { recursive: true });
  mkdirSync(join(testDataDir, 'vault-auth'), { recursive: true });

  await invokeIpc<IpcResult>(IPC_CHANNELS.VAULT_CREATE, {
    name: 'Quick Picker Flow Vault',
    masterPassword: MASTER_PASSWORD,
  });
  const folderResult = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.FOLDER_CREATE, {
    parentId: null,
    name: 'Flow Folder',
  });

  // Build the 'api-key' template the same way the renderer does, then fill API Secret.
  const template = getItemTemplate('api-key')!;
  const preset = getCustomFieldPreset(template.presetId!)!;
  const templateFields = buildPresetCustomFields(preset, 0).map((field) => ({
    ...field,
    value: field.label === 'API Secret' ? API_SECRET_VALUE : field.value,
  }));

  const created = await invokeIpc<IpcResult<ItemDecrypted>>(IPC_CHANNELS.ITEM_CREATE, {
    folderId: folderResult.data!.id,
    title: 'Flow API Key',
    emoji: template.emoji,
    customFields: templateFields,
  });
  expect(created.success).toBe(true);
  apiKeyItemId = created.data!.id;

  // The manager mirrors vault state internally; unlock it for the picker calls.
  setQuickPickerVaultState(false);
});

afterAll(() => {
  setQuickPickerVaultState(true);
  cleanupQuickPickerHandlers();
  closeDatabase();
  clearKeys();
  invalidateRegistryCache();
  if (existsSync(testDataDir)) {
    rmSync(testDataDir, { recursive: true, force: true });
  }
});

describe('quickPickerCustomFieldFlow (Fase 3 integration)', () => {
  it('lists the template API Key item in the picker with hasPassword=false and field count', async () => {
    const result = await invokeIpc<
      IpcResult<
        Array<{ id: string; hasPassword: boolean; hasOtp: boolean; customFieldCount: number }>
      >
    >(IPC_CHANNELS.QUICK_PICKER_GET_ITEMS);
    expect(result.success).toBe(true);
    const item = result.data!.find((i) => i.id === apiKeyItemId);
    expect(item).toBeDefined();
    expect(item!.hasPassword).toBe(false);
    expect(item!.hasOtp).toBe(false);
    expect(item!.customFieldCount).toBeGreaterThan(0);
  });

  it('returns metadata-only custom fields through the IPC handler (no values)', async () => {
    const result = await invokeIpc<IpcResult<Array<Record<string, unknown>>>>(
      IPC_CHANNELS.QUICK_PICKER_GET_CUSTOM_FIELDS,
      { itemId: apiKeyItemId },
    );
    expect(result.success).toBe(true);
    const fields = result.data!;
    expect(fields.length).toBeGreaterThan(0);
    for (const field of fields) {
      expect(Object.keys(field).sort()).toEqual(['fieldType', 'id', 'label']);
      expect(field).not.toHaveProperty('valueEncrypted');
    }
    expect(fields.some((f) => f.label === 'API Secret')).toBe(true);
  });

  it('copies the API Secret via copy_custom_field and schedules clipboard auto-clear', async () => {
    const fieldsResult = await invokeIpc<IpcResult<Array<{ id: string; label: string }>>>(
      IPC_CHANNELS.QUICK_PICKER_GET_CUSTOM_FIELDS,
      { itemId: apiKeyItemId },
    );
    const secretField = fieldsResult.data!.find((f) => f.label === 'API Secret')!;
    expect(secretField).toBeDefined();

    clipboardWrites.length = 0;
    const actionResult = await invokeIpc<IpcResult<{ action: string }>>(
      IPC_CHANNELS.QUICK_PICKER_ACTION,
      { itemId: apiKeyItemId, action: 'copy_custom_field', fieldId: secretField.id },
    );
    expect(actionResult.success).toBe(true);
    expect(actionResult.data!.action).toBe('copy_custom_field');
    expect(clipboardWrites).toContain(API_SECRET_VALUE);

    const status = getClipboardStatus();
    expect(status.hasAutoClear).toBe(true);
  });
});
