/**
 * Background Service Worker for SecurePass Manager Browser Extension.
 *
 * Responsibilities:
 * - Manage native messaging port to the Electron host
 * - Perform ECDH key exchange handshake
 * - Encrypt/decrypt messages with AES-256-GCM
 * - Route messages between content scripts and the host
 * - Handle session token refresh
 * - Fallback to WebSocket transport when Native Messaging is unavailable
 *
 * @module background/index
 */

import {
  generateECDHKeyPair,
  deriveSharedKey,
  createHandshakeInit,
  parseHandshakeComplete,
  createEncryptedEnvelope,
  decryptEnvelope,
  importHMACKey,
  arrayBufferToBase64,
  generateRequestId,
  currentTimestamp,
} from '../shared/crypto';
import { NativePort } from '../shared/native-messaging';
import { WebSocketTransport, type WsConnectionStatus } from '../shared/websocket-transport';
import {
  setIconState,
  setBadgeCount,
  setWarningBadge,
  clearWarningBadge,
  pulseAutofillSuccess,
  updateFromHostResponse,
  setConnecting,
} from '../shared/icon-manager';
import {
  secureClearString,
} from '../shared/secureMemory';
import {
  setSessionCredentials,
  getSessionCredentials,
  clearSessionCredentials as clearStorageSessionCredentials,
} from '../shared/sessionStorage';
import { logRequest } from '../shared/auditLog';
import { checkRateLimit, resetAllRateLimits } from '../shared/rateLimiter';
import { recordViolation, resetAllSuspicion, clearTabSuspicion } from '../shared/suspiciousActivity';
import {
  EMPTY_KEYBOARD_AUTOFILL_STATE,
  runKeyboardAutofill,
  type KeyboardAutofillState,
} from '../shared/autofillShortcut';
import {
  HandshakeMessageType,
  HostRequestType,
  ExtensionResponseType,
  ErrorCode,
  PROTOCOL_VERSION,
  type HandshakeCompleteMessage,
  type AnyProtocolMessage,
  type EncryptedMessageEnvelope,
  type ExtensionResponse,
  type HostRequest,
  type GetMatchingItemsRequest,
  type GetCredentialsRequest,
  type CopyToClipboardRequest,
  type LockVaultRequest,
  type CreateItemRequest,
  type UpdateItemRequest,
  type SearchItemsRequest,
  type UpdateExtensionSettingsRequest,
  type FocusAppRequest,
  type MatchingItemsResponse,
} from '../shared/protocol';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const HOST_NAME = 'com.securepass.manager';
const SESSION_TOKEN_REFRESH_MS = 20 * 60 * 1000; // refresh at 20 min (token TTL = 30 min)
const DISCOVERY_PORT = 18353;

// Rate limit configurations per request type
// Each limit is max requests per 60-second sliding window per tab
const RATE_LIMITS: Record<string, { maxRequests: number; windowMs: number }> = {
  [HostRequestType.GET_MATCHING_ITEMS]: { maxRequests: 20, windowMs: 60_000 },
  [HostRequestType.GET_CREDENTIALS]: { maxRequests: 10, windowMs: 60_000 },
  [HostRequestType.COPY_TO_CLIPBOARD]: { maxRequests: 10, windowMs: 60_000 },
  [HostRequestType.CREATE_ITEM]: { maxRequests: 5, windowMs: 60_000 },
  [HostRequestType.UPDATE_ITEM]: { maxRequests: 5, windowMs: 60_000 },
  [HostRequestType.SEARCH_ITEMS]: { maxRequests: 20, windowMs: 60_000 },
  [HostRequestType.LOCK_VAULT]: { maxRequests: 3, windowMs: 60_000 },
  [HostRequestType.UPDATE_EXTENSION_SETTINGS]: { maxRequests: 5, windowMs: 60_000 },
  [HostRequestType.FOCUS_APP]: { maxRequests: 10, windowMs: 60_000 },
};

// ---------------------------------------------------------------------------
// Transport mode
// ---------------------------------------------------------------------------

/** Current transport mode. */
type TransportMode = 'native-messaging' | 'websocket' | 'none';

