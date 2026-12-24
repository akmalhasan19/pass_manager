/**
 * Native Messaging Protocol definitions for SecurePass Manager Browser Extension.
 *
 * This protocol governs all communication between the browser extension
 * (Chrome, Firefox, Edge) and the Electron host application via Native Messaging.
 *
 * SECURITY INVARIANTS:
 * - Every message MUST include `requestId` (UUID) for tracing and correlation.
 * - Every message MUST include `timestamp` (Unix ms) to prevent replay attacks.
 * - Messages with timestamps older than PROTOCOL_MAX_AGE_MS are rejected.
 * - Credential data is NEVER sent in plaintext; only encrypted blobs.
 */

// ---------------------------------------------------------------------------
// Protocol constants
// ---------------------------------------------------------------------------

/** Current protocol version. Bump on breaking changes. */
export const PROTOCOL_VERSION = 1;

/** Maximum allowed age of a message in milliseconds (5 minutes). */
export const PROTOCOL_MAX_AGE_MS = 5 * 60 * 1000;

/** Maximum number of items returned in a single GET_MATCHING_ITEMS response. */
export const PROTOCOL_MAX_MATCHING_ITEMS = 50;

// ---------------------------------------------------------------------------
// Message type enums
// ---------------------------------------------------------------------------

/** Messages sent from the browser extension TO the Electron host. */
export enum HostRequestType {
  GET_CREDENTIALS = 'GET_CREDENTIALS',
  GET_MATCHING_ITEMS = 'GET_MATCHING_ITEMS',
  COPY_TO_CLIPBOARD = 'COPY_TO_CLIPBOARD',
  LOCK_VAULT = 'LOCK_VAULT',
  CREATE_ITEM = 'CREATE_ITEM',
  UPDATE_ITEM = 'UPDATE_ITEM',
  SEARCH_ITEMS = 'SEARCH_ITEMS',
  UPDATE_EXTENSION_SETTINGS = 'UPDATE_EXTENSION_SETTINGS',
  FOCUS_APP = 'FOCUS_APP',
  LIST_CARDS = 'LIST_CARDS',
  GET_CARD_DETAILS = 'GET_CARD_DETAILS',
  GET_ITEM_CUSTOM_FIELDS = 'GET_ITEM_CUSTOM_FIELDS',
}

/** Messages sent from the Electron host TO the browser extension. */
export enum ExtensionResponseType {
  CREDENTIALS_RESPONSE = 'CREDENTIALS_RESPONSE',
  MATCHING_ITEMS_RESPONSE = 'MATCHING_ITEMS_RESPONSE',
  NO_MATCH_FOUND = 'NO_MATCH_FOUND',
  VAULT_LOCKED = 'VAULT_LOCKED',
  CLIPBOARD_CONFIRMATION = 'CLIPBOARD_CONFIRMATION',
  CREATE_ITEM_RESPONSE = 'CREATE_ITEM_RESPONSE',
  UPDATE_ITEM_RESPONSE = 'UPDATE_ITEM_RESPONSE',
  SEARCH_ITEMS_RESPONSE = 'SEARCH_ITEMS_RESPONSE',
  EXTENSION_SETTINGS_RESPONSE = 'EXTENSION_SETTINGS_RESPONSE',
  FOCUS_APP_RESPONSE = 'FOCUS_APP_RESPONSE',
  CARDS_LIST_RESPONSE = 'CARDS_LIST_RESPONSE',
  CARD_DETAILS_RESPONSE = 'CARD_DETAILS_RESPONSE',
  ITEM_CUSTOM_FIELDS_RESPONSE = 'ITEM_CUSTOM_FIELDS_RESPONSE',
  HOST_SHUTDOWN = 'HOST_SHUTDOWN',
  ERROR = 'ERROR',
}

// ---------------------------------------------------------------------------
// Base message interfaces
// ---------------------------------------------------------------------------

