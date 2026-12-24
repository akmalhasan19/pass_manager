import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import {
  HostRequestType,
  ExtensionResponseType,
  ErrorCode,
  type ErrorResponse,
  type GetMatchingItemsRequest,
  type MatchingItemsResponse,
  type SearchItemsRequest,
  type SearchItemsResponse,
  type GetItemCustomFieldsRequest,
  type ItemCustomFieldsResponse,
  type CopyToClipboardRequest,
  type ClipboardConfirmationResponse,
} from '@shared/protocols/nativeMessaging';
import { validateIncomingRequest } from '@shared/protocols/validation';
import { registerAuthHandlers, clearKeys, getMasterKey } from '@main/ipc/authHandlers';
import { registerVaultHandlers } from '@main/ipc/vaultHandlers';
import { registerItemHandlers } from '@main/ipc/itemHandlers';
import { handleExtensionRequest } from '@main/services/extensionService';
import { writeToClipboard } from '@main/services/clipboardService';
import { buildSearchIndex, clearSearchIndex } from '@main/services/searchIndexService';
import { closeDatabase } from '@main/database/connection';
import { invalidateRegistryCache } from '@main/file-system/vaultRegistry';
import { FolderRepository } from '@main/database/repositories/FolderRepository';
import { ItemRepository } from '@main/database/repositories/ItemRepository';
import { CustomFieldRepository } from '@main/database/repositories/CustomFieldRepository';
import { AuditLogRepository } from '@main/database/repositories/AuditLogRepository';
import { encryptString } from '@main/crypto/encryption';
import { secureClear, secureClearString } from '@shared/secureMemory';
import type { SessionState } from '@main/crypto/handshake';
import { EXTENSION_CUSTOM_FIELD_CONFIG } from '@shared/constants';

/**
 * Fase 1 / Task 1.1.1–1.1.4 (v0.18.0) — extension custom field parity:
 * - `customFieldCount` on GET_MATCHING_ITEMS and SEARCH_ITEMS
 * - GET_ITEM_CUSTOM_FIELDS is metadata-only, capped at 30
 * - COPY_TO_CLIPBOARD custom_field enforces anti-IDOR, uses concealed
 *   clipboard type for hidden fields, wipes plaintext, and audits metadata only
 */

vi.mock('@shared/secureMemory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shared/secureMemory')>();
  return {
    ...actual,
    secureClear: vi.fn(actual.secureClear),
    secureClearString: vi.fn(actual.secureClearString),
  };
});

vi.mock('@main/services/clipboardService', () => ({
  writeToClipboard: vi.fn(() => ({ clearAfterSeconds: 45, message: 'Copied' })),
  clearClipboardOnLock: vi.fn(),
  clearClipboard: vi.fn(),
  secureCopy: vi.fn(),
  getClipboardStatus: vi.fn(() => ({
    hasAutoClear: false,
    clearInSeconds: null,
    message: null,
    type: null,
  })),
  cleanupClipboardService: vi.fn(),
}));

const testDataDir = join(process.cwd(), 'test-data', 'extension-service-custom-fields');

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
const auditRepo = new AuditLogRepository();

const MASTER_PASSWORD = 'Fase4!CustomFields2026';

const HIDDEN_SECRET = 'sk-hidden-secret-0001';
const TEXT_VALUE = 'backup-text-value-0002';
const URL_VALUE = 'https://portal.example.com/account';
const DATE_VALUE = '2026-12-31';
const OTHER_SECRET = 'other-item-secret-9999';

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

