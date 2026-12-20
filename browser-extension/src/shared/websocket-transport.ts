/**
 * WebSocket Transport — Hardened Pairing Fallback for Native Messaging
 *
 * FLOW (v0.13.0):
 * 1. GET /ws-config from the discovery endpoint → { wsPort, challengeNonce, ... }
 * 2. Open ws://127.0.0.1:{wsPort}
 * 3. Send WS_HELLO with persistent ECDSA identity public key, a signature
 *    over the discovery challenge nonce, and an ephemeral ECDH P-256 key
 * 4. If the client is not yet trusted, receive WS_PAIRING_PENDING with a
 *    6-character SAS code (surface to the popup) and wait for desktop approval
 * 5. Receive WS_HANDSHAKE_COMPLETE, derive AES-256-GCM + HMAC session keys
 * 6. Wrap every request in an EncryptedMessageEnvelope carrying sessionToken
 *    and decrypt responses; correlate by the inner (decrypted) requestId.
 *
 * @module shared/websocket-transport
 */

import {
  generateECDHKeyPair,
  deriveWebSocketSessionKeys,
  getOrCreateIdentityKeyPair,
  signChallenge,
  createEncryptedEnvelope,
  decryptEnvelope,
  type WsSessionKeys,
} from './crypto';
import {
  HandshakeMessageType,
  WS_DISCOVERY_PATH,
  WS_PROTOCOL_VERSION,
  WsMessageType,
  type AnyProtocolMessage,
  type EncryptedMessageEnvelope,
  type WsDiscoveryConfig,
  type WsErrorMessage,
  type WsHandshakeCompleteMessage,
  type WsHelloMessage,
  type WsPairingPendingMessage,
  type WsPairingRejectedMessage,
} from './protocol';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Default discovery port — matches Electron app's DISCOVERY_PORT. */
const DISCOVERY_PORT = 18353;

/** Timeout for discovery HTTP request (ms). */
const DISCOVERY_TIMEOUT_MS = 5_000;

/** Timeout for WebSocket handshake (ms). */
const WS_CONNECT_TIMEOUT_MS = 10_000;

/** Extra grace period after a pairing pending TTL (ms). */
const PAIRING_GRACE_MS = 5_000;

/** Timeout for request-response over WebSocket (ms). */
const WS_REQUEST_TIMEOUT_MS = 30_000;

/** Delay before reconnecting on failure (ms). */
const RECONNECT_DELAY_MS = 2_000;

/** Maximum reconnect attempts before giving up. */
const MAX_RECONNECT_ATTEMPTS = 3;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Connection status. */
export type WsConnectionStatus =
  | 'disconnected'
  | 'discovering'
  | 'connecting'
  | 'authenticating'
  | 'pairing'
  | 'connected'
  | 'error';

/** Active SAS pairing state exposed to the background/popup. */
export interface WsPairingState {
  pairingId: string;
  sasCode: string;
  /** Epoch ms when the pairing request expires. */
  expiresAt: number;
  expiresInMs: number;
}

/** Callbacks for connection lifecycle events. */
export interface WsTransportCallbacks {
  onConnect?: () => void;
  onDisconnect?: (error?: Error) => void;
  onMessage?: (message: AnyProtocolMessage) => void;
  onError?: (error: Error) => void;
  onStatusChange?: (status: WsConnectionStatus) => void;
  /** Fired when the host asks the user to confirm the 6-char SAS code. */
  onPairingPending?: (state: WsPairingState) => void;
  /** Fired when a pending pairing is rejected/timed out. */
  onPairingResolved?: (approved: boolean, reason?: string) => void;
}

