/**
 * Protocol type definitions for the browser extension.
 *
 * These types mirror the main app's protocol types so the extension can
 * send/receive messages over native messaging. They are intentionally
 * kept as plain TypeScript interfaces (no imports from the main app)
 * so the extension can be built independently.
 */

// ---------------------------------------------------------------------------
// Protocol constants
// ---------------------------------------------------------------------------

export const PROTOCOL_VERSION = 1;
export const PROTOCOL_MAX_AGE_MS = 5 * 60 * 1000;
export const PROTOCOL_MAX_MATCHING_ITEMS = 50;

// ---------------------------------------------------------------------------
// Enums
// ---------------------------------------------------------------------------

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

export enum ErrorCode {
  INVALID_MESSAGE = 'INVALID_MESSAGE',
  UNKNOWN_MESSAGE_TYPE = 'UNKNOWN_MESSAGE_TYPE',
  UNSUPPORTED_PROTOCOL_VERSION = 'UNSUPPORTED_PROTOCOL_VERSION',
  TIMESTAMP_EXPIRED = 'TIMESTAMP_EXPIRED',
  DUPLICATE_REQUEST_ID = 'DUPLICATE_REQUEST_ID',
  VAULT_LOCKED = 'VAULT_LOCKED',
  ITEM_NOT_FOUND = 'ITEM_NOT_FOUND',
  NO_PASSWORD = 'NO_PASSWORD',
  NO_OTP_CONFIGURED = 'NO_OTP_CONFIGURED',
  INVALID_URL = 'INVALID_URL',
  CLIPBOARD_FAILED = 'CLIPBOARD_FAILED',
  INTERNAL_ERROR = 'INTERNAL_ERROR',
  RATE_LIMITED = 'RATE_LIMITED',
  UNAUTHORIZED = 'UNAUTHORIZED',
  HANDSHAKE_REQUIRED = 'HANDSHAKE_REQUIRED',
  INVALID_HANDSHAKE = 'INVALID_HANDSHAKE',
  INVALID_SESSION = 'INVALID_SESSION',
  DECRYPTION_FAILED = 'DECRYPTION_FAILED',
  PAIRING_REQUIRED = 'PAIRING_REQUIRED',
  PAIRING_REJECTED = 'PAIRING_REJECTED',
  PAIRING_TIMEOUT = 'PAIRING_TIMEOUT',
  CARD_NOT_FOUND = 'CARD_NOT_FOUND',
  CUSTOM_FIELD_NOT_FOUND = 'CUSTOM_FIELD_NOT_FOUND',
}

// ---------------------------------------------------------------------------
// Base message
// ---------------------------------------------------------------------------

export interface ProtocolMessage {
  requestId: string;
  timestamp: number;
  protocolVersion: number;
}

// ---------------------------------------------------------------------------
// Request payloads (extension → host)
// ---------------------------------------------------------------------------

export interface GetCredentialsRequest extends ProtocolMessage {
  type: HostRequestType.GET_CREDENTIALS;
  itemId: string;
  includeOtp?: boolean;
}

export interface GetMatchingItemsRequest extends ProtocolMessage {
  type: HostRequestType.GET_MATCHING_ITEMS;
  url: string;
  domain?: string;
  limit?: number;
}

export interface CopyToClipboardRequest extends ProtocolMessage {
  type: HostRequestType.COPY_TO_CLIPBOARD;
  itemId: string;
  field: 'username' | 'password' | 'otp' | 'custom_field';
  /** Required when field === 'custom_field'. Validated anti-IDOR by the host. */
  customFieldId?: string;
  clearAfterSeconds?: number;
}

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

export interface ItemCustomFieldsResponse extends ProtocolMessage {
  type: ExtensionResponseType.ITEM_CUSTOM_FIELDS_RESPONSE;
  itemId: string;
  fields: ExtensionCustomFieldMeta[];
}

export interface LockVaultRequest extends ProtocolMessage {
  type: HostRequestType.LOCK_VAULT;
}

export interface CreateItemRequest extends ProtocolMessage {
  type: HostRequestType.CREATE_ITEM;
  title: string;
  username: string;
  password: string;
  url: string;
  notes?: string;
}

export interface UpdateItemRequest extends ProtocolMessage {
  type: HostRequestType.UPDATE_ITEM;
  itemId: string;
  password: string;
}