let transportMode: TransportMode = 'none';

// ---------------------------------------------------------------------------
// Host shutdown tracking
// ---------------------------------------------------------------------------

/** Whether the host has sent a shutdown notification. */
let hostShutdown = false;

// ---------------------------------------------------------------------------
// Session state
// ---------------------------------------------------------------------------

interface SessionState {
  /** Whether a handshake has been completed. */
  handshakeComplete: boolean;
  /** The derived AES-256-GCM shared key. */
  aesKey: CryptoKey | null;
  /** The base64-encoded HMAC key for signing. */
  hmacKeyBase64: string;
  /** HMAC CryptoKey for signing/verification. */
  hmacKey: CryptoKey | null;
  /** Session ID from the host. */
  sessionId: string | null;
  /** Session token from the host. */
  sessionToken: string | null;
  /** The ECDH private key (for the current handshake). */
  privateKey: CryptoKey | null;
  /** Timer for token refresh. */
  refreshTimer: ReturnType<typeof setTimeout> | null;
}

const session: SessionState = {
  handshakeComplete: false,
  aesKey: null,
  hmacKeyBase64: '',
  hmacKey: null,
  sessionId: null,
  sessionToken: null,
  privateKey: null,
  refreshTimer: null,
};

// ---------------------------------------------------------------------------
// Transport references
// ---------------------------------------------------------------------------

let nativePort: NativePort | null = null;
let wsTransport: WebSocketTransport | null = null;

// ---------------------------------------------------------------------------
// Transport management
// ---------------------------------------------------------------------------

/**
 * Connect to the host using the best available transport.
 * Tries Native Messaging first, falls back to WebSocket.
 */
function connectToHost(): void {
  if (hostShutdown) {
    return;
  }

  if (nativePort?.isConnected || wsTransport?.isConnected) return;

  // Try Native Messaging first
  tryNativeMessaging();
}

function tryNativeMessaging(): void {
  transportMode = 'native-messaging';

  nativePort = new NativePort(
    { hostName: HOST_NAME },
    {
      onConnect: () => {
        // Reset host shutdown state on successful reconnect
        hostShutdown = false;
        performHandshake();
      },
      onDisconnect: (error) => {
        console.warn('[SecurePass] Native Messaging disconnected:', error);
        if (!hostShutdown) {
          resetSessionAndFallback();
        }
      },
      onMessage: (message) => {
        handleHostMessage(message);
      },
      onError: (error) => {
        console.error('[SecurePass] Native Messaging error:', error);
        if (!hostShutdown) {
          resetSessionAndFallback();
        }
      },
      onHostShutdown: (_message) => {
        hostShutdown = true;
        resetSession();
        // Set icon to locked state to indicate host is unavailable
        setIconState('locked');
        setBadgeCount(0);
      },
    },
  );

  try {
    nativePort.connect();
  } catch (error) {
    console.warn('[SecurePass] Native Messaging connection failed, falling back to WebSocket:', error);
    resetSessionAndFallback();
  }
}

/**
 * Fallback to WebSocket transport when Native Messaging fails.
 */
async function tryWebSocketFallback(): Promise<void> {
  if (wsTransport?.isConnected) return;

  transportMode = 'websocket';

  // Clean up any existing native port
  if (nativePort) {
    nativePort.disconnect();
    nativePort = null;
  }

  wsTransport = new WebSocketTransport({
    onConnect: () => {
      // WebSocket transport doesn't need ECDH handshake — JWT auth is built-in
      // The session is established via the WebSocket connection itself
      performWsHandshake();
    },
    onDisconnect: (error) => {
      console.warn('[SecurePass] WebSocket transport disconnected:', error);
      resetSession();
      // Try reconnecting after a delay
      setTimeout(() => {
        tryWebSocketFallback();
      }, 3000);
    },
    onMessage: (message) => {
      handleHostMessage(message);
    },
    onError: (error) => {
      console.error('[SecurePass] WebSocket transport error:', error);
    },
    onStatusChange: (status: WsConnectionStatus) => {
      if (status === 'error' || status === 'disconnected') {
        setConnecting();
      } else if (status === 'connected') {
        setIconState('unlocked');
      }
    },
  });

  try {
    await wsTransport.connect(DISCOVERY_PORT);
    // Connection is authenticated at this point
  } catch (error) {
    console.warn('[SecurePass] WebSocket fallback failed:', error);
    // Both transports failed — will retry when content script sends a message
    transportMode = 'none';
    setConnecting();
  }
}