describe('extensionService custom field handlers (v0.18.0 Fase 1)', () => {
  let vaultId: string;
  let itemId: string;
  let otherItemId: string;
  let hiddenFieldId: string;
  let otherFieldId: string;
  let session: SessionState;

  function makeSession(sharedKey: Buffer = Buffer.alloc(32, 7)): SessionState {
    return {
      sessionId: 'test-session',
      extensionId: 'test-extension-id',
      extensionPublicKey: '',
      vaultId,
      sharedKey,
    } as SessionState;
  }

  beforeAll(() => {
    registerAuthHandlers();
    registerVaultHandlers();
    registerItemHandlers();
  });

  beforeEach(async () => {
    resetTestDir();
    vi.mocked(secureClear).mockClear();
    vi.mocked(secureClearString).mockClear();
    vi.mocked(writeToClipboard).mockClear();
    vi.mocked(writeToClipboard).mockImplementation((text, options) => ({
      clearAfterSeconds: options.clearAfterSeconds ?? 45,
      message: `Copied ${text.length} chars`,
    }));

    const createResult = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.VAULT_CREATE, {
      name: 'Custom Fields Test Vault',
      masterPassword: MASTER_PASSWORD,
    });
    expect(createResult.success).toBe(true);
    vaultId = createResult.data!.id;

    const dek = getMasterKey();
    expect(dek).not.toBeNull();

    const folder = folderRepo.create(null, 'Main');
    const enc = (value: string) => encryptString(value, dek!) as unknown as ArrayBuffer;

    const item = itemRepo.create(folder.id, {
      title: 'API Key Item',
      username: '',
      url: 'https://portal.example.com',
      passwordEncrypted: enc('placeholder') as unknown as ArrayBuffer,
      notesEncrypted: enc('') as unknown as ArrayBuffer,
      isFavorite: false,
    });
    itemId = item.id;

    const fields = customFieldRepo.replaceForItem(itemId, [
      {
        label: 'API Secret',
        fieldType: 'hidden',
        valueEncrypted: enc(HIDDEN_SECRET),
        sortOrder: 0,
      },
      { label: 'Backup Codes', fieldType: 'text', valueEncrypted: enc(TEXT_VALUE), sortOrder: 1 },
      { label: 'Portal URL', fieldType: 'url', valueEncrypted: enc(URL_VALUE), sortOrder: 2 },
      { label: 'Recovery Date', fieldType: 'date', valueEncrypted: enc(DATE_VALUE), sortOrder: 3 },
    ]);
    hiddenFieldId = fields.find((f) => f.label === 'API Secret')!.id;

    const otherItem = itemRepo.create(folder.id, {
      title: 'Other Account',
      username: 'other@example.test',
      url: 'https://other.example.org',
      passwordEncrypted: enc('OtherPass!1') as unknown as ArrayBuffer,
      notesEncrypted: enc('') as unknown as ArrayBuffer,
      isFavorite: false,
    });
    otherItemId = otherItem.id;
    const otherFields = customFieldRepo.replaceForItem(otherItemId, [
      {
        label: 'Other Secret',
        fieldType: 'hidden',
        valueEncrypted: enc(OTHER_SECRET),
        sortOrder: 0,
      },
    ]);
    otherFieldId = otherFields[0]!.id;

    buildSearchIndex(dek!);
    session = makeSession();
  });

  afterAll(() => {
    try {
      closeDatabase();
    } catch {}
    clearKeys();
    clearSearchIndex();
    rmSync(testDataDir, { recursive: true, force: true });
  });

  it('GET_MATCHING_ITEMS includes customFieldCount for each matched item', () => {
    const request: GetMatchingItemsRequest = {
      type: HostRequestType.GET_MATCHING_ITEMS,
      url: 'https://portal.example.com/login',
      domain: 'portal.example.com',
      requestId: 'match-fields-1',
      timestamp: Date.now(),
      protocolVersion: 1,
    };

    const response = handleExtensionRequest(request, session) as MatchingItemsResponse;
    expect(response.type).toBe(ExtensionResponseType.MATCHING_ITEMS_RESPONSE);
    expect(response.items).toHaveLength(1);
    expect(response.items[0]!.id).toBe(itemId);
    expect(response.items[0]!.customFieldCount).toBe(4);

    // Other item has a different domain; verify it is not present here.
    expect(response.items.some((i) => i.id === otherItemId)).toBe(false);
  });

  it('SEARCH_ITEMS includes customFieldCount for each hit', () => {
    const request: SearchItemsRequest = {
      type: HostRequestType.SEARCH_ITEMS,
      query: 'API Key Item',
      requestId: 'search-fields-1',
      timestamp: Date.now(),
      protocolVersion: 1,
    };

    const response = handleExtensionRequest(request, session) as SearchItemsResponse;
    expect(response.type).toBe(ExtensionResponseType.SEARCH_ITEMS_RESPONSE);
    const hit = response.items.find((i) => i.id === itemId);
    expect(hit).toBeDefined();
    expect(hit!.customFieldCount).toBe(4);
  });

  it('GET_ITEM_CUSTOM_FIELDS returns metadata only and never leaks secret values', async () => {
    const rawRequest = {
      type: HostRequestType.GET_ITEM_CUSTOM_FIELDS,
      itemId,
      requestId: 'fields-meta-1',
      timestamp: Date.now(),
      protocolVersion: 1,
    };
    const validation = validateIncomingRequest(rawRequest);
    expect(validation.ok).toBe(true);

    const response = handleExtensionRequest(
      rawRequest as unknown as GetItemCustomFieldsRequest,
      session,
    ) as ItemCustomFieldsResponse;

    expect(response.type).toBe(ExtensionResponseType.ITEM_CUSTOM_FIELDS_RESPONSE);
    expect(response.itemId).toBe(itemId);
    expect(response.fields).toHaveLength(4);

    for (const field of response.fields) {
      expect(Object.keys(field).sort()).toEqual(['fieldType', 'id', 'label']);
      expect(field).not.toHaveProperty('value');
      expect(field).not.toHaveProperty('valueEncrypted');
    }
    expect(response.fields.map((f) => [f.label, f.fieldType])).toEqual([
      ['API Secret', 'hidden'],
      ['Backup Codes', 'text'],
      ['Portal URL', 'url'],
      ['Recovery Date', 'date'],
    ]);

    const serialized = JSON.stringify(response);
    expect(serialized).not.toContain(HIDDEN_SECRET);
    expect(serialized).not.toContain(TEXT_VALUE);
    expect(serialized).not.toContain(URL_VALUE);
    expect(serialized).not.toContain(DATE_VALUE);
    expect(serialized).not.toContain('valueEncrypted');
  });

  it('GET_ITEM_CUSTOM_FIELDS caps metadata at MAX_FIELDS_PER_ITEM', () => {
    const dek = getMasterKey()!;
    const enc = (value: string) => encryptString(value, dek) as unknown as ArrayBuffer;
    const folder = folderRepo.create(null, 'Cap Folder');
    const bulkItem = itemRepo.create(folder.id, {
      title: 'Bulk Fields Item',
      passwordEncrypted: enc('x') as unknown as ArrayBuffer,
      notesEncrypted: enc('') as unknown as ArrayBuffer,
      isFavorite: false,
    });
    const many = Array.from(
      { length: EXTENSION_CUSTOM_FIELD_CONFIG.MAX_FIELDS_PER_ITEM + 5 },
      (_, i) => ({
        label: `Field ${i + 1}`,
        fieldType: 'text' as const,
        valueEncrypted: enc(`value-${i + 1}`),
        sortOrder: i,
      }),
    );
    customFieldRepo.replaceForItem(bulkItem.id, many);

    const request: GetItemCustomFieldsRequest = {
      type: HostRequestType.GET_ITEM_CUSTOM_FIELDS,
      itemId: bulkItem.id,
      requestId: 'fields-cap-1',
      timestamp: Date.now(),
      protocolVersion: 1,
    };
    const response = handleExtensionRequest(request, session) as ItemCustomFieldsResponse;
    expect(response.fields).toHaveLength(EXTENSION_CUSTOM_FIELD_CONFIG.MAX_FIELDS_PER_ITEM);
    expect(JSON.stringify(response)).not.toContain('value-');
  });

  it('GET_ITEM_CUSTOM_FIELDS validates itemId and reports ITEM_NOT_FOUND', () => {
    const badFormat = validateIncomingRequest({
      type: HostRequestType.GET_ITEM_CUSTOM_FIELDS,
      itemId: 'bad id!',
      requestId: 'fields-bad-1',
      timestamp: Date.now(),
      protocolVersion: 1,
    });
    expect(badFormat.ok).toBe(false);
    if (!badFormat.ok) {
      expect(badFormat.error.code).toBe(ErrorCode.INVALID_MESSAGE);
    }

    const overlong = validateIncomingRequest({
      type: HostRequestType.GET_ITEM_CUSTOM_FIELDS,
      itemId: 'a'.repeat(51),
      requestId: 'fields-bad-2',
      timestamp: Date.now(),
      protocolVersion: 1,
    });
    expect(overlong.ok).toBe(false);

    const serviceInvalid = handleExtensionRequest(
      {
        type: HostRequestType.GET_ITEM_CUSTOM_FIELDS,
        itemId: 'bad id!',
        requestId: 'fields-bad-3',
        timestamp: Date.now(),
        protocolVersion: 1,
      } as unknown as GetItemCustomFieldsRequest,
      session,
    ) as ErrorResponse;
    expect(serviceInvalid.type).toBe(ExtensionResponseType.ERROR);
    expect(serviceInvalid.code).toBe(ErrorCode.INVALID_MESSAGE);

    const notFound = handleExtensionRequest(
      {
        type: HostRequestType.GET_ITEM_CUSTOM_FIELDS,
        itemId: 'missing-item',
        requestId: 'fields-missing-1',
        timestamp: Date.now(),
        protocolVersion: 1,
      } as GetItemCustomFieldsRequest,
      session,
    ) as ErrorResponse;
    expect(notFound.type).toBe(ExtensionResponseType.ERROR);
    expect(notFound.code).toBe(ErrorCode.ITEM_NOT_FOUND);
  });

  it('COPY_TO_CLIPBOARD custom_field (hidden) uses concealed password clipboard, wipes plaintext, and audits metadata only', () => {
    const rawRequest = {
      type: HostRequestType.COPY_TO_CLIPBOARD,
      itemId,
      field: 'custom_field',
      customFieldId: hiddenFieldId,
      clearAfterSeconds: 30,
      requestId: 'copy-hidden-1',
      timestamp: Date.now(),
      protocolVersion: 1,
    };
    const validation = validateIncomingRequest(rawRequest);
    expect(validation.ok).toBe(true);

    const response = handleExtensionRequest(
      rawRequest as unknown as CopyToClipboardRequest,
      session,
    ) as ClipboardConfirmationResponse;

    expect(response.type).toBe(ExtensionResponseType.CLIPBOARD_CONFIRMATION);
    expect(response.field).toBe('custom_field');
    expect(response.clearAfterSeconds).toBe(30);

    expect(writeToClipboard).toHaveBeenCalledTimes(1);
    expect(writeToClipboard).toHaveBeenCalledWith(HIDDEN_SECRET, {
      type: 'password',
      clearAfterSeconds: 30,
      showToast: true,
    });

    expect(JSON.stringify(response)).not.toContain(HIDDEN_SECRET);

    // Plaintext is wiped in the finally block; ciphertext buffer is cleared too.
    const clearedStrings = vi.mocked(secureClearString).mock.calls.map((call) => call[0]);
    expect(clearedStrings).toContain(HIDDEN_SECRET);
    expect(secureClear).toHaveBeenCalled();

    const audit = auditRepo.query({ eventType: 'extension_custom_field_copied' });
    expect(audit.total).toBe(1);
    expect(audit.events[0]!.source).toBe('extension');
    expect(audit.events[0]!.severity).toBe('info');
    expect(audit.events[0]!.metadata).toEqual({ itemId, fieldType: 'hidden' });
    const auditJson = JSON.stringify(audit.events);
    expect(auditJson).not.toContain(HIDDEN_SECRET);
    expect(auditJson).not.toContain('API Secret');
  });

  it('COPY_TO_CLIPBOARD custom_field (non-hidden types) uses type "other" and records the actual fieldType', () => {
    const fields = customFieldRepo.getByItemId(itemId);
    const textField = fields.find((f) => f.fieldType === 'text')!;
    const urlField = fields.find((f) => f.fieldType === 'url')!;
    const dateField = fields.find((f) => f.fieldType === 'date')!;

    const expectations: Array<{ id: string; value: string; expectedType: string }> = [
      { id: textField.id, value: TEXT_VALUE, expectedType: 'text' },
      { id: urlField.id, value: URL_VALUE, expectedType: 'url' },
      { id: dateField.id, value: DATE_VALUE, expectedType: 'date' },
    ];

    for (const [index, expectation] of expectations.entries()) {
      vi.mocked(writeToClipboard).mockClear();
      const request: CopyToClipboardRequest = {
        type: HostRequestType.COPY_TO_CLIPBOARD,
        itemId,
        field: 'custom_field',
        customFieldId: expectation.id,
        clearAfterSeconds: 45,
        requestId: `copy-other-${index}`,
        timestamp: Date.now(),
        protocolVersion: 1,
      };
      const response = handleExtensionRequest(request, session) as ClipboardConfirmationResponse;
      expect(response.type).toBe(ExtensionResponseType.CLIPBOARD_CONFIRMATION);
      expect(writeToClipboard).toHaveBeenCalledWith(expectation.value, {
        type: 'other',
        clearAfterSeconds: 45,
        showToast: true,
      });

      const audit = auditRepo.query({ eventType: 'extension_custom_field_copied' });
      // Audit events are returned newest-first.
      expect(audit.events[0]!.metadata).toEqual({ itemId, fieldType: expectation.expectedType });
      expect(JSON.stringify(audit.events)).not.toContain(expectation.value);
    }
  });

  it('COPY_TO_CLIPBOARD custom_field rejects cross-item field IDs (anti-IDOR)', () => {
    const request: CopyToClipboardRequest = {
      type: HostRequestType.COPY_TO_CLIPBOARD,
      itemId,
      field: 'custom_field',
      customFieldId: otherFieldId,
      clearAfterSeconds: 30,
      requestId: 'copy-idor-1',
      timestamp: Date.now(),
      protocolVersion: 1,
    };

    const response = handleExtensionRequest(request, session) as ErrorResponse;
    expect(response.type).toBe(ExtensionResponseType.ERROR);
    expect(response.code).toBe(ErrorCode.CUSTOM_FIELD_NOT_FOUND);
    expect(response.message).toBe('Custom field not found for this item.');
    expect(writeToClipboard).not.toHaveBeenCalled();
    expect(auditRepo.query({ eventType: 'extension_custom_field_copied' }).total).toBe(0);
    expect(JSON.stringify(response)).not.toContain(OTHER_SECRET);
  });

  it('COPY_TO_CLIPBOARD custom_field validates customFieldId at validation and service layers', () => {
    for (const badRequest of [
      {
        type: HostRequestType.COPY_TO_CLIPBOARD,
        itemId,
        field: 'custom_field',
        requestId: 'copy-bad-1',
        timestamp: Date.now(),
        protocolVersion: 1,
      },
      {
        type: HostRequestType.COPY_TO_CLIPBOARD,
        itemId,
        field: 'custom_field',
        customFieldId: '../etc/passwd',
        requestId: 'copy-bad-2',
        timestamp: Date.now(),
        protocolVersion: 1,
      },
      {
        type: HostRequestType.COPY_TO_CLIPBOARD,
        itemId,
        field: 'custom_field',
        customFieldId: 'a'.repeat(51),
        requestId: 'copy-bad-3',
        timestamp: Date.now(),
        protocolVersion: 1,
      },
    ]) {
      const validation = validateIncomingRequest(badRequest);
      expect(validation.ok).toBe(false);
      if (!validation.ok) {
        expect(validation.error.code).toBe(ErrorCode.INVALID_MESSAGE);
        expect(validation.error.field).toBe('customFieldId');
      }
    }

    const missingId = handleExtensionRequest(
      {
        type: HostRequestType.COPY_TO_CLIPBOARD,
        itemId,
        field: 'custom_field',
        requestId: 'copy-bad-4',
        timestamp: Date.now(),
        protocolVersion: 1,
      } as CopyToClipboardRequest,
      session,
    ) as ErrorResponse;
    expect(missingId.type).toBe(ExtensionResponseType.ERROR);
    expect(missingId.code).toBe(ErrorCode.INVALID_MESSAGE);
    expect(missingId.message).toBe('Missing or invalid "customFieldId" field.');

    const invalidId = handleExtensionRequest(
      {
        type: HostRequestType.COPY_TO_CLIPBOARD,
        itemId,
        field: 'custom_field',
        customFieldId: '../etc/passwd',
        requestId: 'copy-bad-5',
        timestamp: Date.now(),
        protocolVersion: 1,
      } as CopyToClipboardRequest,
      session,
    ) as ErrorResponse;
    expect(invalidId.type).toBe(ExtensionResponseType.ERROR);
    expect(invalidId.code).toBe(ErrorCode.INVALID_MESSAGE);
    expect(writeToClipboard).not.toHaveBeenCalled();
  });

  it('COPY_TO_CLIPBOARD custom_field fails safely for an empty field value without auditing', () => {
    const dek = getMasterKey()!;
    const enc = (value: string) => encryptString(value, dek) as unknown as ArrayBuffer;
    const folder = folderRepo.create(null, 'Empty Folder');
    const emptyItem = itemRepo.create(folder.id, {
      title: 'Empty Custom Item',
      passwordEncrypted: enc('x') as unknown as ArrayBuffer,
      notesEncrypted: enc('') as unknown as ArrayBuffer,
      isFavorite: false,
    });
    const [emptyField] = customFieldRepo.replaceForItem(emptyItem.id, [
      { label: 'Empty Secret', fieldType: 'hidden', valueEncrypted: enc(''), sortOrder: 0 },
    ]);

    const request: CopyToClipboardRequest = {
      type: HostRequestType.COPY_TO_CLIPBOARD,
      itemId: emptyItem.id,
      field: 'custom_field',
      customFieldId: emptyField!.id,
      requestId: 'copy-empty-1',
      timestamp: Date.now(),
      protocolVersion: 1,
    };
    const response = handleExtensionRequest(request, session) as ErrorResponse;
    expect(response.type).toBe(ExtensionResponseType.ERROR);
    expect(response.code).toBe(ErrorCode.CLIPBOARD_FAILED);
    expect(writeToClipboard).not.toHaveBeenCalled();
    expect(auditRepo.query({ eventType: 'extension_custom_field_copied' }).total).toBe(0);
  });
});
