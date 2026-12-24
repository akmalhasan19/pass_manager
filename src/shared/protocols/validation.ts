/**
 * Validation utilities for the Native Messaging Protocol.
 *
 * These functions validate incoming messages against the protocol schema,
 * rejecting malformed or suspicious payloads before they reach business logic.
 *
 * SECURITY NOTES:
 * - All validation is performed on the host side (Electron main process).
 * - Validation is strict: unknown properties, missing fields, and type mismatches
 *   result in immediate rejection.
 * - Timestamp validation prevents replay attacks; request ID dedup prevents
 *   message replay within the session.
 */

import {
  PROTOCOL_VERSION,
  PROTOCOL_MAX_AGE_MS,
  PROTOCOL_MAX_MATCHING_ITEMS,
  HostRequestType,
  ExtensionResponseType,
  ErrorCode,
  type ProtocolMessage,
  type HostRequest,
  type ExtensionResponse,
  type GetCredentialsRequest,
  type GetMatchingItemsRequest,
  type CopyToClipboardRequest,
  type LockVaultRequest,
  type CreateItemRequest,
  type UpdateItemRequest,
  type SearchItemsRequest,
  type CredentialsResponse,
  type MatchingItemsResponse,
  type NoMatchFoundResponse,
  type VaultLockedResponse,
  type ClipboardConfirmationResponse,
  type CreateItemResponse,
  type UpdateItemResponse,
  type SearchItemsResponse,
  type FocusAppRequest,
  type FocusAppResponse,
  type ListCardsRequest,
  type GetCardDetailsRequest,
  type GetItemCustomFieldsRequest,
  type ItemCustomFieldsResponse,
  type ExtensionCustomFieldMeta,
  type ErrorResponse,
} from './nativeMessaging';

import {
  HandshakeMessageType,
  type HandshakeInitMessage,
  type HandshakeCompleteMessage,
  type EncryptedMessageEnvelope,
  type TokenRefreshMessage,
} from './handshake';

import { ALLOWED_EXTENSION_IDS, EXTENSION_ORIGIN_PREFIXES, EXTENSION_ERRORS } from '../constants';
import { isAllowedCardPageUrl } from '../validation';

export { isAllowedCardPageUrl };

// ---------------------------------------------------------------------------
// Validation result types
// ---------------------------------------------------------------------------

export interface ValidationError {
  code: ErrorCode;
  message: string;
  field?: string;
}

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: ValidationError };

// ---------------------------------------------------------------------------
// Primitive validators
// ---------------------------------------------------------------------------

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isValidTimestamp(value: unknown): value is number {
  return isNonNegativeInteger(value) && value <= Date.now() + 60_000;
}

function isValidUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Base message validation
// ---------------------------------------------------------------------------

function validateBaseMessage(data: unknown): ValidationResult<ProtocolMessage> {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_MESSAGE,
        message: 'Message must be a non-null JSON object.',
      },
    };
  }

  const obj = data as Record<string, unknown>;

  if (!isNonEmptyString(obj.requestId)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_MESSAGE,
        message: 'Missing or invalid "requestId" field.',
        field: 'requestId',
      },
    };
  }

  if (!isValidTimestamp(obj.timestamp)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.TIMESTAMP_EXPIRED,
        message: 'Missing or invalid "timestamp" field.',
        field: 'timestamp',
      },
    };
  }

  if (typeof obj.protocolVersion !== 'number' || obj.protocolVersion < 1) {
    return {
      ok: false,
      error: {
        code: ErrorCode.UNSUPPORTED_PROTOCOL_VERSION,
        message: `Unsupported protocol version: ${obj.protocolVersion}.`,
        field: 'protocolVersion',
      },
    };
  }

  return {
    ok: true,
    value: {
      requestId: obj.requestId,
      timestamp: obj.timestamp,
      protocolVersion: obj.protocolVersion,
    },
  };
}

// ---------------------------------------------------------------------------
// Timestamp freshness check
// ---------------------------------------------------------------------------

export function isTimestampFresh(timestamp: number): boolean {
  const age = Date.now() - timestamp;
  return age >= 0 && age <= PROTOCOL_MAX_AGE_MS;
}

// ---------------------------------------------------------------------------
// Request validators (Extension → Host)
// ---------------------------------------------------------------------------

function validateGetCredentialsRequest(
  base: ProtocolMessage,
  raw: Record<string, unknown>,
): ValidationResult<GetCredentialsRequest> {
  if (!isNonEmptyString(raw.itemId)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_MESSAGE,
        message: 'Missing or invalid "itemId" field.',
        field: 'itemId',
      },
    };
  }

  return {
    ok: true,
    value: {
      ...base,
      type: HostRequestType.GET_CREDENTIALS,
      itemId: raw.itemId,
      includeOtp: typeof raw.includeOtp === 'boolean' ? raw.includeOtp : undefined,
    },
  };
}

function validateGetMatchingItemsRequest(
  base: ProtocolMessage,
  raw: Record<string, unknown>,
): ValidationResult<GetMatchingItemsRequest> {
  if (!isNonEmptyString(raw.url)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_MESSAGE,
        message: 'Missing or invalid "url" field.',
        field: 'url',
      },
    };
  }

  if (!isValidUrl(raw.url)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_URL,
        message: 'URL must use http: or https: protocol.',
        field: 'url',
      },
    };
  }

  const limit =
    typeof raw.limit === 'number' && raw.limit > 0
      ? Math.min(raw.limit, PROTOCOL_MAX_MATCHING_ITEMS)
      : PROTOCOL_MAX_MATCHING_ITEMS;

  return {
    ok: true,
    value: {
      ...base,
      type: HostRequestType.GET_MATCHING_ITEMS,
      url: raw.url,
      domain: typeof raw.domain === 'string' && raw.domain.length > 0 ? raw.domain : undefined,
      limit,
    },
  };
}