interface PendingRequest {
  resolve: (value: AnyProtocolMessage) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ExtensionIdentity {
  extensionId: string;
  origin: string;
}

function detectBrowser(): string {
  try {
    const nav = (globalThis as unknown as {
      navigator?: { userAgent?: string; brave?: unknown };
    }).navigator;
    const ua = nav?.userAgent ?? '';
    if (nav?.brave) return 'brave';
    if (/Edg\//.test(ua)) return 'edge';
    if (/Firefox\//.test(ua)) return 'firefox';
    if (/Chrome\//.test(ua)) return 'chrome';
  } catch {
    // Fall through to 'other'.
  }
  return 'other';
}

function resolveExtensionIdentity(): ExtensionIdentity {
  try {
    const runtime = (globalThis as unknown as {
      chrome?: { runtime?: { id?: string; getURL?: (path: string) => string } };
      browser?: { runtime?: { id?: string; getURL?: (path: string) => string } };
    }).chrome?.runtime ??
      (globalThis as unknown as {
        browser?: { runtime?: { id?: string; getURL?: (path: string) => string } };
      }).browser?.runtime;
    if (runtime) {
      const baseUrl = typeof runtime.getURL === 'function' ? runtime.getURL('') : '';
      const origin = typeof baseUrl === 'string' ? baseUrl.replace(/\/+$/, '') : '';
      const extensionId = origin || (typeof runtime.id === 'string' ? runtime.id : '');
      return { extensionId, origin };
    }
  } catch {
    // Ignore; fallback below.
  }
  return { extensionId: '', origin: '' };
}

// ---------------------------------------------------------------------------
// WebSocket Transport Class
// ---------------------------------------------------------------------------

/**
 * WebSocket-based transport for communicating with the Electron host.
 * Used as a fallback when Native Messaging is unavailable.
 */
export class WebSocketTransport {
  private ws: WebSocket | null = null;
  private readonly callbacks: WsTransportCallbacks;
  private status: WsConnectionStatus = 'disconnected';
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly pendingRequests = new Map<string, PendingRequest>();
  private authenticated = false;
  private sessionId = '';
  private sessionToken = '';
  private sessionKeys: WsSessionKeys | null = null;
  private discoveryPort = DISCOVERY_PORT;
  private manuallyDisconnected = false;

  constructor(callbacks: WsTransportCallbacks = {}) {
    this.callbacks = callbacks;
  }

  /**
   * Connect to the WebSocket fallback server (discovery → WS_HELLO → pairing
   * approval if needed → encrypted handshake).
   */
  async connect(discoveryPort: number = DISCOVERY_PORT): Promise<void> {
    if (this.ws) {
      throw new Error('Already connected or connecting');
    }

    this.manuallyDisconnected = false;
    this.discoveryPort = discoveryPort;

    try {
      this.setStatus('discovering');

      // Step 1: Discover WebSocket configuration + single-use challenge
      const config = await this.discover(discoveryPort);

      // Step 2: Connect, prove identity, pair if needed, complete ECDH
      this.setStatus('connecting');
      await this.performHandshake(config);

      this.reconnectAttempts = 0;
    } catch (error) {
      this.setStatus('error');
      this.cleanup();
      throw error;
    }
  }

  /**
   * Disconnect from the WebSocket server.
   */
  disconnect(): void {
    this.manuallyDisconnected = true;
    this.reconnectAttempts = MAX_RECONNECT_ATTEMPTS; // Prevent auto-reconnect
    this.cleanup();
    this.setStatus('disconnected');
  }

  /**
   * Check if the transport is currently connected and handshake complete.
   */
  get isConnected(): boolean {
    return (
      this.authenticated &&
      this.sessionKeys !== null &&
      this.ws !== null &&
      this.ws.readyState === WebSocket.OPEN
    );
  }

  /**
   * Get the current connection status.
   */
  get connectionStatus(): WsConnectionStatus {
    return this.status;
  }

  /** Active session ID established by WS_HANDSHAKE_COMPLETE. */
  get activeSessionId(): string {
    return this.sessionId;
  }

  /** Active session token established by WS_HANDSHAKE_COMPLETE. */
  get activeSessionToken(): string {
    return this.sessionToken;
  }

  /**
   * Send a plaintext protocol message and wait for the decrypted response.
   * The message is encrypted into an EncryptedMessageEnvelope (with
   * sessionToken) before transmission; responses are correlated by the
   * decrypted inner `requestId`.
   */
  async sendRequest<T extends AnyProtocolMessage = AnyProtocolMessage>(
    message: AnyProtocolMessage,
  ): Promise<T> {
    if (!this.isConnected || !this.ws || !this.sessionKeys) {
      throw new Error('Not connected to WebSocket server');
    }

    const requestId =
      typeof (message as { requestId?: unknown }).requestId === 'string'
        ? ((message as { requestId: string }).requestId)
        : '';
    if (!requestId) {
      throw new Error('WebSocket request requires a requestId');
    }

    const envelope = await createEncryptedEnvelope(
      this.sessionKeys.aesKey,
      this.sessionKeys.hmacKey,
      this.sessionId,
      message as unknown as object,
      this.sessionToken,
    );

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(requestId);
        reject(new Error(`Request ${requestId} timed out`));
      }, WS_REQUEST_TIMEOUT_MS);

      this.pendingRequests.set(requestId, {
        resolve: resolve as (value: AnyProtocolMessage) => void,
        reject,
        timer,
      });

      try {
        this.ws!.send(JSON.stringify(envelope));
      } catch (err) {
        clearTimeout(timer);
        this.pendingRequests.delete(requestId);
        reject(err instanceof Error ? err : new Error('Failed to send WebSocket message'));
      }
    });
  }