/**
 * Base interface for ALL messages in the protocol.
 * Both request and response messages extend this.
 */
export interface ProtocolMessage {
  /** Unique identifier for tracing and request-response correlation. */
  requestId: string;

  /** Unix timestamp in milliseconds when the message was created. */
  timestamp: number;

  /** Protocol version used by the sender. */
  protocolVersion: number;
}

// ---------------------------------------------------------------------------
// Extension → Host request payloads
// ---------------------------------------------------------------------------

/**
 * Request a single credential by its item ID.
 * The host returns the decrypted credential or an error.
 */
export interface GetCredentialsRequest extends ProtocolMessage {
  type: HostRequestType.GET_CREDENTIALS;

  /** The vault item ID to retrieve. */
  itemId: string;

  /**
   * Whether to also return the TOTP code for this item.
   * If true and the item has OTP configured, the response includes `otpCode`.
   */
  includeOtp?: boolean;
}

/**
 * Request matching credentials for a given URL/domain.
 * Used by autofill to find relevant logins for the current page.
 */
export interface GetMatchingItemsRequest extends ProtocolMessage {
  type: HostRequestType.GET_MATCHING_ITEMS;

  /**
   * The full URL of the current page (e.g. "https://github.com/login").
   * The host extracts the domain for matching against stored items.
   */
  url: string;

  /**
   * Optional domain override for cases where the URL parsing is ambiguous
   * (e.g. subdomain routing, single-page apps).
   */
  domain?: string;

  /**
   * Maximum number of items to return. Defaults to PROTOCOL_MAX_MATCHING_ITEMS.
   */
  limit?: number;
}

/**
 * Request to copy a specific field value to the system clipboard.
 * The host performs the copy and confirms success.
 */
export interface CopyToClipboardRequest extends ProtocolMessage {
  type: HostRequestType.COPY_TO_CLIPBOARD;

  /** The vault item ID whose field should be copied. */
  itemId: string;

  /** Which field to copy. */
  field: 'username' | 'password' | 'otp' | 'custom_field';

  /** Wajib saat field === 'custom_field'. Divalidasi anti-IDOR di Main Process. */
  customFieldId?: string;

  /**
   * Auto-clear timeout in seconds. After this duration the clipboard
   * is wiped. Defaults to 45 seconds.
   */
  clearAfterSeconds?: number;
}

/**
 * Request metadata-only custom field list for a single item.
 * The host returns ONLY `{ id, label, fieldType }` — never decrypted values.
 */
export interface GetItemCustomFieldsRequest extends ProtocolMessage {
  type: HostRequestType.GET_ITEM_CUSTOM_FIELDS;
  itemId: string;
}

/** Metadata-only custom field projection (zero secret). */
export interface ExtensionCustomFieldMeta {
  id: string;
  label: string;
  fieldType: 'text' | 'hidden' | 'url' | 'date';
}

/** Response to GET_ITEM_CUSTOM_FIELDS containing metadata-only fields. */
export interface ItemCustomFieldsResponse extends ProtocolMessage {
  type: ExtensionResponseType.ITEM_CUSTOM_FIELDS_RESPONSE;
  itemId: string;
  fields: ExtensionCustomFieldMeta[];
}

/**
 * Request to lock the vault immediately.
 * Used when the user clicks "Lock" in the extension or when
 * the extension detects suspicious activity.
 */
export interface LockVaultRequest extends ProtocolMessage {
  type: HostRequestType.LOCK_VAULT;
}

/**
 * Request to create a new vault item from the browser extension.
 * The password is already encrypted by the host session key, so it must not
 * be treated as plaintext by the extension.
 */
export interface CreateItemRequest extends ProtocolMessage {
  type: HostRequestType.CREATE_ITEM;
  title: string;
  username: string;
  password: string;
  url: string;
  notes?: string;
}