function validateCopyToClipboardRequest(
  base: ProtocolMessage,
  raw: Record<string, unknown>,
): ValidationResult<CopyToClipboardRequest> {
  if (!isNonEmptyString(raw.itemId)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_MESSAGE,
        message: 'Missing or invalid "itemId" field.',
        field: 'itemId',
      },
    };
  }

  const validFields = ['username', 'password', 'otp', 'custom_field'] as const;
  if (!validFields.includes(raw.field as (typeof validFields)[number])) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_MESSAGE,
        message:
          'Missing or invalid "field" value. Must be "username", "password", "otp", or "custom_field".',
        field: 'field',
      },
    };
  }

  const field = raw.field as 'username' | 'password' | 'otp' | 'custom_field';
  let customFieldId: string | undefined;
  if (field === 'custom_field') {
    if (
      !isNonEmptyString(raw.customFieldId) ||
      raw.customFieldId.length > 50 ||
      !/^[A-Za-z0-9_-]+$/.test(raw.customFieldId)
    ) {
      return {
        ok: false,
        error: {
          code: ErrorCode.INVALID_MESSAGE,
          message: 'Missing or invalid "customFieldId" field for custom_field copy.',
          field: 'customFieldId',
        },
      };
    }
    customFieldId = raw.customFieldId;
  }

  const clearAfterSeconds =
    typeof raw.clearAfterSeconds === 'number' && raw.clearAfterSeconds > 0
      ? Math.min(raw.clearAfterSeconds, 300)
      : 45;

  return {
    ok: true,
    value: {
      ...base,
      type: HostRequestType.COPY_TO_CLIPBOARD,
      itemId: raw.itemId,
      field,
      ...(customFieldId !== undefined ? { customFieldId } : {}),
      clearAfterSeconds,
    },
  };
}

function validateGetItemCustomFieldsRequest(
  base: ProtocolMessage,
  raw: Record<string, unknown>,
): ValidationResult<GetItemCustomFieldsRequest> {
  if (!isNonEmptyString(raw.itemId)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_MESSAGE,
        message: 'Missing or invalid "itemId" field.',
        field: 'itemId',
      },
    };
  }

  if (raw.itemId.length > 50 || !/^[A-Za-z0-9_-]+$/.test(raw.itemId)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_MESSAGE,
        message: 'Invalid "itemId" format.',
        field: 'itemId',
      },
    };
  }

  return {
    ok: true,
    value: {
      ...base,
      type: HostRequestType.GET_ITEM_CUSTOM_FIELDS,
      itemId: raw.itemId,
    },
  };
}

function validateLockVaultRequest(base: ProtocolMessage): ValidationResult<LockVaultRequest> {
  return {
    ok: true,
    value: {
      ...base,
      type: HostRequestType.LOCK_VAULT,
    },
  };
}

function validateCreateItemRequest(
  base: ProtocolMessage,
  raw: Record<string, unknown>,
): ValidationResult<CreateItemRequest> {
  if (!isNonEmptyString(raw.title)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_MESSAGE,
        message: 'Missing or invalid "title" field.',
        field: 'title',
      },
    };
  }

  if (!isNonEmptyString(raw.password)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_MESSAGE,
        message: 'Missing or invalid "password" field.',
        field: 'password',
      },
    };
  }

  if (!isNonEmptyString(raw.url)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_MESSAGE,
        message: 'Missing or invalid "url" field.',
        field: 'url',
      },
    };
  }

  if (!isValidUrl(raw.url)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_URL,
        message: 'URL must use http: or https: protocol.',
        field: 'url',
      },
    };
  }

  const username = typeof raw.username === 'string' ? raw.username : '';

  return {
    ok: true,
    value: {
      ...base,
      type: HostRequestType.CREATE_ITEM,
      title: raw.title,
      username,
      password: raw.password,
      url: raw.url,
      notes: typeof raw.notes === 'string' ? raw.notes : undefined,
    },
  };
}

function validateUpdateItemRequest(
  base: ProtocolMessage,
  raw: Record<string, unknown>,
): ValidationResult<UpdateItemRequest> {
  if (!isNonEmptyString(raw.itemId)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_MESSAGE,
        message: 'Missing or invalid "itemId" field.',
        field: 'itemId',
      },
    };
  }

  if (!isNonEmptyString(raw.password)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_MESSAGE,
        message: 'Missing or invalid "password" field.',
        field: 'password',
      },
    };
  }

  return {
    ok: true,
    value: {
      ...base,
      type: HostRequestType.UPDATE_ITEM,
      itemId: raw.itemId,
      password: raw.password,
    },
  };
}

export const FOCUS_APP_MAX_PREFILL_URL_LENGTH = 2048;
export const FOCUS_APP_MAX_PREFILL_TITLE_LENGTH = 200;
export const FOCUS_APP_ROUTES = ['unlock', 'newItem', 'settings', 'home'] as const;

/**
 * Validate a FOCUS_APP request (Fase 1). `route` must be one of the known
 * deep-link routes; `prefillUrl` must be http/https and ≤ 2048 chars
 * (rejects `javascript:`/`data:`/`file:`/`chrome:`); `prefillTitle` ≤ 200 chars.
 */
