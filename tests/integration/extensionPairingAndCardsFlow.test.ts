import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as http from 'node:http';
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import WebSocket from 'ws';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import {
  ErrorCode,
  ExtensionResponseType,
  HostRequestType,
  type CardDetailsResponse,
  type CardsListResponse,
  type ErrorResponse,
} from '@shared/protocols/nativeMessaging';
import { HandshakeMessageType, type EncryptedMessageEnvelope } from '@shared/protocols/handshake';
import { WsMessageType } from '@shared/protocols/websocket';
import { validateIncomingRequest } from '@shared/protocols/validation';
import { registerAuthHandlers, clearKeys, getMasterKey } from '@main/ipc/authHandlers';
import { registerVaultHandlers } from '@main/ipc/vaultHandlers';
import { registerItemHandlers } from '@main/ipc/itemHandlers';
import { handleExtensionRequest } from '@main/services/extensionService';
import { buildSearchIndex, clearSearchIndex } from '@main/services/searchIndexService';
import { closeDatabase } from '@main/database/connection';
import { invalidateRegistryCache } from '@main/file-system/vaultRegistry';
import { clearAllThrottles } from '@main/services/unlockThrottleService';
import { clearPreUnlockAuditBuffer } from '@main/services/auditLogService';
import { FolderRepository } from '@main/database/repositories/FolderRepository';
import { ItemRepository } from '@main/database/repositories/ItemRepository';
import { CustomFieldRepository } from '@main/database/repositories/CustomFieldRepository';
import { AuditLogRepository } from '@main/database/repositories/AuditLogRepository';
import { encryptString } from '@main/crypto/encryption';
import {
  decryptMessage,
  deriveSessionSigningKey,
  deriveSharedKey,
  encryptMessage,
  generateEcdhKeyPair,
  type SessionState,
} from '@main/crypto/handshake';
import {
  approvePendingPairing,
  computeSasCode,
  getTrustedExtensionsPath,
  rejectPendingPairing,
  resetExtensionTrustInMemoryState,
  revokeTrustedClient,
} from '@main/services/extensionTrustService';
import {
  startDiscoveryServer,
  startWebSocketFallbackServer,
  stopWebSocketFallbackServer,
  type WsRequestHandler,
} from '@main/native-host/websocketServer';
import type {
  ExtensionResponse,
  GetCardDetailsRequest,
  ListCardsRequest,
} from '@shared/protocols/nativeMessaging';
import type { HostRequest } from '@shared/protocols/nativeMessaging';
import type { PendingExtensionPairing } from '@shared/types';

/**
 * Fase 4 / Task 4.1.1 — end-to-end extension flow over the real WebSocket
 * fallback server and real vault:
 * discovery HTTP -> WS_HELLO (ECDSA identity + ECDH) -> SAS pairing pending ->
 * approve -> WS_HANDSHAKE_COMPLETE -> encrypted LIST_CARDS (metadata only) &
 * GET_CARD_DETAILS (https only) -> revoke closes the socket with 4003 ->
 * the next connection must pair again.
 */

const testDataDir = join(process.cwd(), 'test-data', 'extension-pairing-cards-flow');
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

