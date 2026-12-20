import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from 'vitest';
import * as http from 'node:http';
import { mkdtempSync, rmSync, unlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import WebSocket from 'ws';

const mocks = vi.hoisted(() => ({
  userDataDir: '',
  vaultId: 'vault-test' as string | null,
}));

vi.mock('electron', () => ({
  app: { getPath: () => mocks.userDataDir },
  BrowserWindow: class BrowserWindow {},
}));

vi.mock('../../../src/main/ipc/authHandlers', () => ({
  getActiveAuthVaultId: () => mocks.vaultId,
}));

vi.mock('../../../src/shared/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

import {
  extensionIdMatchesOrigin,
  isAllowedExtensionOrigin,
  startDiscoveryServer,
  startWebSocketFallbackServer,
  stopWebSocketFallbackServer,
  type WsRequestHandler,
} from '../../../src/main/native-host/websocketServer';
import {
  approvePendingPairing,
  computeSasCode,
  getTrustedExtensionsPath,
  issueDiscoveryChallenge,
  rejectPendingPairing,
  resetExtensionTrustInMemoryState,
  revokeTrustedClient,
} from '../../../src/main/services/extensionTrustService';
import {
  decryptMessage,
  deriveSessionSigningKey,
  deriveSharedKey,
  encryptMessage,
  generateEcdhKeyPair,
  type SessionState,
} from '../../../src/main/crypto/handshake';
import {
  HandshakeMessageType,
  type EncryptedMessageEnvelope,
} from '../../../src/shared/protocols/handshake';
import {
  ErrorCode,
  ExtensionResponseType,
  HostRequestType,
} from '../../../src/shared/protocols/nativeMessaging';
import { WsMessageType } from '../../../src/shared/protocols/websocket';
import type { PairingResolvedEvent, PendingExtensionPairing } from '../../../src/shared/types';

const CHROME_ID = 'abcdefghijklmnopabcdefghijklmnop';
const VALID_CHROME_ORIGIN = `chrome-extension://${CHROME_ID}`;
const VALID_MOZ_ORIGIN = 'moz-extension://123e4567-e89b-12d3-a456-426614174000';

let originCounter = 0;

/** Generate a unique valid Chrome extension origin (32 chars from a-p). */
function makeChromeOrigin(): string {
  originCounter++;
  let value = originCounter;
  let id = '';
  for (let i = 0; i < 32; i++) {
    id += String.fromCharCode(97 + (value % 16));
    value = Math.floor(value / 16);
  }
  return `chrome-extension://${id}`;
}

function makeEcIdentity(): { publicKeyBase64: string; privateKey: KeyObject } {
  const { publicKey, privateKey } = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  return { publicKeyBase64: Buffer.from(spki).toString('base64'), privateKey };
}

function removeTrustFile(): void {
  const filePath = getTrustedExtensionsPath();
  if (existsSync(filePath)) {
    try {
      unlinkSync(filePath);
    } catch {
      // Best-effort.
    }
  }
}

// ---------------------------------------------------------------------------
// HTTP discovery helper
// ---------------------------------------------------------------------------

interface HttpResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function requestDiscovery(port: number, origin?: string): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (origin !== undefined) headers.Origin = origin;

    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/ws-config',
        method: 'GET',
        headers,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf-8');
        res.on('data', (chunk: string) => {
          body += chunk;
        });
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body,
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// WebSocket helpers
// ---------------------------------------------------------------------------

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

function expectWsUpgradeRejectedStatus(port: number, origin?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const options = origin !== undefined ? { headers: { Origin: origin } } : {};
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, options);
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error('Timed out waiting for WS rejection'));
    }, 3000);

    ws.once('open', () => {
      clearTimeout(timer);
      ws.close();
      reject(new Error('Expected WebSocket upgrade to be rejected'));
    });
    ws.once('unexpected-response', (_req, res) => {
      clearTimeout(timer);
      const status = res.statusCode ?? 0;
      res.resume();
      resolve(status);
    });
    ws.once('error', () => {
      // ws emits error after unexpected-response in some versions; ignore.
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

// ---------------------------------------------------------------------------
// Handshake helper
// ---------------------------------------------------------------------------

interface HandshakeResult {
  ws: WebSocket;
  port: number;
  identity: { publicKeyBase64: string; privateKey: KeyObject };
  challengeNonce: string;
  pending: Record<string, unknown>;
  complete: Record<string, unknown>;
  clientId: string;
  session: SessionState;
  pairingRequests: PendingExtensionPairing[];
  resolvedEvents: PairingResolvedEvent[];
}

async function performPairingHandshake(
  origin: string,
  onRequest?: WsRequestHandler,
): Promise<HandshakeResult> {
  const identity = makeEcIdentity();
  const extEcdh = generateEcdhKeyPair();
  const { challengeNonce } = issueDiscoveryChallenge(origin);
  const signature = sign('sha256', Buffer.from(challengeNonce, 'utf-8'), {
    key: identity.privateKey,
    dsaEncoding: 'ieee-p1363',
  }).toString('base64');

  const pairingRequests: PendingExtensionPairing[] = [];
  const resolvedEvents: PairingResolvedEvent[] = [];

  const port = await startWebSocketFallbackServer({
    onRequest,
    onPairingRequest: (request) => pairingRequests.push(request),
    onPairingResolved: (event) => resolvedEvents.push(event),
  });

  const ws = await connectWs(port, origin);

  const pendingPromise = waitForMessage(
    ws,
    (message) => message.type === WsMessageType.WS_PAIRING_PENDING,
  );
  ws.send(
    JSON.stringify({
      type: WsMessageType.WS_HELLO,
      extensionId: origin,
      browser: 'chrome',
      identityPublicKey: identity.publicKeyBase64,
      signature,
      ecdhPublicKey: extEcdh.publicKeyBase64,
      challengeNonce,
    }),
  );
  const pending = await pendingPromise;

  const completePromise = waitForMessage(
    ws,
    (message) => message.type === WsMessageType.WS_HANDSHAKE_COMPLETE,
  );
  const approval = approvePendingPairing(String(pending.pairingId), 'Test Browser');
  if (!approval.ok) {
    throw new Error(`Failed to approve test pairing: ${approval.error}`);
  }
  const complete = await completePromise;

  const hostEcdhPublicKey = String(complete.hostEcdhPublicKey);
  const sharedKey = deriveSharedKey(extEcdh.ecdh, hostEcdhPublicKey);
  const signingKey = deriveSessionSigningKey(sharedKey);

  const session: SessionState = {
    sessionId: String(complete.sessionId),
    extensionPublicKey: extEcdh.publicKeyBase64,
    extensionId: origin,
    vaultId: mocks.vaultId,
    sharedKey,
    tokenSigningKey: signingKey,
    createdAt: Date.now(),
    expiresAt: Date.now() + 5 * 60 * 1000,
  };

  return {
    ws,
    port,
    identity,
    challengeNonce,
    pending,
    complete,
    clientId: approval.client.clientId,
    session,
    pairingRequests,
    resolvedEvents,
  };
}

function closeSocket(ws: WebSocket | null): void {
  if (!ws) return;
  try {
    ws.terminate();
  } catch {
    // Ignore.
  }
}

// ---------------------------------------------------------------------------
// Pure origin validation
// ---------------------------------------------------------------------------

describe('WebSocket security: origin validation', () => {
  it('accepts only strict chrome-extension / moz-extension origins', () => {
    expect(isAllowedExtensionOrigin(VALID_CHROME_ORIGIN)).toBe(true);
    expect(isAllowedExtensionOrigin(VALID_MOZ_ORIGIN)).toBe(true);

    expect(isAllowedExtensionOrigin('https://evil.com')).toBe(false);
    expect(isAllowedExtensionOrigin('http://localhost')).toBe(false);
    expect(isAllowedExtensionOrigin('http://localhost:3000')).toBe(false);
    expect(isAllowedExtensionOrigin('http://127.0.0.1:18353')).toBe(false);
    expect(isAllowedExtensionOrigin('file://')).toBe(false);
    expect(isAllowedExtensionOrigin(undefined)).toBe(false);
    expect(isAllowedExtensionOrigin(null)).toBe(false);
    expect(isAllowedExtensionOrigin('')).toBe(false);

    // Chrome IDs only use a-p, lowercase, exactly 32 chars.
    expect(isAllowedExtensionOrigin(`chrome-extension://${'z'.repeat(32)}`)).toBe(false);
    expect(isAllowedExtensionOrigin(`chrome-extension://${'a'.repeat(31)}`)).toBe(false);
    expect(isAllowedExtensionOrigin(`chrome-extension://${'a'.repeat(33)}`)).toBe(false);
    expect(isAllowedExtensionOrigin(`chrome-extension://${CHROME_ID.toUpperCase()}`)).toBe(false);
    expect(isAllowedExtensionOrigin('moz-extension://not-a-valid-uuid')).toBe(false);
  });

  it('requires the self-reported extensionId to match the verified Origin', () => {
    expect(extensionIdMatchesOrigin(VALID_CHROME_ORIGIN, VALID_CHROME_ORIGIN)).toBe(true);
    expect(extensionIdMatchesOrigin(CHROME_ID, VALID_CHROME_ORIGIN)).toBe(true);
    expect(extensionIdMatchesOrigin(VALID_CHROME_ORIGIN, VALID_MOZ_ORIGIN)).toBe(false);
    expect(
      extensionIdMatchesOrigin(
        'chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        VALID_CHROME_ORIGIN,
      ),
    ).toBe(false);
    expect(extensionIdMatchesOrigin(CHROME_ID, 'https://evil.com')).toBe(false);
    expect(extensionIdMatchesOrigin('', VALID_CHROME_ORIGIN)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Discovery HTTP security
// ---------------------------------------------------------------------------

describe('WebSocket security: discovery endpoint', () => {
  afterEach(() => {
    stopWebSocketFallbackServer();
    resetExtensionTrustInMemoryState();
  });

  it('rejects invalid, localhost, and missing Origin with 403 and never emits wildcard CORS', async () => {
    await startWebSocketFallbackServer({ discoveryPort: 0 });
    const discoveryPort = await startDiscoveryServer({ discoveryPort: 0 });

    const rejectedOrigins: Array<string | undefined> = [
      'https://evil.com',
      'http://localhost',
      'http://localhost:3000',
      'http://127.0.0.1:18353',
      `chrome-extension://${'z'.repeat(32)}`,
      undefined,
    ];

    for (const origin of rejectedOrigins) {
      const result = await requestDiscovery(discoveryPort, origin);
      expect(result.status).toBe(403);
      expect(result.headers['access-control-allow-origin']).toBeUndefined();
    }

    const origin = makeChromeOrigin();
    const ok = await requestDiscovery(discoveryPort, origin);

    expect(ok.status).toBe(200);
    expect(ok.headers['access-control-allow-origin']).toBe(origin);
    expect(ok.headers['access-control-allow-origin']).not.toBe('*');
    expect(ok.headers['vary']).toBe('Origin');
    expect(ok.headers['cache-control']).toBe('no-store');

    const body = JSON.parse(ok.body) as {
      wsPort: number;
      challengeNonce: string;
      expiresInMs: number;
      protocolVersion: number;
    };
    expect(typeof body.wsPort).toBe('number');
    expect(body.wsPort).toBeGreaterThan(0);
    expect(body.protocolVersion).toBe(1);
    expect(Buffer.from(body.challengeNonce, 'base64')).toHaveLength(32);
    expect(body.expiresInMs).toBeGreaterThan(0);
    expect(body.expiresInMs).toBeLessThanOrEqual(60_000);
  });

  it('rejects WebSocket upgrades from non-extension origins and missing Origin with 403', async () => {
    const port = await startWebSocketFallbackServer({});

    expect(await expectWsUpgradeRejectedStatus(port, 'https://evil.com')).toBe(403);
    expect(await expectWsUpgradeRejectedStatus(port, 'http://localhost')).toBe(403);
    expect(await expectWsUpgradeRejectedStatus(port, 'http://localhost:3000')).toBe(403);
    expect(await expectWsUpgradeRejectedStatus(port)).toBe(403);

    // Valid extension origin still connects.
    const origin = makeChromeOrigin();
    const ws = await connectWs(port, origin);
    expect(ws.readyState).toBe(WebSocket.OPEN);
    closeSocket(ws);
  });
});

// ---------------------------------------------------------------------------
// Pairing & encrypted messaging security
// ---------------------------------------------------------------------------

describe('WebSocket security: pairing and encrypted channel', () => {
  beforeAll(() => {
    mocks.userDataDir = mkdtempSync(join(tmpdir(), 'spm-ws-security-test-'));
  });

  afterAll(() => {
    try {
      rmSync(mocks.userDataDir, { recursive: true, force: true });
    } catch {
      // Best-effort.
    }
  });

  beforeEach(() => {
    stopWebSocketFallbackServer();
    resetExtensionTrustInMemoryState();
    removeTrustFile();
    mocks.vaultId = 'vault-test';
  });

  afterEach(() => {
    stopWebSocketFallbackServer();
    resetExtensionTrustInMemoryState();
    removeTrustFile();
  });

  it('pairs with a 6-char deterministic SAS and completes ECDH handshake', async () => {
    const origin = makeChromeOrigin();
    const handshake = await performPairingHandshake(origin);
    const { ws, pending, complete, pairingRequests, resolvedEvents } = handshake;

    try {
      const sasCode = String(pending.sasCode);
      expect(sasCode).toMatch(/^[0-9A-HJKMNP-TV-Z]{6}$/);
      expect(pending.expiresInMs).toBe(60_000);

      // Renderer push received the exact pending request.
      expect(pairingRequests).toHaveLength(1);
      expect(pairingRequests[0]!.pairingId).toBe(pending.pairingId);
      expect(pairingRequests[0]!.sasCode).toBe(sasCode);
      expect(pairingRequests[0]!.origin).toBe(origin);

      // Host advertises its ECDH public key; SAS matches deterministic computation.
      expect(typeof complete.hostEcdhPublicKey).toBe('string');
      expect(Buffer.from(String(complete.hostEcdhPublicKey), 'base64')).toHaveLength(65);
      expect(String(complete.sessionId)).toMatch(/^sp_[0-9a-f]{32}$/);
      expect(typeof complete.sessionToken).toBe('string');
      expect(
        computeSasCode(
          handshake.identity.publicKeyBase64,
          String(complete.hostEcdhPublicKey),
          handshake.challengeNonce,
        ),
      ).toBe(sasCode);

      expect(resolvedEvents).toEqual([{ pairingId: pending.pairingId, approved: true }]);
    } finally {
      closeSocket(ws);
    }
  });

  it('exchanges encrypted requests/responses after handshake and decrypts on both sides', async () => {
    const origin = makeChromeOrigin();
    const receivedRequests: Array<{ requestId: string; type: string }> = [];
    const onRequest: WsRequestHandler = async (request) => {
      receivedRequests.push({ requestId: request.requestId, type: request.type });
      return {
        type: ExtensionResponseType.MATCHING_ITEMS_RESPONSE,
        requestId: request.requestId,
        timestamp: Date.now(),
        protocolVersion: 1,
        items: [],
      } as never;
    };

    const handshake = await performPairingHandshake(origin, onRequest);
    const { ws, session, complete } = handshake;

    try {
      const request = {
        type: HostRequestType.GET_MATCHING_ITEMS,
        requestId: 'req-encrypted-1',
        timestamp: Date.now(),
        protocolVersion: 1,
        url: 'https://example.com/login',
      };

      const envelope: EncryptedMessageEnvelope = {
        ...encryptMessage(request, session, HandshakeMessageType.ENCRYPTED_REQUEST),
        sessionToken: String(complete.sessionToken),
      };

      const responsePromise = waitForMessage(
        ws,
        (message) => message.type === HandshakeMessageType.ENCRYPTED_RESPONSE,
      );
      ws.send(JSON.stringify(envelope));

      const responseEnvelope = (await responsePromise) as unknown as EncryptedMessageEnvelope;
      expect(responseEnvelope.sessionToken).toBe(String(complete.sessionToken));
      expect(responseEnvelope.sessionId).toBe(session.sessionId);

      const decrypted = decryptMessage<{
        type: string;
        requestId: string;
        items: unknown[];
      }>(responseEnvelope, session);

      expect(decrypted.type).toBe(ExtensionResponseType.MATCHING_ITEMS_RESPONSE);
      expect(decrypted.requestId).toBe('req-encrypted-1');
      expect(decrypted.items).toEqual([]);
      expect(receivedRequests).toEqual([
        { requestId: 'req-encrypted-1', type: HostRequestType.GET_MATCHING_ITEMS },
      ]);
    } finally {
      closeSocket(ws);
    }
  });

  it('rejects plaintext messages after handshake with close code 4003', async () => {
    const origin = makeChromeOrigin();
    const onRequest = vi.fn();
    const handshake = await performPairingHandshake(
      origin,
      onRequest as unknown as WsRequestHandler,
    );
    const { ws } = handshake;

    try {
      const closePromise = waitForClose(ws);
      ws.send(
        JSON.stringify({
          type: HostRequestType.GET_MATCHING_ITEMS,
          requestId: 'req-plaintext',
          timestamp: Date.now(),
          protocolVersion: 1,
          url: 'https://example.com',
        }),
      );

      const closed = await closePromise;
      expect(closed.code).toBe(4003);
      expect(closed.reason).toContain('Encrypted envelope required');
      expect(onRequest).not.toHaveBeenCalled();
    } finally {
      closeSocket(ws);
    }
  });

  it('rejects encrypted envelopes without a valid sessionToken', async () => {
    const origin = makeChromeOrigin();
    const handshake = await performPairingHandshake(origin);
    const { ws, session, complete } = handshake;

    try {
      const request = {
        type: HostRequestType.GET_MATCHING_ITEMS,
        requestId: 'req-no-token',
        timestamp: Date.now(),
        protocolVersion: 1,
        url: 'https://example.com',
      };

      // Missing sessionToken.
      const missingTokenEnvelope = encryptMessage(
        request,
        session,
        HandshakeMessageType.ENCRYPTED_REQUEST,
      );
      const closePromise = waitForClose(ws);
      ws.send(JSON.stringify(missingTokenEnvelope));
      const closedMissing = await closePromise;
      expect(closedMissing.code).toBe(4003);
      expect(closedMissing.reason).toContain('Missing session token');
    } finally {
      closeSocket(ws);
    }

    // Invalid sessionToken on a fresh connection.
    const origin2 = makeChromeOrigin();
    const handshake2 = await performPairingHandshake(origin2);
    try {
      const request = {
        type: HostRequestType.GET_MATCHING_ITEMS,
        requestId: 'req-bad-token',
        timestamp: Date.now(),
        protocolVersion: 1,
        url: 'https://example.com',
      };
      const badEnvelope = {
        ...encryptMessage(request, handshake2.session, HandshakeMessageType.ENCRYPTED_REQUEST),
        sessionToken: 'invalid.session-token',
      };
      const closePromise = waitForClose(handshake2.ws);
      handshake2.ws.send(JSON.stringify(badEnvelope));
      const closedInvalid = await closePromise;
      expect(closedInvalid.code).toBe(4003);
      expect(closedInvalid.reason).toContain('Invalid session token');
    } finally {
      closeSocket(handshake2.ws);
    }
    expect(complete.sessionId).toBeTruthy();
  });

  it('rejects pairing and notifies the renderer when the user rejects', async () => {
    const origin = makeChromeOrigin();
    const identity = makeEcIdentity();
    const extEcdh = generateEcdhKeyPair();
    const { challengeNonce } = issueDiscoveryChallenge(origin);
    const signature = sign('sha256', Buffer.from(challengeNonce, 'utf-8'), {
      key: identity.privateKey,
      dsaEncoding: 'ieee-p1363',
    }).toString('base64');

    const resolvedEvents: PairingResolvedEvent[] = [];
    const port = await startWebSocketFallbackServer({
      onPairingResolved: (event) => resolvedEvents.push(event),
    });
    const ws = await connectWs(port, origin);

    try {
      const pendingPromise = waitForMessage(
        ws,
        (message) => message.type === WsMessageType.WS_PAIRING_PENDING,
      );
      ws.send(
        JSON.stringify({
          type: WsMessageType.WS_HELLO,
          extensionId: origin,
          browser: 'chrome',
          identityPublicKey: identity.publicKeyBase64,
          signature,
          ecdhPublicKey: extEcdh.publicKeyBase64,
          challengeNonce,
        }),
      );
      const pending = await pendingPromise;

      const rejectedPromise = waitForMessage(
        ws,
        (message) => message.type === WsMessageType.WS_PAIRING_REJECTED,
      );
      const closePromise = waitForClose(ws);
      const result = rejectPendingPairing(String(pending.pairingId), 'rejected');
      expect(result.ok).toBe(true);

      const rejected = await rejectedPromise;
      expect(rejected.reason).toBe('rejected');

      const closed = await closePromise;
      expect(closed.code).toBe(4003);
      expect(closed.reason).toContain('Pairing rejected');

      expect(resolvedEvents).toEqual([
        { pairingId: pending.pairingId, approved: false, reason: 'rejected' },
      ]);
    } finally {
      closeSocket(ws);
    }
  });

  it('rejects replayed/unknown challenge with WS_ERROR PAIRING_REQUIRED', async () => {
    const origin = makeChromeOrigin();
    const identity = makeEcIdentity();
    const extEcdh = generateEcdhKeyPair();
    const { challengeNonce } = issueDiscoveryChallenge(origin);
    const signature = sign('sha256', Buffer.from(challengeNonce, 'utf-8'), {
      key: identity.privateKey,
      dsaEncoding: 'ieee-p1363',
    }).toString('base64');

    const port = await startWebSocketFallbackServer({});
    const ws = await connectWs(port, origin);
    try {
      const hello = {
        type: WsMessageType.WS_HELLO,
        extensionId: origin,
        browser: 'chrome',
        identityPublicKey: identity.publicKeyBase64,
        signature,
        ecdhPublicKey: extEcdh.publicKeyBase64,
        challengeNonce,
      };
      // First use consumes the challenge.
      const pendingPromise = waitForMessage(
        ws,
        (message) => message.type === WsMessageType.WS_PAIRING_PENDING,
      );
      ws.send(JSON.stringify(hello));
      const pending = await pendingPromise;
      rejectPendingPairing(String(pending.pairingId), 'cancelled');
      // Give server a moment to settle before closing/attaching; use a fresh socket.
      closeSocket(ws);

      const ws2 = await connectWs(port, origin);
      try {
        const errorPromise = waitForMessage(
          ws2,
          (message) => message.type === WsMessageType.WS_ERROR,
        );
        ws2.send(JSON.stringify(hello));
        const error = await errorPromise;
        expect(error.code).toBe(ErrorCode.PAIRING_REQUIRED);
      } finally {
        closeSocket(ws2);
      }
    } finally {
      closeSocket(ws);
    }
  });

  it('closes an active session with 4003 when its trusted client is revoked', async () => {
    const origin = makeChromeOrigin();
    const handshake = await performPairingHandshake(origin);
    const { ws, clientId } = handshake;

    try {
      const closePromise = waitForClose(ws);
      const removed = revokeTrustedClient(clientId);
      expect(removed).not.toBeNull();
      expect(removed!.clientId).toBe(clientId);

      const closed = await closePromise;
      expect(closed.code).toBe(4003);
      expect(closed.reason).toContain('Client revoked');
    } finally {
      closeSocket(ws);
    }
  });
});