/**
 * Request to update the password of an existing vault item (Fase 5).
 * Sent over the encrypted session channel after the user confirms the
 * "Update password?" prompt in the content script.
 */
export interface UpdateItemRequest extends ProtocolMessage {
  type: HostRequestType.UPDATE_ITEM;
  itemId: string;
  password: string;
}

/**
 * Request a metadata-only vault search (title/username/url/tags/notes
 * via the in-memory search index). Passwords and notes content are
 * never included in the response.
 */
export interface SearchItemsRequest extends ProtocolMessage {
  type: HostRequestType.SEARCH_ITEMS;
  query: string;
  limit?: number;
}

/**
 * Request to persist browser extension preferences in the desktop app.
 */
/**
 * Request to bring the desktop app window to the foreground and optionally
 * deep-link the renderer to a route (Fase 1 — FOCUS_APP).
 * Deliberately allowed while the vault is locked so the extension's
 * "Open App" button can surface the Lock Screen; deep-link routing
 * (`newItem`/`settings`/`home`) is only pushed when unlocked.
 */
export interface FocusAppRequest extends ProtocolMessage {
  type: HostRequestType.FOCUS_APP;
  route?: 'unlock' | 'newItem' | 'settings' | 'home';
  /** Optional URL from the active browser tab (http/https only, max 2048 chars). */
  prefillUrl?: string;
  /** Optional suggested title (max 200 chars, sanitized in the main process). */
  prefillTitle?: string;
}

export interface UpdateExtensionSettingsRequest extends ProtocolMessage {
  type: HostRequestType.UPDATE_EXTENSION_SETTINGS;
  settings: {
    offerToSavePasswords: boolean;
    autoFillFormsAutomatically: boolean;
    clearClipboardAfterCopy: boolean;
    clipboardClearAfterSeconds: number;
    defaultItemClickAction: 'autofill' | 'copy-password' | 'copy-username';
    autoCopyTotpOnAutofill?: boolean;
  };
}

/**
 * Card brand detected locally from the card number IIN (Fase 3).
 */
export type CardBrand = 'visa' | 'mastercard' | 'amex' | 'jcb' | 'discover' | 'generic';

/**
 * Metadata-only projection of a vault item that holds credit-card custom
 * fields. Deliberately excludes the full card number and CVV.
 */
export interface CardSummaryMetadata {
  itemId: string;
  title: string;
  cardholderName: string;
  brand: CardBrand;
  /** Hanya 4 digit terakhir (mis. "4242"), atau "" jika nomor kartu kosong. */
  last4: string;
  /** Format tampilan aman "MM/YY" (mis. "08/28"). */
  expiryDisplay: string;
  isFavorite: boolean;
}

/**
 * Request metadata-only card summaries (Fase 3).
 */
export interface ListCardsRequest extends ProtocolMessage {
  type: HostRequestType.LIST_CARDS;
}

/**
 * Request full card details after an explicit user click (Fase 3).
 * pageUrl must be https: (or http://localhost/127.0.0.1 for local dev).
 */
export interface GetCardDetailsRequest extends ProtocolMessage {
  type: HostRequestType.GET_CARD_DETAILS;
  itemId: string;
  pageUrl: string;
}

// ---------------------------------------------------------------------------
// Host → Extension response payloads
// ---------------------------------------------------------------------------

/**
 * A single credential item returned by the host.
 * All sensitive fields are encrypted; only the extension can decrypt them
 * after a successful handshake (see Sub-Task 1.3).
 */
export interface EncryptedCredentialItem {
  /** Unique vault item ID. */
  id: string;

  /** Display title (e.g. "GitHub"). */
  title: string;

  /** Username or email. */
  username: string;

  /** AES-256-GCM encrypted password, base64-encoded. */
  passwordEncrypted: string;

  /** The URL associated with this credential. */
  url: string;

  /** Additional URLs (from custom fields with field_type = 'url'). */
  additionalUrls?: string[];