vi.mock('@shared/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

async function invokeIpc<T>(channel: string, ...args: unknown[]): Promise<T> {
  const handler = ipcHandlers.get(channel);
  if (!handler) throw new Error(`No IPC handler registered for channel: ${channel}`);
  return handler(null, ...args) as Promise<T>;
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

const MASTER_PASSWORD = 'Fase4!Pairing2026';
const CARDHOLDER = 'Jane Doe';
const FULL_CARD_NUMBER = '4242424242424242';
const CVV = '731';

let originCounter = 0;

function makeChromeOrigin(): string {
  originCounter++;
  return `chrome-extension://${String.fromCharCode(97 + (originCounter % 16)).repeat(32)}`;
}

function removeTrustFile(): void {
  const filePath = getTrustedExtensionsPath();
  if (existsSync(filePath)) {
    try {
      unlinkSync(filePath);
    } catch {
      // Best-effort cleanup.
    }
  }
}

function resetTestDir(): void {
  try {
    closeDatabase();
  } catch {
    // Ignore close errors during cleanup.
  }
  clearKeys();
  clearSearchIndex();
  clearAllThrottles();
  clearPreUnlockAuditBuffer();
  invalidateRegistryCache();
  rmSync(testDataDir, { recursive: true, force: true });
  mkdirSync(testDataDir, { recursive: true });
}

function makeEcIdentity(): { publicKeyBase64: string; privateKey: KeyObject } {
  const { publicKey, privateKey } = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  return { publicKeyBase64: Buffer.from(spki).toString('base64'), privateKey };
}

interface HttpResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function requestDiscovery(port: number, origin: string): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/ws-config',
        method: 'GET',
        headers: { Origin: origin },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf-8');
        res.on('data', (chunk: string) => {
          body += chunk;
        });
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function connectWs(port: number, origin: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
      headers: { Origin: origin },
    });
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error('Timed out opening WebSocket'));
    }, 3000);
    ws.once('open', () => {
      clearTimeout(timer);
      resolve(ws);
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function waitForMessage(
  ws: WebSocket,
  predicate: (message: Record<string, unknown>) => boolean,
  timeoutMs = 3000,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for WebSocket message'));
    }, timeoutMs);

    const onMessage = (data: WebSocket.RawData) => {
      try {
        const parsed = JSON.parse(data.toString()) as Record<string, unknown>;
        if (predicate(parsed)) {
          cleanup();
          resolve(parsed);
        }
      } catch {
        // Ignore malformed frames while waiting.
      }
    };

    const onClose = (code: number, reason: Buffer) => {
      cleanup();
      reject(new Error(`WebSocket closed before expected message: ${code} ${reason.toString()}`));
    };

    const cleanup = () => {
      clearTimeout(timer);
      ws.off('message', onMessage);
      ws.off('close', onClose);
    };

    ws.on('message', onMessage);
    ws.on('close', onClose);
  });
}

function waitForClose(ws: WebSocket, timeoutMs = 3000): Promise<{ code: number; reason: string }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('Timed out waiting for WebSocket close'));
    }, timeoutMs);
    ws.once('close', (code: number, reason: Buffer) => {
      clearTimeout(timer);
      resolve({ code, reason: reason.toString() });
    });
  });
}

function closeSocket(ws: WebSocket | null): void {
  if (!ws) return;
  try {
    ws.terminate();
  } catch {
    // Ignore.
  }
}

function buildHello(params: {
  origin: string;
  identity: { publicKeyBase64: string; privateKey: KeyObject };
  ecdhPublicKey: string;
  challengeNonce: string;
}): Record<string, unknown> {
  const signature = sign('sha256', Buffer.from(params.challengeNonce, 'utf-8'), {
    key: params.identity.privateKey,
    dsaEncoding: 'ieee-p1363',
  }).toString('base64');
  return {
    type: WsMessageType.WS_HELLO,
    extensionId: params.origin,
    browser: 'chrome',
    identityPublicKey: params.identity.publicKeyBase64,
    signature,
    ecdhPublicKey: params.ecdhPublicKey,
    challengeNonce: params.challengeNonce,
  };
}

async function sendEncryptedRequest<T>(
  ws: WebSocket,
  session: SessionState,
  sessionToken: string,
  request: Record<string, unknown>,
): Promise<T> {
  const envelope: EncryptedMessageEnvelope = {
    ...encryptMessage(request, session, HandshakeMessageType.ENCRYPTED_REQUEST),
    sessionToken,
  };
  const responsePromise = waitForMessage(
    ws,
    (message) => message.type === HandshakeMessageType.ENCRYPTED_RESPONSE,
  );
  ws.send(JSON.stringify(envelope));
  const responseRaw = await responsePromise;
  const responseEnvelope = responseRaw as unknown as EncryptedMessageEnvelope;
  expect(responseEnvelope.sessionToken).toBe(sessionToken);
  expect(responseEnvelope.sessionId).toBe(session.sessionId);
  return decryptMessage<T>(responseEnvelope, session);
}

