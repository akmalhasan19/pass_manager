/**
 * WebSocket Fallback Server — Browser Extension Communication (v0.13.0)
 *
 * Provides a hardened WebSocket-based communication channel as a fallback
 * when Native Messaging is unavailable.
 *
 * FLOW:
 * 1. Extension fetches `GET /ws-config` from the discovery HTTP server with a
 *    strict extension Origin header and receives `{ wsPort, challengeNonce }`.
 * 2. Extension connects to `ws://127.0.0.1:<wsPort>` (Origin validated again).
 * 3. Extension sends `WS_HELLO` with its persistent ECDSA P-256 identity key,
 *    a signature over the single-use challenge nonce, and an ephemeral ECDH
 *    public key.
 * 4. If the identity is already paired the host completes the ECDH handshake
 *    immediately. Otherwise the host pushes a 6-character SAS pairing request
 *    to the desktop UI and waits for the user to approve/reject/timeout.
 * 5. After `WS_HANDSHAKE_COMPLETE`, every message must be an
 *    `EncryptedMessageEnvelope` (AES-256-GCM + HMAC signature + sessionToken).
 *
 * SECURITY:
 * - No wildcard CORS (`Access-Control-Allow-Origin: *` is never emitted).
 * - Only `chrome-extension://<32 [a-p]>` and `moz-extension://<uuid>` origins.
 * - Discovery challenges are 32-byte CSPRNG, single-use, 60s TTL, origin-bound.
 * - Rate limiter keys on `origin || remoteAddress` (not ephemeral TCP ports).
 *
 * @module native-host/websocketServer
 */

import * as http from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { randomBytes } from 'node:crypto';
import { logger } from '../../shared/logger';
import {
  ErrorCode,
  type HostRequest,
  type ExtensionResponse,
} from '../../shared/protocols/nativeMessaging';
import {
  HandshakeMessageType,
  SESSION_TOKEN_TTL_MS,
  type EncryptedMessageEnvelope,
} from '../../shared/protocols/handshake';
import {
  WS_DISCOVERY_PATH,
  WS_PROTOCOL_VERSION,
  WsMessageType,
  type WsDiscoveryConfig,
  type WsErrorMessage,
  type WsHandshakeCompleteMessage,
  type WsPairingPendingMessage,
  type WsPairingRejectedMessage,
} from '../../shared/protocols/websocket';
import {
  decryptMessage,
  deriveSessionSigningKey,
  deriveSharedKey,
  encryptMessage,
  generateEcdhKeyPair,
  generateSessionToken,
  verifySessionToken,
  type EcdhKeyPair,
  type SessionState,
} from '../crypto/handshake';
import {
  createErrorResponse,
  isTimestampFresh,
  routeIncomingMessage,
  validateEncryptedEnvelope,
} from '../../shared/protocols/validation';
import { getActiveAuthVaultId } from '../ipc/authHandlers';
import { secureClear } from '../../shared/secureMemory';
import { EXTENSION_PAIRING_CONFIG } from '../../shared/constants';
import type {
  ExtensionBrowserId,
  PairingResolvedEvent,
  PendingExtensionPairing,
} from '../../shared/types';
import {
  clearPendingPairings,
  computeKeyFingerprint,
  computeSasCode,
  consumeDiscoveryChallenge,
  createPendingPairing,
  findTrustedClient,
  issueDiscoveryChallenge,
  onTrustedClientRevoked,
  rejectPendingPairing,
  touchClientLastSeen,
  verifyClientIdentitySignature,
  waitForPendingPairing,
} from '../services/extensionTrustService';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Fixed port for the HTTP discovery endpoint. */
export const DISCOVERY_PORT = 18353;

/** Discovery endpoint path. */
const DISCOVERY_PATH = WS_DISCOVERY_PATH;

/** Rate limit: max requests/connection attempts per origin per minute. */
const RATE_LIMIT_MAX = 10;

/** Rate limit window in milliseconds. */
const RATE_LIMIT_WINDOW_MS = 60_000;

/** Maximum concurrent WebSocket connections. */
const MAX_CONCURRENT_CONNECTIONS = 5;

/** Heartbeat interval in milliseconds. */
const HEARTBEAT_INTERVAL_MS = 30_000;

/** Time allowed between WebSocket upgrade and WS_HELLO. */
const HELLO_TIMEOUT_MS = 5_000;

/** Maximum WebSocket message payload (1 MB). */
const MAX_PAYLOAD_BYTES = 1024 * 1024;

/** Maximum tracked request IDs per connection (replay protection). */
const MAX_SEEN_REQUEST_IDS = 1_000;

/** Strict extension origin patterns. */
const CHROME_EXTENSION_ORIGIN_REGEX = /^chrome-extension:\/\/[a-p]{32}$/;
const FIREFOX_EXTENSION_ORIGIN_REGEX = /^moz-extension:\/\/[0-9a-f-]{36}$/;

