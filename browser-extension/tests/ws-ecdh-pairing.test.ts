import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  arrayBufferToBase64,
  base64ToArrayBuffer,
  createEncryptedEnvelope,
  decryptEnvelope,
  deriveWebSocketSessionKeys,
  encryptAESGCM,
  generateECDHKeyPair,
  generateIdentityKeyPair,
  getOrCreateIdentityKeyPair,
  signChallenge,
  signHMAC,
  type WsSessionKeys,
} from '../src/shared/crypto';
import {
  HandshakeMessageType,
  WsMessageType,
  type EncryptedMessageEnvelope,
  type WsHandshakeCompleteMessage,
  type WsPairingPendingMessage,
} from '../src/shared/protocol';
import { WebSocketTransport, type WsPairingState } from '../src/shared/websocket-transport';

const ORIGIN = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const CHALLENGE_NONCE = 'discovery-nonce-for-tests';

// ---------------------------------------------------------------------------
// Mocks: chrome runtime/storage, fetch, WebSocket
// ---------------------------------------------------------------------------

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: MockWebSocket[] = [];

  readonly url: string;
  readyState = MockWebSocket.CONNECTING;
  sent: string[] = [];
  onopen: ((event?: unknown) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: ((event?: unknown) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  send(data: string): void {
    if (this.readyState !== MockWebSocket.OPEN) {
      throw new Error('MockWebSocket is not open');
    }
    this.sent.push(String(data));
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === MockWebSocket.CLOSED) return;
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code, reason });
  }

  triggerOpen(): void {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.({});
  }

  triggerMessage(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

function installChromeMock(store: Map<string, unknown>): void {
  vi.stubGlobal('chrome', {
    runtime: {
      id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      getURL: (path: string) => `${ORIGIN}/${path}`,
    },
    storage: {
      local: {
        get: async (keys: string | string[]) => {
          const result: Record<string, unknown> = {};
          const list = Array.isArray(keys) ? keys : [keys];
          for (const key of list) {
            if (store.has(key)) result[key] = store.get(key);
          }
          return result;
        },
        set: async (items: Record<string, unknown>) => {
          for (const [key, value] of Object.entries(items)) {
            store.set(key, value);
          }
        },
      },
    },
  });
}

function installFetchMock(): void {
  const fetchMock = vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      wsPort: 45678,
      challengeNonce: CHALLENGE_NONCE,
      expiresInMs: 60_000,
      protocolVersion: 1,
    }),
  }));
  vi.stubGlobal('fetch', fetchMock);
}

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('waitFor timed out');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Build a signed envelope with an arbitrary envelope type (e.g. response). */
async function makeEnvelope(
  keys: WsSessionKeys,
  sessionId: string,
  payload: object,
  sessionToken: string,
  type: HandshakeMessageType,
): Promise<EncryptedMessageEnvelope> {
  const plaintext = new TextEncoder().encode(JSON.stringify(payload));
  const { ciphertext, nonce, authTag } = await encryptAESGCM(
    keys.aesKey,
    plaintext.buffer as ArrayBuffer,
  );

  const encoder = new TextEncoder();
  const typeBytes = encoder.encode(type);
  const sessionBytes = encoder.encode(sessionId);
  const nonceBytes = new Uint8Array(base64ToArrayBuffer(nonce));
  const ciphertextBytes = new Uint8Array(base64ToArrayBuffer(ciphertext));

  const combined = new Uint8Array(
    typeBytes.length + sessionBytes.length + nonceBytes.length + ciphertextBytes.length,
  );
  let offset = 0;
  combined.set(typeBytes, offset);
  offset += typeBytes.length;
  combined.set(sessionBytes, offset);
  offset += sessionBytes.length;
  combined.set(nonceBytes, offset);
  offset += nonceBytes.length;
  combined.set(ciphertextBytes, offset);

  const signature = await signHMAC(keys.hmacKey, combined.buffer as ArrayBuffer);

  return {
    type,
    sessionId,
    signature,
    nonce,
    authTag,
    ciphertext,
    sessionToken,
  };
}

