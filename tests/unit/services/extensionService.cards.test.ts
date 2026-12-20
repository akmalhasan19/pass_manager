import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import {
  HostRequestType,
  ExtensionResponseType,
  ErrorCode,
  type ErrorResponse,
  type ListCardsRequest,
  type CardsListResponse,
  type GetCardDetailsRequest,
  type CardDetailsResponse,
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
import { CustomFieldRepository } from '@main/database/repositories/CustomFieldRepository';
import { AuditLogRepository } from '@main/database/repositories/AuditLogRepository';
import { encryptString } from '@main/crypto/encryption';
import { secureClear, secureClearString } from '@shared/secureMemory';
import type { SessionState } from '@main/crypto/handshake';

/**
 * Fase 3 / Task 3.5.1 — extensionService card handlers:
 * LIST_CARDS is metadata-only, GET_CARD_DETAILS is HTTPS-only and needs an
 * active ECDH session, sensitive material is wiped via secureClear* in
 * finally blocks, and audit events never contain card data.
 */

vi.mock('@shared/secureMemory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shared/secureMemory')>();
  return {
    ...actual,
    secureClear: vi.fn(actual.secureClear),
    secureClearString: vi.fn(actual.secureClearString),
  };
});

const testDataDir = join(process.cwd(), 'test-data', 'extension-service-cards');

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

const MASTER_PASSWORD = 'Fase3!Cards2026';
const FULL_CARD_NUMBER = '4242424242424242';
const CARDHOLDER = 'Jane Doe';
const CVV = '731';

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