  /** The specific URL (primary or additional) that matched the active tab. */
  matchedUrl?: string;

  /** Whether this item is marked as favorite. */
  isFavorite: boolean;

  /** Optional emoji icon. */
  emoji: string | null;

  /** OTP code if requested and available. Null otherwise. */
  otpCode: string | null;

  /** Seconds remaining until the current OTP code expires. Null if no OTP. */
  otpRemainingSeconds: number | null;

  /** Number of custom fields attached to this item (metadata-only count). */
  customFieldCount?: number;
}

/**
 * Response to GET_CREDENTIALS containing a single decrypted credential.
 */
export interface CredentialsResponse extends ProtocolMessage {
  type: ExtensionResponseType.CREDENTIALS_RESPONSE;

  /** The requested credential item. */
  item: EncryptedCredentialItem;
}

/**
 * Response to GET_MATCHING_ITEMS containing multiple matching credentials.
 */
export interface MatchingItemsResponse extends ProtocolMessage {
  type: ExtensionResponseType.MATCHING_ITEMS_RESPONSE;

  /** Array of matching credential items, sorted by relevance. */
  items: EncryptedCredentialItem[];

  /** The domain that was matched against. */
  matchedDomain: string;

  /** Total number of matching items (may exceed returned count if truncated). */
  totalCount: number;
}

/**
 * Response when no credentials match the requested URL/domain.
 */
export interface NoMatchFoundResponse extends ProtocolMessage {
  type: ExtensionResponseType.NO_MATCH_FOUND;

  /** The domain that was searched. */
  searchedDomain: string;

  /** The original URL that was searched. */
  searchedUrl: string;
}

/**
 * Response when the vault is locked and cannot serve credentials.
 */
export interface VaultLockedResponse extends ProtocolMessage {
  type: ExtensionResponseType.VAULT_LOCKED;

  /** Human-readable message for display in the extension UI. */
  message: string;
}

/**
 * Response confirming that clipboard copy was successful.
 */
export interface ClipboardConfirmationResponse extends ProtocolMessage {
  type: ExtensionResponseType.CLIPBOARD_CONFIRMATION;

  /** Which field was copied. */
  field: 'username' | 'password' | 'otp' | 'custom_field';

  /** The auto-clear timeout applied (in seconds). */
  clearAfterSeconds: number;
}

/** Response confirming that a new item was created. */
export interface CreateItemResponse extends ProtocolMessage {
  type: ExtensionResponseType.CREATE_ITEM_RESPONSE;
  success: boolean;
  itemId?: string;
  message: string;
}

/** Response confirming that an existing item's password was updated. */
export interface UpdateItemResponse extends ProtocolMessage {
  type: ExtensionResponseType.UPDATE_ITEM_RESPONSE;
  success: boolean;
  itemId?: string;
  message: string;
}

/**
 * Metadata-only projection of a vault item returned by SEARCH_ITEMS.
 * Deliberately excludes password material and notes content.
 */
export interface SearchItemMetadata {
  id: string;
  title: string;
  username: string;
  url: string;
  emoji: string | null;
  isFavorite: boolean;
  hasOtp: boolean;
  /** Number of custom fields attached to this item (metadata-only count). */
  customFieldCount?: number;
}

/** Response to SEARCH_ITEMS containing metadata-only search results. */
export interface SearchItemsResponse extends ProtocolMessage {
  type: ExtensionResponseType.SEARCH_ITEMS_RESPONSE;
  items: SearchItemMetadata[];
  totalCount: number;
}

/** Response confirming browser extension preferences were synced. */
export interface ExtensionSettingsResponse extends ProtocolMessage {
  type: ExtensionResponseType.EXTENSION_SETTINGS_RESPONSE;
  success: boolean;
  settings: {
    offerToSavePasswords: boolean;
    autoFillFormsAutomatically: boolean;
    clearClipboardAfterCopy: boolean;
    clipboardClearAfterSeconds: number;
    defaultItemClickAction: 'autofill' | 'copy-password' | 'copy-username';
    autoCopyTotpOnAutofill?: boolean;
  };
  message: string;
}