export function validateFocusAppRequest(
  base: ProtocolMessage,
  raw: Record<string, unknown>,
): ValidationResult<FocusAppRequest> {
  let route: FocusAppRequest['route'];
  if (raw.route !== undefined) {
    if (
      typeof raw.route !== 'string' ||
      !(FOCUS_APP_ROUTES as readonly string[]).includes(raw.route)
    ) {
      return {
        ok: false,
        error: {
          code: ErrorCode.INVALID_MESSAGE,
          message: 'Missing or invalid "route" value.',
          field: 'route',
        },
      };
    }
    route = raw.route as FocusAppRequest['route'];
  }

  let prefillUrl: string | undefined;
  if (raw.prefillUrl !== undefined) {
    if (
      typeof raw.prefillUrl !== 'string' ||
      raw.prefillUrl.length > FOCUS_APP_MAX_PREFILL_URL_LENGTH
    ) {
      return {
        ok: false,
        error: {
          code: ErrorCode.INVALID_MESSAGE,
          message: `"prefillUrl" must be a string of at most ${FOCUS_APP_MAX_PREFILL_URL_LENGTH} characters.`,
          field: 'prefillUrl',
        },
      };
    }
    if (!isValidUrl(raw.prefillUrl)) {
      return {
        ok: false,
        error: {
          code: ErrorCode.INVALID_URL,
          message: 'prefillUrl must use http: or https: protocol.',
          field: 'prefillUrl',
        },
      };
    }
    prefillUrl = raw.prefillUrl;
  }

  let prefillTitle: string | undefined;
  if (raw.prefillTitle !== undefined) {
    if (
      typeof raw.prefillTitle !== 'string' ||
      raw.prefillTitle.length > FOCUS_APP_MAX_PREFILL_TITLE_LENGTH
    ) {
      return {
        ok: false,
        error: {
          code: ErrorCode.INVALID_MESSAGE,
          message: `"prefillTitle" must be a string of at most ${FOCUS_APP_MAX_PREFILL_TITLE_LENGTH} characters.`,
          field: 'prefillTitle',
        },
      };
    }
    prefillTitle = raw.prefillTitle;
  }

  return {
    ok: true,
    value: {
      ...base,
      type: HostRequestType.FOCUS_APP,
      route,
      prefillUrl,
      prefillTitle,
    },
  };
}

function validateFocusAppResponse(
  base: ProtocolMessage,
  raw: Record<string, unknown>,
): ValidationResult<FocusAppResponse> {
  if (typeof raw.focused !== 'boolean' || typeof raw.vaultLocked !== 'boolean') {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_MESSAGE,
        message: 'Missing or invalid "focused"/"vaultLocked" field.',
      },
    };
  }

  return {
    ok: true,
    value: {
      ...base,
      type: ExtensionResponseType.FOCUS_APP_RESPONSE,
      focused: raw.focused,
      vaultLocked: raw.vaultLocked,
    },
  };
}

function validateSearchItemsRequest(
  base: ProtocolMessage,
  raw: Record<string, unknown>,
): ValidationResult<SearchItemsRequest> {
  if (typeof raw.query !== 'string') {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_MESSAGE,
        message: 'Missing or invalid "query" field.',
        field: 'query',
      },
    };
  }

  const limit =
    typeof raw.limit === 'number' && raw.limit > 0
      ? Math.min(Math.trunc(raw.limit), PROTOCOL_MAX_MATCHING_ITEMS)
      : PROTOCOL_MAX_MATCHING_ITEMS;

  return {
    ok: true,
    value: {
      ...base,
      type: HostRequestType.SEARCH_ITEMS,
      query: raw.query,
      limit,
    },
  };
}

// ---------------------------------------------------------------------------
// Credit card request validators (Fase 3)
// ---------------------------------------------------------------------------

const CARD_ITEM_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const CARD_PAGE_URL_MAX_LENGTH = 2048;

function hasOnlyKeys(raw: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(raw).every((key) => allowed.includes(key));
}

/**
 * Validate a LIST_CARDS request. Strict: no unexpected fields are allowed.
 */
export function validateListCardsRequest(
  base: ProtocolMessage,
  raw: Record<string, unknown>,
): ValidationResult<ListCardsRequest> {
  if (!hasOnlyKeys(raw, ['requestId', 'timestamp', 'protocolVersion', 'type'])) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_MESSAGE,
        message: 'Unexpected field in LIST_CARDS request.',
      },
    };
  }

  return {
    ok: true,
    value: {
      ...base,
      type: HostRequestType.LIST_CARDS,
    },
  };
}

/**
 * Validate a GET_CARD_DETAILS request. Strict itemId and HTTPS pageUrl
 * (localhost HTTP allowed for local dev/test).
 */
export function validateGetCardDetailsRequest(
  base: ProtocolMessage,
  raw: Record<string, unknown>,
): ValidationResult<GetCardDetailsRequest> {
  if (
    !hasOnlyKeys(raw, ['requestId', 'timestamp', 'protocolVersion', 'type', 'itemId', 'pageUrl'])
  ) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_MESSAGE,
        message: 'Unexpected field in GET_CARD_DETAILS request.',
      },
    };
  }

  if (typeof raw.itemId !== 'string' || !CARD_ITEM_ID_PATTERN.test(raw.itemId)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_MESSAGE,
        message: 'Missing or invalid "itemId" field.',
        field: 'itemId',
      },
    };
  }

  if (typeof raw.pageUrl !== 'string' || raw.pageUrl.length === 0) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_MESSAGE,
        message: 'Missing or invalid "pageUrl" field.',
        field: 'pageUrl',
      },
    };
  }

  if (raw.pageUrl.length > CARD_PAGE_URL_MAX_LENGTH || raw.pageUrl.trim() !== raw.pageUrl) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_URL,
        message: `"pageUrl" must be a valid URL of at most ${CARD_PAGE_URL_MAX_LENGTH} characters.`,
        field: 'pageUrl',
      },
    };
  }

  if (!isAllowedCardPageUrl(raw.pageUrl)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_URL,
        message: 'pageUrl must use https: (http: is only allowed for localhost).',
        field: 'pageUrl',
      },
    };
  }

  return {
    ok: true,
    value: {
      ...base,
      type: HostRequestType.GET_CARD_DETAILS,
      itemId: raw.itemId,
      pageUrl: raw.pageUrl,
    },
  };
}

// ---------------------------------------------------------------------------
// Public request validator
// ---------------------------------------------------------------------------

/**
 * Validate a raw JSON-parsed message from the browser extension.
 * Returns a strongly-typed request message or a validation error.
 */
