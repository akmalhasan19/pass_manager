/**
 * Fase 5 integration test (v0.9.0): Credential & Secret Expiry Tracking.
 *
 * Drives the real IPC handlers against a real on-disk vault:
 * - an `api-key` item with an expired `Expiry Date` date field,
 * - a `card` item with an `Expiry Date` date field 10 days out,
 * - hidden fields that carry a date-like value and an expiry-like label,
 * - a non-expiry date field (`Birth Date`).
 *
 * `HEALTH_ANALYZE` must report exactly the two valid expiry candidates and
 * must never scan/decrypt `hidden` fields.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import { registerAuthHandlers, clearKeys } from '@main/ipc/authHandlers';
import { registerVaultHandlers } from '@main/ipc/vaultHandlers';
import { registerItemHandlers } from '@main/ipc/itemHandlers';
import { registerFolderHandlers } from '@main/ipc/folderHandlers';
import { registerHealthHandlers } from '@main/ipc/healthHandlers';
import { closeDatabase, initializeSqlJs } from '@main/database/connection';
import { invalidateRegistryCache } from '@main/file-system/vaultRegistry';
import { buildPresetCustomFields, getCustomFieldPreset } from '@renderer/utils/customFieldPresets';

const testDataDir = join(process.cwd(), 'test-data', 'expiry-tracking-flow');
const MASTER_PASSWORD = 'MyStr0ng!M@sterP@ssword';
const DAY_MS = 24 * 60 * 60 * 1000;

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

interface IpcResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
}

interface CustomFieldView {
  label: string;
  fieldType: string;
  value: string;
  sortOrder: number;
}

interface ItemView {
  id: string;
  title: string;
  customFields?: CustomFieldView[];
}

interface HealthReportView {
  score: string;
  expiringCredentials: {
    expiredCount: number;
    expiringSoonCount: number;
    entries: Array<{
      itemId: string;
      title: string;
      fieldLabel: string;
      expiresOn: string;
      daysRemaining: number;
      status: 'expired' | 'expiring_soon';
    }>;
  };
}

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
    name: 'Expiry Flow Vault',
    masterPassword: MASTER_PASSWORD,
  });
  expect(vaultResult.success, vaultResult.error).toBe(true);

  const folderResult = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.FOLDER_CREATE, {
    parentId: null,
    name: 'Expiry Folder',
  });
  expect(folderResult.success, folderResult.error).toBe(true);
  return folderResult.data!.id;
}

/** ISO date `days` from today at UTC midnight (same basis as the health audit). */
function isoDayOffset(days: number): string {
  const todayUtc = Math.floor(Date.now() / DAY_MS) * DAY_MS;
  return new Date(todayUtc + days * DAY_MS).toISOString().slice(0, 10);
}

async function createItem(folderId: string, payload: Record<string, unknown>): Promise<ItemView> {
  const result = await invokeIpc<IpcResult<ItemView>>(IPC_CHANNELS.ITEM_CREATE, {
    folderId,
    ...payload,
  });
  expect(result.success, result.error).toBe(true);
  return result.data!;
}