/** Response confirming the desktop app window was focused (Fase 1 — FOCUS_APP). */
export interface FocusAppResponse extends ProtocolMessage {
  type: ExtensionResponseType.FOCUS_APP_RESPONSE;
  focused: boolean;
  /** True when the vault is locked (the app shows its Lock Screen). */
  vaultLocked: boolean;
}

/**
 * Response to LIST_CARDS containing metadata-only card summaries.
 */
export interface CardsListResponse extends ProtocolMessage {
  type: ExtensionResponseType.CARDS_LIST_RESPONSE;
  cards: CardSummaryMetadata[];
}

/**
 * Response to GET_CARD_DETAILS containing the card fields decrypted
 * transiently in the main process (sent only over the encrypted session).
 */
export interface CardDetailsResponse extends ProtocolMessage {
  type: ExtensionResponseType.CARD_DETAILS_RESPONSE;
  itemId: string;
  cardholderName: string;
  cardNumber: string;
  expMonth: string;
  expYear: string;
  cvv: string;
  brand: CardBrand;
  expiryDisplay: string;
}

/**
 * Generic error response from the host.
 */
export interface ErrorResponse extends ProtocolMessage {
  type: ExtensionResponseType.ERROR;

  /** Machine-readable error code. */
  code: ErrorCode;

  /** Human-readable error message. */
  message: string;

  /** Optional additional context for debugging. */
  details?: Record<string, unknown>;
}

/**
 * Notification sent from the host when it is shutting down.
 * The extension should treat this as a graceful disconnect.
 */
export interface HostShutdownResponse extends ProtocolMessage {
  type: ExtensionResponseType.HOST_SHUTDOWN;

  /** Human-readable shutdown reason. */
  message: string;
}

// ---------------------------------------------------------------------------
// Error codes
// ---------------------------------------------------------------------------

/** Standardized error codes for protocol-level errors. */
export enum ErrorCode {
  /** The request could not be parsed (malformed JSON, missing fields). */
  INVALID_MESSAGE = 'INVALID_MESSAGE',

  /** The message type is not recognized. */
  UNKNOWN_MESSAGE_TYPE = 'UNKNOWN_MESSAGE_TYPE',

  /** The protocol version is not supported by the host. */
  UNSUPPORTED_PROTOCOL_VERSION = 'UNSUPPORTED_PROTOCOL_VERSION',

  /** The message timestamp is too old (> PROTOCOL_MAX_AGE_MS). */
  TIMESTAMP_EXPIRED = 'TIMESTAMP_EXPIRED',

  /** The request ID has already been used (replay attack detected). */
  DUPLICATE_REQUEST_ID = 'DUPLICATE_REQUEST_ID',

  /** The vault is locked. User must unlock before requesting credentials. */
  VAULT_LOCKED = 'VAULT_LOCKED',

  /** The requested item does not exist in the vault. */
  ITEM_NOT_FOUND = 'ITEM_NOT_FOUND',

  /** The requested item has no password field. */
  NO_PASSWORD = 'NO_PASSWORD',

  /** The requested item has no OTP configured. */
  NO_OTP_CONFIGURED = 'NO_OTP_CONFIGURED',

  /** The URL/domain is invalid or could not be parsed. */
  INVALID_URL = 'INVALID_URL',

  /** The clipboard operation failed. */
  CLIPBOARD_FAILED = 'CLIPBOARD_FAILED',

  /** The host encountered an internal error. */
  INTERNAL_ERROR = 'INTERNAL_ERROR',

  /** Rate limit exceeded; too many requests in a short time window. */
  RATE_LIMITED = 'RATE_LIMITED',