/**
 * Reset session and attempt WebSocket fallback.
 */
function resetSessionAndFallback(): void {
  resetSession();
  
  // Don't attempt WebSocket fallback if we're already using it
  if (transportMode === 'native-messaging') {
    tryWebSocketFallback();
  }
}

function resetSession(): void {
  session.handshakeComplete = false;
  session.aesKey = null;
  session.hmacKey = null;
  session.privateKey = null;

  // Securely wipe sensitive strings before dropping references
  session.hmacKeyBase64 = secureClearString(session.hmacKeyBase64);
  session.sessionId = secureClearString(session.sessionId) as unknown as string;
  session.sessionToken = secureClearString(session.sessionToken) as unknown as string;

  if (session.refreshTimer) {
    clearTimeout(session.refreshTimer);
    session.refreshTimer = null;
  }

  // Also clear any session credentials persisted in chrome.storage.session
  clearStorageSessionCredentials().catch(() => {});

  // Clear rate limiting and suspicion tracking state
  resetAllRateLimits();
  resetAllSuspicion();
  clearWarningBadge();

  // Reset icon to connecting state (unless host has shut down)
  if (!hostShutdown) {
    setConnecting();
  }
}

// ---------------------------------------------------------------------------
// Handshake
// ---------------------------------------------------------------------------

async function performHandshake(): Promise<void> {
  try {
    const keyPair = await generateECDHKeyPair();
    session.privateKey = keyPair.privateKey;

    const initMessage = createHandshakeInit(keyPair.publicKeyBase64);
    const response = await nativePort!.sendRequest<HandshakeCompleteMessage>(
      initMessage,
    );

    const parsed = parseHandshakeComplete(response);

    // Derive shared key from our private key and host's public key
    const aesKey = await deriveSharedKey(
      session.privateKey,
      parsed.publicKey,
    );

    // Generate HMAC key for session token signing (derived from session ID)
    const sessionKeyMaterial = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(parsed.sessionId),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign', 'verify'],
    );
    const hmacKeyBits = await crypto.subtle.sign(
      'HMAC',
      sessionKeyMaterial,
      new TextEncoder().encode('session-signing-key'),
    );
    const hmacKeyBase64 = arrayBufferToBase64(hmacKeyBits);
    const hmacKey = await importHMACKey(hmacKeyBase64);

    // Store session state
    session.aesKey = aesKey;
    session.hmacKeyBase64 = hmacKeyBase64;
    session.hmacKey = hmacKey;
    session.sessionId = parsed.sessionId;
    session.sessionToken = parsed.sessionToken;
    session.handshakeComplete = true;


    // Persist session credentials in chrome.storage.session so they survive
    // service worker restarts within the same browser session
    setSessionCredentials(parsed.sessionToken, parsed.sessionId).catch(() => {});

    // Update extension icon to unlocked state
    setIconState('unlocked');

    // Schedule token refresh
    scheduleTokenRefresh();
  } catch (error) {
    console.error('[SecurePass] Handshake failed:', error);
    resetSessionAndFallback();
  }
}

/**
 * Perform a lightweight handshake after WebSocket JWT auth.
 * The WebSocket auth already establishes a session, so we just
 * need to set up our session state for message encryption.
 */