export function validateIncomingRequest(data: unknown): ValidationResult<HostRequest> {
  const baseResult = validateBaseMessage(data);
  if (!baseResult.ok) return baseResult;

  const base = baseResult.value;
  const raw = data as Record<string, unknown>;

  if (!isNonEmptyString(raw.type)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.UNKNOWN_MESSAGE_TYPE,
        message: 'Missing or invalid "type" field.',
        field: 'type',
      },
    };
  }

  const type = raw.type as string;

  switch (type) {
    case HostRequestType.GET_CREDENTIALS:
      return validateGetCredentialsRequest(base, raw);

    case HostRequestType.GET_MATCHING_ITEMS:
      return validateGetMatchingItemsRequest(base, raw);

    case HostRequestType.COPY_TO_CLIPBOARD:
      return validateCopyToClipboardRequest(base, raw);

    case HostRequestType.LOCK_VAULT:
      return validateLockVaultRequest(base);

    case HostRequestType.CREATE_ITEM:
      return validateCreateItemRequest(base, raw);

    case HostRequestType.UPDATE_ITEM:
      return validateUpdateItemRequest(base, raw);

    case HostRequestType.SEARCH_ITEMS:
      return validateSearchItemsRequest(base, raw);

    case HostRequestType.FOCUS_APP:
      return validateFocusAppRequest(base, raw);

    case HostRequestType.LIST_CARDS:
      return validateListCardsRequest(base, raw);

    case HostRequestType.GET_CARD_DETAILS:
      return validateGetCardDetailsRequest(base, raw);

    case HostRequestType.GET_ITEM_CUSTOM_FIELDS:
      return validateGetItemCustomFieldsRequest(base, raw);

    default:
      return {
        ok: false,
        error: {
          code: ErrorCode.UNKNOWN_MESSAGE_TYPE,
          message: `Unknown request type: "${type}".`,
          field: 'type',
        },
      };
  }
}

// ---------------------------------------------------------------------------
// Response validators (Host → Extension)
// ---------------------------------------------------------------------------

function validateCredentialsResponse(
  base: ProtocolMessage,
  raw: Record<string, unknown>,
): ValidationResult<CredentialsResponse> {
  if (typeof raw.item !== 'object' || raw.item === null) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_MESSAGE,
        message: 'Missing or invalid "item" field.',
        field: 'item',
      },
    };
  }

  const item = raw.item as Record<string, unknown>;

  if (
    !isNonEmptyString(item.id) ||
    !isNonEmptyString(item.title) ||
    !isNonEmptyString(item.username) ||
    !isNonEmptyString(item.passwordEncrypted) ||
    !isNonEmptyString(item.url)
  ) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_MESSAGE,
        message:
          'Credential item is missing required fields (id, title, username, passwordEncrypted, url).',
        field: 'item',
      },
    };
  }

  return {
    ok: true,
    value: {
      ...base,
      type: ExtensionResponseType.CREDENTIALS_RESPONSE,
      item: {
        id: item.id,
        title: item.title,
        username: item.username,
        passwordEncrypted: item.passwordEncrypted,
        url: item.url,
        isFavorite: typeof item.isFavorite === 'boolean' ? item.isFavorite : false,
        emoji: typeof item.emoji === 'string' ? item.emoji : null,
        otpCode: typeof item.otpCode === 'string' ? item.otpCode : null,
        otpRemainingSeconds:
          typeof item.otpRemainingSeconds === 'number' ? item.otpRemainingSeconds : null,
        additionalUrls: Array.isArray(item.additionalUrls)
          ? item.additionalUrls.filter((url): url is string => typeof url === 'string').slice(0, 10)
          : undefined,
        matchedUrl: typeof item.matchedUrl === 'string' ? item.matchedUrl : undefined,
        customFieldCount:
          typeof item.customFieldCount === 'number' &&
          Number.isInteger(item.customFieldCount) &&
          item.customFieldCount >= 0
            ? item.customFieldCount
            : undefined,
      },
    },
  };
}

function validateMatchingItemsResponse(
  base: ProtocolMessage,
  raw: Record<string, unknown>,
): ValidationResult<MatchingItemsResponse> {
  if (!Array.isArray(raw.items)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_MESSAGE,
        message: 'Missing or invalid "items" array.',
        field: 'items',
      },
    };
  }

  if (!isNonEmptyString(raw.matchedDomain)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_MESSAGE,
        message: 'Missing or invalid "matchedDomain" field.',
        field: 'matchedDomain',
      },
    };
  }

  return {
    ok: true,
    value: {
      ...base,
      type: ExtensionResponseType.MATCHING_ITEMS_RESPONSE,
      items: raw.items as MatchingItemsResponse['items'],
      matchedDomain: raw.matchedDomain,
      totalCount: typeof raw.totalCount === 'number' ? raw.totalCount : raw.items.length,
    },
  };
}

function validateNoMatchFoundResponse(
  base: ProtocolMessage,
  raw: Record<string, unknown>,
): ValidationResult<NoMatchFoundResponse> {
  if (!isNonEmptyString(raw.searchedDomain) || !isNonEmptyString(raw.searchedUrl)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_MESSAGE,
        message: 'Missing or invalid "searchedDomain" or "searchedUrl" field.',
      },
    };
  }

  return {
    ok: true,
    value: {
      ...base,
      type: ExtensionResponseType.NO_MATCH_FOUND,
      searchedDomain: raw.searchedDomain,
      searchedUrl: raw.searchedUrl,
    },
  };
}

function validateVaultLockedResponse(
  base: ProtocolMessage,
  raw: Record<string, unknown>,
): ValidationResult<VaultLockedResponse> {
  return {
    ok: true,
    value: {
      ...base,
      type: ExtensionResponseType.VAULT_LOCKED,
      message:
        typeof raw.message === 'string'
          ? raw.message
          : 'Vault is locked. Please unlock in the SecurePass app.',
    },
  };
}