  /** The extension is not authorized to access this host. */
  UNAUTHORIZED = 'UNAUTHORIZED',

  /** The handshake has not been completed. */
  HANDSHAKE_REQUIRED = 'HANDSHAKE_REQUIRED',

  /** The handshake message is invalid (bad public key, etc.). */
  INVALID_HANDSHAKE = 'INVALID_HANDSHAKE',

  /** The session token is invalid or expired. */
  INVALID_SESSION = 'INVALID_SESSION',

  /** The encrypted message could not be decrypted or verified. */
  DECRYPTION_FAILED = 'DECRYPTION_FAILED',
  PAIRING_REQUIRED = 'PAIRING_REQUIRED',
  PAIRING_REJECTED = 'PAIRING_REJECTED',
  PAIRING_TIMEOUT = 'PAIRING_TIMEOUT',
  CARD_NOT_FOUND = 'CARD_NOT_FOUND',
  CUSTOM_FIELD_NOT_FOUND = 'CUSTOM_FIELD_NOT_FOUND',
}

// ---------------------------------------------------------------------------
// Union types for type-safe message handling
// ---------------------------------------------------------------------------

/** All request message types that can be sent from the extension to the host. */
export type HostRequest =
  | GetCredentialsRequest
  | GetMatchingItemsRequest
  | CopyToClipboardRequest
  | LockVaultRequest
  | CreateItemRequest
  | UpdateItemRequest
  | SearchItemsRequest
  | UpdateExtensionSettingsRequest
  | FocusAppRequest
  | ListCardsRequest
  | GetCardDetailsRequest
  | GetItemCustomFieldsRequest;

/** All response message types that can be sent from the host to the extension. */
export type ExtensionResponse =
  | CredentialsResponse
  | MatchingItemsResponse
  | NoMatchFoundResponse
  | VaultLockedResponse
  | ClipboardConfirmationResponse
  | CreateItemResponse
  | UpdateItemResponse
  | SearchItemsResponse
  | ExtensionSettingsResponse
  | FocusAppResponse
  | CardsListResponse
  | CardDetailsResponse
  | ItemCustomFieldsResponse
  | HostShutdownResponse
  | ErrorResponse;

/** Any message in the protocol (request or response). */
export type ProtocolAnyMessage = HostRequest | ExtensionResponse;

// ---------------------------------------------------------------------------
// Helper type guards
// ---------------------------------------------------------------------------

export function isHostRequest(msg: ProtocolAnyMessage): msg is HostRequest {
  return Object.values(HostRequestType).includes((msg as HostRequest).type as HostRequestType);
}

export function isGetCredentialsRequest(msg: HostRequest): msg is GetCredentialsRequest {
  return msg.type === HostRequestType.GET_CREDENTIALS;
}

export function isGetMatchingItemsRequest(msg: HostRequest): msg is GetMatchingItemsRequest {
  return msg.type === HostRequestType.GET_MATCHING_ITEMS;
}

export function isCopyToClipboardRequest(msg: HostRequest): msg is CopyToClipboardRequest {
  return msg.type === HostRequestType.COPY_TO_CLIPBOARD;
}

export function isLockVaultRequest(msg: HostRequest): msg is LockVaultRequest {
  return msg.type === HostRequestType.LOCK_VAULT;
}

export function isCreateItemRequest(msg: HostRequest): msg is CreateItemRequest {
  return msg.type === HostRequestType.CREATE_ITEM;
}

export function isUpdateItemRequest(msg: HostRequest): msg is UpdateItemRequest {
  return msg.type === HostRequestType.UPDATE_ITEM;
}

export function isSearchItemsRequest(msg: HostRequest): msg is SearchItemsRequest {
  return msg.type === HostRequestType.SEARCH_ITEMS;
}

export function isUpdateExtensionSettingsRequest(
  msg: HostRequest,
): msg is UpdateExtensionSettingsRequest {
  return msg.type === HostRequestType.UPDATE_EXTENSION_SETTINGS;
}