async function performWsHandshake(): Promise<void> {
  try {
    // For WebSocket transport, we still do ECDH key exchange for
    // end-to-end encryption on top of the WebSocket channel.
    const keyPair = await generateECDHKeyPair();
    session.privateKey = keyPair.privateKey;

    const initMessage = createHandshakeInit(keyPair.publicKeyBase64);
    const response = await wsTransport!.sendRequest<HandshakeCompleteMessage>(
      initMessage,
    );

    const parsed = parseHandshakeComplete(response);

    // Derive shared key
    const aesKey = await deriveSharedKey(
      session.privateKey,
      parsed.publicKey,
    );

    // Generate HMAC key
    const sessionKeyMaterial = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(parsed.sessionId),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign', 'verify'],
    );
    const hmacKeyBits = await crypto.subtle.sign(
      'HMAC',
      sessionKeyMaterial,
      new TextEncoder().encode('session-signing-key'),
    );
    const hmacKeyBase64 = arrayBufferToBase64(hmacKeyBits);
    const hmacKey = await importHMACKey(hmacKeyBase64);

    session.aesKey = aesKey;
    session.hmacKeyBase64 = hmacKeyBase64;
    session.hmacKey = hmacKey;
    session.sessionId = parsed.sessionId;
    session.sessionToken = parsed.sessionToken;
    session.handshakeComplete = true;


    // Persist session credentials in chrome.storage.session
    setSessionCredentials(parsed.sessionToken, parsed.sessionId).catch(() => {});

    setIconState('unlocked');
    scheduleTokenRefresh();
  } catch (error) {
    console.error('[SecurePass] WebSocket handshake failed:', error);
    resetSession();
  }
}

function scheduleTokenRefresh(): void {
  if (session.refreshTimer) {
    clearTimeout(session.refreshTimer);
  }

  session.refreshTimer = setTimeout(async () => {
    if (!session.handshakeComplete) return;
    if (!nativePort?.isConnected && !wsTransport?.isConnected) return;

    try {
      const refreshMsg = {
        type: HandshakeMessageType.TOKEN_REFRESH as const,
        requestId: generateRequestId(),
        timestamp: currentTimestamp(),
        protocolVersion: PROTOCOL_VERSION,
        sessionToken: session.sessionToken!,
      };

      let response: AnyProtocolMessage;
      if (transportMode === 'websocket' && wsTransport) {
        response = await wsTransport.sendRequest(refreshMsg);
      } else if (nativePort) {
        response = await nativePort.sendRequest(refreshMsg);
      } else {
        throw new Error('No transport available');
      }

      if (response.type === HandshakeMessageType.TOKEN_REFRESHED) {
        const refreshed = response as {
          sessionToken: string;
          sessionId: string;
        };
        session.sessionToken = refreshed.sessionToken;
        scheduleTokenRefresh();
      }
    } catch (error) {
      console.error('[SecurePass] Token refresh failed:', error);
      // Re-handshake on refresh failure
      resetSession();
      if (transportMode === 'websocket') {
        tryWebSocketFallback();
      } else {
        connectToHost();
      }
    }
  }, SESSION_TOKEN_REFRESH_MS);
}

// ---------------------------------------------------------------------------
// Message handling
// ---------------------------------------------------------------------------

async function handleHostMessage(message: AnyProtocolMessage): Promise<void> {
  // Messages from the host that aren't correlated to a pending request are
  // ignored here; type is retained for call-site compatibility.
  void message;
}

/**
 * Encrypt and send a request to the host, then decrypt the response.
 *
 * Supports both Native Messaging and WebSocket transport.
 *
 * @param request - The plaintext request to send.
 * @returns The decrypted response from the host.
 */
async function sendEncryptedRequest<T extends ExtensionResponse>(
  request: HostRequest,
): Promise<T> {
  if (!session.handshakeComplete || !session.aesKey || !session.hmacKey) {
    throw new Error('Handshake not complete');
  }

  const envelope = await createEncryptedEnvelope(
    session.aesKey,
    session.hmacKey,
    session.sessionId!,
    request,
  );

  let rawResponse: AnyProtocolMessage;

  if (transportMode === 'websocket' && wsTransport?.isConnected) {
    rawResponse = await wsTransport.sendRequest<AnyProtocolMessage>(envelope);
  } else if (nativePort?.isConnected) {
    rawResponse = await nativePort.sendRequest<AnyProtocolMessage>(envelope);
  } else {
    throw new Error('No transport available');
  }

  if (
    rawResponse.type === HandshakeMessageType.ENCRYPTED_RESPONSE
  ) {
    const decrypted = await decryptEnvelope(
      session.aesKey,
      session.hmacKey,
      rawResponse as EncryptedMessageEnvelope,
    );
    return decrypted as T;
  }

  return rawResponse as unknown as T;
}

