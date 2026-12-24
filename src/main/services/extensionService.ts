/**
 * Extension Service — Bridge between Browser Extension and Vault
 *
 * Handles validated requests from the browser extension (via Native Messaging)
 * by performing read-only operations against the active unlocked vault.
 *
 * SECURITY INVARIANTS:
 * - This service only accesses the vault through the repository layer.
 * - Passwords are decrypted transiently with the master key, then re-encrypted
 *   with the session's ECDH-derived shared key before being sent to the extension.
 * - OTP secrets are decrypted transiently only to generate the current code.
 * - The master key never leaves the main process.
 * - Only the extension that completed the ECDH handshake can decrypt responses.
 *
 * @module services/extensionService
 */

import { BrowserWindow } from 'electron';
import { ItemRepository } from '../database/repositories/ItemRepository';
import { FolderRepository } from '../database/repositories/FolderRepository';
import { PasswordHistoryRepository } from '../database/repositories/PasswordHistoryRepository';
import { CustomFieldRepository } from '../database/repositories/CustomFieldRepository';
import { getDatabase, isDatabaseOpen, saveDatabase } from '../database/connection';
import { getMasterKey, lockCurrentVault, getActiveAuthVaultId } from '../ipc/authHandlers';
import { decryptString, encryptString } from '../crypto/encryption';
import { generateTOTP, getRemainingSeconds } from './totpService';
import {
  getIndexedCustomUrls,
  getSearchIndexSize,
  querySearchIndex,
  upsertIndexedItem,
} from './searchIndexService';
import { secureClear, secureClearString } from '../../shared/secureMemory';
import { IPC_CHANNELS } from '../../shared/ipcChannels';
import {
  CARD_AUTOFILL_CONFIG,
  EXTENSION_CUSTOM_FIELD_CONFIG,
  MAX_FIELD_LENGTHS,
  PASSWORD_HISTORY_MAX_ENTRIES,
} from '../../shared/constants';
import { isAllowedCardPageUrl, sanitizeField, validateCharacters } from '../../shared/validation';
import { matchesUrlWithMode } from '../../shared/urlMatching';
import { PROTOCOL_MAX_MATCHING_ITEMS, ErrorCode } from '../../shared/protocols/nativeMessaging';
import type { CustomField, Item } from '../../shared/types';
import type { SessionState } from '../crypto/handshake';
import type {
  HostRequest,
  ExtensionResponse,
  GetCredentialsRequest,
  GetMatchingItemsRequest,
  CopyToClipboardRequest,
  LockVaultRequest,
  CreateItemRequest,
  UpdateItemRequest,
  SearchItemsRequest,
  UpdateExtensionSettingsRequest,
  FocusAppRequest,
  FocusAppResponse,
  EncryptedCredentialItem,
  SearchItemMetadata,
  ListCardsRequest,
  GetCardDetailsRequest,
  GetItemCustomFieldsRequest,
  ExtensionCustomFieldMeta,
  CardBrand,
  CardSummaryMetadata,
} from '../../shared/protocols/nativeMessaging';
import { assertValidId } from '../../shared/sqlSafety';
import { HostRequestType, ExtensionResponseType } from '../../shared/protocols/nativeMessaging';
import { logger } from '../../shared/logger';
import { writeToClipboard } from './clipboardService';
import { recordVaultActivity } from './autoLockService';
import { recordAuditEvent } from './auditLogService';
import { captureItemRevisionBeforeUpdate } from './itemRevisionService';
import { recordItemUsage } from './usageTrackingService';
import { focusMainWindow, getMainWindow } from '../quickPicker/quickPickerManager';
import type { AppNavigateEvent } from '../../shared/types';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Default clipboard auto-clear timeout in seconds. */
const DEFAULT_CLIPBOARD_CLEAR_SECONDS = 45;

/** Maximum clipboard auto-clear timeout in seconds. */
const MAX_CLIPBOARD_CLEAR_SECONDS = 300;

/** Minimum extension clipboard auto-clear timeout in seconds. */
const MIN_EXTENSION_CLIPBOARD_CLEAR_SECONDS = 5;

/** Settings key used for browser extension preferences. */
const EXTENSION_PREFERENCES_KEY = 'extensionPreferences';

/** Maximum additional URLs (custom field type 'url') sent to the extension. */
const MAX_ADDITIONAL_URLS = 10;

type ExtensionSettings = {
  offerToSavePasswords: boolean;
  autoFillFormsAutomatically: boolean;
  clearClipboardAfterCopy: boolean;
  clipboardClearAfterSeconds: number;
  defaultItemClickAction: 'autofill' | 'copy-password' | 'copy-username';
  autoCopyTotpOnAutofill: boolean;
};

const VALID_EXTENSION_CLICK_ACTIONS = ['autofill', 'copy-password', 'copy-username'] as const;

// ---------------------------------------------------------------------------
// Security Boundary Validation
// ---------------------------------------------------------------------------

/**
 * Validate that the session's vault context matches the currently active vault.
 *
 * This enforces the security invariant that all extension requests must go
 * through the ExtensionService with the correct vault context. If the vault
 * was locked or switched since the session was established, the request is
 * rejected to prevent stale session abuse.
 *
 * @param session - The session from the extension request.
 * @returns An ExtensionResponse if validation fails (return this immediately), or null if OK.
 */