describe('Browser extension WS ECDH pairing', () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    vi.stubGlobal('WebSocket', MockWebSocket);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    MockWebSocket.instances = [];
  });

  it('generates a persistent ECDSA identity key pair and signs challenges verifiably', async () => {
    const store = new Map<string, unknown>();
    installChromeMock(store);

    const first = await getOrCreateIdentityKeyPair();
    const second = await getOrCreateIdentityKeyPair();

    expect(first.publicKeyBase64).toBeTruthy();
    expect(second.publicKeyBase64).toBe(first.publicKeyBase64);
    expect(store.size).toBe(1);

    const nonce = 'pairing-challenge-nonce';
    const signature = await signChallenge(first.privateKey, nonce);
    expect(signature).toBeTruthy();

    const publicKey = await crypto.subtle.importKey(
      'spki',
      base64ToArrayBuffer(first.publicKeyBase64),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );

    const valid = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      publicKey,
      base64ToArrayBuffer(signature),
      new TextEncoder().encode(nonce),
    );
    expect(valid).toBe(true);

    const wrongNonce = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      publicKey,
      base64ToArrayBuffer(signature),
      new TextEncoder().encode('different-nonce'),
    );
    expect(wrongNonce).toBe(false);

    // Independent key pairs are also generated with exported SPKI public keys.
    const generated = await generateIdentityKeyPair();
    expect(base64ToArrayBuffer(generated.publicKeyBase64).byteLength).toBeGreaterThan(0);
  });

  it('derives matching ECDH session keys and encrypts/decrypts envelopes', async () => {
    const client = await generateECDHKeyPair();
    const host = await generateECDHKeyPair();

    const clientKeys = await deriveWebSocketSessionKeys(client.privateKey, host.publicKeyBase64);
    const hostKeys = await deriveWebSocketSessionKeys(host.privateKey, client.publicKeyBase64);

    expect(clientKeys.hmacKeyBase64).toBe(hostKeys.hmacKeyBase64);

    const payload = {
      type: 'GET_MATCHING_ITEMS',
      requestId: 'req-1',
      timestamp: Date.now(),
      protocolVersion: 1,
      url: 'https://example.com/login',
    };

    const envelope = await createEncryptedEnvelope(
      clientKeys.aesKey,
      clientKeys.hmacKey,
      'sp_session_1',
      payload,
      'session-token-1',
    );
    expect(envelope.type).toBe(HandshakeMessageType.ENCRYPTED_REQUEST);
    expect(envelope.sessionToken).toBe('session-token-1');

    const decrypted = await decryptEnvelope(hostKeys.aesKey, hostKeys.hmacKey, envelope);
    expect(decrypted).toEqual(payload);

    // Tampered signature is rejected.
    const sigBytes = new Uint8Array(base64ToArrayBuffer(envelope.signature!));
    sigBytes[0] = sigBytes[0]! ^ 0xff;
    await expect(
      decryptEnvelope(hostKeys.aesKey, hostKeys.hmacKey, {
        ...envelope,
        signature: arrayBufferToBase64(sigBytes.buffer),
      }),
    ).rejects.toThrow();
  });

  it('handles WS_PAIRING_PENDING, WS_HANDSHAKE_COMPLETE, and encrypted requests', async () => {
    const store = new Map<string, unknown>();
    installChromeMock(store);
    installFetchMock();

    const pairingPending: WsPairingState[] = [];
    const pairingResolved: Array<{ approved: boolean; reason?: string }> = [];
    const statuses: string[] = [];
    let connectedCount = 0;
    const errors: Error[] = [];

    const transport = new WebSocketTransport({
      onPairingPending: (state) => pairingPending.push(state),
      onPairingResolved: (approved, reason) => pairingResolved.push({ approved, reason }),
      onStatusChange: (status) => statuses.push(status),
      onConnect: () => {
        connectedCount++;
      },
      onError: (error) => errors.push(error),
    });

    try {
      const connectPromise = transport.connect(18353);

      await waitFor(() => MockWebSocket.instances.length === 1);
      const ws = MockWebSocket.instances[0]!;
      expect(ws.url).toBe('ws://127.0.0.1:45678');

      ws.triggerOpen();
      await waitFor(() => ws.sent.length === 1);

      const hello = JSON.parse(ws.sent[0]!) as {
        type: string;
        extensionId: string;
        identityPublicKey: string;
        signature: string;
        ecdhPublicKey: string;
        challengeNonce: string;
      };
      expect(hello.type).toBe(WsMessageType.WS_HELLO);
      expect(hello.extensionId).toBe(ORIGIN);
      expect(hello.challengeNonce).toBe(CHALLENGE_NONCE);
      expect(hello.identityPublicKey).toBeTruthy();
      expect(hello.signature).toBeTruthy();

      // The WS_HELLO signature verifies against the advertised identity key.
      const identityPublicKey = await crypto.subtle.importKey(
        'spki',
        base64ToArrayBuffer(hello.identityPublicKey),
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['verify'],
      );
      const helloSignatureValid = await crypto.subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' },
        identityPublicKey,
        base64ToArrayBuffer(hello.signature),
        new TextEncoder().encode(CHALLENGE_NONCE),
      );
      expect(helloSignatureValid).toBe(true);
      expect(base64ToArrayBuffer(hello.ecdhPublicKey).byteLength).toBe(65);

      // Host asks for interactive SAS confirmation.
      const pendingMessage: WsPairingPendingMessage = {
        type: WsMessageType.WS_PAIRING_PENDING,
        pairingId: 'pair_123',
        sasCode: 'K7M2QX',
        expiresInMs: 60_000,
        protocolVersion: 1,
        timestamp: Date.now(),
      };
      ws.triggerMessage(pendingMessage);
      await waitFor(() => pairingPending.length === 1);

      expect(pairingPending[0]!.pairingId).toBe('pair_123');
      expect(pairingPending[0]!.sasCode).toBe('K7M2QX');
      expect(pairingPending[0]!.expiresInMs).toBe(60_000);
      expect(pairingPending[0]!.expiresAt).toBeGreaterThan(Date.now());
      expect(transport.connectionStatus).toBe('pairing');
      expect(transport.isConnected).toBe(false);
      expect(pairingResolved).toHaveLength(0);

      // Host completes the handshake with its ECDH public key + session data.
      const hostEcdh = await generateECDHKeyPair();
      const hostKeys = await deriveWebSocketSessionKeys(
        hostEcdh.privateKey,
        hello.ecdhPublicKey,
      );
      const completeMessage: WsHandshakeCompleteMessage = {
        type: WsMessageType.WS_HANDSHAKE_COMPLETE,
        hostEcdhPublicKey: hostEcdh.publicKeyBase64,
        sessionId: 'sp_session_1',
        sessionToken: 'token-1',
        protocolVersion: 1,
        timestamp: Date.now(),
      };
      ws.triggerMessage(completeMessage);
      await connectPromise;

      expect(transport.isConnected).toBe(true);
      expect(transport.activeSessionId).toBe('sp_session_1');
      expect(transport.activeSessionToken).toBe('token-1');
      expect(transport.connectionStatus).toBe('connected');
      expect(connectedCount).toBe(1);
      expect(pairingResolved).toEqual([{ approved: true, reason: undefined }]);
      expect(errors).toHaveLength(0);

      // Requests are wrapped in encrypted envelopes carrying the sessionToken.
      const request = {
        type: 'GET_MATCHING_ITEMS',
        requestId: 'req-1',
        timestamp: Date.now(),
        protocolVersion: 1,
        url: 'https://example.com/login',
      };
      const responsePromise = transport.sendRequest(request as never);
      await waitFor(() => ws.sent.length === 2);

      const sentEnvelope = JSON.parse(ws.sent[1]!) as EncryptedMessageEnvelope;
      expect(sentEnvelope.type).toBe(HandshakeMessageType.ENCRYPTED_REQUEST);
      expect(sentEnvelope.sessionId).toBe('sp_session_1');
      expect(sentEnvelope.sessionToken).toBe('token-1');
      expect(sentEnvelope.ciphertext).toBeTruthy();
      expect((sentEnvelope as unknown as Record<string, unknown>).url).toBeUndefined();

      const decryptedRequest = (await decryptEnvelope(
        hostKeys.aesKey,
        hostKeys.hmacKey,
        sentEnvelope,
      )) as Record<string, unknown>;
      expect(decryptedRequest.requestId).toBe('req-1');
      expect(decryptedRequest.url).toBe('https://example.com/login');

      // Host responds with an encrypted response correlated by decrypted requestId.
      const responseEnvelope = await makeEnvelope(
        hostKeys,
        'sp_session_1',
        {
          type: 'MATCHING_ITEMS_RESPONSE',
          requestId: 'req-1',
          timestamp: Date.now(),
          protocolVersion: 1,
          items: [{ id: 'item-1', title: 'Example' }],
        },
        'token-1',
        HandshakeMessageType.ENCRYPTED_RESPONSE,
      );
      ws.triggerMessage(responseEnvelope);

      const response = (await responsePromise) as unknown as {
        type: string;
        requestId: string;
        items: Array<{ id: string; title: string }>;
      };
      expect(response.type).toBe('MATCHING_ITEMS_RESPONSE');
      expect(response.requestId).toBe('req-1');
      expect(response.items).toEqual([{ id: 'item-1', title: 'Example' }]);
    } finally {
      transport.disconnect();
    }
  });

  it('rejects connect and notifies pairing resolution on WS_PAIRING_REJECTED', async () => {
    const store = new Map<string, unknown>();
    installChromeMock(store);
    installFetchMock();

    const pairingResolved: Array<{ approved: boolean; reason?: string }> = [];
    const transport = new WebSocketTransport({
      onPairingResolved: (approved, reason) => pairingResolved.push({ approved, reason }),
    });

    try {
      const rejectionPromise = transport.connect(18353).catch((err: unknown) => err);

      await waitFor(() => MockWebSocket.instances.length === 1);
      const ws = MockWebSocket.instances[0]!;
      ws.triggerOpen();
      await waitFor(() => ws.sent.length === 1);

      ws.triggerMessage({
        type: WsMessageType.WS_PAIRING_REJECTED,
        pairingId: 'pair_rejected',
        reason: 'rejected',
        protocolVersion: 1,
        timestamp: Date.now(),
      });

      const error = await rejectionPromise;
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(/Pairing rejected/i);
      expect(pairingResolved).toEqual([{ approved: false, reason: 'rejected' }]);
      expect(transport.isConnected).toBe(false);
    } finally {
      transport.disconnect();
    }
  });
});