// ---------------------------------------------------------------------------
// Extension UI / content script message handling
// ---------------------------------------------------------------------------

interface UiActionMessage {
  action?:
    | 'openApp'
    | 'openSettings'
    | 'openAddItem'
    | 'autofillSuccess'
    | 'scheduleClipboardClear';
  route?: string;
  prefillUrl?: string;
  prefillTitle?: string;
  seconds?: number;
}

let clipboardClearTimer: ReturnType<typeof setTimeout> | null = null;

/** Clear the clipboard in the active tab after the requested delay. */
function scheduleBackgroundClipboardClear(seconds: number): void {
  if (clipboardClearTimer) {
    clearTimeout(clipboardClearTimer);
  }
  clipboardClearTimer = setTimeout(() => {
    clipboardClearTimer = null;
    void (async () => {
      try {
        const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
        const tabId = tabs[0]?.id;
        if (tabId !== undefined) {
          await chrome.tabs.sendMessage(tabId, { action: 'clearClipboard' });
        }
      } catch {
        // Best-effort: the tab may have navigated or closed.
      }
    })();
  }, seconds * 1000);
}

let keyboardAutofillState: KeyboardAutofillState = { ...EMPTY_KEYBOARD_AUTOFILL_STATE };

async function sendToastToTab(tabId: number, message: string): Promise<void> {
  try {
    await chrome.tabs.sendMessage(tabId, { action: 'showToast', message });
  } catch {
    // Content script may not be available on this page.
  }
}

async function handleAutofillActiveTabCommand(): Promise<void> {
  try {
    const { state: nextState } = await runKeyboardAutofill(
      {
        getActiveTab: async () => {
          const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
          return tabs[0];
        },
        checkRateLimit: (tabId, key, config) => checkRateLimit(tabId, key, config),
        showToast: (tabId, message) => sendToastToTab(tabId, message),
        getMatchingItems: async (url) => {
          if (!session.handshakeComplete) {
            throw new Error('Handshake not complete');
          }
          const request: GetMatchingItemsRequest = {
            type: HostRequestType.GET_MATCHING_ITEMS,
            url,
            requestId: generateRequestId(),
            timestamp: currentTimestamp(),
            protocolVersion: PROTOCOL_VERSION,
          };
          return sendEncryptedRequest<ExtensionResponse>(request);
        },
        getCredentials: async (itemId) => {
          if (!session.handshakeComplete) {
            throw new Error('Handshake not complete');
          }
          const request: GetCredentialsRequest = {
            type: HostRequestType.GET_CREDENTIALS,
            itemId,
            includeOtp: true,
            requestId: generateRequestId(),
            timestamp: currentTimestamp(),
            protocolVersion: PROTOCOL_VERSION,
          };
          return sendEncryptedRequest<ExtensionResponse>(request);
        },
        sendAutofill: async (tabId, payload) => {
          await chrome.tabs.sendMessage(tabId, { action: 'autofill', ...payload });
        },
        pulseSuccess: () => pulseAutofillSuccess(),
      },
      keyboardAutofillState,
    );
    keyboardAutofillState = nextState;
  } catch (error) {
    console.error('[SecurePass] Keyboard autofill failed:', error);
  }
}

if (chrome.commands?.onCommand) {
  chrome.commands.onCommand.addListener((command) => {
    if (command !== 'autofill-active-tab') return;
    void handleAutofillActiveTabCommand();
  });
}