function validateVaultContext(session: SessionState): ExtensionResponse | null {
  const activeVaultId = getActiveAuthVaultId();

  // If no vault is active, all read requests must fail
  if (!activeVaultId) {
    return {
      requestId: 'unknown',
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.VAULT_LOCKED,
      message:
        'Vault is locked. Please open the SecurePass Manager app and unlock your vault to continue.',
    };
  }

  // If the session was established against a different vault, reject
  if (session.vaultId !== null && session.vaultId !== activeVaultId) {
    logger.warn('Extension request rejected: vault context mismatch', {
      sessionVaultId: session.vaultId,
      activeVaultId,
      extensionId: session.extensionId,
    });
    return {
      requestId: 'unknown',
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.ERROR,
      code: ErrorCode.UNAUTHORIZED,
      message:
        'Session is bound to a different vault. Please re-handshake by restarting the extension.',
    };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Singleton
// ---------------------------------------------------------------------------

const folderRepo = new FolderRepository();
const itemRepo = new ItemRepository();
const historyRepo = new PasswordHistoryRepository();
const customFieldRepo = new CustomFieldRepository();

/**
 * Push a `vault:itemsChanged` event to the desktop renderer so it can
 * refresh its lists after an extension-driven create/update. Best-effort:
 * in headless native-messaging mode there is no window to notify.
 */
function broadcastVaultItemsChanged(
  reason: 'extension_create' | 'extension_update',
  itemId: string,
): void {
  try {
    const win = BrowserWindow.getAllWindows().find(
      (candidate) =>
        !candidate.isDestroyed() && !candidate.webContents.getURL().includes('quickpicker'),
    );
    win?.webContents.send(IPC_CHANNELS.VAULT_ITEMS_CHANGED, { reason, itemId });
  } catch {
    // No desktop window (headless host mode) — nothing to refresh.
  }
}

// ---------------------------------------------------------------------------
// URL / Domain Utilities
// ---------------------------------------------------------------------------

/**
 * Extract the registrable domain (hostname) from a URL string.
 *
 * Handles edge cases:
 * - Missing protocol (prepends https://)
 * - Invalid URLs (returns null)
 * - IP addresses (returns the IP as-is)
 * - Localhost (returns 'localhost')
 *
 * @param url - The full URL or domain string.
 * @returns The hostname, or null if parsing fails.
 */
function extractDomain(url: string): string | null {
  try {
    const normalized = url.includes('://') ? url : `https://${url}`;
    const parsed = new URL(normalized);
    return parsed.hostname || null;
  } catch {
    return null;
  }
}

/**
 * Normalize a domain for comparison by removing 'www.' prefix
 * and converting to lowercase.
 */
function normalizeDomain(domain: string): string {
  let normalized = domain.toLowerCase().trim();
  if (normalized.startsWith('www.')) {
    normalized = normalized.slice(4);
  }
  return normalized;
}

/** Returns the normalized hostname for metadata-only audit entries. */
function getNormalizedAuditDomain(url: string | null | undefined): string | null {
  if (!url) return null;
  const extracted = extractDomain(url);
  return extracted ? normalizeDomain(extracted) : null;
}

function isValidHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Collect the primary URL plus additional URLs stored in encrypted custom
 * fields with `field_type = 'url'`. Non-URL field types (hidden/text/date)
 * are never decrypted or returned. When the search index is ready, the
 * non-secret URL list is read from RAM (O(1)); otherwise this falls back
 * to querying and decrypting the custom fields directly.
 */
function getItemMatchableUrls(item: Item, masterKey: Buffer): string[] {
  const urls: string[] = [];
  const addUrl = (raw: string | null | undefined): void => {
    if (!raw) return;
    const trimmed = raw.trim();
    if (!trimmed || !isValidHttpUrl(trimmed)) return;
    if (!urls.includes(trimmed)) urls.push(trimmed);
  };

  addUrl(item.url);

  let customUrls: string[] = [];
  if (getSearchIndexSize() > 0) {
    customUrls = getIndexedCustomUrls(item.id);
  } else {
    try {
      for (const field of customFieldRepo.getByItemId(item.id)) {
        if (field.fieldType !== 'url') continue;
        const valueBuf = Buffer.from(field.valueEncrypted);
        let plaintext: string | null = null;
        try {
          plaintext = decryptString(valueBuf, masterKey);
          addUrl(plaintext);
        } catch {
          // Skip undecryptable url fields.
        } finally {
          if (plaintext) secureClearString(plaintext);
          secureClear(valueBuf);
        }
      }
    } catch {
      // Custom fields unavailable — match on the primary URL only.
    }
  }

  for (const url of customUrls) {
    addUrl(url);
  }

  return urls;
}

function resolveExtensionItemFolder(): string {
  const existingRootFolder = folderRepo.getFlatList().find((folder) => folder.parentId === null);
  if (existingRootFolder) return existingRootFolder.id;

  return folderRepo.create(null, 'All Items', null).id;
}

function normalizeExtensionSettings(settings: unknown): ExtensionSettings | null {
  if (!settings || typeof settings !== 'object') {
    return null;
  }

  const raw = settings as Partial<ExtensionSettings>;
  const defaultItemClickAction =
    typeof raw.defaultItemClickAction === 'string' &&
    VALID_EXTENSION_CLICK_ACTIONS.includes(
      raw.defaultItemClickAction as (typeof VALID_EXTENSION_CLICK_ACTIONS)[number],
    )
      ? (raw.defaultItemClickAction as (typeof VALID_EXTENSION_CLICK_ACTIONS)[number])
      : 'autofill';
  const clipboardClearAfterSeconds =
    typeof raw.clipboardClearAfterSeconds === 'number' &&
    Number.isFinite(raw.clipboardClearAfterSeconds)
      ? Math.min(
          300,
          Math.max(
            MIN_EXTENSION_CLIPBOARD_CLEAR_SECONDS,
            Math.floor(raw.clipboardClearAfterSeconds),
          ),
        )
      : 45;

  return {
    offerToSavePasswords:
      typeof raw.offerToSavePasswords === 'boolean' ? raw.offerToSavePasswords : true,
    autoFillFormsAutomatically:
      typeof raw.autoFillFormsAutomatically === 'boolean' ? raw.autoFillFormsAutomatically : true,
    clearClipboardAfterCopy:
      typeof raw.clearClipboardAfterCopy === 'boolean' ? raw.clearClipboardAfterCopy : true,
    clipboardClearAfterSeconds,
    defaultItemClickAction,
    autoCopyTotpOnAutofill:
      typeof raw.autoCopyTotpOnAutofill === 'boolean' ? raw.autoCopyTotpOnAutofill : true,
  };
}

function validateCreateItemFields(request: CreateItemRequest):
  | {
      ok: true;
      title: string;
      username: string;
      password: string;
      url: string;
      notes: string | null;
    }
  | { ok: false; code: ErrorCode; message: string } {
  const title = sanitizeField('itemTitle', request.title).trim();
  if (!title) {
    return { ok: false, code: ErrorCode.INVALID_MESSAGE, message: 'Item title is required.' };
  }
  if (title.length > MAX_FIELD_LENGTHS.ITEM_TITLE) {
    return {
      ok: false,
      code: ErrorCode.INVALID_MESSAGE,
      message: `Item title must be ${MAX_FIELD_LENGTHS.ITEM_TITLE} characters or less.`,
    };
  }
  const titleCharError = validateCharacters('itemTitle', title);
  if (titleCharError) {
    return {
      ok: false,
      code: ErrorCode.INVALID_MESSAGE,
      message: 'Item title contains invalid characters.',
    };
  }

  const username =
    request.username !== undefined ? sanitizeField('username', request.username) : '';
  if (username.length > MAX_FIELD_LENGTHS.USERNAME) {
    return {
      ok: false,
      code: ErrorCode.INVALID_MESSAGE,
      message: `Username must be ${MAX_FIELD_LENGTHS.USERNAME} characters or less.`,
    };
  }
  const usernameCharError = validateCharacters('username', username);
  if (usernameCharError) {
    return {
      ok: false,
      code: ErrorCode.INVALID_MESSAGE,
      message: 'Username contains invalid characters.',
    };
  }

  if (request.password.length > MAX_FIELD_LENGTHS.PASSWORD) {
    return {
      ok: false,
      code: ErrorCode.INVALID_MESSAGE,
      message: `Password must be ${MAX_FIELD_LENGTHS.PASSWORD} characters or less.`,
    };
  }
  const passwordCharError = validateCharacters('password', request.password);
  if (passwordCharError) {
    return {
      ok: false,
      code: ErrorCode.INVALID_MESSAGE,
      message: 'Password contains invalid characters.',
    };
  }

  const url = sanitizeField('url', request.url);
  if (url.length > MAX_FIELD_LENGTHS.URL) {
    return {
      ok: false,
      code: ErrorCode.INVALID_MESSAGE,
      message: `URL must be ${MAX_FIELD_LENGTHS.URL} characters or less.`,
    };
  }
  if (!isValidHttpUrl(url)) {
    return {
      ok: false,
      code: ErrorCode.INVALID_URL,
      message: 'URL must use http: or https: protocol.',
    };
  }
  const urlCharError = validateCharacters('url', url);
  if (urlCharError) {
    return {
      ok: false,
      code: ErrorCode.INVALID_MESSAGE,
      message: 'URL contains invalid characters.',
    };
  }

  const notes = request.notes !== undefined ? sanitizeField('notes', request.notes) : null;
  if (notes && notes.length > MAX_FIELD_LENGTHS.NOTES) {
    return {
      ok: false,
      code: ErrorCode.INVALID_MESSAGE,
      message: `Notes must be ${MAX_FIELD_LENGTHS.NOTES} characters or less.`,
    };
  }
  if (notes) {
    const notesCharError = validateCharacters('notes', notes);
    if (notesCharError) {
      return {
        ok: false,
        code: ErrorCode.INVALID_MESSAGE,
        message: 'Notes contain invalid characters.',
      };
    }
  }

  return { ok: true, title, username, password: request.password, url, notes };
}

// ---------------------------------------------------------------------------
// Encrypted Credential Builder
// ---------------------------------------------------------------------------

/**
 * Build an `EncryptedCredentialItem` from a vault Item.
 *
 * Decrypts the password with the master key, then re-encrypts it with the
 * session's ECDH-derived shared key so only the authenticated extension
 * can decrypt it.
 *
 * @param item - The vault item (with encrypted password).
 * @param masterKey - The vault's master decryption key.
 * @param sessionKey - The ECDH session shared key for re-encryption.
 * @param includeOtp - Whether to generate and include the current OTP code.
 * @returns The encrypted credential item for the protocol response.
 */
function buildEncryptedCredential(
  item: Item,
  masterKey: Buffer,
  sessionKey: Buffer,
  includeOtp: boolean,
  matching?: { matchedUrl?: string; additionalUrls?: string[]; customFieldCount?: number },
): EncryptedCredentialItem {
  let passwordEncrypted = '';

  if (item.passwordEncrypted) {
    const passwordBuf = Buffer.from(item.passwordEncrypted);
    let plaintext: string | null = null;
    try {
      plaintext = decryptString(passwordBuf, masterKey);
      const reEncrypted = encryptString(plaintext, sessionKey);
      passwordEncrypted = reEncrypted.toString('base64');
    } finally {
      if (plaintext) secureClearString(plaintext);
      secureClear(passwordBuf);
    }
  }

  let otpCode: string | null = null;
  let otpRemainingSeconds: number | null = null;

  if (includeOtp && item.otpSecretEncrypted) {
    const otpBuf = Buffer.from(item.otpSecretEncrypted);
    let otpSecret: string | null = null;
    try {
      otpSecret = decryptString(otpBuf, masterKey);
      const totpConfig = {
        secret: otpSecret,
        period: item.otpPeriod || 30,
        digits: item.otpDigits || 6,
        algorithm: item.otpAlgorithm || 'SHA1',
      };
      otpCode = generateTOTP(otpSecret, totpConfig);
      otpRemainingSeconds = getRemainingSeconds(totpConfig);
    } catch (cause) {
      logger.warn('Failed to generate OTP code for extension', {
        itemId: item.id,
        cause: cause instanceof Error ? cause.message : String(cause),
      });
    } finally {
      if (otpSecret) secureClearString(otpSecret);
      secureClear(otpBuf);
    }
  }

  const additionalUrls = (matching?.additionalUrls ?? [])
    .filter((url) => typeof url === 'string' && isValidHttpUrl(url))
    .slice(0, MAX_ADDITIONAL_URLS);

  const credential: EncryptedCredentialItem = {
    id: item.id,
    title: item.title,
    username: item.username ?? '',
    passwordEncrypted,
    url: item.url ?? '',
    isFavorite: item.isFavorite,
    emoji: item.emoji ?? null,
    otpCode,
    otpRemainingSeconds,
  };

  if (matching?.matchedUrl) {
    credential.matchedUrl = matching.matchedUrl;
  }
  if (additionalUrls.length > 0) {
    credential.additionalUrls = additionalUrls;
  }
  if (matching?.customFieldCount !== undefined) {
    credential.customFieldCount = matching.customFieldCount;
  }

  return credential;
}

// ---------------------------------------------------------------------------
// Credit Card Helpers & Handlers (Fase 3)
// ---------------------------------------------------------------------------

/** Card fields extracted transiently from an item's custom fields. */
export interface ExtractedCardFields {
  cardholderName: string;
  cardNumber: string;
  expiryDate: string;
  cvv: string;
}

/** Parsed card expiry with 2-digit month and 4-digit year. */
export interface ParsedCardExpiry {
  expMonth: string;
  expYear: string;
}

const CARD_LABEL_MAP: ReadonlyArray<{
  key: keyof ExtractedCardFields;
  labels: readonly string[];
}> = [
  {
    key: 'cardholderName',
    labels: ['cardholder name', 'name on card', 'nama pemegang kartu'],
  },
  {
    key: 'cardNumber',
    labels: ['card number', 'nomor kartu', 'cc number'],
  },
  {
    key: 'expiryDate',
    labels: ['expiry date', 'expiration', 'exp date', 'berlaku hingga'],
  },
  {
    key: 'cvv',
    labels: ['cvv / pin', 'cvv', 'cvc', 'security code', 'csc'],
  },
];

function normalizeCardLabel(label: string): string {
  return label.trim().toLowerCase().replace(/\s+/g, ' ');
}

function matchCardFieldKey(label: string): keyof ExtractedCardFields | null {
  const normalized = normalizeCardLabel(label);
  for (const entry of CARD_LABEL_MAP) {
    if (entry.labels.includes(normalized)) return entry.key;
  }
  return null;
}

/**
 * Map an item's custom fields to the four card fields used by the `card`
 * preset, matching labels case-insensitively. Values are decrypted only for
 * matched card labels and their ciphertext buffers are wiped immediately.
 */
export function extractCardFields(
  customFields: ReadonlyArray<Pick<CustomField, 'label' | 'valueEncrypted'>>,
  masterKey: Buffer,
): ExtractedCardFields {
  const result: ExtractedCardFields = {
    cardholderName: '',
    cardNumber: '',
    expiryDate: '',
    cvv: '',
  };

  for (const field of customFields) {
    const key = matchCardFieldKey(field.label);
    if (!key || result[key]) continue;

    const valueBuf = Buffer.from(field.valueEncrypted);
    let plaintext: string | null = null;
    try {
      plaintext = decryptString(valueBuf, masterKey);
      const trimmed = plaintext.trim();
      if (trimmed) {
        result[key] = trimmed;
      }
    } catch {
      // Skip undecryptable card fields.
    } finally {
      if (plaintext) secureClearString(plaintext);
      secureClear(valueBuf);
    }
  }

  return result;
}

/**
 * Detect a card brand locally from the IIN prefix.
 */
export function detectCardBrand(digits: string): CardBrand {
  const clean = (digits ?? '').replace(/\D/g, '');
  if (!clean) return 'generic';

  if (clean.startsWith('4')) return 'visa';
  if (/^3[47]/.test(clean)) return 'amex';
  if (clean.startsWith('35')) return 'jcb';
  if (clean.startsWith('6011') || clean.startsWith('65')) return 'discover';

  if (clean.length >= 2) {
    const firstTwo = Number(clean.slice(0, 2));
    if (firstTwo >= 51 && firstTwo <= 55) return 'mastercard';
  }
  if (clean.length >= 4) {
    const firstFour = Number(clean.slice(0, 4));
    if (firstFour >= 2221 && firstFour <= 2720) return 'mastercard';
  }

  return 'generic';
}

/**
 * Normalize common expiry formats (`YYYY-MM-DD`, `YYYY-MM`, `MM/YY`,
 * `MM/YYYY`, `MM-YY`, `MM-YYYY`) to `{ expMonth: 'MM', expYear: 'YYYY' }`.
 * Returns empty strings when the input cannot be parsed.
 */
export function parseCardExpiry(raw: string): ParsedCardExpiry {
  const invalid = (): ParsedCardExpiry => ({ expMonth: '', expYear: '' });
  if (typeof raw !== 'string') return invalid();
  const value = raw.trim();
  if (!value) return invalid();

  const build = (monthRaw: string, yearRaw: string): ParsedCardExpiry => {
    const month = Number(monthRaw);
    if (!Number.isInteger(month) || month < 1 || month > 12) return invalid();
    if (yearRaw.length !== 2 && yearRaw.length !== 4) return invalid();
    const year = yearRaw.length === 2 ? 2000 + Number(yearRaw) : Number(yearRaw);
    if (!Number.isInteger(year)) return invalid();
    return {
      expMonth: String(month).padStart(2, '0'),
      expYear: String(year).padStart(4, '0'),
    };
  };

  const iso = /^(\d{4})-(\d{1,2})(?:-\d{1,2})?$/.exec(value);
  if (iso) {
    return build(iso[2]!, iso[1]!);
  }

  const compact = /^(\d{1,2})\s*[/-]\s*(\d{4}|\d{2})$/.exec(value);
  if (compact) {
    return build(compact[1]!, compact[2]!);
  }

  return invalid();
}

function buildExpiryDisplay(expMonth: string, expYear: string): string {
  if (!expMonth || !expYear || expYear.length < 2) return '';
  return `${expMonth}/${expYear.slice(-2)}`;
}

/**
 * Handle LIST_CARDS: metadata-only card summaries.
 *
 * SECURITY: Decrypts card numbers transiently only long enough to derive the
 * last 4 digits and brand. Full card numbers and CVVs are never returned and
 * all plaintext references/buffers are wiped in `finally`.
 */
function handleListCards(request: ListCardsRequest, _session: SessionState): ExtensionResponse {
  if (!isDatabaseOpen()) {
    return createVaultLockedResponse(request);
  }

  const masterKey = getMasterKey();
  if (!masterKey) {
    return createVaultLockedResponse(request);
  }

  try {
    const candidates: Array<{ summary: CardSummaryMetadata; updatedAt: number }> = [];

    for (const item of itemRepo.getAll()) {
      let fields: CustomField[];
      try {
        fields = customFieldRepo.getByItemId(item.id);
      } catch {
        continue;
      }
      if (fields.length === 0) continue;

      const extracted = extractCardFields(fields, masterKey);
      try {
        if (
          !extracted.cardholderName &&
          !extracted.cardNumber &&
          !extracted.expiryDate &&
          !extracted.cvv
        ) {
          continue;
        }

        const digits = extracted.cardNumber.replace(/\D/g, '');
        const brand = detectCardBrand(digits);
        const last4 = digits ? digits.slice(-CARD_AUTOFILL_CONFIG.LAST4_LENGTH) : '';
        const parsed = parseCardExpiry(extracted.expiryDate);
        const expiryDisplay = buildExpiryDisplay(parsed.expMonth, parsed.expYear);

        candidates.push({
          summary: {
            itemId: item.id,
            title: item.title,
            cardholderName: extracted.cardholderName,
            brand,
            last4,
            expiryDisplay,
            isFavorite: item.isFavorite,
          },
          updatedAt: item.updatedAt,
        });
      } finally {
        extracted.cardholderName = secureClearString(extracted.cardholderName);
        extracted.cardNumber = secureClearString(extracted.cardNumber);
        extracted.expiryDate = secureClearString(extracted.expiryDate);
        extracted.cvv = secureClearString(extracted.cvv);
      }
    }

    candidates.sort((a, b) => {
      if (a.summary.isFavorite !== b.summary.isFavorite) {
        return a.summary.isFavorite ? -1 : 1;
      }
      return b.updatedAt - a.updatedAt;
    });

    const cards = candidates
      .slice(0, CARD_AUTOFILL_CONFIG.MAX_CARDS_LIST)
      .map((candidate) => candidate.summary);

    return {
      requestId: request.requestId,
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.CARDS_LIST_RESPONSE,
      cards,
    };
  } catch (cause) {
    logger.error('Failed to list cards for extension', {
      cause: cause instanceof Error ? cause.message : String(cause),
    });
    return {
      requestId: request.requestId,
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.ERROR,
      code: ErrorCode.INTERNAL_ERROR,
      message: `Failed to list cards: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
}

function createCardNotFoundResponse(request: {
  requestId: string;
  itemId: string;
}): ExtensionResponse {
  return {
    requestId: request.requestId,
    timestamp: Date.now(),
    protocolVersion: 1,
    type: ExtensionResponseType.ERROR,
    code: ErrorCode.CARD_NOT_FOUND,
    message: `Card not found: ${request.itemId}`,
  };
}

/**
 * Handle GET_CARD_DETAILS: explicit on-click retrieval of full card fields.
 *
 * SECURITY:
 * - Requires an unlocked vault and an active ECDH session.
 * - `pageUrl` must be https: (http: only for localhost/loopback).
 * - Decrypts card fields transiently and wipes buffers/plaintext in `finally`.
 * - Audit metadata contains only the normalized domain (never card data).
 */
function handleGetCardDetails(
  request: GetCardDetailsRequest,
  session: SessionState,
): ExtensionResponse {
  if (!isDatabaseOpen()) {
    return createVaultLockedResponse(request);
  }

  const masterKey = getMasterKey();
  if (!masterKey) {
    return createVaultLockedResponse(request);
  }

  if (!session || !Buffer.isBuffer(session.sharedKey) || session.sharedKey.length !== 32) {
    return {
      requestId: request.requestId,
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.ERROR,
      code: ErrorCode.INVALID_SESSION,
      message: 'An active encrypted session is required to read card details.',
    };
  }

  if (!isAllowedCardPageUrl(request.pageUrl)) {
    return {
      requestId: request.requestId,
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.ERROR,
      code: ErrorCode.INVALID_URL,
      message: 'pageUrl must use https: (http: is only allowed for localhost).',
    };
  }

  try {
    const item = itemRepo.getById(request.itemId);
    if (!item) {
      return createCardNotFoundResponse(request);
    }

    const fields = customFieldRepo.getByItemId(item.id);
    if (fields.length === 0) {
      return createCardNotFoundResponse(request);
    }

    const extracted = extractCardFields(fields, masterKey);
    let cardholderName = extracted.cardholderName;
    let cardNumber = extracted.cardNumber.replace(/\D/g, '');
    let cvv = extracted.cvv;

    try {
      if (!cardholderName && !cardNumber && !extracted.expiryDate && !cvv) {
        return createCardNotFoundResponse(request);
      }

      const parsed = parseCardExpiry(extracted.expiryDate);
      const brand = detectCardBrand(cardNumber);
      const expiryDisplay = buildExpiryDisplay(parsed.expMonth, parsed.expYear);

      const auditDomain = getNormalizedAuditDomain(request.pageUrl);
      recordAuditEvent({
        eventType: 'extension_card_read',
        severity: 'info',
        source: 'extension',
        metadata: auditDomain ? { domain: auditDomain } : null,
      });
      recordItemUsage(item.id, 'extension');

      return {
        requestId: request.requestId,
        timestamp: Date.now(),
        protocolVersion: 1,
        type: ExtensionResponseType.CARD_DETAILS_RESPONSE,
        itemId: item.id,
        cardholderName,
        cardNumber,
        expMonth: parsed.expMonth,
        expYear: parsed.expYear,
        cvv,
        brand,
        expiryDisplay,
      };
    } finally {
      extracted.cardholderName = secureClearString(extracted.cardholderName);
      extracted.cardNumber = secureClearString(extracted.cardNumber);
      extracted.expiryDate = secureClearString(extracted.expiryDate);
      extracted.cvv = secureClearString(extracted.cvv);
      cardholderName = secureClearString(cardholderName);
      cardNumber = secureClearString(cardNumber);
      cvv = secureClearString(cvv);
    }
  } catch (cause) {
    logger.error('Failed to read card details for extension', {
      itemId: request.itemId,
      cause: cause instanceof Error ? cause.message : String(cause),
    });
    return {
      requestId: request.requestId,
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.ERROR,
      code: ErrorCode.INTERNAL_ERROR,
      message: `Failed to read card details: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
}

// ---------------------------------------------------------------------------
// Request Handlers
// ---------------------------------------------------------------------------

/**
 * Handle GET_CREDENTIALS: Retrieve a single credential by item ID.
 *
 * Flow:
 * 1. Check vault is unlocked
 * 2. Fetch item from repository
 * 3. Decrypt password with master key
 * 4. Re-encrypt with session shared key
 * 5. Optionally generate OTP code
 * 6. Return encrypted credential
 */
function handleGetCredentials(
  request: GetCredentialsRequest,
  session: SessionState,
): ExtensionResponse {
  if (!isDatabaseOpen()) {
    return createVaultLockedResponse(request);
  }

  const masterKey = getMasterKey();
  if (!masterKey) {
    return createVaultLockedResponse(request);
  }

  const item = itemRepo.getById(request.itemId);
  if (!item) {
    return {
      requestId: request.requestId,
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.ERROR,
      code: ErrorCode.ITEM_NOT_FOUND,
      message: `Item not found: ${request.itemId}`,
    };
  }

  try {
    const matchableUrls = getItemMatchableUrls(item, masterKey);
    const additionalUrls = matchableUrls
      .filter((url) => url !== item.url)
      .slice(0, MAX_ADDITIONAL_URLS);
    const encryptedItem = buildEncryptedCredential(
      item,
      masterKey,
      session.sharedKey,
      request.includeOtp ?? false,
      { additionalUrls },
    );

    const auditDomain = getNormalizedAuditDomain(item.url);
    recordAuditEvent({
      eventType: 'extension_credential_read',
      severity: 'info',
      source: 'extension',
      metadata: auditDomain ? { domain: auditDomain } : null,
    });
    recordItemUsage(item.id, 'extension');

    return {
      requestId: request.requestId,
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.CREDENTIALS_RESPONSE,
      item: encryptedItem,
    };
  } catch (cause) {
    logger.error('Failed to build credential response', {
      itemId: request.itemId,
      cause: cause instanceof Error ? cause.message : String(cause),
    });
    return {
      requestId: request.requestId,
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.ERROR,
      code: ErrorCode.INTERNAL_ERROR,
      message: `Failed to retrieve credential: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
}

/**
 * Handle GET_MATCHING_ITEMS: Find credentials matching a URL/domain.
 *
 * Flow:
 * 1. Check vault is unlocked
 * 2. Extract domain from URL
 * 3. Fetch all items from repository
 * 4. Filter by domain match
 * 5. Encrypt each matching item with session key
 * 6. Return matching items (up to limit)
 */
function handleGetMatchingItems(
  request: GetMatchingItemsRequest,
  session: SessionState,
): ExtensionResponse {
  if (!isDatabaseOpen()) {
    return createVaultLockedResponse(request);
  }

  const masterKey = getMasterKey();
  if (!masterKey) {
    return createVaultLockedResponse(request);
  }

  const targetDomain = request.domain ?? extractDomain(request.url);
  if (!targetDomain) {
    return {
      requestId: request.requestId,
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.ERROR,
      code: ErrorCode.INVALID_URL,
      message: 'Could not extract domain from the provided URL.',
    };
  }

  try {
    const allItems = itemRepo.getAll();
    const limit = Math.min(
      request.limit ?? PROTOCOL_MAX_MATCHING_ITEMS,
      PROTOCOL_MAX_MATCHING_ITEMS,
    );

    const targetUrl = request.url || request.domain || '';
    const matched: Array<{ item: Item; matchedUrl: string; additionalUrls: string[] }> = [];
    for (const item of allItems) {
      if (matched.length >= limit) break;
      const matchableUrls = getItemMatchableUrls(item, masterKey);
      const matchMode = item.urlMatchMode ?? 'base_domain';
      const matchedUrl = matchableUrls.find((url) => matchesUrlWithMode(url, targetUrl, matchMode));
      if (!matchedUrl) continue;
      const additionalUrls = matchableUrls
        .filter((url) => url !== item.url)
        .slice(0, MAX_ADDITIONAL_URLS);
      matched.push({ item, matchedUrl, additionalUrls });
    }

    if (matched.length === 0) {
      return {
        requestId: request.requestId,
        timestamp: Date.now(),
        protocolVersion: 1,
        type: ExtensionResponseType.NO_MATCH_FOUND,
        searchedDomain: targetDomain,
        searchedUrl: request.url,
      };
    }

    const customFieldCounts = customFieldRepo.getCountsByItem();
    const encryptedItems = matched.map(({ item, matchedUrl, additionalUrls }) =>
      buildEncryptedCredential(item, masterKey, session.sharedKey, false, {
        matchedUrl,
        additionalUrls,
        customFieldCount: customFieldCounts.get(item.id) ?? 0,
      }),
    );

    return {
      requestId: request.requestId,
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.MATCHING_ITEMS_RESPONSE,
      items: encryptedItems,
      matchedDomain: targetDomain,
      totalCount: matched.length,
    };
  } catch (cause) {
    logger.error('Failed to find matching items', {
      url: request.url,
      domain: targetDomain,
      cause: cause instanceof Error ? cause.message : String(cause),
    });
    return {
      requestId: request.requestId,
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.ERROR,
      code: ErrorCode.INTERNAL_ERROR,
      message: `Failed to search credentials: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
}

/**
 * Handle COPY_TO_CLIPBOARD: Copy a credential field to the system clipboard.
 *
 * Flow:
 * 1. Check vault is unlocked
 * 2. Fetch item from repository
 * 3. Decrypt the requested field
 * 4. Copy to clipboard
 * 5. Schedule auto-clear after timeout
 * 6. Return confirmation
 */
function handleCopyToClipboard(
  request: CopyToClipboardRequest,
  _session: SessionState,
): ExtensionResponse {
  if (!isDatabaseOpen()) {
    return createVaultLockedResponse(request);
  }

  const masterKey = getMasterKey();
  if (!masterKey) {
    return createVaultLockedResponse(request);
  }

  const item = itemRepo.getById(request.itemId);
  if (!item) {
    return {
      requestId: request.requestId,
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.ERROR,
      code: ErrorCode.ITEM_NOT_FOUND,
      message: `Item not found: ${request.itemId}`,
    };
  }

  try {
    let valueToCopy: string | null = null;
    let clipboardType: 'username' | 'password' | 'otp' | 'other' = 'other';
    let customFieldType: CustomField['fieldType'] | null = null;

    switch (request.field) {
      case 'username': {
        valueToCopy = item.username ?? '';
        clipboardType = 'username';
        break;
      }
      case 'password': {
        clipboardType = 'password';
        if (!item.passwordEncrypted) {
          return {
            requestId: request.requestId,
            timestamp: Date.now(),
            protocolVersion: 1,
            type: ExtensionResponseType.ERROR,
            code: ErrorCode.NO_PASSWORD,
            message: 'This item has no password.',
          };
        }
        const passwordBuf = Buffer.from(item.passwordEncrypted);
        try {
          valueToCopy = decryptString(passwordBuf, masterKey);
        } finally {
          secureClear(passwordBuf);
        }
        break;
      }
      case 'otp': {
        clipboardType = 'otp';
        if (!item.otpSecretEncrypted) {
          return {
            requestId: request.requestId,
            timestamp: Date.now(),
            protocolVersion: 1,
            type: ExtensionResponseType.ERROR,
            code: ErrorCode.NO_OTP_CONFIGURED,
            message: 'This item has no OTP configured.',
          };
        }
        const otpBuf = Buffer.from(item.otpSecretEncrypted);
        let otpSecret: string | null = null;
        try {
          otpSecret = decryptString(otpBuf, masterKey);
          const totpConfig = {
            secret: otpSecret,
            period: item.otpPeriod || 30,
            digits: item.otpDigits || 6,
            algorithm: item.otpAlgorithm || 'SHA1',
          };
          valueToCopy = generateTOTP(otpSecret, totpConfig);
        } finally {
          if (otpSecret) secureClearString(otpSecret);
          secureClear(otpBuf);
        }
        break;
      }
      case 'custom_field': {
        if (!request.customFieldId) {
          return {
            requestId: request.requestId,
            timestamp: Date.now(),
            protocolVersion: 1,
            type: ExtensionResponseType.ERROR,
            code: ErrorCode.INVALID_MESSAGE,
            message: 'Missing or invalid "customFieldId" field.',
          };
        }
        try {
          assertValidId(request.customFieldId, 'customField');
        } catch {
          return {
            requestId: request.requestId,
            timestamp: Date.now(),
            protocolVersion: 1,
            type: ExtensionResponseType.ERROR,
            code: ErrorCode.INVALID_MESSAGE,
            message: 'Missing or invalid "customFieldId" field.',
          };
        }
        const field = customFieldRepo.getById(request.customFieldId);
        // Anti-IDOR: field must belong to the requested item (do not distinguish
        // "not found" from "belongs to another item").
        if (!field || field.itemId !== request.itemId) {
          return {
            requestId: request.requestId,
            timestamp: Date.now(),
            protocolVersion: 1,
            type: ExtensionResponseType.ERROR,
            code: ErrorCode.CUSTOM_FIELD_NOT_FOUND,
            message: 'Custom field not found for this item.',
          };
        }
        const valueBuf = Buffer.from(field.valueEncrypted);
        try {
          valueToCopy = decryptString(valueBuf, masterKey);
        } finally {
          secureClear(valueBuf);
        }
        clipboardType = field.fieldType === 'hidden' ? 'password' : 'other';
        customFieldType = field.fieldType;
        break;
      }
      default: {
        return {
          requestId: request.requestId,
          timestamp: Date.now(),
          protocolVersion: 1,
          type: ExtensionResponseType.ERROR,
          code: ErrorCode.INVALID_MESSAGE,
          message: `Unknown field: ${request.field}`,
        };
      }
    }

    if (!valueToCopy) {
      return {
        requestId: request.requestId,
        timestamp: Date.now(),
        protocolVersion: 1,
        type: ExtensionResponseType.ERROR,
        code: ErrorCode.CLIPBOARD_FAILED,
        message: `No ${request.field} value is available to copy.`,
      };
    }

    const clearSeconds = Math.min(
      request.clearAfterSeconds ?? DEFAULT_CLIPBOARD_CLEAR_SECONDS,
      MAX_CLIPBOARD_CLEAR_SECONDS,
    );
    const copyResult = (() => {
      try {
        return writeToClipboard(valueToCopy, {
          type: clipboardType,
          clearAfterSeconds: clearSeconds,
          showToast: true,
        });
      } finally {
        valueToCopy = secureClearString(valueToCopy);
      }
    })();

    logger.info('Copied field to clipboard via extension', {
      itemId: request.itemId,
      field: request.field,
      clearAfterSeconds: copyResult.clearAfterSeconds,
    });
    recordItemUsage(item.id, 'extension');
    recordVaultActivity('extension');
    if (customFieldType) {
      recordAuditEvent({
        eventType: 'extension_custom_field_copied',
        severity: 'info',
        source: 'extension',
        metadata: { itemId: request.itemId, fieldType: customFieldType },
      });
    }

    return {
      requestId: request.requestId,
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.CLIPBOARD_CONFIRMATION,
      field: request.field,
      clearAfterSeconds: copyResult.clearAfterSeconds,
    };
  } catch (cause) {
    logger.error('Failed to copy to clipboard', {
      itemId: request.itemId,
      field: request.field,
      cause: cause instanceof Error ? cause.message : String(cause),
    });
    return {
      requestId: request.requestId,
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.ERROR,
      code: ErrorCode.CLIPBOARD_FAILED,
      message: `Failed to copy to clipboard: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
}

function handleUpdateExtensionSettings(request: UpdateExtensionSettingsRequest): ExtensionResponse {
  const normalizedSettings = normalizeExtensionSettings(request.settings);
  if (!normalizedSettings) {
    return {
      requestId: request.requestId,
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.ERROR,
      code: ErrorCode.INVALID_MESSAGE,
      message: 'Extension settings payload is invalid.',
    };
  }

  if (!isDatabaseOpen()) {
    return {
      requestId: request.requestId,
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.ERROR,
      code: ErrorCode.VAULT_LOCKED,
      message: 'Desktop app settings sync requires an unlocked vault.',
    };
  }

  const db = getDatabase();
  if (!db) {
    return {
      requestId: request.requestId,
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.ERROR,
      code: ErrorCode.INTERNAL_ERROR,
      message: 'Database not available.',
    };
  }

  try {
    db.run(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      [EXTENSION_PREFERENCES_KEY, JSON.stringify(normalizedSettings)],
    );

    return {
      requestId: request.requestId,
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.EXTENSION_SETTINGS_RESPONSE,
      success: true,
      settings: normalizedSettings,
      message: 'Extension settings synced with desktop app.',
    };
  } catch (cause) {
    logger.error('Failed to sync extension settings', {
      cause: cause instanceof Error ? cause.message : String(cause),
    });
    return {
      requestId: request.requestId,
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.ERROR,
      code: ErrorCode.INTERNAL_ERROR,
      message: `Failed to sync extension settings: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
}

function handleCreateItem(request: CreateItemRequest, _session: SessionState): ExtensionResponse {
  if (!isDatabaseOpen()) {
    return createVaultLockedResponse(request);
  }

  const masterKey = getMasterKey();
  if (!masterKey) {
    return createVaultLockedResponse(request);
  }

  const validation = validateCreateItemFields(request);
  if (!validation.ok) {
    return {
      requestId: request.requestId,
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.ERROR,
      code: validation.code,
      message: validation.message,
    };
  }

  let passwordEncrypted: ArrayBuffer | null = null;
  let notesEncrypted: ArrayBuffer | null = null;

  try {
    const folderId = resolveExtensionItemFolder();

    if (itemRepo.existsByFolderIdAndTitle(folderId, validation.title)) {
      return {
        requestId: request.requestId,
        timestamp: Date.now(),
        protocolVersion: 1,
        type: ExtensionResponseType.ERROR,
        code: ErrorCode.INVALID_MESSAGE,
        message: 'An item with this title already exists in this folder.',
      };
    }

    passwordEncrypted = encryptString(validation.password, masterKey) as unknown as ArrayBuffer;
    if (validation.notes) {
      notesEncrypted = encryptString(validation.notes, masterKey) as unknown as ArrayBuffer;
    }

    const item = itemRepo.create(folderId, {
      title: validation.title,
      username: validation.username,
      passwordEncrypted,
      url: validation.url,
      notesEncrypted,
      emoji: null,
      coverImage: null,
    });

    const auditDomain = getNormalizedAuditDomain(validation.url);
    recordAuditEvent({
      eventType: 'extension_item_created',
      severity: 'info',
      source: 'extension',
      metadata: auditDomain ? { domain: auditDomain } : null,
    });
    saveDatabase();
    upsertIndexedItem(item.id, masterKey);
    broadcastVaultItemsChanged('extension_create', item.id);

    return {
      requestId: request.requestId,
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.CREATE_ITEM_RESPONSE,
      success: true,
      itemId: item.id,
      message: 'Item created.',
    };
  } catch (cause) {
    logger.error('Failed to create item from extension prompt', {
      url: request.url,
      cause: cause instanceof Error ? cause.message : String(cause),
    });
    return {
      requestId: request.requestId,
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.ERROR,
      code: ErrorCode.INTERNAL_ERROR,
      message: `Failed to create item: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  } finally {
    secureClear(passwordEncrypted as unknown as Buffer);
    secureClear(notesEncrypted as unknown as Buffer);
    secureClearString(validation.password);
    if (validation.notes) secureClearString(validation.notes);
  }
}

/**
 * Handle UPDATE_ITEM: Replace the password of an existing vault item.
 *
 * Flow:
 * 1. Check vault is unlocked and validate the new password field
 * 2. Fetch the item (ITEM_NOT_FOUND when missing)
 * 3. Archive the previous password ciphertext into password history
 * 4. Encrypt the new password with the master key and persist
 * 5. Refresh the search index and notify the desktop renderer
 */
function handleUpdateItem(request: UpdateItemRequest, _session: SessionState): ExtensionResponse {
  if (!isDatabaseOpen()) {
    return createVaultLockedResponse(request);
  }

  const masterKey = getMasterKey();
  if (!masterKey) {
    return createVaultLockedResponse(request);
  }

  if (!request.password) {
    return {
      requestId: request.requestId,
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.ERROR,
      code: ErrorCode.INVALID_MESSAGE,
      message: 'Password is required.',
    };
  }
  if (request.password.length > MAX_FIELD_LENGTHS.PASSWORD) {
    return {
      requestId: request.requestId,
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.ERROR,
      code: ErrorCode.INVALID_MESSAGE,
      message: `Password must be ${MAX_FIELD_LENGTHS.PASSWORD} characters or less.`,
    };
  }
  const passwordCharError = validateCharacters('password', request.password);
  if (passwordCharError) {
    return {
      requestId: request.requestId,
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.ERROR,
      code: ErrorCode.INVALID_MESSAGE,
      message: 'Password contains invalid characters.',
    };
  }

  const item = itemRepo.getById(request.itemId);
  if (!item) {
    return {
      requestId: request.requestId,
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.ERROR,
      code: ErrorCode.ITEM_NOT_FOUND,
      message: `Item not found: ${request.itemId}`,
    };
  }

  let passwordEncrypted: Buffer | null = null;
  let archivedBuf: Buffer | null = null;

  try {
    // Archive the previous password ciphertext before replacing it.
    if (item.passwordEncrypted) {
      archivedBuf = Buffer.from(item.passwordEncrypted);
      historyRepo.add(
        item.id,
        archivedBuf as unknown as ArrayBuffer,
        item.passwordUpdatedAt ?? item.updatedAt,
      );
      historyRepo.prune(item.id, PASSWORD_HISTORY_MAX_ENTRIES);
    }

    // Item-level revision hook: UPDATE_ITEM protocol v1 only carries the
    // password (handled by password history above). Non-password fields are
    // not part of this request, so no revision is created for password-only
    // updates; the hook keeps the shared path wired for any future fields.
    try {
      captureItemRevisionBeforeUpdate({ item, payload: {}, dek: masterKey });
    } catch (error) {
      logger.warn('Failed to capture item revision from extension update', {
        itemId: item.id,
        cause: error instanceof Error ? error.message : String(error),
      });
    }

    passwordEncrypted = encryptString(request.password, masterKey);
    itemRepo.update(item.id, {
      passwordEncrypted: passwordEncrypted as unknown as ArrayBuffer,
      passwordUpdatedAt: Date.now(),
    });

    const auditDomain = getNormalizedAuditDomain(item.url);
    recordAuditEvent({
      eventType: 'extension_item_updated',
      severity: 'info',
      source: 'extension',
      metadata: auditDomain ? { domain: auditDomain } : null,
    });
    saveDatabase();
    upsertIndexedItem(item.id, masterKey);
    broadcastVaultItemsChanged('extension_update', item.id);

    logger.info('Item password updated via extension', { itemId: item.id });

    return {
      requestId: request.requestId,
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.UPDATE_ITEM_RESPONSE,
      success: true,
      itemId: item.id,
      message: 'Password updated.',
    };
  } catch (cause) {
    logger.error('Failed to update item password from extension prompt', {
      itemId: request.itemId,
      cause: cause instanceof Error ? cause.message : String(cause),
    });
    return {
      requestId: request.requestId,
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.ERROR,
      code: ErrorCode.INTERNAL_ERROR,
      message: `Failed to update password: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  } finally {
    if (passwordEncrypted) secureClear(passwordEncrypted);
    if (archivedBuf) secureClear(archivedBuf);
    secureClearString(request.password);
  }
}

/**
 * Handle GET_ITEM_CUSTOM_FIELDS: metadata-only custom field list for one item.
 *
 * SECURITY: returns ONLY `{ id, label, fieldType }`. `valueEncrypted` is never
 * decrypted and never sent to the extension DOM. The actual copy happens in
 * `handleCopyToClipboard` (`field: 'custom_field'`) in the main process.
 */
function handleGetItemCustomFields(
  request: GetItemCustomFieldsRequest,
  session: SessionState,
): ExtensionResponse {
  const vaultError = validateVaultContext(session);
  if (vaultError) {
    return { ...vaultError, requestId: request.requestId };
  }

  if (!isDatabaseOpen()) {
    return createVaultLockedResponse(request);
  }

  try {
    assertValidId(request.itemId, 'item');
  } catch {
    return {
      requestId: request.requestId,
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.ERROR,
      code: ErrorCode.INVALID_MESSAGE,
      message: 'Missing or invalid "itemId" field.',
    };
  }

  const item = itemRepo.getById(request.itemId);
  if (!item) {
    return {
      requestId: request.requestId,
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.ERROR,
      code: ErrorCode.ITEM_NOT_FOUND,
      message: `Item not found: ${request.itemId}`,
    };
  }

  try {
    const fields: ExtensionCustomFieldMeta[] = customFieldRepo
      .getByItemId(item.id)
      .slice(0, EXTENSION_CUSTOM_FIELD_CONFIG.MAX_FIELDS_PER_ITEM)
      .map((field) => ({
        id: field.id,
        label: field.label,
        fieldType: field.fieldType,
      }));

    recordVaultActivity('extension');

    return {
      requestId: request.requestId,
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.ITEM_CUSTOM_FIELDS_RESPONSE,
      itemId: item.id,
      fields,
    };
  } catch (cause) {
    logger.error('Failed to load custom field metadata for extension', {
      itemId: request.itemId,
      cause: cause instanceof Error ? cause.message : String(cause),
    });
    return {
      requestId: request.requestId,
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.ERROR,
      code: ErrorCode.INTERNAL_ERROR,
      message: `Failed to load custom fields: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
}

/**
 * Handle SEARCH_ITEMS: Metadata-only vault search for the popup.
 *
 * Uses the in-memory search index (notes excluded per Fase 5 plan) and
 * projects each hit down to non-sensitive metadata — password material,
 * OTP secrets, notes, and hidden custom-field values never leave the host.
 */
function handleSearchItems(request: SearchItemsRequest, _session: SessionState): ExtensionResponse {
  if (!isDatabaseOpen()) {
    return createVaultLockedResponse(request);
  }

  const masterKey = getMasterKey();
  if (!masterKey) {
    return createVaultLockedResponse(request);
  }

  const limit = Math.min(
    Math.max(1, Math.trunc(request.limit ?? PROTOCOL_MAX_MATCHING_ITEMS)),
    PROTOCOL_MAX_MATCHING_ITEMS,
  );

  try {
    const results = querySearchIndex(request.query, {
      includeNotes: false,
      includeCustomFields: true,
      limit,
    });

    const customFieldCounts = customFieldRepo.getCountsByItem();
    const items: SearchItemMetadata[] = [];
    for (const result of results) {
      const item = itemRepo.getById(result.id);
      if (!item) continue;
      items.push({
        id: item.id,
        title: item.title,
        username: item.username ?? '',
        url: item.url ?? '',
        emoji: item.emoji ?? null,
        isFavorite: item.isFavorite,
        hasOtp: item.otpSecretEncrypted !== null && item.otpSecretEncrypted !== undefined,
        customFieldCount: customFieldCounts.get(item.id) ?? 0,
      });
    }

    return {
      requestId: request.requestId,
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.SEARCH_ITEMS_RESPONSE,
      items,
      totalCount: items.length,
    };
  } catch (cause) {
    logger.error('Failed to search vault items for extension', {
      cause: cause instanceof Error ? cause.message : String(cause),
    });
    return {
      requestId: request.requestId,
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.ERROR,
      code: ErrorCode.INTERNAL_ERROR,
      message: `Failed to search vault items: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
}

/**
 * Handle LOCK_VAULT: Lock the vault immediately.
 *
 * Flow:
 * 1. Save and close database
 * 2. Wipe all key material
 * 3. Return confirmation
 */
function handleLockVault(request: LockVaultRequest, _session: SessionState): ExtensionResponse {
  try {
    const lockedVaultId = lockCurrentVault();

    logger.info('Vault locked via extension request', { vaultId: lockedVaultId });

    return {
      requestId: request.requestId,
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.VAULT_LOCKED,
      message: 'Vault has been locked.',
    };
  } catch (cause) {
    logger.error('Failed to lock vault via extension', {
      cause: cause instanceof Error ? cause.message : String(cause),
    });
    return {
      requestId: request.requestId,
      timestamp: Date.now(),
      protocolVersion: 1,
      type: ExtensionResponseType.ERROR,
      code: ErrorCode.INTERNAL_ERROR,
      message: `Failed to lock vault: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
}

/**
 * Handle FOCUS_APP (Fase 1 v0.10.0): bring the desktop window forward and,
 * when the vault is unlocked, push an `app:navigate` deep-link event to the
 * renderer. Deliberately allowed while the vault is locked (no VAULT_LOCKED
 * rejection) so "Open App" can surface the Lock Screen — but the deep-link
 * route is only pushed when unlocked, and the response carries no secrets.
 */
export function handleFocusApp(request: FocusAppRequest, _session: SessionState): FocusAppResponse {
  const vaultLocked = !getActiveAuthVaultId() || !isDatabaseOpen();
  const focused = focusMainWindow();

  if (!vaultLocked && focused) {
    const route = request.route ?? 'home';
    if (route === 'newItem' || route === 'settings' || route === 'home') {
      const event: AppNavigateEvent = { route };
      if (request.prefillUrl !== undefined && isValidHttpUrl(request.prefillUrl)) {
        event.prefillUrl = request.prefillUrl;
      }
      if (request.prefillTitle !== undefined) {
        const sanitizedTitle = sanitizeField('itemTitle', request.prefillTitle).trim();
        if (sanitizedTitle) {
          event.prefillTitle = sanitizedTitle;
        }
      }
      try {
        getMainWindow()?.webContents.send(IPC_CHANNELS.APP_NAVIGATE, event);
      } catch {
        // Best-effort: headless mode has no window to notify.
      }
    }
  }

  logger.info('Desktop app focus requested via extension', {
    requestId: request.requestId,
    focused,
    vaultLocked,
    route: request.route ?? null,
  });

  return {
    requestId: request.requestId,
    timestamp: Date.now(),
    protocolVersion: 1,
    type: ExtensionResponseType.FOCUS_APP_RESPONSE,
    focused,
    vaultLocked,
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createVaultLockedResponse(request: { requestId: string }): ExtensionResponse {
  return {
    requestId: request.requestId,
    timestamp: Date.now(),
    protocolVersion: 1,
    type: ExtensionResponseType.VAULT_LOCKED,
    message:
      'Vault is locked. Please open the SecurePass Manager app and unlock your vault to continue.',
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Handle a validated request from the browser extension.
 *
 * This is the main entry point that routes requests to the appropriate
 * handler based on the request type. It enforces the security boundary:
 * - All requests must go through this service (no direct database access)
 * - Each request is validated against the session's vault context
 * - The session must have been established via ECDH handshake with a whitelisted extension
 *
 * @param request - The validated host request from the extension.
 * @param session - The active ECDH session with shared encryption key, extension ID, and vault context.
 * @returns The protocol response to send back to the extension.
 */
export function handleExtensionRequest(
  request: HostRequest,
  session: SessionState,
): ExtensionResponse {
  logger.debug('Extension request received', {
    type: request.type,
    requestId: request.requestId,
    sessionId: session.sessionId,
    extensionId: session.extensionId,
    vaultId: session.vaultId,
  });

  // Security boundary: validate vault context before processing any request
  if (request.type === HostRequestType.UPDATE_EXTENSION_SETTINGS) {
    return handleUpdateExtensionSettings(request as UpdateExtensionSettingsRequest);
  }

  // FOCUS_APP is intentionally exempt from the VAULT_LOCKED rejection (Fase 1):
  // "Open App" must be able to raise the Lock Screen while the vault is locked.
  // handleFocusApp only pushes deep-link routes when the vault is unlocked.
  if (request.type === HostRequestType.FOCUS_APP) {
    return handleFocusApp(request as FocusAppRequest, session);
  }

  const vaultError = validateVaultContext(session);
  if (vaultError) {
    return { ...vaultError, requestId: request.requestId };
  }

  // Authenticated extension request: keep the Main-Process auto-lock watchdog
  // alive while the user is actively working in the browser.
  recordVaultActivity('extension');

  switch (request.type) {
    case HostRequestType.GET_CREDENTIALS:
      return handleGetCredentials(request, session);

    case HostRequestType.GET_MATCHING_ITEMS:
      return handleGetMatchingItems(request, session);

    case HostRequestType.COPY_TO_CLIPBOARD:
      return handleCopyToClipboard(request, session);

    case HostRequestType.UPDATE_EXTENSION_SETTINGS:
      return handleUpdateExtensionSettings(request as UpdateExtensionSettingsRequest);

    case HostRequestType.CREATE_ITEM:
      return handleCreateItem(request, session);

    case HostRequestType.UPDATE_ITEM:
      return handleUpdateItem(request, session);

    case HostRequestType.SEARCH_ITEMS:
      return handleSearchItems(request, session);

    case HostRequestType.LOCK_VAULT:
      return handleLockVault(request, session);

    case HostRequestType.FOCUS_APP:
      return handleFocusApp(request, session);

    case HostRequestType.LIST_CARDS:
      return handleListCards(request as ListCardsRequest, session);

    case HostRequestType.GET_CARD_DETAILS:
      return handleGetCardDetails(request as GetCardDetailsRequest, session);

    case HostRequestType.GET_ITEM_CUSTOM_FIELDS:
      return handleGetItemCustomFields(request as GetItemCustomFieldsRequest, session);

    default: {
      const _exhaustive: never = request;
      return {
        requestId: (_exhaustive as { requestId: string }).requestId ?? 'unknown',
        timestamp: Date.now(),
        protocolVersion: 1,
        type: ExtensionResponseType.ERROR,
        code: ErrorCode.UNKNOWN_MESSAGE_TYPE,
        message: `Unknown request type: ${(_exhaustive as { type: string }).type}`,
      };
    }
  }
}

/**
 * Clean up any pending clipboard clear timer.
 * Call this when the app is shutting down.
 */
export function cleanupExtensionService(): void {
  // Clipboard lifecycle is centralized in clipboardService.
}