export interface SearchItemsRequest extends ProtocolMessage {
  type: HostRequestType.SEARCH_ITEMS;
  query: string;
  limit?: number;
}

export interface FocusAppRequest extends ProtocolMessage {
  type: HostRequestType.FOCUS_APP;
  route?: 'unlock' | 'newItem' | 'settings' | 'home';
  prefillUrl?: string;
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

export type CardBrand = 'visa' | 'mastercard' | 'amex' | 'jcb' | 'discover' | 'generic';

export interface CardSummaryMetadata {
  itemId: string;
  title: string;
  cardholderName: string;
  brand: CardBrand;
  last4: string;
  expiryDisplay: string;
  isFavorite: boolean;
}

export interface ListCardsRequest extends ProtocolMessage {
  type: HostRequestType.LIST_CARDS;
}

export interface GetCardDetailsRequest extends ProtocolMessage {
  type: HostRequestType.GET_CARD_DETAILS;
  itemId: string;
  pageUrl: string;
}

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

// ---------------------------------------------------------------------------
// Response payloads (host → extension)
// ---------------------------------------------------------------------------

export interface EncryptedCredentialItem {
  id: string;
  title: string;
  username: string;
  passwordEncrypted: string;
  url: string;
  additionalUrls?: string[];
  matchedUrl?: string;
  isFavorite: boolean;
  emoji: string | null;
  otpCode: string | null;
  otpRemainingSeconds: number | null;
  customFieldCount?: number;
}

export interface CredentialsResponse extends ProtocolMessage {
  type: ExtensionResponseType.CREDENTIALS_RESPONSE;
  item: EncryptedCredentialItem;
}

export interface DecryptedCredentialsResponse extends ProtocolMessage {
  type: ExtensionResponseType.CREDENTIALS_RESPONSE;
  item: EncryptedCredentialItem & {
    /** Decrypted plaintext password (only present when host decrypts). */
    password?: string;
    /** Current TOTP code if OTP is configured and includeOtp was true. */
    otpCode?: string;
    /** Seconds until the current OTP code rotates. */
    otpRemainingSeconds?: number;
  };
}

export interface MatchingItemsResponse extends ProtocolMessage {
  type: ExtensionResponseType.MATCHING_ITEMS_RESPONSE;
  items: EncryptedCredentialItem[];
  matchedDomain: string;
  totalCount: number;
}

export interface NoMatchFoundResponse extends ProtocolMessage {
  type: ExtensionResponseType.NO_MATCH_FOUND;
  searchedDomain: string;
  searchedUrl: string;
}

export interface VaultLockedResponse extends ProtocolMessage {
  type: ExtensionResponseType.VAULT_LOCKED;
  message: string;
}

export interface ClipboardConfirmationResponse extends ProtocolMessage {
  type: ExtensionResponseType.CLIPBOARD_CONFIRMATION;
  field: 'username' | 'password' | 'otp' | 'custom_field';
  clearAfterSeconds: number;
}

export interface CardsListResponse extends ProtocolMessage {
  type: ExtensionResponseType.CARDS_LIST_RESPONSE;
  cards: CardSummaryMetadata[];
}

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

export interface ErrorResponse extends ProtocolMessage {
  type: ExtensionResponseType.ERROR;
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export interface CreateItemResponse extends ProtocolMessage {
  type: ExtensionResponseType.CREATE_ITEM_RESPONSE;
  success: boolean;
  itemId?: string;
  message: string;
}

export interface UpdateItemResponse extends ProtocolMessage {
  type: ExtensionResponseType.UPDATE_ITEM_RESPONSE;
  success: boolean;
  itemId?: string;
  message: string;
}

export interface SearchItemMetadata {
  id: string;
  title: string;
  username: string;
  url: string;
  emoji: string | null;
  isFavorite: boolean;
  hasOtp: boolean;
  customFieldCount?: number;
}

export interface SearchItemsResponse extends ProtocolMessage {
  type: ExtensionResponseType.SEARCH_ITEMS_RESPONSE;
  items: SearchItemMetadata[];
  totalCount: number;
}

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

export interface FocusAppResponse extends ProtocolMessage {
  type: ExtensionResponseType.FOCUS_APP_RESPONSE;
  focused: boolean;
  vaultLocked: boolean;
}

export interface HostShutdownResponse extends ProtocolMessage {
  type: ExtensionResponseType.HOST_SHUTDOWN;
  message: string;
}

export type ExtensionResponse =
  | CredentialsResponse
  | DecryptedCredentialsResponse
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

// ---------------------------------------------------------------------------
// Handshake types
// ---------------------------------------------------------------------------

export enum HandshakeMessageType {
  HANDSHAKE_INIT = 'HANDSHAKE_INIT',
  HANDSHAKE_COMPLETE = 'HANDSHAKE_COMPLETE',
  ENCRYPTED_REQUEST = 'ENCRYPTED_REQUEST',
  ENCRYPTED_RESPONSE = 'ENCRYPTED_RESPONSE',
  TOKEN_REFRESH = 'TOKEN_REFRESH',
  TOKEN_REFRESHED = 'TOKEN_REFRESHED',
}

export interface HandshakeMessage {
  requestId: string;
  timestamp: number;
  protocolVersion: number;
  type: HandshakeMessageType;
}

export interface HandshakeInitMessage extends HandshakeMessage {
  type: HandshakeMessageType.HANDSHAKE_INIT;
  publicKey: string;
}

export interface HandshakeCompleteMessage extends HandshakeMessage {
  type: HandshakeMessageType.HANDSHAKE_COMPLETE;
  publicKey: string;
  sessionToken: string;
  sessionId: string;
}

export interface EncryptedMessageEnvelope {
  type:
    | HandshakeMessageType.ENCRYPTED_REQUEST
    | HandshakeMessageType.ENCRYPTED_RESPONSE;
  sessionId: string;
  signature: string;
  nonce: string;
  authTag: string;
  ciphertext: string;
  /** Required on WebSocket envelopes (additive, v0.13.0). */
  sessionToken?: string;
}

export interface TokenRefreshMessage extends HandshakeMessage {
  type: HandshakeMessageType.TOKEN_REFRESH;
  sessionToken: string;
}

export interface TokenRefreshedMessage extends HandshakeMessage {
  type: HandshakeMessageType.TOKEN_REFRESHED;
  sessionToken: string;
  sessionId: string;
}

export type AnyHandshakeMessage =
  | HandshakeInitMessage
  | HandshakeCompleteMessage
  | TokenRefreshMessage
  | TokenRefreshedMessage;

export type AnyProtocolMessage = AnyHandshakeMessage | EncryptedMessageEnvelope;

// ---------------------------------------------------------------------------
// WebSocket pairing protocol (additive, v0.13.0)
// ---------------------------------------------------------------------------

export const WS_PROTOCOL_VERSION = 1;
export const WS_DISCOVERY_PATH = '/ws-config';

export enum WsMessageType {
  WS_HELLO = 'WS_HELLO',
  WS_PAIRING_PENDING = 'WS_PAIRING_PENDING',
  WS_HANDSHAKE_COMPLETE = 'WS_HANDSHAKE_COMPLETE',
  WS_PAIRING_REJECTED = 'WS_PAIRING_REJECTED',
  WS_PAIRING_TIMEOUT = 'WS_PAIRING_TIMEOUT',
  WS_ERROR = 'WS_ERROR',
}

export interface WsDiscoveryConfig {
  wsPort: number;
  challengeNonce: string;
  expiresInMs: number;
  protocolVersion: number;
}

export interface WsHelloMessage {
  type: WsMessageType.WS_HELLO;
  extensionId: string;
  browser: string;
  identityPublicKey: string;
  signature: string;
  ecdhPublicKey: string;
  challengeNonce: string;
}

export interface WsPairingPendingMessage {
  type: WsMessageType.WS_PAIRING_PENDING;
  pairingId: string;
  sasCode: string;
  expiresInMs: number;
  protocolVersion: number;
  timestamp: number;
}

export interface WsHandshakeCompleteMessage {
  type: WsMessageType.WS_HANDSHAKE_COMPLETE;
  hostEcdhPublicKey: string;
  sessionId: string;
  sessionToken: string;
  protocolVersion: number;
  timestamp: number;
}

export interface WsPairingRejectedMessage {
  type: WsMessageType.WS_PAIRING_REJECTED | WsMessageType.WS_PAIRING_TIMEOUT;
  pairingId?: string;
  reason: string;
  protocolVersion: number;
  timestamp: number;
}

export interface WsErrorMessage {
  type: WsMessageType.WS_ERROR;
  code: string;
  message: string;
  protocolVersion: number;
  timestamp: number;
}