chrome.runtime.onMessage.addListener(
  (
    message: HostRequest | UiActionMessage,
    sender: chrome.runtime.MessageSender,
    sendResponse: (response: unknown) => void,
  ) => {
    if (!message || (!('type' in message) && !message.action)) return false;

    // Log the incoming request (without credentials) for audit trail
    const requestType = 'type' in message ? (message as HostRequest).type : (message as UiActionMessage).action ?? 'UNKNOWN';
    logRequest(
      requestType,
      sender,
      { message: `Received: ${requestType}` },
    );

    // Handle the message asynchronously
    handleContentMessage(message, sender)
      .then((response) => {
        sendResponse(response);
      })
      .catch((error) => {
        console.error('[SecurePass] Error handling content message:', error);
        const isConnected = nativePort?.isConnected || wsTransport?.isConnected;
        sendResponse({
          type: ExtensionResponseType.ERROR,
          code: ErrorCode.HANDSHAKE_REQUIRED,
          message: isConnected
            ? 'SecurePass Manager could not complete the request. Try again or reopen the app.'
            : 'SecurePass Manager is not connected. Please open the app and unlock your vault.',
          requestId: generateRequestId(),
          timestamp: currentTimestamp(),
          protocolVersion: PROTOCOL_VERSION,
        });
      });

    // Return true to indicate we will send a response asynchronously
    return true;
  },
);