export function isFocusAppRequest(msg: HostRequest): msg is FocusAppRequest {
  return msg.type === HostRequestType.FOCUS_APP;
}

export function isListCardsRequest(msg: HostRequest): msg is ListCardsRequest {
  return msg.type === HostRequestType.LIST_CARDS;
}

export function isGetCardDetailsRequest(msg: HostRequest): msg is GetCardDetailsRequest {
  return msg.type === HostRequestType.GET_CARD_DETAILS;
}

export function isGetItemCustomFieldsRequest(msg: HostRequest): msg is GetItemCustomFieldsRequest {
  return msg.type === HostRequestType.GET_ITEM_CUSTOM_FIELDS;
}

export function isExtensionResponse(msg: ProtocolAnyMessage): msg is ExtensionResponse {
  return Object.values(ExtensionResponseType).includes(
    (msg as ExtensionResponse).type as ExtensionResponseType,
  );
}

export function isCredentialsResponse(msg: ExtensionResponse): msg is CredentialsResponse {
  return msg.type === ExtensionResponseType.CREDENTIALS_RESPONSE;
}

export function isMatchingItemsResponse(msg: ExtensionResponse): msg is MatchingItemsResponse {
  return msg.type === ExtensionResponseType.MATCHING_ITEMS_RESPONSE;
}

export function isNoMatchFoundResponse(msg: ExtensionResponse): msg is NoMatchFoundResponse {
  return msg.type === ExtensionResponseType.NO_MATCH_FOUND;
}

export function isVaultLockedResponse(msg: ExtensionResponse): msg is VaultLockedResponse {
  return msg.type === ExtensionResponseType.VAULT_LOCKED;
}

export function isClipboardConfirmationResponse(
  msg: ExtensionResponse,
): msg is ClipboardConfirmationResponse {
  return msg.type === ExtensionResponseType.CLIPBOARD_CONFIRMATION;
}

export function isCreateItemResponse(msg: ExtensionResponse): msg is CreateItemResponse {
  return msg.type === ExtensionResponseType.CREATE_ITEM_RESPONSE;
}

export function isUpdateItemResponse(msg: ExtensionResponse): msg is UpdateItemResponse {
  return msg.type === ExtensionResponseType.UPDATE_ITEM_RESPONSE;
}

export function isSearchItemsResponse(msg: ExtensionResponse): msg is SearchItemsResponse {
  return msg.type === ExtensionResponseType.SEARCH_ITEMS_RESPONSE;
}

export function isExtensionSettingsResponse(
  msg: ExtensionResponse,
): msg is ExtensionSettingsResponse {
  return msg.type === ExtensionResponseType.EXTENSION_SETTINGS_RESPONSE;
}

export function isFocusAppResponse(msg: ExtensionResponse): msg is FocusAppResponse {
  return msg.type === ExtensionResponseType.FOCUS_APP_RESPONSE;
}

export function isErrorResponse(msg: ExtensionResponse): msg is ErrorResponse {
  return msg.type === ExtensionResponseType.ERROR;
}

export function isCardsListResponse(msg: ExtensionResponse): msg is CardsListResponse {
  return msg.type === ExtensionResponseType.CARDS_LIST_RESPONSE;
}

export function isCardDetailsResponse(msg: ExtensionResponse): msg is CardDetailsResponse {
  return msg.type === ExtensionResponseType.CARD_DETAILS_RESPONSE;
}

export function isItemCustomFieldsResponse(
  msg: ExtensionResponse,
): msg is ItemCustomFieldsResponse {
  return msg.type === ExtensionResponseType.ITEM_CUSTOM_FIELDS_RESPONSE;
}

export function isHostShutdownResponse(msg: ExtensionResponse): msg is HostShutdownResponse {
  return msg.type === ExtensionResponseType.HOST_SHUTDOWN;
}