function validateClipboardConfirmationResponse(
  base: ProtocolMessage,
  raw: Record<string, unknown>,
): ValidationResult<ClipboardConfirmationResponse> {
  const validFields = ['username', 'password', 'otp', 'custom_field'] as const;
  const field = raw.field as string;

  if (!validFields.includes(field as (typeof validFields)[number])) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_MESSAGE,
        message: 'Missing or invalid "field" value.',
        field: 'field',
      },
    };
  }

  return {
    ok: true,
    value: {
      ...base,
      type: ExtensionResponseType.CLIPBOARD_CONFIRMATION,
      field: field as 'username' | 'password' | 'otp' | 'custom_field',
      clearAfterSeconds: typeof raw.clearAfterSeconds === 'number' ? raw.clearAfterSeconds : 45,
    },
  };
}

function validateCreateItemResponse(
  base: ProtocolMessage,
  raw: Record<string, unknown>,
): ValidationResult<CreateItemResponse> {
  if (typeof raw.success !== 'boolean') {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_MESSAGE,
        message: 'Missing or invalid "success" field.',
        field: 'success',
      },
    };
  }

  if (!isNonEmptyString(raw.message)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_MESSAGE,
        message: 'Missing or invalid "message" field.',
        field: 'message',
      },
    };
  }

  return {
    ok: true,
    value: {
      ...base,
      type: ExtensionResponseType.CREATE_ITEM_RESPONSE,
      success: raw.success,
      itemId: typeof raw.itemId === 'string' ? raw.itemId : undefined,
      message: raw.message,
    },
  };
}

function validateUpdateItemResponse(
  base: ProtocolMessage,
  raw: Record<string, unknown>,
): ValidationResult<UpdateItemResponse> {
  if (typeof raw.success !== 'boolean') {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_MESSAGE,
        message: 'Missing or invalid "success" field.',
        field: 'success',
      },
    };
  }

  if (!isNonEmptyString(raw.message)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_MESSAGE,
        message: 'Missing or invalid "message" field.',
        field: 'message',
      },
    };
  }

  return {
    ok: true,
    value: {
      ...base,
      type: ExtensionResponseType.UPDATE_ITEM_RESPONSE,
      success: raw.success,
      itemId: typeof raw.itemId === 'string' ? raw.itemId : undefined,
      message: raw.message,
    },
  };
}

function validateSearchItemsResponse(
  base: ProtocolMessage,
  raw: Record<string, unknown>,
): ValidationResult<SearchItemsResponse> {
  if (!Array.isArray(raw.items)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_MESSAGE,
        message: 'Missing or invalid "items" array.',
        field: 'items',
      },
    };
  }

  const items: SearchItemsResponse['items'] = [];
  for (const entry of raw.items) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    if (!isNonEmptyString(item.id) || typeof item.title !== 'string') continue;
    items.push({
      id: item.id,
      title: item.title,
      username: typeof item.username === 'string' ? item.username : '',
      url: typeof item.url === 'string' ? item.url : '',
      emoji: typeof item.emoji === 'string' ? item.emoji : null,
      isFavorite: item.isFavorite === true,
      hasOtp: item.hasOtp === true,
      ...(typeof item.customFieldCount === 'number' &&
      Number.isInteger(item.customFieldCount) &&
      item.customFieldCount >= 0
        ? { customFieldCount: item.customFieldCount }
        : {}),
    });
  }

  return {
    ok: true,
    value: {
      ...base,
      type: ExtensionResponseType.SEARCH_ITEMS_RESPONSE,
      items,
      totalCount: typeof raw.totalCount === 'number' ? raw.totalCount : items.length,
    },
  };
}

const VALID_CUSTOM_FIELD_TYPES = ['text', 'hidden', 'url', 'date'] as const;

function validateItemCustomFieldsResponse(
  base: ProtocolMessage,
  raw: Record<string, unknown>,
): ValidationResult<ItemCustomFieldsResponse> {
  if (!isNonEmptyString(raw.itemId)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_MESSAGE,
        message: 'Missing or invalid "itemId" field.',
        field: 'itemId',
      },
    };
  }

  if (!Array.isArray(raw.fields)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_MESSAGE,
        message: 'Missing or invalid "fields" array.',
        field: 'fields',
      },
    };
  }

  const fields: ExtensionCustomFieldMeta[] = [];
  for (const entry of raw.fields) {
    if (!entry || typeof entry !== 'object') continue;
    const field = entry as Record<string, unknown>;
    if (
      !isNonEmptyString(field.id) ||
      typeof field.label !== 'string' ||
      typeof field.fieldType !== 'string' ||
      !(VALID_CUSTOM_FIELD_TYPES as readonly string[]).includes(field.fieldType)
    ) {
      continue;
    }
    fields.push({
      id: field.id,
      label: field.label,
      fieldType: field.fieldType as ExtensionCustomFieldMeta['fieldType'],
    });
    if (fields.length >= 30) break;
  }

  return {
    ok: true,
    value: {
      ...base,
      type: ExtensionResponseType.ITEM_CUSTOM_FIELDS_RESPONSE,
      itemId: raw.itemId,
      fields,
    },
  };
}

function validateErrorResponse(
  base: ProtocolMessage,
  raw: Record<string, unknown>,
): ValidationResult<ErrorResponse> {
  if (!isNonEmptyString(raw.code) || !isNonEmptyString(raw.message)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_MESSAGE,
        message: 'Missing or invalid "code" or "message" field.',
      },
    };
  }

  return {
    ok: true,
    value: {
      ...base,
      type: ExtensionResponseType.ERROR,
      code: raw.code as ErrorCode,
      message: raw.message,
      details:
        typeof raw.details === 'object' && raw.details !== null
          ? (raw.details as Record<string, unknown>)
          : undefined,
    },
  };
}

// ---------------------------------------------------------------------------
// Public response validator
// ---------------------------------------------------------------------------

/**
 * Validate a raw JSON-parsed message from the Electron host.
 * Returns a strongly-typed response message or a validation error.
 */