async function handleContentMessage(
  message: (HostRequest & UiActionMessage) | UiActionMessage,
  sender: chrome.runtime.MessageSender,
): Promise<ExtensionResponse> {
  const tabId = sender.tab?.id;

  // Handle non-protocol messages (e.g., autofill success notification)
  if (message.action === 'autofillSuccess') {
    pulseAutofillSuccess();
    logRequest('autofillSuccess', sender, { message: 'Autofill success pulse' });
    return {
      type: ExtensionResponseType.CLIPBOARD_CONFIRMATION,
      field: 'password',
      clearAfterSeconds: 0,
      requestId: generateRequestId(),
      timestamp: currentTimestamp(),
      protocolVersion: PROTOCOL_VERSION,
    } as ExtensionResponse;
  }

  if (message.action === 'scheduleClipboardClear') {
    const rawSeconds = (message as UiActionMessage).seconds;
    const seconds =
      typeof rawSeconds === 'number' && Number.isFinite(rawSeconds)
        ? Math.min(300, Math.max(5, Math.floor(rawSeconds)))
        : 45;
    scheduleBackgroundClipboardClear(seconds);
    return {
      type: ExtensionResponseType.CLIPBOARD_CONFIRMATION,
      field: 'password',
      clearAfterSeconds: seconds,
      requestId: generateRequestId(),
      timestamp: currentTimestamp(),
      protocolVersion: PROTOCOL_VERSION,
    } as ExtensionResponse;
  }

  if (message.action === 'openApp' || message.action === 'openSettings' || message.action === 'openAddItem') {
    hostShutdown = false;

    const validRoutes = ['unlock', 'newItem', 'settings', 'home'] as const;
    const requestedRoute =
      message.action === 'openSettings'
        ? 'settings'
        : message.action === 'openAddItem'
          ? 'newItem'
          : message.route && (validRoutes as readonly string[]).includes(message.route)
            ? (message.route as (typeof validRoutes)[number])
            : 'unlock';
    const focusRoute = requestedRoute as FocusAppRequest['route'];

    // Ensure we are connected before sending the encrypted FOCUS_APP request.
    if (!session.handshakeComplete) {
      if (!nativePort?.isConnected && !wsTransport?.isConnected) {
        connectToHost();
      }
      logRequest(HostRequestType.FOCUS_APP, sender, {
        level: 'warn',
        message: 'FOCUS_APP deferred — handshake not complete, host notified to connect',
        errorCode: ErrorCode.HANDSHAKE_REQUIRED,
      });
      return {
        type: ExtensionResponseType.FOCUS_APP_RESPONSE,
        focused: false,
        vaultLocked: true,
        requestId: generateRequestId(),
        timestamp: currentTimestamp(),
        protocolVersion: PROTOCOL_VERSION,
      } as ExtensionResponse;
    }

    if (!checkRateLimit(tabId, HostRequestType.FOCUS_APP, RATE_LIMITS[HostRequestType.FOCUS_APP])) {
      return {
        type: ExtensionResponseType.ERROR,
        code: ErrorCode.RATE_LIMITED,
        message: 'Too many requests. Please wait a moment and try again.',
        requestId: generateRequestId(),
        timestamp: currentTimestamp(),
        protocolVersion: PROTOCOL_VERSION,
      } as ExtensionResponse;
    }

    const focusRequest: FocusAppRequest = {
      type: HostRequestType.FOCUS_APP,
      route: focusRoute,
      ...(message.prefillUrl ? { prefillUrl: message.prefillUrl } : {}),
      ...(message.prefillTitle ? { prefillTitle: message.prefillTitle } : {}),
      requestId: generateRequestId(),
      timestamp: currentTimestamp(),
      protocolVersion: PROTOCOL_VERSION,
    };

    return sendEncryptedRequest<ExtensionResponse>(focusRequest);
  }

  if (!('type' in message)) {
    logRequest('UNKNOWN', sender, {
      level: 'warn',
      message: 'Unknown message type received',
    });
    return {
      type: ExtensionResponseType.ERROR,
      code: ErrorCode.UNKNOWN_MESSAGE_TYPE,
      message: 'Unknown UI action.',
      requestId: generateRequestId(),
      timestamp: currentTimestamp(),
      protocolVersion: PROTOCOL_VERSION,
    };
  }

  if (hostShutdown) {
    logRequest((message as HostRequest).type, sender, {
      level: 'warn',
      message: 'Request rejected — host shut down',
    });
    return {
      type: ExtensionResponseType.HOST_SHUTDOWN,
      message: 'The SecurePass Manager app has been closed. Please reopen the app to use the extension.',
      requestId: generateRequestId(),
      timestamp: currentTimestamp(),
      protocolVersion: PROTOCOL_VERSION,
    };
  }

  if (!session.handshakeComplete) {
    // Attempt to connect if not already connected
    if (!nativePort?.isConnected && !wsTransport?.isConnected) {
      connectToHost();
    }
    logRequest((message as HostRequest).type, sender, {
      level: 'warn',
      message: 'Request rejected — handshake not complete',
      errorCode: ErrorCode.HANDSHAKE_REQUIRED,
    });
    return {
      type: ExtensionResponseType.ERROR,
      code: ErrorCode.HANDSHAKE_REQUIRED,
      message: 'SecurePass Manager is not connected. Please open the app and unlock your vault.',
      requestId: generateRequestId(),
      timestamp: currentTimestamp(),
      protocolVersion: PROTOCOL_VERSION,
    };
  }

  // Rate limiting check per tab per request type
  const requestType = (message as HostRequest).type;
  const rateLimitConfig = RATE_LIMITS[requestType];
  if (rateLimitConfig && !checkRateLimit(tabId, requestType, rateLimitConfig)) {
    const suspicionResult = recordViolation(tabId);
    logRequest(requestType, sender, {
      level: 'warn',
      message: `Rate limit exceeded for ${requestType}`,
      errorCode: ErrorCode.RATE_LIMITED,
      riskLevel: suspicionResult.isSuspicious ? 'suspicious' : 'blocked',
    });

    // If this tab has become suspicious, update the badge to alert the user
    if (suspicionResult.shouldAlert) {
      setWarningBadge();
      console.warn(
        `[SecurePass] Suspicious activity detected from tab ${tabId}: ` +
        `${suspicionResult.violationCount} rate limit violations`,
      );
    }

    return {
      type: ExtensionResponseType.ERROR,
      code: ErrorCode.RATE_LIMITED,
      message: 'Too many requests. Please wait a moment and try again.',
      requestId: generateRequestId(),
      timestamp: currentTimestamp(),
      protocolVersion: PROTOCOL_VERSION,
    };
  }

  // Track request duration for audit
  const requestStart = performance.now();
  let response: ExtensionResponse;

  switch (requestType) {
    case HostRequestType.GET_MATCHING_ITEMS: {
      response = await sendEncryptedRequest<ExtensionResponse>(
        message as GetMatchingItemsRequest,
      );
      // Update badge count from the response
      if (response.type === ExtensionResponseType.MATCHING_ITEMS_RESPONSE) {
        const matching = response as MatchingItemsResponse;
        setBadgeCount(matching.items?.length ?? 0);
        updateFromHostResponse(false, matching.items?.length ?? 0);
      } else if (response.type === ExtensionResponseType.VAULT_LOCKED) {
        updateFromHostResponse(true, 0);
      } else if (response.type === ExtensionResponseType.NO_MATCH_FOUND) {
        updateFromHostResponse(false, 0);
      } else if (response.type === ExtensionResponseType.HOST_SHUTDOWN) {
        hostShutdown = true;
        resetSession();
        setIconState('locked');
        setBadgeCount(0);
      }
      break;
    }

    case HostRequestType.GET_CREDENTIALS:
      response = await sendEncryptedRequest<ExtensionResponse>(
        message as GetCredentialsRequest,
      );
      break;

    case HostRequestType.COPY_TO_CLIPBOARD:
      response = await sendEncryptedRequest<ExtensionResponse>(
        message as CopyToClipboardRequest,
      );
      break;

    case HostRequestType.LOCK_VAULT: {
      response = await sendEncryptedRequest<ExtensionResponse>(
        message as LockVaultRequest,
      );
      // Vault was explicitly locked
      updateFromHostResponse(true, 0);
      break;
    }

    case HostRequestType.CREATE_ITEM:
      response = await sendEncryptedRequest<ExtensionResponse>(
        message as CreateItemRequest,
      );
      break;

    case HostRequestType.UPDATE_ITEM:
      response = await sendEncryptedRequest<ExtensionResponse>(
        message as UpdateItemRequest,
      );
      break;

    case HostRequestType.SEARCH_ITEMS:
      response = await sendEncryptedRequest<ExtensionResponse>(
        message as SearchItemsRequest,
      );
      break;

    case HostRequestType.UPDATE_EXTENSION_SETTINGS:
      response = await sendEncryptedRequest<ExtensionResponse>(
        message as UpdateExtensionSettingsRequest,
      );
      break;

    case HostRequestType.FOCUS_APP:
      response = await sendEncryptedRequest<ExtensionResponse>(
        message as FocusAppRequest,
      );
      break;

    default:
      logRequest(requestType, sender, {
        level: 'error',
        message: `Unknown message type: ${requestType}`,
        errorCode: ErrorCode.UNKNOWN_MESSAGE_TYPE,
      });
      return {
        type: ExtensionResponseType.ERROR,
        code: ErrorCode.UNKNOWN_MESSAGE_TYPE,
        message: `Unknown message type: ${String((message as HostRequest).type)}`,
        requestId: generateRequestId(),
        timestamp: currentTimestamp(),
        protocolVersion: PROTOCOL_VERSION,
      };
  }

  // Audit trail: log successful request with duration
  const durationMs = Math.round(performance.now() - requestStart);
  const responseType = response.type;
  const errorCode = response.type === ExtensionResponseType.ERROR
    ? (response as { code?: string }).code
    : undefined;

  logRequest(requestType, sender, {
    message: `${requestType} → ${responseType}`,
    durationMs,
    errorCode,
    level: errorCode ? 'warn' : 'info',
  });

  // If the request succeeded for a previously suspicious tab, reduce suspicion
  if (tabId !== undefined && !errorCode) {
    clearTabSuspicion(tabId);
  }

  return response;
}

// ---------------------------------------------------------------------------
// Extension lifecycle
// ---------------------------------------------------------------------------

/**
 * Attempt to restore session credentials from chrome.storage.session on
 * service worker wake. This is best-effort — the session key material
 * (aesKey, hmacKey) cannot be serialized, so a new handshake is still
 * required. However, restoring session ID enables better logging and
 * continuity across service worker restarts.
 */
async function onStartup(): Promise<void> {
  hostShutdown = false;

  // Try to restore any previously stored session credentials
  try {
    const stored = await getSessionCredentials();
    if (stored.sessionId) {
      session.sessionId = stored.sessionId;
      session.sessionToken = stored.sessionToken ?? null;
    }
  } catch {
    // Non-critical; proceed with fresh connection
  }

  connectToHost();
}

// Connect on service worker startup (reset shutdown state)
onStartup();

// Reconnect when the service worker wakes up (Manifest V3 service workers
// can be terminated and restarted by the browser)
chrome.runtime.onStartup.addListener(() => {
  hostShutdown = false;
  connectToHost();
});