const VALID_BROWSERS: readonly ExtensionBrowserId[] = [
  'chrome',
  'edge',
  'brave',
  'firefox',
  'other',
];

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Callback type for processing validated requests over WebSocket. */
export type WsRequestHandler = (
  request: HostRequest,
  session: SessionState,
) => Promise<ExtensionResponse> | ExtensionResponse;

/** Server configuration. */
export interface WebSocketFallbackConfig {
  /** Handler for incoming extension requests. */
  onRequest?: WsRequestHandler;
  /** @deprecated Ignored; retained only for source compatibility with older callers. */
  jwtSecret?: string;
  /** Discovery port (supports 0 for tests). */
  discoveryPort?: number;
  /** Push a pending pairing request to the desktop renderer. */
  onPairingRequest?: (request: PendingExtensionPairing) => void;
  /** Push the resolution (approved/rejected/timeout) to the desktop renderer. */
  onPairingResolved?: (event: PairingResolvedEvent) => void;
}

/** Server state. */
interface ServerState {
  wsServer: WebSocketServer | null;
  httpServer: http.Server | null;
  discoveryServer: http.Server | null;
  running: boolean;
  wsPort: number;
  discoveryPort: number;
  config: WebSocketFallbackConfig;
  unsubscribeRevoke: (() => void) | null;
}

interface WsConnectionContext {
  ws: WebSocket;
  origin: string | null;
  extensionId: string | null;
  browser: ExtensionBrowserId;
  identityPublicKey: string | null;
  keyFingerprint: string | null;
  clientId: string | null;
  pairingId: string | null;
  hostKeyPair: EcdhKeyPair | null;
  extensionEcdhPublicKey: string | null;
  session: SessionState | null;
  sessionToken: string | null;
  seenRequestIds: Set<string>;
  handshakeComplete: boolean;
  helloTimer: ReturnType<typeof setTimeout> | null;
  messageQueue: Promise<void>;
  closed: boolean;
  connectedAt: number;
}

// ---------------------------------------------------------------------------
// Origin helpers
// ---------------------------------------------------------------------------

/**
 * Only accept strict browser extension origins. Web pages, localhost origins,
 * and missing Origin headers are rejected.
 */
export function isAllowedExtensionOrigin(origin: string | undefined | null): boolean {
  if (typeof origin !== 'string' || origin.length === 0 || origin.length > 256) {
    return false;
  }
  return CHROME_EXTENSION_ORIGIN_REGEX.test(origin) || FIREFOX_EXTENSION_ORIGIN_REGEX.test(origin);
}

function normalizeOriginValue(value: string): string {
  return value.trim().toLowerCase().replace(/\/+$/, '');
}

/**
 * Ensure the self-reported extensionId from WS_HELLO belongs to the verified
 * WebSocket Origin (bare Chrome ID and full origin are both accepted).
 */