export function validateIncomingResponse(data: unknown): ValidationResult<ExtensionResponse> {
  const baseResult = validateBaseMessage(data);
  if (!baseResult.ok) return baseResult;

  const base = baseResult.value;
  const raw = data as Record<string, unknown>;

  if (!isNonEmptyString(raw.type)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.UNKNOWN_MESSAGE_TYPE,
        message: 'Missing or invalid "type" field.',
        field: 'type',
      },
    };
  }

  const type = raw.type as string;

  switch (type) {
    case ExtensionResponseType.CREDENTIALS_RESPONSE:
      return validateCredentialsResponse(base, raw);

    case ExtensionResponseType.MATCHING_ITEMS_RESPONSE:
      return validateMatchingItemsResponse(base, raw);

    case ExtensionResponseType.NO_MATCH_FOUND:
      return validateNoMatchFoundResponse(base, raw);

    case ExtensionResponseType.VAULT_LOCKED:
      return validateVaultLockedResponse(base, raw);

    case ExtensionResponseType.CLIPBOARD_CONFIRMATION:
      return validateClipboardConfirmationResponse(base, raw);

    case ExtensionResponseType.CREATE_ITEM_RESPONSE:
      return validateCreateItemResponse(base, raw);

    case ExtensionResponseType.UPDATE_ITEM_RESPONSE:
      return validateUpdateItemResponse(base, raw);

    case ExtensionResponseType.SEARCH_ITEMS_RESPONSE:
      return validateSearchItemsResponse(base, raw);

    case ExtensionResponseType.FOCUS_APP_RESPONSE:
      return validateFocusAppResponse(base, raw);

    case ExtensionResponseType.ITEM_CUSTOM_FIELDS_RESPONSE:
      return validateItemCustomFieldsResponse(base, raw);

    case ExtensionResponseType.ERROR:
      return validateErrorResponse(base, raw);

    default:
      return {
        ok: false,
        error: {
          code: ErrorCode.UNKNOWN_MESSAGE_TYPE,
          message: `Unknown response type: "${type}".`,
          field: 'type',
        },
      };
  }
}

// ---------------------------------------------------------------------------
// Request ID deduplication
// ---------------------------------------------------------------------------

/**
 * Tracks seen request IDs within a time window to detect replay attacks.
 * Items are automatically purged after PROTOCOL_MAX_AGE_MS.
 */
export class RequestIdTracker {
  private seen = new Map<string, number>();

  /**
   * Check if a request ID has been seen before.
   * If not, record it and return true (valid).
   * If yes, return false (replay detected).
   */
  check(requestId: string, timestamp: number): boolean {
    this.purge();

    if (this.seen.has(requestId)) {
      return false;
    }

    this.seen.set(requestId, timestamp);
    return true;
  }

  /** Remove expired entries. */
  private purge(): void {
    const cutoff = Date.now() - PROTOCOL_MAX_AGE_MS;
    for (const [id, ts] of this.seen) {
      if (ts < cutoff) {
        this.seen.delete(id);
      }
    }
  }

  /** Number of tracked request IDs. */
  get size(): number {
    this.purge();
    return this.seen.size;
  }

  /** Clear all tracked IDs. */
  clear(): void {
    this.seen.clear();
  }
}

// ---------------------------------------------------------------------------
// Error response factory
// ---------------------------------------------------------------------------

/**
 * Create a protocol-compliant error response.
 */
export function createErrorResponse(
  requestId: string,
  code: ErrorCode,
  message: string,
  details?: Record<string, unknown>,
): ErrorResponse {
  return {
    requestId,
    timestamp: Date.now(),
    protocolVersion: PROTOCOL_VERSION,
    type: ExtensionResponseType.ERROR,
    code,
    message,
    details,
  };
}

// ---------------------------------------------------------------------------
// Extension ID Authorization
// ---------------------------------------------------------------------------

/**
 * Normalize an extension ID to a full origin string for comparison.
 *
 * - If already a full origin (starts with `chrome-extension://` or `moz-extension://`), returns as-is.
 * - Otherwise, wraps it with `chrome-extension://<id>/`.
 *
 * @param id - Bare extension ID or full origin string.
 * @returns Normalized origin string.
 */
function normalizeExtensionId(id: string): string {
  const trimmed = id.trim();

  if (
    trimmed.startsWith(EXTENSION_ORIGIN_PREFIXES.chrome) ||
    trimmed.startsWith(EXTENSION_ORIGIN_PREFIXES.firefox)
  ) {
    return trimmed;
  }

  // Bare ID — wrap with chrome-extension:// prefix
  return `${EXTENSION_ORIGIN_PREFIXES.chrome}${trimmed}/`;
}

/**
 * Check if an extension ID is authorized to communicate with the host.
 *
 * Performs a case-insensitive comparison against the whitelist after
 * normalizing both the input and whitelist entries to full origin format.
 *
 * @param extensionId - The extension ID to check (bare or full origin).
 * @returns true if the extension is in the whitelist.
 */
export function isExtensionIdAuthorized(extensionId: string): boolean {
  if (!extensionId || extensionId.trim().length === 0) {
    return false;
  }

  const normalizedInput = normalizeExtensionId(extensionId).toLowerCase();

  return ALLOWED_EXTENSION_IDS.some((allowedId) => {
    const normalizedAllowed = normalizeExtensionId(allowedId).toLowerCase();
    return normalizedInput === normalizedAllowed;
  });
}

// ---------------------------------------------------------------------------
// Handshake message validation
// ---------------------------------------------------------------------------

/** Optional policy overrides for handshake validation (host-side trust hooks). */
export interface HandshakeValidationOptions {
  /** Additional authorization check (e.g. interactively paired clients). */
  isExtensionAuthorized?: (extensionId: string) => boolean;
}

/**
 * Validate an incoming HANDSHAKE_INIT message.
 *
 * @param data - Raw JSON-parsed message from the extension.
 * @param options - Optional additional authorization policy.
 * @returns Validation result with typed message or error.
 */