  /**
   * Encrypt and send a message without waiting for a response.
   */
  async sendMessage(message: AnyProtocolMessage): Promise<void> {
    if (!this.isConnected || !this.ws || !this.sessionKeys) {
      throw new Error('Not connected to WebSocket server');
    }
    const envelope = await createEncryptedEnvelope(
      this.sessionKeys.aesKey,
      this.sessionKeys.hmacKey,
      this.sessionId,
      message as unknown as object,
      this.sessionToken,
    );
    this.ws.send(JSON.stringify(envelope));
  }

  // -------------------------------------------------------------------------
  // Private methods
  // -------------------------------------------------------------------------

  /**
   * Fetch WebSocket configuration + challenge nonce from discovery endpoint.
   */
  private async discover(discoveryPort: number): Promise<WsDiscoveryConfig> {
    const url = `http://127.0.0.1:${discoveryPort}${WS_DISCOVERY_PATH}`;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), DISCOVERY_TIMEOUT_MS);

    try {
      const response = await fetch(url, {
        signal: controller.signal,
        cache: 'no-store',
        credentials: 'omit',
        headers: { Accept: 'application/json' },
      });

      if (!response.ok) {
        throw new Error(`Discovery failed: HTTP ${response.status}`);
      }

      const config = (await response.json()) as Partial<WsDiscoveryConfig>;

      if (
        typeof config.wsPort !== 'number' ||
        !Number.isFinite(config.wsPort) ||
        typeof config.challengeNonce !== 'string' ||
        config.challengeNonce.length === 0
      ) {
        throw new Error('Invalid discovery response: missing required fields');
      }

      return {
        wsPort: config.wsPort,
        challengeNonce: config.challengeNonce,
        expiresInMs: typeof config.expiresInMs === 'number' ? config.expiresInMs : 60_000,
        protocolVersion:
          typeof config.protocolVersion === 'number'
            ? config.protocolVersion
            : WS_PROTOCOL_VERSION,
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * Open the WebSocket, perform WS_HELLO / pairing / encrypted handshake.
   */
  private async performHandshake(config: WsDiscoveryConfig): Promise<void> {
    const identityKeys = await getOrCreateIdentityKeyPair();
    const ecdhKeyPair = await generateECDHKeyPair();
    const signature = await signChallenge(identityKeys.privateKey, config.challengeNonce);
    const { extensionId } = resolveExtensionIdentity();

    const hello: WsHelloMessage = {
      type: WsMessageType.WS_HELLO,
      extensionId,
      browser: detectBrowser(),
      identityPublicKey: identityKeys.publicKeyBase64,
      signature,
      ecdhPublicKey: ecdhKeyPair.publicKeyBase64,
      challengeNonce: config.challengeNonce,
    };

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let connectTimer: ReturnType<typeof setTimeout> | null = null;

      const clearConnectTimer = (): void => {
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
      };

      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        clearConnectTimer();
        reject(error);
      };

      const succeed = (): void => {
        if (settled) return;
        settled = true;
        clearConnectTimer();
        resolve();
      };

      const armTimer = (ms: number): void => {
        clearConnectTimer();
        connectTimer = setTimeout(() => {
          fail(new Error('WebSocket handshake timeout'));
          this.cleanup();
          this.setStatus('error');
        }, ms);
      };
      armTimer(WS_CONNECT_TIMEOUT_MS);

      try {
        const url = `ws://127.0.0.1:${config.wsPort}`;
        const ws = new WebSocket(url);
        this.ws = ws;

        ws.onopen = () => {
          try {
            this.setStatus('authenticating');
            ws.send(JSON.stringify(hello));
          } catch (err) {
            fail(err instanceof Error ? err : new Error('Failed to send WS_HELLO'));
          }
        };

        ws.onmessage = (event) => {
          void (async () => {
            try {
              const message = JSON.parse(String(event.data)) as Record<string, unknown>;
              if (!message || typeof message !== 'object') return;

              switch (message.type) {
                case WsMessageType.WS_PAIRING_PENDING: {
                  const pending = message as unknown as WsPairingPendingMessage;
                  const expiresInMs =
                    typeof pending.expiresInMs === 'number' && pending.expiresInMs > 0
                      ? pending.expiresInMs
                      : 60_000;
                  this.setStatus('pairing');
                  armTimer(expiresInMs + PAIRING_GRACE_MS);
                  this.callbacks.onPairingPending?.({
                    pairingId: String(pending.pairingId ?? ''),
                    sasCode: String(pending.sasCode ?? ''),
                    expiresAt: Date.now() + expiresInMs,
                    expiresInMs,
                  });
                  return;
                }

                case WsMessageType.WS_HANDSHAKE_COMPLETE: {
                  const complete = message as unknown as WsHandshakeCompleteMessage;
                  if (
                    typeof complete.hostEcdhPublicKey !== 'string' ||
                    typeof complete.sessionId !== 'string' ||
                    typeof complete.sessionToken !== 'string'
                  ) {
                    fail(new Error('Invalid WS_HANDSHAKE_COMPLETE message'));
                    return;
                  }
                  const keys = await deriveWebSocketSessionKeys(
                    ecdhKeyPair.privateKey,
                    complete.hostEcdhPublicKey,
                  );
                  this.sessionKeys = keys;
                  this.sessionId = complete.sessionId;
                  this.sessionToken = complete.sessionToken;
                  this.authenticated = true;
                  this.setStatus('connected');
                  this.callbacks.onPairingResolved?.(true);
                  this.callbacks.onConnect?.();
                  succeed();
                  return;
                }

                case WsMessageType.WS_PAIRING_REJECTED:
                case WsMessageType.WS_PAIRING_TIMEOUT: {
                  const rejected = message as unknown as WsPairingRejectedMessage;
                  const reason = typeof rejected.reason === 'string' ? rejected.reason : 'rejected';
                  this.callbacks.onPairingResolved?.(false, reason);
                  fail(new Error(`Pairing ${message.type === WsMessageType.WS_PAIRING_TIMEOUT ? 'timed out' : 'rejected'}: ${reason}`));
                  this.cleanup();
                  return;
                }

                case WsMessageType.WS_ERROR: {
                  const wsError = message as unknown as WsErrorMessage;
                  const error = new Error(
                    `WebSocket handshake error${wsError.code ? ` (${wsError.code})` : ''}: ${wsError.message ?? 'unknown'}`,
                  );
                  this.callbacks.onError?.(error);
                  fail(error);
                  return;
                }

                case HandshakeMessageType.ENCRYPTED_RESPONSE:
                case HandshakeMessageType.ENCRYPTED_REQUEST: {
                  await this.handleEncryptedEnvelope(
                    message as unknown as EncryptedMessageEnvelope,
                  );
                  return;
                }

                default:
                  break;
              }
            } catch (err) {
              const error = err instanceof Error ? err : new Error(String(err));
              this.callbacks.onError?.(error);
              if (!settled) fail(error);
            }
          })();
        };

        ws.onclose = (event) => {
          clearConnectTimer();
          const wasAuthenticated = this.authenticated;
          this.authenticated = false;
          this.sessionKeys = null;
          this.sessionId = '';
          this.sessionToken = '';

          for (const [, pending] of this.pendingRequests) {
            clearTimeout(pending.timer);
            pending.reject(new Error(`WebSocket closed: code ${event.code}`));
          }
          this.pendingRequests.clear();

          const error =
            event.code !== 1000
              ? new Error(`WebSocket closed: ${event.reason || `code ${event.code}`}`)
              : undefined;

          if (!settled) {
            settled = true;
            reject(error ?? new Error('WebSocket closed before handshake completed'));
          }

          if (wasAuthenticated) {
            this.callbacks.onDisconnect?.(error);
          }

          this.cleanup();
          this.setStatus('disconnected');

          if (!this.manuallyDisconnected && this.reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
            this.scheduleReconnect();
          }
        };

        ws.onerror = () => {
          // onerror is followed by onclose, so cleanup happens there.
        };
      } catch (err) {
        clearConnectTimer();
        this.cleanup();
        reject(err instanceof Error ? err : new Error('Failed to create WebSocket'));
      }
    });
  }

  private async handleEncryptedEnvelope(envelope: EncryptedMessageEnvelope): Promise<void> {
    if (!this.sessionKeys) return;
    if (envelope.sessionId && envelope.sessionId !== this.sessionId) {
      this.callbacks.onError?.(new Error('Session ID mismatch on WebSocket envelope'));
      return;
    }

    let plaintext: unknown;
    try {
      plaintext = await decryptEnvelope(
        this.sessionKeys.aesKey,
        this.sessionKeys.hmacKey,
        envelope,
      );
    } catch (err) {
      this.callbacks.onError?.(
        err instanceof Error ? err : new Error('Failed to decrypt WebSocket envelope'),
      );
      return;
    }

    if (!plaintext || typeof plaintext !== 'object') return;
    const payload = plaintext as Record<string, unknown>;

    // Track rotated session tokens transparently.
    if (
      payload.type === HandshakeMessageType.TOKEN_REFRESHED &&
      typeof payload.sessionToken === 'string' &&
      payload.sessionToken.length > 0
    ) {
      this.sessionToken = payload.sessionToken;
    }

    const requestId = typeof payload.requestId === 'string' ? payload.requestId : '';
    if (requestId) {
      const pending = this.pendingRequests.get(requestId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingRequests.delete(requestId);
        pending.resolve(payload as unknown as AnyProtocolMessage);
        return;
      }
    }

    this.callbacks.onMessage?.(payload as unknown as AnyProtocolMessage);
  }

  /**
   * Schedule a reconnection attempt.
   */
  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;

    this.reconnectAttempts++;
    this.setStatus('disconnected');

    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (this.manuallyDisconnected) return;

      try {
        await this.connect(this.discoveryPort);
      } catch (err) {
        console.error('[WebSocketTransport] Reconnect failed:', err);
        this.setStatus('error');
      }
    }, RECONNECT_DELAY_MS * this.reconnectAttempts);
  }

  /**
   * Clean up WebSocket resources and wipe session key references.
   */
  private cleanup(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const ws = this.ws;
    this.ws = null;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      try {
        ws.close(1000, 'Client disconnect');
      } catch {
        // Best-effort close.
      }
    }

    this.authenticated = false;
    this.sessionId = '';
    this.sessionToken = '';
    this.sessionKeys = null;
  }

  /**
   * Update connection status and notify callback.
   */
  private setStatus(status: WsConnectionStatus): void {
    this.status = status;
    this.callbacks.onStatusChange?.(status);
  }
}