describe('Extension pairing and cards flow (Fase 4)', () => {
  let cardItemId: string;
  let loginItemId: string;
  let vaultId: string;

  beforeAll(() => {
    registerAuthHandlers();
    registerVaultHandlers();
    registerItemHandlers();
  });

  beforeEach(async () => {
    stopWebSocketFallbackServer();
    resetExtensionTrustInMemoryState();
    resetTestDir();
    removeTrustFile();

    const createResult = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.VAULT_CREATE, {
      name: 'Pairing Flow Vault',
      masterPassword: MASTER_PASSWORD,
    });
    expect(createResult.success).toBe(true);
    vaultId = createResult.data!.id;

    const dek = getMasterKey();
    expect(dek).not.toBeNull();

    const folder = folderRepo.create(null, 'Payment Cards');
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
      {
        label: 'Expiry Date',
        fieldType: 'date',
        valueEncrypted: enc('2030-08-15'),
        sortOrder: 2,
      },
      {
        label: 'CVV / PIN',
        fieldType: 'hidden',
        valueEncrypted: enc(CVV),
        sortOrder: 3,
      },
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
  });

  afterEach(() => {
    stopWebSocketFallbackServer();
    resetExtensionTrustInMemoryState();
    removeTrustFile();
    try {
      closeDatabase();
    } catch {
      // Ignore close errors.
    }
    clearKeys();
    clearSearchIndex();
    clearAllThrottles();
    clearPreUnlockAuditBuffer();
  });

  afterAll(() => {
    rmSync(testDataDir, { recursive: true, force: true });
  });

  it('completes discovery, SAS pairing, encrypted card requests, revoke, and rejects the next connection', async () => {
    const origin = makeChromeOrigin();
    const identity = makeEcIdentity();
    const extEcdh = generateEcdhKeyPair();
    const pairingRequests: PendingExtensionPairing[] = [];

    let ws: WebSocket | null = null;
    let secondWs: WebSocket | null = null;

    try {
      const onRequest: WsRequestHandler = (request: HostRequest, session) =>
        handleExtensionRequest(request, session) as Promise<ExtensionResponse> | ExtensionResponse;

      const wsPortFromServer = await startWebSocketFallbackServer({
        onRequest,
        onPairingRequest: (request) => pairingRequests.push(request),
      });
      const discoveryPort = await startDiscoveryServer({ discoveryPort: 0 });

      // 1. Discovery over localhost HTTP with strict Origin.
      const discovery = await requestDiscovery(discoveryPort, origin);
      expect(discovery.status).toBe(200);
      expect(discovery.headers['access-control-allow-origin']).toBe(origin);
      expect(discovery.headers['access-control-allow-origin']).not.toBe('*');
      const discoveryBody = JSON.parse(discovery.body) as {
        wsPort: number;
        challengeNonce: string;
        protocolVersion: number;
      };
      expect(discoveryBody.wsPort).toBe(wsPortFromServer);
      expect(discoveryBody.protocolVersion).toBe(1);

      // 2. WS_HELLO -> SAS pairing pending (not yet trusted).
      ws = await connectWs(discoveryBody.wsPort, origin);
      const pendingPromise = waitForMessage(
        ws,
        (message) => message.type === WsMessageType.WS_PAIRING_PENDING,
      );
      ws.send(
        JSON.stringify(
          buildHello({
            origin,
            identity,
            ecdhPublicKey: extEcdh.publicKeyBase64,
            challengeNonce: discoveryBody.challengeNonce,
          }),
        ),
      );
      const pending = await pendingPromise;
      const sasCode = String(pending.sasCode);
      expect(sasCode).toMatch(/^[0-9A-HJKMNP-TV-Z]{6}$/);
      expect(pairingRequests).toHaveLength(1);
      expect(pairingRequests[0]!.pairingId).toBe(String(pending.pairingId));
      expect(pairingRequests[0]!.sasCode).toBe(sasCode);
      expect(pairingRequests[0]!.origin).toBe(origin);

      // 3. Approve pending pairing -> trusted-extensions.json + handshake complete.
      const completePromise = waitForMessage(
        ws,
        (message) => message.type === WsMessageType.WS_HANDSHAKE_COMPLETE,
      );
      const approval = approvePendingPairing(String(pending.pairingId), 'E2E Chrome');
      expect(approval.ok).toBe(true);
      if (!approval.ok) throw new Error(approval.error);
      const complete = await completePromise;

      const hostEcdhPublicKey = String(complete.hostEcdhPublicKey);
      const sessionId = String(complete.sessionId);
      const sessionToken = String(complete.sessionToken);
      expect(sessionId).toMatch(/^sp_[0-9a-f]{32}$/);
      expect(sessionToken.length).toBeGreaterThan(0);
      expect(
        computeSasCode(identity.publicKeyBase64, hostEcdhPublicKey, discoveryBody.challengeNonce),
      ).toBe(sasCode);

      const trustPath = getTrustedExtensionsPath();
      expect(existsSync(trustPath)).toBe(true);
      const storedTrust = JSON.parse(readFileSync(trustPath, 'utf-8')) as {
        version: number;
        clients: Array<Record<string, unknown>>;
      };
      expect(storedTrust.version).toBe(1);
      expect(storedTrust.clients).toHaveLength(1);
      expect(storedTrust.clients[0]).toMatchObject({
        clientId: approval.client.clientId,
        extensionId: origin,
        origin,
        label: 'E2E Chrome',
        browser: 'chrome',
        identityPublicKey: identity.publicKeyBase64,
      });
      expect(JSON.stringify(storedTrust)).not.toContain('PRIVATE KEY');

      // Derive the extension-side session keys from the ECDH shared secret.
      const sharedKey = deriveSharedKey(extEcdh.ecdh, hostEcdhPublicKey);
      const tokenSigningKey = deriveSessionSigningKey(sharedKey);
      const session: SessionState = {
        sessionId,
        extensionPublicKey: extEcdh.publicKeyBase64,
        extensionId: origin,
        vaultId,
        sharedKey,
        tokenSigningKey,
        createdAt: Date.now(),
        expiresAt: Date.now() + 5 * 60 * 1000,
      };

      // 4. Encrypted LIST_CARDS -> metadata-only cards.
      const listRequest: ListCardsRequest = {
        type: HostRequestType.LIST_CARDS,
        requestId: 'req-list-cards-1',
        timestamp: Date.now(),
        protocolVersion: 1,
      };
      const listResponse = await sendEncryptedRequest<CardsListResponse>(
        ws,
        session,
        sessionToken,
        listRequest as unknown as Record<string, unknown>,
      );
      expect(listResponse.type).toBe(ExtensionResponseType.CARDS_LIST_RESPONSE);
      expect(listResponse.cards).toHaveLength(1);
      const summary = listResponse.cards[0]!;
      expect(summary.itemId).toBe(cardItemId);
      expect(summary.itemId).not.toBe(loginItemId);
      expect(summary.title).toBe('Personal Visa');
      expect(summary.cardholderName).toBe(CARDHOLDER);
      expect(summary.brand).toBe('visa');
      expect(summary.last4).toBe('4242');
      expect(summary.expiryDisplay).toBe('08/30');
      const listJson = JSON.stringify(listResponse);
      expect(listJson).not.toContain(FULL_CARD_NUMBER);
      expect(listJson).not.toContain('4242 4242');
      expect(listJson).not.toContain(CVV);
      expect(listJson).not.toContain('cardNumber');
      expect(listJson).not.toContain('cvv');

      // 5. Encrypted GET_CARD_DETAILS over https -> full card + audit without card data.
      const cardRequest: GetCardDetailsRequest = {
        type: HostRequestType.GET_CARD_DETAILS,
        itemId: cardItemId,
        pageUrl: 'https://shop.example/checkout?cart=1',
        requestId: 'req-card-details-1',
        timestamp: Date.now(),
        protocolVersion: 1,
      };
      const cardResponse = await sendEncryptedRequest<CardDetailsResponse>(
        ws,
        session,
        sessionToken,
        cardRequest as unknown as Record<string, unknown>,
      );
      expect(cardResponse.type).toBe(ExtensionResponseType.CARD_DETAILS_RESPONSE);
      expect(cardResponse.itemId).toBe(cardItemId);
      expect(cardResponse.cardholderName).toBe(CARDHOLDER);
      expect(cardResponse.cardNumber).toBe(FULL_CARD_NUMBER);
      expect(cardResponse.expMonth).toBe('08');
      expect(cardResponse.expYear).toBe('2030');
      expect(cardResponse.cvv).toBe(CVV);
      expect(cardResponse.brand).toBe('visa');
      expect(cardResponse.expiryDisplay).toBe('08/30');

      // 6. Public http: page is rejected with INVALID_URL and never audits a card read.
      const httpCardRequest: GetCardDetailsRequest = {
        type: HostRequestType.GET_CARD_DETAILS,
        itemId: cardItemId,
        pageUrl: 'http://shop.example/checkout',
        requestId: 'req-card-details-http-1',
        timestamp: Date.now(),
        protocolVersion: 1,
      };
      expect(
        validateIncomingRequest(httpCardRequest as unknown as Record<string, unknown>).ok,
      ).toBe(false);
      const httpResponse = await sendEncryptedRequest<ErrorResponse>(
        ws,
        session,
        sessionToken,
        httpCardRequest as unknown as Record<string, unknown>,
      );
      expect(httpResponse.type).toBe(ExtensionResponseType.ERROR);
      expect(httpResponse.code).toBe(ErrorCode.INVALID_URL);
      expect(JSON.stringify(httpResponse)).not.toContain(FULL_CARD_NUMBER);
      expect(JSON.stringify(httpResponse)).not.toContain(CVV);

      const audit = auditRepo.query({ eventType: 'extension_card_read' });
      expect(audit.total).toBe(1);
      expect(audit.events[0]!.source).toBe('extension');
      expect(audit.events[0]!.metadata).toEqual({ domain: 'shop.example' });
      const auditJson = JSON.stringify(audit.events);
      expect(auditJson).not.toContain(FULL_CARD_NUMBER);
      expect(auditJson).not.toContain('4242');
      expect(auditJson).not.toContain(CVV);

      // 7. Revoke closes the active session with 4003 and updates the trust file.
      const closePromise = waitForClose(ws);
      const removed = revokeTrustedClient(approval.client.clientId);
      expect(removed).not.toBeNull();
      expect(removed!.clientId).toBe(approval.client.clientId);
      const closed = await closePromise;
      expect(closed.code).toBe(4003);
      expect(closed.reason).toContain('Client revoked');
      ws = null;

      const trustAfterRevoke = JSON.parse(readFileSync(trustPath, 'utf-8')) as {
        version: number;
        clients: unknown[];
      };
      expect(trustAfterRevoke.clients).toEqual([]);

      // 8. The next connection with the same identity must pair again (SAS pending).
      const nextDiscovery = await requestDiscovery(discoveryPort, origin);
      expect(nextDiscovery.status).toBe(200);
      const nextDiscoveryBody = JSON.parse(nextDiscovery.body) as {
        wsPort: number;
        challengeNonce: string;
      };
      const nextEcdh = generateEcdhKeyPair();
      secondWs = await connectWs(nextDiscoveryBody.wsPort, origin);
      const nextPendingPromise = waitForMessage(
        secondWs,
        (message) => message.type === WsMessageType.WS_PAIRING_PENDING,
      );
      secondWs.send(
        JSON.stringify(
          buildHello({
            origin,
            identity,
            ecdhPublicKey: nextEcdh.publicKeyBase64,
            challengeNonce: nextDiscoveryBody.challengeNonce,
          }),
        ),
      );
      const nextPending = await nextPendingPromise;
      expect(String(nextPending.pairingId)).not.toBe(String(pending.pairingId));

      const rejectedPromise = waitForMessage(
        secondWs,
        (message) => message.type === WsMessageType.WS_PAIRING_REJECTED,
      );
      const secondClosePromise = waitForClose(secondWs);
      expect(rejectPendingPairing(String(nextPending.pairingId), 'cancelled').ok).toBe(true);
      const rejected = await rejectedPromise;
      expect(rejected.reason).toBe('cancelled');
      const secondClosed = await secondClosePromise;
      expect(secondClosed.code).toBe(4003);
      expect(secondClosed.reason).toContain('Pairing rejected');
      secondWs = null;

      const finalTrust = JSON.parse(readFileSync(trustPath, 'utf-8')) as { clients: unknown[] };
      expect(finalTrust.clients).toEqual([]);
    } finally {
      closeSocket(ws);
      closeSocket(secondWs);
    }
  });
});