export function validateHandshakeInit(
  data: unknown,
  options?: HandshakeValidationOptions,
): ValidationResult<HandshakeInitMessage> {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_MESSAGE,
        message: 'Message must be a non-null JSON object.',
      },
    };
  }

  const obj = data as Record<string, unknown>;

  if (obj.type !== HandshakeMessageType.HANDSHAKE_INIT) {
    return {
      ok: false,
      error: {
        code: ErrorCode.UNKNOWN_MESSAGE_TYPE,
        message: `Expected HANDSHAKE_INIT, got "${obj.type}".`,
        field: 'type',
      },
    };
  }

  if (!isNonEmptyString(obj.requestId)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_HANDSHAKE,
        message: 'Missing or invalid "requestId" field.',
        field: 'requestId',
      },
    };
  }

  if (!isValidTimestamp(obj.timestamp)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.TIMESTAMP_EXPIRED,
        message: 'Missing or invalid "timestamp" field.',
        field: 'timestamp',
      },
    };
  }

  if (typeof obj.protocolVersion !== 'number' || obj.protocolVersion < 1) {
    return {
      ok: false,
      error: {
        code: ErrorCode.UNSUPPORTED_PROTOCOL_VERSION,
        message: `Unsupported protocol version: ${obj.protocolVersion}.`,
        field: 'protocolVersion',
      },
    };
  }

  if (!isNonEmptyString(obj.publicKey)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_HANDSHAKE,
        message: 'Missing or invalid "publicKey" field.',
        field: 'publicKey',
      },
    };
  }

  // Validate publicKey is valid base64
  try {
    const keyBuffer = Buffer.from(obj.publicKey as string, 'base64');
    if (keyBuffer.length < 60) {
      return {
        ok: false,
        error: {
          code: ErrorCode.INVALID_HANDSHAKE,
          message: 'Public key is too short (expected 65+ bytes in SPKI format).',
          field: 'publicKey',
        },
      };
    }
  } catch {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_HANDSHAKE,
        message: 'Public key is not valid base64.',
        field: 'publicKey',
      },
    };
  }

  // Validate extensionId is present
  if (!isNonEmptyString(obj.extensionId)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.UNAUTHORIZED,
        message: EXTENSION_ERRORS.MISSING_EXTENSION_ID,
        field: 'extensionId',
      },
    };
  }

  // Validate extensionId against whitelist (or host-supplied trust policy)
  const extensionId = obj.extensionId as string;
  const authorizedByPolicy = options?.isExtensionAuthorized?.(extensionId) === true;
  if (!isExtensionIdAuthorized(extensionId) && !authorizedByPolicy) {
    return {
      ok: false,
      error: {
        code: ErrorCode.UNAUTHORIZED,
        message: EXTENSION_ERRORS.UNAUTHORIZED,
        field: 'extensionId',
      },
    };
  }

  return {
    ok: true,
    value: {
      requestId: obj.requestId,
      timestamp: obj.timestamp,
      protocolVersion: obj.protocolVersion,
      type: HandshakeMessageType.HANDSHAKE_INIT,
      publicKey: obj.publicKey as string,
      extensionId: obj.extensionId as string,
    },
  };
}

/**
 * Validate an incoming HANDSHAKE_COMPLETE message (from host to extension).
 * Used by the extension to verify the host's response.
 */
export function validateHandshakeComplete(
  data: unknown,
): ValidationResult<HandshakeCompleteMessage> {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_MESSAGE,
        message: 'Message must be a non-null JSON object.',
      },
    };
  }

  const obj = data as Record<string, unknown>;

  if (obj.type !== HandshakeMessageType.HANDSHAKE_COMPLETE) {
    return {
      ok: false,
      error: {
        code: ErrorCode.UNKNOWN_MESSAGE_TYPE,
        message: `Expected HANDSHAKE_COMPLETE, got "${obj.type}".`,
        field: 'type',
      },
    };
  }

  if (!isNonEmptyString(obj.requestId) || !isValidTimestamp(obj.timestamp)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_HANDSHAKE,
        message: 'Missing or invalid base fields (requestId, timestamp).',
      },
    };
  }

  if (!isNonEmptyString(obj.publicKey)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_HANDSHAKE,
        message: 'Missing or invalid "publicKey" field.',
        field: 'publicKey',
      },
    };
  }

  if (!isNonEmptyString(obj.sessionToken)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_HANDSHAKE,
        message: 'Missing or invalid "sessionToken" field.',
        field: 'sessionToken',
      },
    };
  }

  if (!isNonEmptyString(obj.sessionId)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_HANDSHAKE,
        message: 'Missing or invalid "sessionId" field.',
        field: 'sessionId',
      },
    };
  }

  return {
    ok: true,
    value: {
      requestId: obj.requestId as string,
      timestamp: obj.timestamp as number,
      protocolVersion: obj.protocolVersion as number,
      type: HandshakeMessageType.HANDSHAKE_COMPLETE,
      publicKey: obj.publicKey as string,
      sessionToken: obj.sessionToken as string,
      sessionId: obj.sessionId as string,
    },
  };
}

/**
 * Detect if a message is an encrypted envelope (before full validation).
 * This allows the message handler to route to decrypt logic.
 */
export function isEncryptedEnvelope(data: unknown): data is EncryptedMessageEnvelope {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return false;
  }
  const obj = data as Record<string, unknown>;
  return (
    obj.type === HandshakeMessageType.ENCRYPTED_REQUEST ||
    obj.type === HandshakeMessageType.ENCRYPTED_RESPONSE
  );
}

/**
 * Validate the structure of an encrypted message envelope.
 * Does NOT decrypt or verify signatures — that requires the session key.
 */