describe('extensionService card handlers (Fase 3)', () => {
  let vaultId: string;
  let cardItemId: string;
  let loginItemId: string;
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

    const createResult = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.VAULT_CREATE, {
      name: 'Cards Test Vault',
      masterPassword: MASTER_PASSWORD,
    });
    expect(createResult.success).toBe(true);
    vaultId = createResult.data!.id;

    const dek = getMasterKey();
    expect(dek).not.toBeNull();

    const folder = folderRepo.create(null, 'Main');
    const enc = (value: string) => encryptString(value, dek!) as unknown as ArrayBuffer;

    const cardItem = itemRepo.create(folder.id, {
      title: 'Personal Visa',
      username: '',
      url: 'https://shop.example',
      passwordEncrypted: enc('placeholder') as unknown as ArrayBuffer,
      notesEncrypted: enc('') as unknown as ArrayBuffer,
      isFavorite: false,
    });
    cardItemId = cardItem.id;

    customFieldRepo.replaceForItem(cardItemId, [
      {
        label: 'Cardholder Name',
        fieldType: 'text',
        valueEncrypted: enc(CARDHOLDER),
        sortOrder: 0,
      },
      {
        label: 'Card Number',
        fieldType: 'hidden',
        valueEncrypted: enc('4242 4242 4242 4242'),
        sortOrder: 1,
      },
      { label: 'Expiry Date', fieldType: 'date', valueEncrypted: enc('2030-08-15'), sortOrder: 2 },
      { label: 'CVV / PIN', fieldType: 'hidden', valueEncrypted: enc(CVV), sortOrder: 3 },
    ]);

    const loginItem = itemRepo.create(folder.id, {
      title: 'GitHub',
      username: 'dev@example.com',
      url: 'https://github.com',
      passwordEncrypted: enc('LoginPass!1') as unknown as ArrayBuffer,
      notesEncrypted: enc('') as unknown as ArrayBuffer,
      isFavorite: true,
    });
    loginItemId = loginItem.id;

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

  it('LIST_CARDS returns metadata only and never leaks the full card number or CVV', () => {
    const request: ListCardsRequest = {
      type: HostRequestType.LIST_CARDS,
      requestId: 'list-cards-1',
      timestamp: Date.now(),
      protocolVersion: 1,
    };

    const response = handleExtensionRequest(request, session) as CardsListResponse;
    expect(response.type).toBe(ExtensionResponseType.CARDS_LIST_RESPONSE);
    expect(response.cards).toHaveLength(1);

    const summary = response.cards[0]!;
    expect(summary.itemId).toBe(cardItemId);
    expect(summary.itemId).not.toBe(loginItemId);
    expect(summary.title).toBe('Personal Visa');
    expect(summary.cardholderName).toBe(CARDHOLDER);
    expect(summary.brand).toBe('visa');
    expect(summary.last4).toBe('4242');
    expect(summary.expiryDisplay).toBe('08/30');
    expect(summary.isFavorite).toBe(false);

    const serialized = JSON.stringify(response);
    expect(serialized).not.toContain(FULL_CARD_NUMBER);
    expect(serialized).not.toContain('4242 4242');
    expect(serialized).not.toContain(CVV);
    expect(serialized).not.toContain('cardNumber');
    expect(serialized).not.toContain('cvv');
  });

  it('GET_CARD_DETAILS rejects public http: pages at both validation and service layers', () => {
    const rawRequest = {
      type: HostRequestType.GET_CARD_DETAILS,
      itemId: cardItemId,
      pageUrl: 'http://shop.example/checkout',
      requestId: 'card-http-1',
      timestamp: Date.now(),
      protocolVersion: 1,
    };

    const validation = validateIncomingRequest(rawRequest);
    expect(validation.ok).toBe(false);
    if (!validation.ok) {
      expect(validation.error.code).toBe(ErrorCode.INVALID_URL);
    }

    const response = handleExtensionRequest(
      rawRequest as unknown as GetCardDetailsRequest,
      session,
    ) as ErrorResponse;
    expect(response.type).toBe(ExtensionResponseType.ERROR);
    expect(response.code).toBe(ErrorCode.INVALID_URL);
    expect(JSON.stringify(response)).not.toContain(FULL_CARD_NUMBER);
    expect(JSON.stringify(response)).not.toContain(CVV);
  });

  it('GET_CARD_DETAILS requires an active ECDH session key', () => {
    const request: GetCardDetailsRequest = {
      type: HostRequestType.GET_CARD_DETAILS,
      itemId: cardItemId,
      pageUrl: 'https://shop.example/checkout',
      requestId: 'card-session-1',
      timestamp: Date.now(),
      protocolVersion: 1,
    };

    const response = handleExtensionRequest(
      request,
      makeSession(Buffer.alloc(16)),
    ) as ErrorResponse;
    expect(response.type).toBe(ExtensionResponseType.ERROR);
    expect(response.code).toBe(ErrorCode.INVALID_SESSION);
    expect(JSON.stringify(response)).not.toContain(FULL_CARD_NUMBER);
  });

  it('GET_CARD_DETAILS returns card data over https, wipes plaintext, and audits without card data', () => {
    const request: GetCardDetailsRequest = {
      type: HostRequestType.GET_CARD_DETAILS,
      itemId: cardItemId,
      pageUrl: 'https://shop.example/checkout?cart=1',
      requestId: 'card-ok-1',
      timestamp: Date.now(),
      protocolVersion: 1,
    };

    const response = handleExtensionRequest(request, session) as CardDetailsResponse;
    expect(response.type).toBe(ExtensionResponseType.CARD_DETAILS_RESPONSE);
    expect(response.itemId).toBe(cardItemId);
    expect(response.cardholderName).toBe(CARDHOLDER);
    expect(response.cardNumber).toBe(FULL_CARD_NUMBER);
    expect(response.expMonth).toBe('08');
    expect(response.expYear).toBe('2030');
    expect(response.cvv).toBe(CVV);
    expect(response.brand).toBe('visa');
    expect(response.expiryDisplay).toBe('08/30');

    // Wipe helpers are invoked on plaintext card material in finally blocks.
    expect(secureClearString).toHaveBeenCalled();
    expect(secureClear).toHaveBeenCalled();
    const clearedStrings = vi.mocked(secureClearString).mock.calls.map((call) => call[0]);
    expect(clearedStrings).toContain(FULL_CARD_NUMBER);
    expect(clearedStrings).toContain(CVV);

    // Audit entry contains only the domain — never card numbers, CVV, or last4.
    const audit = auditRepo.query({ eventType: 'extension_card_read' });
    expect(audit.total).toBe(1);
    expect(audit.events[0]!.source).toBe('extension');
    expect(audit.events[0]!.severity).toBe('info');
    expect(audit.events[0]!.metadata).toEqual({ domain: 'shop.example' });
    const auditJson = JSON.stringify(audit.events);
    expect(auditJson).not.toContain(FULL_CARD_NUMBER);
    expect(auditJson).not.toContain('4242');
    expect(auditJson).not.toContain(CVV);
  });

  it('GET_CARD_DETAILS returns CARD_NOT_FOUND for a non-card item', () => {
    const request: GetCardDetailsRequest = {
      type: HostRequestType.GET_CARD_DETAILS,
      itemId: loginItemId,
      pageUrl: 'https://shop.example/checkout',
      requestId: 'card-missing-1',
      timestamp: Date.now(),
      protocolVersion: 1,
    };

    const response = handleExtensionRequest(request, session) as ErrorResponse;
    expect(response.type).toBe(ExtensionResponseType.ERROR);
    expect(response.code).toBe(ErrorCode.CARD_NOT_FOUND);
    expect(JSON.stringify(response)).not.toContain('cardNumber');
  });
});