export function extensionIdMatchesOrigin(extensionId: string, origin: string): boolean {
  if (!isAllowedExtensionOrigin(origin)) return false;
  if (typeof extensionId !== 'string' || extensionId.trim().length === 0) return false;
  if (extensionId.length > 512) return false;

  const normalizedOrigin = normalizeOriginValue(origin);
  const normalizedId = normalizeOriginValue(extensionId);
  if (!normalizedId) return false;
  if (normalizedId === normalizedOrigin) return true;

  const bareOrigin = normalizedOrigin.replace(/^(chrome-extension|moz-extension):\/\//, '');
  const bareId = normalizedId.replace(/^(chrome-extension|moz-extension):\/\//, '');
  return bareId.length > 0 && bareId === bareOrigin;
}

function getClientRateLimitKey(
  origin: string | undefined,
  remoteAddress: string | undefined,
): string {
  const normalizedOrigin = typeof origin === 'string' ? origin.trim().toLowerCase() : '';
  if (normalizedOrigin.length > 0) return normalizedOrigin;
  return remoteAddress && remoteAddress.length > 0 ? remoteAddress : 'unknown';
}

function isLocalhostAddress(address: string | undefined): boolean {
  if (!address) return true;
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

// ---------------------------------------------------------------------------
// Rate Limiter
// ---------------------------------------------------------------------------

class RateLimiter {
  private attempts = new Map<string, number[]>();

  check(key: string): boolean {
    const now = Date.now();
    const windowStart = now - RATE_LIMIT_WINDOW_MS;

    let attempts = this.attempts.get(key);
    if (!attempts) {
      attempts = [];
      this.attempts.set(key, attempts);
    }

    while (attempts.length > 0 && attempts[0]! < windowStart) {
      attempts.shift();
    }

    if (attempts.length >= RATE_LIMIT_MAX) {
      return false;
    }

    attempts.push(now);
    return true;
  }

  reset(key: string): void {
    this.attempts.delete(key);
  }
}

// ---------------------------------------------------------------------------
// Server instance
// ---------------------------------------------------------------------------

const state: ServerState = {
  wsServer: null,
  httpServer: null,
  discoveryServer: null,
  running: false,
  wsPort: 0,
  discoveryPort: DISCOVERY_PORT,
  config: {},
  unsubscribeRevoke: null,
};

const rateLimiter = new RateLimiter();

/** Active WebSocket connections with their handshake/session state. */
const activeConnections = new Map<WebSocket, WsConnectionContext>();

// ---------------------------------------------------------------------------
// Small serialization helpers
// ---------------------------------------------------------------------------

function sendJson(ws: WebSocket, payload: unknown): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // Best-effort; close handler will clean up.
  }
}

function sendWsError(ws: WebSocket, code: string, message: string): void {
  const payload: WsErrorMessage = {
    type: WsMessageType.WS_ERROR,
    code,
    message,
    protocolVersion: WS_PROTOCOL_VERSION,
    timestamp: Date.now(),
  };
  sendJson(ws, payload);
}

function sendEncryptedPayload(
  ctx: WsConnectionContext,
  payload: unknown,
  messageType:
    | HandshakeMessageType.ENCRYPTED_REQUEST
    | HandshakeMessageType.ENCRYPTED_RESPONSE = HandshakeMessageType.ENCRYPTED_RESPONSE,
): void {
  if (!ctx.session) return;
  try {
    const envelope = encryptMessage(payload, ctx.session, messageType);
    const withToken: EncryptedMessageEnvelope = {
      ...envelope,
      ...(ctx.sessionToken ? { sessionToken: ctx.sessionToken } : {}),
    };
    sendJson(ctx.ws, withToken);
  } catch (err) {
    logger.error('WebSocket: failed to encrypt response', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

function wipeConnectionSession(ctx: WsConnectionContext): void {
  if (ctx.session) {
    secureClear(ctx.session.sharedKey);
    secureClear(ctx.session.tokenSigningKey);
    ctx.session = null;
  }
  ctx.sessionToken = null;
  ctx.handshakeComplete = false;
}

function rawDataToString(data: unknown): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf-8');
  if (Array.isArray(data)) return Buffer.concat(data as Buffer[]).toString('utf-8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf-8');
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf-8');
  }
  return String(data);
}

function normalizeBrowser(value: unknown): ExtensionBrowserId {
  if (typeof value === 'string' && (VALID_BROWSERS as readonly string[]).includes(value)) {
    return value as ExtensionBrowserId;
  }
  return 'other';
}

// ---------------------------------------------------------------------------
// HTTP Discovery Server
// ---------------------------------------------------------------------------

function handleDiscoveryRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
  // Security: Only allow localhost connections.
  if (!isLocalhostAddress(req.socket.remoteAddress)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  if (req.method !== 'GET' || req.url !== DISCOVERY_PATH) {
    res.writeHead(404);
    res.end('Not Found');
    return;
  }

  const rawOrigin = req.headers.origin;
  const origin = typeof rawOrigin === 'string' ? rawOrigin : undefined;

  // Strict Origin enforcement: reject before emitting any CORS header.
  if (!isAllowedExtensionOrigin(origin)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  const clientKey = getClientRateLimitKey(origin, req.socket.remoteAddress);
  if (!rateLimiter.check(clientKey)) {
    res.writeHead(429, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': origin,
      Vary: 'Origin',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify({ error: 'Rate limit exceeded' }));
    return;
  }

  if (!state.running) {
    res.writeHead(503, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': origin ?? '',
      Vary: 'Origin',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify({ error: 'WebSocket server not ready' }));
    return;
  }

  let challenge: { challengeNonce: string; expiresAt: number };
  try {
    challenge = issueDiscoveryChallenge(origin!);
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Invalid origin' }));
    return;
  }

  const body: WsDiscoveryConfig = {
    wsPort: state.wsPort,
    challengeNonce: challenge.challengeNonce,
    expiresInMs: Math.max(0, challenge.expiresAt - Date.now()),
    protocolVersion: WS_PROTOCOL_VERSION,
  };

  res.writeHead(200, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': origin,
    Vary: 'Origin',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

function createDiscoveryServer(): http.Server {
  return http.createServer(handleDiscoveryRequest);
}

// ---------------------------------------------------------------------------
// WebSocket Handshake & Pairing
// ---------------------------------------------------------------------------

function notifyPairingRequest(request: PendingExtensionPairing): void {
  try {
    state.config.onPairingRequest?.(request);
  } catch {
    // Renderer notification is best-effort; pairing still waits for timeout.
  }
}

function notifyPairingResolved(event: PairingResolvedEvent): void {
  try {
    state.config.onPairingResolved?.(event);
  } catch {
    // Best-effort renderer push.
  }
}

function completeWsHandshake(ctx: WsConnectionContext, clientId: string): void {
  if (!ctx.hostKeyPair || !ctx.extensionEcdhPublicKey || !ctx.extensionId) {
    sendWsError(ctx.ws, ErrorCode.INVALID_HANDSHAKE, 'Handshake state incomplete.');
    ctx.ws.close(4003, 'Handshake state incomplete');
    return;
  }

  try {
    const hostKeyPair = ctx.hostKeyPair;
    const sharedKey = deriveSharedKey(hostKeyPair.ecdh, ctx.extensionEcdhPublicKey);
    const signingKey = deriveSessionSigningKey(sharedKey);
    const now = Date.now();
    const sessionId = `sp_${randomBytes(16).toString('hex')}`;
    const session: SessionState = {
      sessionId,
      extensionPublicKey: ctx.extensionEcdhPublicKey,
      extensionId: ctx.extensionId,
      vaultId: getActiveAuthVaultId(),
      sharedKey,
      tokenSigningKey: signingKey,
      createdAt: now,
      expiresAt: now + SESSION_TOKEN_TTL_MS,
    };
    const sessionToken = generateSessionToken(sessionId, signingKey);

    ctx.clientId = clientId;
    ctx.session = session;
    ctx.sessionToken = sessionToken;
    ctx.handshakeComplete = true;
    ctx.hostKeyPair = null;

    const complete: WsHandshakeCompleteMessage = {
      type: WsMessageType.WS_HANDSHAKE_COMPLETE,
      hostEcdhPublicKey: hostKeyPair.publicKeyBase64,
      sessionId,
      sessionToken,
      protocolVersion: WS_PROTOCOL_VERSION,
      timestamp: now,
    };
    sendJson(ctx.ws, complete);

    logger.info('WebSocket: handshake completed', {
      sessionId,
      extensionId: ctx.extensionId,
    });
  } catch (err) {
    logger.error('WebSocket: handshake completion failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    sendWsError(ctx.ws, ErrorCode.INVALID_HANDSHAKE, 'Handshake failed.');
    ctx.ws.close(4003, 'Handshake failed');
  }
}

async function handleWsHello(
  ctx: WsConnectionContext,
  message: Record<string, unknown>,
): Promise<void> {
  const origin = ctx.origin;
  if (!origin || !isAllowedExtensionOrigin(origin)) {
    ctx.ws.close(4003, 'Invalid origin');
    return;
  }

  const extensionId = typeof message.extensionId === 'string' ? message.extensionId.trim() : '';
  const browser = normalizeBrowser(message.browser);
  const identityPublicKey =
    typeof message.identityPublicKey === 'string' ? message.identityPublicKey.trim() : '';
  const signature = typeof message.signature === 'string' ? message.signature.trim() : '';
  const ecdhPublicKey =
    typeof message.ecdhPublicKey === 'string' ? message.ecdhPublicKey.trim() : '';
  const challengeNonce =
    typeof message.challengeNonce === 'string' ? message.challengeNonce.trim() : '';

  if (
    extensionId.length === 0 ||
    identityPublicKey.length === 0 ||
    signature.length === 0 ||
    ecdhPublicKey.length === 0 ||
    challengeNonce.length === 0
  ) {
    sendWsError(ctx.ws, ErrorCode.INVALID_HANDSHAKE, 'Missing required WS_HELLO fields.');
    ctx.ws.close(4003, 'Invalid handshake');
    return;
  }

  // Self-reported extensionId must match the verified Origin.
  if (!extensionIdMatchesOrigin(extensionId, origin)) {
    logger.warn('WebSocket: extensionId does not match Origin');
    sendWsError(ctx.ws, ErrorCode.UNAUTHORIZED, 'Extension ID does not match Origin.');
    ctx.ws.close(4003, 'Origin mismatch');
    return;
  }

  // Validate ephemeral ECDH public key is a 65-byte uncompressed P-256 point.
  const ecdhRaw = Buffer.from(ecdhPublicKey, 'base64');
  if (ecdhRaw.length !== 65 || ecdhRaw[0] !== 0x04) {
    sendWsError(ctx.ws, ErrorCode.INVALID_HANDSHAKE, 'Invalid ECDH public key.');
    ctx.ws.close(4003, 'Invalid handshake');
    return;
  }

  if (ctx.helloTimer) {
    clearTimeout(ctx.helloTimer);
    ctx.helloTimer = null;
  }

  // Single-use challenge bound to this Origin.
  if (!consumeDiscoveryChallenge(origin, challengeNonce)) {
    logger.warn('WebSocket: invalid or expired discovery challenge');
    sendWsError(ctx.ws, ErrorCode.PAIRING_REQUIRED, 'Invalid or expired discovery challenge.');
    ctx.ws.close(4003, 'Invalid challenge');
    return;
  }

  // Verify ECDSA P-256 signature over the challenge nonce.
  if (!verifyClientIdentitySignature(identityPublicKey, challengeNonce, signature)) {
    logger.warn('WebSocket: invalid client identity signature');
    sendWsError(ctx.ws, ErrorCode.PAIRING_REJECTED, 'Invalid client identity signature.');
    ctx.ws.close(4003, 'Invalid signature');
    return;
  }

  ctx.extensionId = extensionId;
  ctx.browser = browser;
  ctx.identityPublicKey = identityPublicKey;
  ctx.keyFingerprint = computeKeyFingerprint(identityPublicKey);
  ctx.extensionEcdhPublicKey = ecdhPublicKey;

  // Prepare host ephemeral ECDH keypair (used for SAS + session key).
  ctx.hostKeyPair = generateEcdhKeyPair();

  const trusted = findTrustedClient(extensionId, identityPublicKey);
  if (trusted) {
    try {
      touchClientLastSeen(trusted.clientId);
    } catch {
      // Touch is best-effort.
    }
    completeWsHandshake(ctx, trusted.clientId);
    return;
  }

  // Not yet trusted → interactive SAS pairing.
  const sasCode = computeSasCode(
    identityPublicKey,
    ctx.hostKeyPair.publicKeyBase64,
    challengeNonce,
  );
  let pairingRequest: PendingExtensionPairing;
  try {
    pairingRequest = createPendingPairing({
      extensionId,
      origin,
      browser,
      identityPublicKey,
      sasCode,
    });
  } catch {
    sendWsError(ctx.ws, ErrorCode.RATE_LIMITED, 'Too many pending pairing requests.');
    ctx.ws.close(4003, 'Pairing queue full');
    return;
  }

  ctx.pairingId = pairingRequest.pairingId;

  const pendingMessage: WsPairingPendingMessage = {
    type: WsMessageType.WS_PAIRING_PENDING,
    pairingId: pairingRequest.pairingId,
    sasCode: pairingRequest.sasCode,
    expiresInMs: EXTENSION_PAIRING_CONFIG.PAIRING_TIMEOUT_MS,
    protocolVersion: WS_PROTOCOL_VERSION,
    timestamp: Date.now(),
  };
  sendJson(ctx.ws, pendingMessage);

  notifyPairingRequest(pairingRequest);

  const resolution = await waitForPendingPairing(pairingRequest.pairingId);

  if (ctx.closed || ctx.ws.readyState !== WebSocket.OPEN) {
    return;
  }
  ctx.pairingId = null;

  if (resolution.approved) {
    completeWsHandshake(ctx, resolution.client.clientId);
    notifyPairingResolved({ pairingId: pairingRequest.pairingId, approved: true });
    return;
  }

  const isTimeout = resolution.reason === 'timeout';
  const rejectedMessage: WsPairingRejectedMessage = {
    type: isTimeout ? WsMessageType.WS_PAIRING_TIMEOUT : WsMessageType.WS_PAIRING_REJECTED,
    pairingId: pairingRequest.pairingId,
    reason: resolution.reason,
    protocolVersion: WS_PROTOCOL_VERSION,
    timestamp: Date.now(),
  };
  sendJson(ctx.ws, rejectedMessage);
  notifyPairingResolved({
    pairingId: pairingRequest.pairingId,
    approved: false,
    reason: resolution.reason,
  });
  ctx.ws.close(4003, isTimeout ? 'Pairing timeout' : 'Pairing rejected');
}

// ---------------------------------------------------------------------------
// Post-handshake encrypted messaging
// ---------------------------------------------------------------------------

async function processEncryptedEnvelope(
  ctx: WsConnectionContext,
  env: EncryptedMessageEnvelope,
): Promise<void> {
  const session = ctx.session;
  if (!session) {
    ctx.ws.close(4003, 'No active session');
    return;
  }

  if (Date.now() > session.expiresAt) {
    sendEncryptedPayload(
      ctx,
      createErrorResponse('unknown', ErrorCode.INVALID_SESSION, 'Session has expired.'),
    );
    wipeConnectionSession(ctx);
    ctx.ws.close(4003, 'Session expired');
    return;
  }

  // sessionToken is mandatory on WebSocket envelopes.
  if (typeof env.sessionToken !== 'string' || env.sessionToken.length === 0) {
    ctx.ws.close(4003, 'Missing session token');
    return;
  }
  const tokenResult = verifySessionToken(env.sessionToken, session.tokenSigningKey);
  if (!tokenResult.ok || tokenResult.sessionId !== session.sessionId) {
    ctx.ws.close(4003, 'Invalid session token');
    return;
  }

  if (env.type !== HandshakeMessageType.ENCRYPTED_REQUEST) {
    ctx.ws.close(4003, 'Unexpected envelope type');
    return;
  }

  let plaintext: unknown;
  try {
    plaintext = decryptMessage(env, session);
  } catch (err) {
    logger.warn('WebSocket: envelope decryption failed', {
      sessionId: session.sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    sendEncryptedPayload(
      ctx,
      createErrorResponse('unknown', ErrorCode.DECRYPTION_FAILED, 'Failed to decrypt message.'),
    );
    return;
  }

  if (plaintext && typeof plaintext === 'object' && !Array.isArray(plaintext)) {
    const obj = plaintext as Record<string, unknown>;

    // Token refresh support (encrypted, additive compatibility).
    if (obj.type === HandshakeMessageType.TOKEN_REFRESH) {
      const token = typeof obj.sessionToken === 'string' ? obj.sessionToken : '';
      const refreshCheck = token
        ? verifySessionToken(token, session.tokenSigningKey)
        : { ok: false };
      if (!refreshCheck.ok || refreshCheck.sessionId !== session.sessionId) {
        sendEncryptedPayload(
          ctx,
          createErrorResponse(
            typeof obj.requestId === 'string' ? obj.requestId : 'unknown',
            ErrorCode.INVALID_SESSION,
            'Invalid session token.',
          ),
        );
        return;
      }
      const newToken = generateSessionToken(session.sessionId, session.tokenSigningKey);
      ctx.sessionToken = newToken;
      sendEncryptedPayload(ctx, {
        requestId: typeof obj.requestId === 'string' ? obj.requestId : 'unknown',
        timestamp: Date.now(),
        protocolVersion: 1,
        type: HandshakeMessageType.TOKEN_REFRESHED,
        sessionToken: newToken,
        sessionId: session.sessionId,
      });
      return;
    }
  }

  const route = routeIncomingMessage(plaintext);
  if (route.kind !== 'request') {
    const requestId =
      plaintext &&
      typeof plaintext === 'object' &&
      typeof (plaintext as Record<string, unknown>).requestId === 'string'
        ? ((plaintext as Record<string, unknown>).requestId as string)
        : 'unknown';
    const code = route.kind === 'error' ? route.error.code : ErrorCode.INVALID_MESSAGE;
    const message = route.kind === 'error' ? route.error.message : 'Invalid request message.';
    sendEncryptedPayload(ctx, createErrorResponse(requestId, code, message));
    return;
  }

  const request = route.message;

  if (ctx.seenRequestIds.has(request.requestId)) {
    sendEncryptedPayload(
      ctx,
      createErrorResponse(
        request.requestId,
        ErrorCode.DUPLICATE_REQUEST_ID,
        'Duplicate request ID detected.',
      ),
    );
    return;
  }
  if (ctx.seenRequestIds.size >= MAX_SEEN_REQUEST_IDS) {
    ctx.seenRequestIds.clear();
  }
  ctx.seenRequestIds.add(request.requestId);

  if (!isTimestampFresh(request.timestamp)) {
    sendEncryptedPayload(
      ctx,
      createErrorResponse(
        request.requestId,
        ErrorCode.TIMESTAMP_EXPIRED,
        'Message timestamp is too old.',
      ),
    );
    return;
  }

  // Keep vault binding fresh (pairing may occur before the vault is unlocked).
  session.vaultId = getActiveAuthVaultId();

  if (!state.config.onRequest) {
    sendEncryptedPayload(
      ctx,
      createErrorResponse(
        request.requestId,
        ErrorCode.VAULT_LOCKED,
        'No request handler configured.',
      ),
    );
    return;
  }

  try {
    const response = await state.config.onRequest(request, session);
    sendEncryptedPayload(ctx, response);
  } catch (err) {
    logger.error('WebSocket request handler error', {
      sessionId: session.sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    sendEncryptedPayload(
      ctx,
      createErrorResponse(request.requestId, ErrorCode.INTERNAL_ERROR, 'Internal server error.'),
    );
  }
}

async function handleRawWsMessage(ctx: WsConnectionContext, raw: unknown): Promise<void> {
  if (ctx.closed || ctx.ws.readyState !== WebSocket.OPEN) return;

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawDataToString(raw));
  } catch {
    if (ctx.handshakeComplete) {
      ctx.ws.close(4003, 'Invalid message');
    } else {
      sendWsError(ctx.ws, ErrorCode.INVALID_MESSAGE, 'Invalid JSON');
    }
    return;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    if (ctx.handshakeComplete) {
      ctx.ws.close(4003, 'Encrypted envelope required');
    } else {
      sendWsError(ctx.ws, ErrorCode.INVALID_MESSAGE, 'Message must be a JSON object.');
    }
    return;
  }

  const message = parsed as Record<string, unknown>;

  if (!ctx.handshakeComplete) {
    if (ctx.pairingId) {
      ctx.ws.close(4003, 'Pairing in progress');
      return;
    }
    if (message.type !== WsMessageType.WS_HELLO) {
      sendWsError(ctx.ws, ErrorCode.INVALID_HANDSHAKE, 'Expected WS_HELLO message.');
      ctx.ws.close(4001, 'Expected WS_HELLO message');
      return;
    }
    await handleWsHello(ctx, message);
    return;
  }

  // All post-handshake frames MUST be encrypted envelopes.
  if (
    message.type !== HandshakeMessageType.ENCRYPTED_REQUEST &&
    message.type !== HandshakeMessageType.ENCRYPTED_RESPONSE
  ) {
    logger.warn('WebSocket: plaintext or unexpected message rejected after handshake');
    ctx.ws.close(4003, 'Encrypted envelope required');
    return;
  }

  const validated = validateEncryptedEnvelope(message);
  if (!validated.ok) {
    ctx.ws.close(4003, 'Invalid encrypted envelope');
    return;
  }

  await processEncryptedEnvelope(ctx, validated.value);
}

// ---------------------------------------------------------------------------
// WebSocket Server
// ---------------------------------------------------------------------------

function createWsServer(config: WebSocketFallbackConfig, httpServer: http.Server): WebSocketServer {
  const wss = new WebSocketServer({
    server: httpServer,
    maxPayload: MAX_PAYLOAD_BYTES,
    verifyClient: (info, callback) => {
      const origin = info.req.headers.origin;
      if (!isAllowedExtensionOrigin(origin)) {
        callback(false, 403, 'Forbidden');
        return;
      }
      callback(true);
    },
  });

  // Heartbeat to detect stale connections.
  const heartbeatInterval = setInterval(() => {
    wss.clients.forEach((ws) => {
      const socket = ws as unknown as { __alive?: boolean };
      if (socket.__alive === false) {
        ws.terminate();
        return;
      }
      socket.__alive = false;
      ws.ping();
    });
  }, HEARTBEAT_INTERVAL_MS);
  const unrefTimer = heartbeatInterval as unknown as { unref?: () => void };
  unrefTimer.unref?.();

  wss.on('close', () => {
    clearInterval(heartbeatInterval);
  });

  wss.on('connection', (ws, req) => {
    const rawOrigin = req.headers.origin;
    const origin = typeof rawOrigin === 'string' ? rawOrigin : '';

    if (!isAllowedExtensionOrigin(origin)) {
      ws.close(4003, 'Invalid origin');
      return;
    }

    if (activeConnections.size >= MAX_CONCURRENT_CONNECTIONS) {
      ws.close(1013, 'Too many connections');
      return;
    }

    if (!rateLimiter.check(getClientRateLimitKey(origin, req.socket.remoteAddress))) {
      ws.close(1013, 'Rate limit exceeded');
      return;
    }

    const ctx: WsConnectionContext = {
      ws,
      origin,
      extensionId: null,
      browser: 'other',
      identityPublicKey: null,
      keyFingerprint: null,
      clientId: null,
      pairingId: null,
      hostKeyPair: null,
      extensionEcdhPublicKey: null,
      session: null,
      sessionToken: null,
      seenRequestIds: new Set(),
      handshakeComplete: false,
      helloTimer: null,
      messageQueue: Promise.resolve(),
      closed: false,
      connectedAt: Date.now(),
    };
    activeConnections.set(ws, ctx);

    ctx.helloTimer = setTimeout(() => {
      if (!ctx.handshakeComplete && ctx.ws.readyState === WebSocket.OPEN) {
        ctx.ws.close(4001, 'Handshake timeout');
      }
    }, HELLO_TIMEOUT_MS);
    const helloTimerUnref = ctx.helloTimer as unknown as { unref?: () => void };
    helloTimerUnref.unref?.();

    const socket = ws as unknown as { __alive?: boolean };
    socket.__alive = true;
    ws.on('pong', () => {
      socket.__alive = true;
    });

    ws.on('message', (data) => {
      ctx.messageQueue = ctx.messageQueue
        .then(() => handleRawWsMessage(ctx, data))
        .catch((err) => {
          logger.error('WebSocket message handler error', {
            error: err instanceof Error ? err.message : String(err),
          });
          if (ctx.ws.readyState === WebSocket.OPEN) {
            ctx.ws.close(1011, 'Internal error');
          }
        });
    });

    ws.on('close', () => {
      ctx.closed = true;
      if (ctx.helloTimer) {
        clearTimeout(ctx.helloTimer);
        ctx.helloTimer = null;
      }
      if (ctx.pairingId) {
        try {
          rejectPendingPairing(ctx.pairingId, 'cancelled');
        } catch {
          // Already settled.
        }
        ctx.pairingId = null;
      }
      wipeConnectionSession(ctx);
      ctx.hostKeyPair = null;
      activeConnections.delete(ws);
      logger.debug('WebSocket client disconnected', { connectedAt: ctx.connectedAt });
    });

    ws.on('error', (err) => {
      logger.error('WebSocket connection error', { error: err.message });
    });

    void config;
  });

  return wss;
}

function handleTrustedClientRevoked(clientId: string): void {
  for (const [, ctx] of activeConnections) {
    if (ctx.clientId !== clientId) continue;
    wipeConnectionSession(ctx);
    try {
      if (ctx.ws.readyState === WebSocket.OPEN) {
        ctx.ws.close(4003, 'Client revoked');
      }
    } catch {
      // Best-effort close.
    }
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Start the WebSocket fallback server on an ephemeral localhost port.
 * Discovery is served separately by startDiscoveryServer().
 */
export async function startWebSocketFallbackServer(
  config: WebSocketFallbackConfig = {},
): Promise<number> {
  if (state.running) {
    logger.warn('WebSocket fallback server is already running');
    return state.wsPort;
  }

  state.config = config;

  try {
    const httpServer = http.createServer((req, res) => {
      // The ephemeral WebSocket server does not serve discovery; reject plain HTTP.
      res.writeHead(404);
      res.end('Not Found');
    });
    const wsServer = createWsServer(config, httpServer);

    return await new Promise<number>((resolve, reject) => {
      httpServer.on('error', (err) => {
        logger.error('Failed to start WebSocket fallback server', {
          error: err.message,
        });
        reject(err);
      });

      httpServer.listen(0, '127.0.0.1', () => {
        const addr = httpServer.address();
        if (!addr || typeof addr === 'string') {
          httpServer.close();
          reject(new Error('Failed to get server address'));
          return;
        }

        state.wsPort = addr.port;
        state.wsServer = wsServer;
        state.httpServer = httpServer;
        state.running = true;

        if (state.unsubscribeRevoke) {
          state.unsubscribeRevoke();
        }
        state.unsubscribeRevoke = onTrustedClientRevoked(handleTrustedClientRevoked);

        logger.info('WebSocket fallback server started', {
          wsPort: state.wsPort,
        });
        resolve(state.wsPort);
      });
    });
  } catch (err) {
    state.running = false;
    throw err;
  }
}

/**
 * Start the HTTP discovery server on a fixed (or configured) localhost port.
 * Provides `{ wsPort, challengeNonce, expiresInMs, protocolVersion }` with
 * strict Origin validation and no wildcard CORS.
 */
export async function startDiscoveryServer(config: WebSocketFallbackConfig = {}): Promise<number> {
  const discoveryPort = config.discoveryPort ?? state.config.discoveryPort ?? DISCOVERY_PORT;

  if (state.discoveryServer) {
    await new Promise<void>((resolve) => {
      state.discoveryServer?.close(() => resolve());
    });
    state.discoveryServer = null;
  }

  const discoveryServer = createDiscoveryServer();

  return await new Promise<number>((resolve, reject) => {
    discoveryServer.on('error', (err) => {
      logger.error('Failed to start discovery server', {
        error: err.message,
        port: discoveryPort,
      });
      reject(err);
    });

    discoveryServer.listen(discoveryPort, '127.0.0.1', () => {
      const addr = discoveryServer.address();
      const boundPort = addr && typeof addr === 'object' ? addr.port : discoveryPort;
      state.discoveryServer = discoveryServer;
      state.discoveryPort = boundPort;
      logger.info('WebSocket discovery server started', {
        port: boundPort,
      });
      resolve(boundPort);
    });
  });
}

/**
 * Stop the WebSocket fallback server and discovery server.
 * Active sessions are wiped before closing sockets.
 */
export function stopWebSocketFallbackServer(): void {
  state.running = false;

  if (state.unsubscribeRevoke) {
    state.unsubscribeRevoke();
    state.unsubscribeRevoke = null;
  }

  // Mark all connections closed and wipe secrets.
  for (const [, ctx] of activeConnections) {
    ctx.closed = true;
    if (ctx.helloTimer) {
      clearTimeout(ctx.helloTimer);
      ctx.helloTimer = null;
    }
    ctx.hostKeyPair = null;
    wipeConnectionSession(ctx);
  }

  try {
    clearPendingPairings('shutdown');
  } catch {
    // Best-effort.
  }

  if (state.wsServer) {
    state.wsServer.clients.forEach((client) => {
      try {
        client.close(1000, 'Server shutting down');
      } catch {
        // Best-effort.
      }
    });
    state.wsServer.close();
    state.wsServer = null;
  }

  for (const [, ctx] of activeConnections) {
    try {
      if (ctx.ws.readyState === WebSocket.OPEN) {
        ctx.ws.close(1000, 'Server shutting down');
      }
    } catch {
      // Best-effort.
    }
  }
  activeConnections.clear();

  if (state.httpServer) {
    state.httpServer.close();
    state.httpServer = null;
  }

  if (state.discoveryServer) {
    state.discoveryServer.close();
    state.discoveryServer = null;
  }

  state.wsPort = 0;
  state.config = {};

  logger.info('WebSocket fallback server stopped');
}

/**
 * Check if the WebSocket fallback server is running.
 */
export function isWebSocketFallbackRunning(): boolean {
  return state.running;
}

/**
 * Get the current WebSocket port.
 */
export function getWebSocketPort(): number {
  return state.wsPort;
}

/**
 * Get the active connection count.
 */
export function getActiveConnectionCount(): number {
  return activeConnections.size;
}