export function validateEncryptedEnvelope(
  data: unknown,
): ValidationResult<EncryptedMessageEnvelope> {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_MESSAGE,
        message: 'Message must be a non-null JSON object.',
      },
    };
  }

  const obj = data as Record<string, unknown>;

  if (!isEncryptedEnvelope(data)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.UNKNOWN_MESSAGE_TYPE,
        message: `Expected ENCRYPTED_REQUEST or ENCRYPTED_RESPONSE, got "${obj.type}".`,
        field: 'type',
      },
    };
  }

  if (!isNonEmptyString(obj.sessionId)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_SESSION,
        message: 'Missing or invalid "sessionId" field.',
        field: 'sessionId',
      },
    };
  }

  if (!isNonEmptyString(obj.signature)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.DECRYPTION_FAILED,
        message: 'Missing or invalid "signature" field.',
        field: 'signature',
      },
    };
  }

  if (!isNonEmptyString(obj.nonce)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.DECRYPTION_FAILED,
        message: 'Missing or invalid "nonce" field.',
        field: 'nonce',
      },
    };
  }

  if (!isNonEmptyString(obj.authTag)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.DECRYPTION_FAILED,
        message: 'Missing or invalid "authTag" field.',
        field: 'authTag',
      },
    };
  }

  if (!isNonEmptyString(obj.ciphertext)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.DECRYPTION_FAILED,
        message: 'Missing or invalid "ciphertext" field.',
        field: 'ciphertext',
      },
    };
  }

  if (obj.sessionToken !== undefined && !isNonEmptyString(obj.sessionToken)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_SESSION,
        message: 'Invalid "sessionToken" field.',
        field: 'sessionToken',
      },
    };
  }

  return {
    ok: true,
    value: {
      type: obj.type as
        | HandshakeMessageType.ENCRYPTED_REQUEST
        | HandshakeMessageType.ENCRYPTED_RESPONSE,
      sessionId: obj.sessionId as string,
      signature: obj.signature as string,
      nonce: obj.nonce as string,
      authTag: obj.authTag as string,
      ciphertext: obj.ciphertext as string,
      ...(obj.sessionToken !== undefined ? { sessionToken: obj.sessionToken as string } : {}),
    },
  };
}

/**
 * Validate an incoming TOKEN_REFRESH message.
 */
export function validateTokenRefresh(data: unknown): ValidationResult<TokenRefreshMessage> {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_MESSAGE,
        message: 'Message must be a non-null JSON object.',
      },
    };
  }

  const obj = data as Record<string, unknown>;

  if (obj.type !== HandshakeMessageType.TOKEN_REFRESH) {
    return {
      ok: false,
      error: {
        code: ErrorCode.UNKNOWN_MESSAGE_TYPE,
        message: `Expected TOKEN_REFRESH, got "${obj.type}".`,
        field: 'type',
      },
    };
  }

  if (!isNonEmptyString(obj.requestId) || !isValidTimestamp(obj.timestamp)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_HANDSHAKE,
        message: 'Missing or invalid base fields (requestId, timestamp).',
      },
    };
  }

  if (!isNonEmptyString(obj.sessionToken)) {
    return {
      ok: false,
      error: {
        code: ErrorCode.INVALID_SESSION,
        message: 'Missing or invalid "sessionToken" field.',
        field: 'sessionToken',
      },
    };
  }

  return {
    ok: true,
    value: {
      requestId: obj.requestId as string,
      timestamp: obj.timestamp as number,
      protocolVersion: obj.protocolVersion as number,
      type: HandshakeMessageType.TOKEN_REFRESH,
      sessionToken: obj.sessionToken as string,
    },
  };
}

/**
 * Detect if a message is a handshake-phase message (unencrypted).
 */
export function isHandshakePhaseMessage(data: unknown): boolean {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return false;
  }
  const obj = data as Record<string, unknown>;
  return (
    obj.type === HandshakeMessageType.HANDSHAKE_INIT ||
    obj.type === HandshakeMessageType.HANDSHAKE_COMPLETE ||
    obj.type === HandshakeMessageType.TOKEN_REFRESH ||
    obj.type === HandshakeMessageType.TOKEN_REFRESHED
  );
}

/**
 * Unified message router that detects message phase and type.
 *
 * Returns a discriminated result indicating:
 * - 'handshake_init' → needs handshake processing
 * - 'encrypted' → needs decryption + standard request validation
 * - 'request' → standard unencrypted request validation
 * - 'error' → validation failed
 */
export type MessageRoute =
  | { kind: 'handshake_init'; message: HandshakeInitMessage }
  | { kind: 'encrypted'; envelope: EncryptedMessageEnvelope }
  | { kind: 'request'; message: HostRequest }
  | { kind: 'error'; error: ValidationError };

/**
 * Route an incoming raw message to the appropriate handler.
 * This is the main entry point for message processing.
 */
export function routeIncomingMessage(
  data: unknown,
  options?: HandshakeValidationOptions,
): MessageRoute {
  // Check for encrypted envelope first
  if (isEncryptedEnvelope(data)) {
    const result = validateEncryptedEnvelope(data);
    if (result.ok) {
      return { kind: 'encrypted', envelope: result.value };
    }
    return { kind: 'error', error: result.error };
  }

  // Check for handshake messages
  if (isHandshakePhaseMessage(data)) {
    const obj = data as Record<string, unknown>;
    if (obj.type === HandshakeMessageType.HANDSHAKE_INIT) {
      const result = validateHandshakeInit(data, options);
      if (result.ok) {
        return { kind: 'handshake_init', message: result.value };
      }
      return { kind: 'error', error: result.error };
    }
    // Other handshake messages (COMPLETE, TOKEN_REFRESH, TOKEN_REFRESHED)
    // are handled by the extension side, not the host
    return {
      kind: 'error',
      error: {
        code: ErrorCode.UNKNOWN_MESSAGE_TYPE,
        message: `Handshake message type "${obj.type}" is not handled by the host.`,
      },
    };
  }

  // Standard request validation
  const result = validateIncomingRequest(data);
  if (result.ok) {
    return { kind: 'request', message: result.value };
  }
  return { kind: 'error', error: result.error };
}