describe('Fase 5: expiry tracking flow via IPC (integration)', () => {
  beforeAll(async () => {
    registerAuthHandlers();
    registerVaultHandlers();
    registerItemHandlers();
    registerFolderHandlers();
    registerHealthHandlers();
    await initializeSqlJs();
  });

  afterAll(() => {
    closeDatabase();
    clearKeys();
  });

  beforeEach(() => {
    resetTestData();
  });

  it('reports only valid date/text expiry candidates and ignores hidden fields', async () => {
    const folderId = await createVaultAndFolder();
    const expiredIso = isoDayOffset(-7);
    const soonIso = isoDayOffset(10);

    // 1) `api-key` item: Expiry Date expired. Also carries a hidden field with
    //    an expiry-like label + an old date, and a `Birth Date` date field;
    //    neither may be picked up by the health audit.
    const apiKeyPreset = getCustomFieldPreset('api-key')!;
    const apiKeyFields = buildPresetCustomFields(apiKeyPreset, 0).map((field) => ({
      ...field,
      value:
        field.label === 'API Secret'
          ? 'sk-live-secret-value'
          : field.label === 'Expiry Date'
            ? expiredIso
            : field.label === 'Endpoint URL'
              ? 'https://api.example.test'
              : field.value,
    }));
    const hiddenExpiryField = {
      label: 'Token Expiry Date',
      fieldType: 'hidden',
      value: '2019-01-01',
      sortOrder: apiKeyFields.length,
    };
    const birthDateField = {
      label: 'Birth Date',
      fieldType: 'date',
      value: isoDayOffset(-365),
      sortOrder: apiKeyFields.length + 1,
    };
    const apiKeyItem = await createItem(folderId, {
      title: 'Expired API Key',
      customFields: [...apiKeyFields, hiddenExpiryField, birthDateField],
    });
    expect(apiKeyItem.customFields).toHaveLength(7);
    expect(apiKeyItem.customFields!.find((f) => f.label === 'Expiry Date')!.value).toBe(expiredIso);

    // 2) `card` item from template with Expiry Date 10 days out.
    const cardPreset = getCustomFieldPreset('card')!;
    const cardFields = buildPresetCustomFields(cardPreset, 0).map((field) => ({
      ...field,
      value:
        field.label === 'Card Number'
          ? '4242424242424242'
          : field.label === 'CVV / PIN'
            ? '123'
            : field.label === 'Expiry Date'
              ? soonIso
              : 'Alice Example',
    }));
    const cardItem = await createItem(folderId, {
      title: 'Team Card',
      customFields: cardFields,
    });
    expect(cardItem.customFields!.find((f) => f.label === 'Expiry Date')!.value).toBe(soonIso);

    // 3) A plain item with a hidden "Expiry Date" field holding an expired date.
    //    Hidden fields must never be read/decrypted for expiry tracking.
    const hiddenOnlyItem = await createItem(folderId, {
      title: 'Hidden Expiry Only',
      customFields: [
        {
          label: 'Expiry Date',
          fieldType: 'hidden',
          value: '2018-01-15',
          sortOrder: 0,
        },
      ],
    });
    expect(hiddenOnlyItem.title).toBe('Hidden Expiry Only');

    // 4) Run the real health audit and verify the expiry summary.
    const healthResult = await invokeIpc<IpcResult<HealthReportView>>(
      IPC_CHANNELS.HEALTH_ANALYZE,
      {},
    );
    expect(healthResult.success, healthResult.error).toBe(true);
    const report = healthResult.data!;

    expect(report.score).toBe('A');
    expect(report.expiringCredentials.expiredCount).toBe(1);
    expect(report.expiringCredentials.expiringSoonCount).toBe(1);
    expect(report.expiringCredentials.entries).toHaveLength(2);

    const entries = report.expiringCredentials.entries;
    expect(entries.map((entry) => entry.title)).toEqual(['Expired API Key', 'Team Card']);
    expect(entries.map((entry) => entry.itemId)).toEqual([apiKeyItem.id, cardItem.id]);
    expect(entries[0]).toMatchObject({
      fieldLabel: 'Expiry Date',
      expiresOn: expiredIso,
      daysRemaining: -7,
      status: 'expired',
    });
    expect(entries[1]).toMatchObject({
      fieldLabel: 'Expiry Date',
      expiresOn: soonIso,
      daysRemaining: 10,
      status: 'expiring_soon',
    });

    const flaggedIds = entries.map((entry) => entry.itemId);
    expect(flaggedIds).not.toContain(hiddenOnlyItem.id);
    // Hidden / non-expiry fields on the api-key item are not surfaced.
    expect(entries.some((entry) => entry.fieldLabel === 'Token Expiry Date')).toBe(false);
    expect(entries.some((entry) => entry.fieldLabel === 'Birth Date')).toBe(false);
  });
});
