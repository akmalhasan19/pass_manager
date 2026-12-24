import { ipcMain } from 'electron';
import { IPC_CHANNELS } from '../../shared/ipcChannels';
import {
  BULK_OPERATION_LIMITS,
  CUSTOM_FIELD_LIMITS,
  ITEM_DUPLICATE_CONFIG,
  MAX_FIELD_LENGTHS,
  OTP_DEFAULTS,
  PASSWORD_HISTORY_MAX_ENTRIES,
} from '../../shared/constants';
import {
  sanitizeCustomFieldLabel,
  sanitizeCustomFieldValue,
  sanitizeField,
  sanitizeTotpConfig,
  validateCharacters,
  validateCustomFieldCount,
  validateCustomFieldLabel,
  validateCustomFieldType,
  validateCustomFieldValue,
} from '../../shared/validation';
import { secureClear, secureClearString } from '../../shared/secureMemory';
import { assertValidId } from '../../shared/sqlSafety';
import { DEFAULT_URL_MATCH_MODE, isValidUrlMatchMode } from '../../shared/urlMatching';
import type {
  BulkOperationResult,
  CustomFieldDecrypted,
  CustomFieldInput,
  CustomFieldType,
  Item,
  ItemDecrypted,
  ItemDuplicateOptions,
  ItemRevisionFieldKey,
  PasswordHistoryEntryDecrypted,
  UrlMatchMode,
  TagUpdateInput,
  TotpConfig,
} from '../../shared/types';
import {
  CustomFieldRepository,
  type CustomFieldReplaceInput,
} from '../database/repositories/CustomFieldRepository';
import { FileAttachmentRepository } from '../database/repositories/FileAttachmentRepository';
import { FolderRepository } from '../database/repositories/FolderRepository';
import { ItemRepository } from '../database/repositories/ItemRepository';
import { PasswordHistoryRepository } from '../database/repositories/PasswordHistoryRepository';
import { TagRepository } from '../database/repositories/TagRepository';
import { TrashRepository } from '../database/repositories/TrashRepository';
import { isDatabaseOpen, getDatabase, saveDatabase } from '../database/connection';
import { getMasterKey } from './authHandlers';
import { encryptString, decryptString } from '../crypto/encryption';
import { logger } from '../../shared/logger';
import { upsertIndexedItem, removeIndexedItem } from '../services/searchIndexService';
import { recordItemUsage, resetUsageHistory } from '../services/usageTrackingService';
import { recordAuditEvent } from '../services/auditLogService';
import {
  captureItemRevisionBeforeUpdate,
  clearItemRevisions,
  getItemRevisionDetail,
  listItemRevisions,
  restoreItemRevision,
  type ItemRevisionUpdatePayload,
} from '../services/itemRevisionService';

/**
 * Best-effort search-index sync after an item mutation. Index failures must
 * never fail the CRUD operation itself (the repository search fallback in
 * ITEM_SEARCH covers a stale index), and only non-sensitive context is
 * logged.
 */
function safeUpsertIndexedItem(itemId: string, key: Buffer): void {
  try {
    upsertIndexedItem(itemId, key);
  } catch (error) {
    logger.warn('Failed to update search index for item', {
      itemId,
      cause: error instanceof Error ? error.message : String(error),
    });
  }
}

function safeRemoveIndexedItem(itemId: string): void {
  try {
    removeIndexedItem(itemId);
  } catch {
    // In-memory Map removal cannot fail meaningfully; ignore defensively.
  }
}

const folderRepo = new FolderRepository();
const itemRepo = new ItemRepository();
const historyRepo = new PasswordHistoryRepository();
const customFieldRepo = new CustomFieldRepository();
const tagRepo = new TagRepository();
const trashRepo = new TrashRepository();

/**
 * Debounce guard for password-history capture: if the newest archived entry
 * is younger than this, a further password change within the window is
 * treated as part of the same editing burst (e.g. manual typing with the
 * 800 ms auto-save) and is not archived again. This prevents duplicate
 * history entries for intermediate keystroke states.
 */
const PASSWORD_HISTORY_DEBOUNCE_MS = 5000;

/**
 * Validates and de-duplicates a bulk item-ID list. Rejects non-arrays,
 * non-string or malformed IDs, empty lists, and batches above the safety
 * cap. Preserves first-seen order so success/failure reporting is stable.
 */
function validateBulkItemIds(input: unknown): { ids: string[] } | { error: string } {
  if (!Array.isArray(input)) {
    return { error: 'Item IDs must be an array.' };
  }

  const ids: string[] = [];
  const seen = new Set<string>();
  for (const raw of input) {
    if (typeof raw !== 'string') {
      return { error: 'Item IDs must be strings.' };
    }
    try {
      assertValidId(raw, 'item');
    } catch (error) {
      return { error: error instanceof Error ? error.message : 'Invalid item ID.' };
    }
    if (!seen.has(raw)) {
      seen.add(raw);
      ids.push(raw);
    }
  }

  if (ids.length === 0) {
    return { error: 'At least one item must be selected.' };
  }
  if (ids.length > BULK_OPERATION_LIMITS.MAX_ITEMS_PER_BATCH) {
    return {
      error: `At most ${BULK_OPERATION_LIMITS.MAX_ITEMS_PER_BATCH} items can be processed at once.`,
    };
  }
  return { ids };
}

/**
 * Builds a unique duplicate title for an item: `"{title} (Copy)"`, then
 * `"{title} (Copy 2)"`, … up to `ITEM_DUPLICATE_CONFIG.MAX_COPY_COUNTER`.
 * Comparison is case-insensitive. When the suffix would exceed
 * `MAX_FIELD_LENGTHS.ITEM_TITLE`, the base title is truncated safely so
 * the result always fits the field limit.
 */
export function buildUniqueDuplicateTitle(baseTitle: string, existingTitles: string[]): string {
  const existing = new Set(existingTitles.map((title) => title.toLowerCase()));
  const base = baseTitle.length > 0 ? baseTitle : 'Untitled';

  const buildCandidate = (suffix: string): string => {
    const maxBaseLength = MAX_FIELD_LENGTHS.ITEM_TITLE - suffix.length;
    const trimmedBase = base.length > maxBaseLength ? base.slice(0, maxBaseLength) : base;
    return `${trimmedBase}${suffix}`;
  };

  const firstSuffix = ` (${ITEM_DUPLICATE_CONFIG.COPY_SUFFIX})`;
  const firstCandidate = buildCandidate(firstSuffix);
  if (!existing.has(firstCandidate.toLowerCase())) {
    return firstCandidate;
  }

  for (let counter = 2; counter <= ITEM_DUPLICATE_CONFIG.MAX_COPY_COUNTER; counter++) {
    const suffix = ` (${ITEM_DUPLICATE_CONFIG.COPY_SUFFIX} ${counter})`;
    const candidate = buildCandidate(suffix);
    if (!existing.has(candidate.toLowerCase())) {
      return candidate;
    }
  }

  // Every numbered suffix up to the cap is taken; fall back to the last
  // candidate (still within the length limit) rather than failing.
  return buildCandidate(
    ` (${ITEM_DUPLICATE_CONFIG.COPY_SUFFIX} ${ITEM_DUPLICATE_CONFIG.MAX_COPY_COUNTER})`,
  );
}

/**
 * Validates renderer-supplied duplication options. Non-boolean values are
 * rejected so a malformed payload can never silently widen the copy scope
 * (e.g. leaking the OTP secret). Defaults: password/notes/custom fields/
 * tags copied, OTP secret NOT copied.
 */
function normalizeDuplicateOptions(
  options: unknown,
): { options: Required<ItemDuplicateOptions> } | { error: string } {
  const defaults: Required<ItemDuplicateOptions> = {
    includePassword: true,
    includeOtp: false,
    includeNotes: true,
    includeCustomFields: true,
    includeTags: true,
  };

  if (options === undefined || options === null) {
    return { options: defaults };
  }
  if (typeof options !== 'object' || Array.isArray(options)) {
    return { error: 'Duplicate options must be an object.' };
  }

  const raw = options as Record<string, unknown>;
  const normalized: Required<ItemDuplicateOptions> = { ...defaults };
  const keys: Array<keyof ItemDuplicateOptions> = [
    'includePassword',
    'includeOtp',
    'includeNotes',
    'includeCustomFields',
    'includeTags',
  ];
  for (const keyName of keys) {
    const value = raw[keyName];
    if (value !== undefined) {
      if (typeof value !== 'boolean') {
        return { error: `Duplicate option "${keyName}" must be a boolean.` };
      }
      normalized[keyName] = value;
    }
  }
  return { options: normalized };
}

/**
 * Runs a synchronous SQLite mutation as one atomic transaction. Rolls back
 * on any thrown error so a fatal failure never leaves a partial batch.
 */
function runInTransaction<T>(work: () => T): T {
  const db = getDatabase();
  if (!db) {
    throw new Error('Database not open');
  }
  db.run('BEGIN TRANSACTION');
  try {
    const result = work();
    db.run('COMMIT');
    return result;
  } catch (error) {
    try {
      db.run('ROLLBACK');
    } catch {
      // Ignore rollback failure; preserve the original error.
    }
    throw error;
  }
}

/**
 * Populate `item.otp` with OTP config metadata for an Item.
 * Used by list-view IPC handlers before returning data to the renderer.
 *
 * SECURITY: The plaintext secret is NEVER included in the returned config.
 * Only period, digits, and algorithm are populated. OTP code generation
 * must be performed via the OTP_GENERATE IPC channel, which decrypts
 * the secret transiently in the main process.
 */
function decryptOtpForItem(item: Item, _key: Buffer): void {
  if (!item.otpSecretEncrypted) {
    item.otp = null;
    return;
  }
  // SECURITY: Do NOT decrypt the secret here. The renderer only needs
  // metadata to display OTP status and configuration details.
  item.otp = {
    secret: '', // Intentionally empty — secret never leaves main process
    period: item.otpPeriod,
    digits: item.otpDigits,
    algorithm: item.otpAlgorithm,
  };
}

/** Validated + sanitized custom field ready for encryption. */
interface NormalizedCustomField {
  id?: string;
  label: string;
  fieldType: CustomFieldType;
  value: string;
  sortOrder: number;
}

/**
 * Validates and sanitizes a client-supplied custom-fields payload.
 * Enforces the per-item count cap, label/value length limits, and the
 * `fieldType` enum shared with the renderer importers.
 */
function validateAndSanitizeCustomFields(
  input: unknown,
): { fields: NormalizedCustomField[] } | { error: string } {
  if (!Array.isArray(input)) {
    return { error: 'Custom fields must be an array.' };
  }

  if (validateCustomFieldCount(input.length)) {
    return {
      error: `An item can have at most ${CUSTOM_FIELD_LIMITS.MAX_FIELDS_PER_ITEM} custom fields.`,
    };
  }

  const fields: NormalizedCustomField[] = [];
  for (let i = 0; i < input.length; i++) {
    const raw = input[i] as Partial<CustomFieldInput> | null;
    if (!raw || typeof raw !== 'object') {
      return { error: `Custom field at position ${i + 1} is invalid.` };
    }

    const label = sanitizeCustomFieldLabel(typeof raw.label === 'string' ? raw.label : '');
    if (validateCustomFieldLabel(label)) {
      return {
        error: `Custom field label (position ${i + 1}) is required and must be ${CUSTOM_FIELD_LIMITS.MAX_LABEL_LENGTH} characters or less.`,
      };
    }

    if (validateCustomFieldType(raw.fieldType)) {
      return { error: `Custom field "${label}" has an invalid type.` };
    }

    const value = sanitizeCustomFieldValue(typeof raw.value === 'string' ? raw.value : '');
    if (validateCustomFieldValue(value)) {
      return {
        error: `Custom field "${label}" value must be ${CUSTOM_FIELD_LIMITS.MAX_VALUE_LENGTH} characters or less.`,
      };
    }

    fields.push({
      ...(typeof raw.id === 'string' && raw.id ? { id: raw.id } : {}),
      label,
      fieldType: raw.fieldType as CustomFieldType,
      value,
      sortOrder:
        typeof raw.sortOrder === 'number' && Number.isFinite(raw.sortOrder)
          ? Math.trunc(raw.sortOrder)
          : i,
    });
  }

  return { fields };
}

/** Encrypts every custom field value with AES-256-GCM for storage. */
function encryptCustomFieldsForStorage(
  fields: NormalizedCustomField[],
  key: Buffer,
): CustomFieldReplaceInput[] {
  return fields.map((field) => ({
    ...(field.id ? { id: field.id } : {}),
    label: field.label,
    fieldType: field.fieldType,
    valueEncrypted: encryptString(field.value, key) as unknown as ArrayBuffer,
    sortOrder: field.sortOrder,
  }));
}

/** SECURITY: Wipe encrypted custom-field buffers after DB persistence. */
function wipeEncryptedCustomFieldBuffers(fields: CustomFieldReplaceInput[]): void {
  for (const field of fields) {
    secureClear(field.valueEncrypted as unknown as Buffer);
  }
}

/**
 * Decrypts all custom fields for an item (single-item payloads only).
 * Entries that cannot be decrypted are skipped so one corrupted row does
 * not break the whole item fetch.
 */
function decryptCustomFieldsForItem(itemId: string, key: Buffer): CustomFieldDecrypted[] {
  const rows = customFieldRepo.getByItemId(itemId);
  const decrypted: CustomFieldDecrypted[] = [];

  for (const row of rows) {
    const valueBuf = Buffer.from(row.valueEncrypted);
    try {
      decrypted.push({
        id: row.id,
        itemId: row.itemId,
        label: row.label,
        fieldType: row.fieldType,
        value: decryptString(valueBuf, key),
        sortOrder: row.sortOrder,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      });
    } catch {
      // Skip undecryptable entries; remaining fields stay usable.
    } finally {
      // SECURITY: Wipe the ciphertext copy after transient decryption
      secureClear(valueBuf);
    }
  }

  return decrypted;
}

function decryptItem(item: Item, key: Buffer): ItemDecrypted {
  const tags = tagRepo.getByItem(item.id);

  let password = '';
  let passwordBuf: Buffer | null = null;
  if (item.passwordEncrypted) {
    passwordBuf = Buffer.from(item.passwordEncrypted);
    password = decryptString(passwordBuf, key);
  }

  let notes: string | null = null;
  let notesBuf: Buffer | null = null;
  if (item.notesEncrypted) {
    notesBuf = Buffer.from(item.notesEncrypted);
    notes = decryptString(notesBuf, key);
  }

  // SECURITY: OTP secret is NOT decrypted here. The renderer receives only
  // the config metadata (period, digits, algorithm). OTP code generation
  // and secret retrieval are handled via dedicated IPC channels
  // (OTP_GENERATE, OTP_GET_CONFIG) that keep the plaintext in the main
  // process scope and wipe it after use.
  let otp: TotpConfig | null = null;
  if (item.otpSecretEncrypted) {
    otp = {
      secret: '', // Intentionally empty — secret never leaves main process
      period: item.otpPeriod,
      digits: item.otpDigits,
      algorithm: item.otpAlgorithm,
    };
  }

  // SECURITY: Wipe temporary buffers containing encrypted data
  secureClear(passwordBuf);
  secureClear(notesBuf);

  return {
    id: item.id,
    folderId: item.folderId,
    title: item.title,
    username: item.username,
    password,
    url: item.url,
    urlMatchMode: item.urlMatchMode ?? DEFAULT_URL_MATCH_MODE,
    notes,
    emoji: item.emoji,
    coverImage: item.coverImage,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    passwordUpdatedAt: item.passwordUpdatedAt ?? null,
    lastUsedAt: item.lastUsedAt ?? null,
    useCount: item.useCount ?? 0,
    isFavorite: item.isFavorite,
    sortOrder: item.sortOrder,
    otp,
    tags: tags.length > 0 ? tags : undefined,
    // Custom fields are decrypted only for single-item payloads
    // (ITEM_GET_BY_ID / ITEM_CREATE / ITEM_UPDATE). List views spread the
    // raw Item and never call decryptItem, so values stay out of bulk
    // responses and memory.
    customFields: decryptCustomFieldsForItem(item.id, key),
  };
}

function serializeItemForTrash(item: Item): string {
  let passwordBase64: string | null = null;
  let passwordBuf: Buffer | null = null;
  if (item.passwordEncrypted) {
    passwordBuf = Buffer.from(item.passwordEncrypted);
    passwordBase64 = passwordBuf.toString('base64');
  }

  let notesBase64: string | null = null;
  let notesBuf: Buffer | null = null;
  if (item.notesEncrypted) {
    notesBuf = Buffer.from(item.notesEncrypted);
    notesBase64 = notesBuf.toString('base64');
  }

  let otpSecretBase64: string | null = null;
  let otpBuf: Buffer | null = null;
  if (item.otpSecretEncrypted) {
    otpBuf = Buffer.from(item.otpSecretEncrypted);
    otpSecretBase64 = otpBuf.toString('base64');
  }

  // Encrypted password history (ciphertext only, newest first). Entries from
  // trash payloads created before password-history support simply have no
  // `passwordHistory` property, which restore handles gracefully.
  const passwordHistory = historyRepo
    .getByItemId(item.id, PASSWORD_HISTORY_MAX_ENTRIES)
    .map((entry) => {
      const entryBuf = Buffer.from(entry.passwordEncrypted);
      const encoded = entryBuf.toString('base64');
      secureClear(entryBuf);
      return { passwordEncrypted: encoded, changedAt: entry.changedAt };
    });

  // Encrypted custom fields (ciphertext only, in stored order). Trash
  // payloads created before custom-field support simply have no
  // `customFields` property, which restore handles gracefully.
  const customFields = customFieldRepo.getByItemId(item.id).map((field) => {
    const fieldBuf = Buffer.from(field.valueEncrypted);
    const encoded = fieldBuf.toString('base64');
    secureClear(fieldBuf);
    return {
      label: field.label,
      fieldType: field.fieldType,
      valueEncrypted: encoded,
      sortOrder: field.sortOrder,
    };
  });

  // Attachments are removed from the DB when the item soft-deletes, so the
  // encrypted blob paths must be captured here for cleanup on permanent
  // delete / trash purge.
  const attachmentPaths = new FileAttachmentRepository().getByItem(item.id).map((attachment) => ({
    id: attachment.id,
    fileName: attachment.fileName,
    mimeType: attachment.mimeType,
    fileSize: attachment.fileSize,
    storagePath: attachment.storagePath,
    createdAt: attachment.createdAt,
  }));

  // Tag IDs are restored when the item comes back from Trash.
  const tagIds = tagRepo.getByItem(item.id).map((tag) => tag.id);

  // SECURITY: Wipe temporary buffers containing encrypted data
  secureClear(passwordBuf);
  secureClear(notesBuf);
  secureClear(otpBuf);

  return JSON.stringify({
    id: item.id,
    folderId: item.folderId,
    title: item.title,
    username: item.username,
    passwordEncrypted: passwordBase64,
    passwordUpdatedAt: item.passwordUpdatedAt ?? null,
    url: item.url,
    urlMatchMode: item.urlMatchMode ?? DEFAULT_URL_MATCH_MODE,
    notesEncrypted: notesBase64,
    emoji: item.emoji,
    coverImage: item.coverImage,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    isFavorite: item.isFavorite,
    sortOrder: item.sortOrder,
    otpSecretEncrypted: otpSecretBase64,
    otpPeriod: item.otpPeriod,
    otpDigits: item.otpDigits,
    otpAlgorithm: item.otpAlgorithm,
    passwordHistory,
    customFields,
    tags: tagIds,
    attachments: attachmentPaths,
  });
}

function deserializeItemFromTrash(json: string) {
  const parsed = JSON.parse(json);

  let passwordEncrypted: Buffer | null = null;
  if (parsed.passwordEncrypted) {
    passwordEncrypted = Buffer.from(parsed.passwordEncrypted, 'base64');
  }

  let notesEncrypted: Buffer | null = null;
  if (parsed.notesEncrypted) {
    notesEncrypted = Buffer.from(parsed.notesEncrypted, 'base64');
  }

  let otpSecretEncrypted: Buffer | null = null;
  if (parsed.otpSecretEncrypted) {
    otpSecretEncrypted = Buffer.from(parsed.otpSecretEncrypted, 'base64');
  }

  // Password history entries are still base64 ciphertext at this point;
  // decode them to Buffers so restore can persist them verbatim. Payloads
  // from older trash entries have no `passwordHistory` property.
  let passwordHistory: Array<{ passwordEncrypted: Buffer; changedAt: number }> | undefined;
  if (Array.isArray(parsed.passwordHistory)) {
    passwordHistory = [];
    for (const entry of parsed.passwordHistory) {
      if (entry && typeof entry.passwordEncrypted === 'string' && entry.passwordEncrypted) {
        passwordHistory.push({
          passwordEncrypted: Buffer.from(entry.passwordEncrypted, 'base64'),
          changedAt: typeof entry.changedAt === 'number' ? entry.changedAt : 0,
        });
      }
    }
  }

  // Custom fields are still base64 ciphertext at this point; decode them
  // to Buffers so restore can persist them verbatim. Payloads from older
  // trash entries have no `customFields` property.
  let customFields:
    | Array<{
        label: string;
        fieldType: CustomFieldType;
        valueEncrypted: Buffer;
        sortOrder: number;
      }>
    | undefined;
  if (Array.isArray(parsed.customFields)) {
    customFields = [];
    for (const entry of parsed.customFields) {
      if (
        entry &&
        typeof entry.label === 'string' &&
        typeof entry.valueEncrypted === 'string' &&
        entry.valueEncrypted
      ) {
        customFields.push({
          label: entry.label,
          fieldType: entry.fieldType as CustomFieldType,
          valueEncrypted: Buffer.from(entry.valueEncrypted, 'base64'),
          sortOrder: typeof entry.sortOrder === 'number' ? entry.sortOrder : 0,
        });
      }
    }
  }

  // Note: The base64 strings in parsed are now sensitive and should ideally
  // be cleared too, but JavaScript strings are immutable. The Buffers above
  // are the primary concern and are wiped by the caller after use.

  return {
    ...parsed,
    passwordEncrypted,
    notesEncrypted,
    otpSecretEncrypted,
    passwordHistory,
    customFields,
  };
}

export function registerItemHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.ITEM_GET_BY_FOLDER, (_event, { folderId }: { folderId: string }) => {
    try {
      if (!isDatabaseOpen()) {
        return { success: false, error: 'Database is not open.' };
      }

      const key = getMasterKey();
      if (!key) {
        return { success: false, error: 'No master key available. Unlock first.' };
      }

      const data = itemRepo.getByFolder(folderId);
      const itemsWithTags = data.map((item) => {
        decryptOtpForItem(item, key);
        const tags = tagRepo.getByItem(item.id);
        return { ...item, tags: tags.length > 0 ? tags : undefined };
      });

      return { success: true, data: itemsWithTags };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  });

  ipcMain.handle(IPC_CHANNELS.ITEM_GET_BY_ID, (_event, { id }: { id: string }) => {
    try {
      if (!isDatabaseOpen()) {
        return { success: false, error: 'Database is not open.' };
      }

      const key = getMasterKey();
      if (!key) {
        return { success: false, error: 'No master key available. Unlock first.' };
      }

      const item = itemRepo.getById(id);
      if (!item) {
        return { success: false, error: 'Item not found.' };
      }

      const data = decryptItem(item, key);
      return { success: true, data };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  });

  ipcMain.handle(
    IPC_CHANNELS.ITEM_CREATE,
    (
      _event,
      {
        folderId,
        ...fields
      }: {
        folderId: string;
        title: string;
        username?: string;
        password?: string | null;
        url?: string;
        urlMatchMode?: UrlMatchMode;
        notes?: string | null;
        emoji?: string | null;
        coverImage?: string | null;
        otpConfig?: TotpConfig | null;
        customFields?: CustomFieldInput[];
      },
    ) => {
      try {
        if (!isDatabaseOpen()) {
          return { success: false, error: 'Database is not open.' };
        }

        if (!fields.title || fields.title.trim().length === 0) {
          return { success: false, error: 'Item title is required.' };
        }

        const sanitizedTitle = sanitizeField('itemTitle', fields.title);
        const trimmedTitle = sanitizedTitle.trim();
        if (trimmedTitle.length === 0) {
          return { success: false, error: 'Item title is required.' };
        }
        if (trimmedTitle.length > MAX_FIELD_LENGTHS.ITEM_TITLE) {
          return {
            success: false,
            error: `Item title must be ${MAX_FIELD_LENGTHS.ITEM_TITLE} characters or less.`,
          };
        }

        const titleCharError = validateCharacters('itemTitle', trimmedTitle);
        if (titleCharError) {
          return { success: false, error: 'Item title contains invalid characters.' };
        }

        const sanitizedUsername =
          fields.username !== undefined ? sanitizeField('username', fields.username) : undefined;
        if (sanitizedUsername && sanitizedUsername.length > MAX_FIELD_LENGTHS.USERNAME) {
          return {
            success: false,
            error: `Username must be ${MAX_FIELD_LENGTHS.USERNAME} characters or less.`,
          };
        }
        if (sanitizedUsername) {
          const usernameCharError = validateCharacters('username', sanitizedUsername);
          if (usernameCharError) {
            return { success: false, error: 'Username contains invalid characters.' };
          }
        }
        if (fields.password && fields.password.length > MAX_FIELD_LENGTHS.PASSWORD) {
          return {
            success: false,
            error: `Password must be ${MAX_FIELD_LENGTHS.PASSWORD} characters or less.`,
          };
        }
        if (fields.password) {
          const passwordCharError = validateCharacters('password', fields.password);
          if (passwordCharError) {
            return { success: false, error: 'Password contains invalid characters.' };
          }
        }
        const sanitizedUrl =
          fields.url !== undefined ? sanitizeField('url', fields.url) : undefined;
        if (sanitizedUrl && sanitizedUrl.length > MAX_FIELD_LENGTHS.URL) {
          return {
            success: false,
            error: `URL must be ${MAX_FIELD_LENGTHS.URL} characters or less.`,
          };
        }
        if (sanitizedUrl) {
          const urlCharError = validateCharacters('url', sanitizedUrl);
          if (urlCharError) {
            return { success: false, error: 'URL contains invalid characters.' };
          }
        }
        if (fields.urlMatchMode !== undefined && !isValidUrlMatchMode(fields.urlMatchMode)) {
          return { success: false, error: 'Invalid URL match mode.' };
        }
        const normalizedUrlMatchMode = isValidUrlMatchMode(fields.urlMatchMode)
          ? fields.urlMatchMode
          : DEFAULT_URL_MATCH_MODE;
        if (fields.notes && fields.notes.length > MAX_FIELD_LENGTHS.NOTES) {
          return {
            success: false,
            error: `Notes must be ${MAX_FIELD_LENGTHS.NOTES} characters or less.`,
          };
        }
        if (fields.notes) {
          const notesCharError = validateCharacters('notes', fields.notes);
          if (notesCharError) {
            return { success: false, error: 'Notes contain invalid characters.' };
          }
        }
        let normalizedOtpConfig: TotpConfig | null = null;
        if (fields.otpConfig !== undefined && fields.otpConfig !== null) {
          const { sanitized, error } = sanitizeTotpConfig(fields.otpConfig);
          if (error) {
            return { success: false, error: 'Invalid OTP configuration: ' + error };
          }
          normalizedOtpConfig = sanitized;
        }

        let normalizedCustomFields: NormalizedCustomField[] | null = null;
        if (fields.customFields !== undefined) {
          const customResult = validateAndSanitizeCustomFields(fields.customFields);
          if ('error' in customResult) {
            return { success: false, error: customResult.error };
          }
          normalizedCustomFields = customResult.fields;
        }

        const titleDuplicateExists = itemRepo.existsByFolderIdAndTitle(folderId, trimmedTitle);
        if (titleDuplicateExists) {
          return {
            success: false,
            error: 'An item with this title already exists in this folder.',
          };
        }

        const key = getMasterKey();
        if (!key) {
          return { success: false, error: 'No master key available. Unlock first.' };
        }

        let passwordEncrypted: ArrayBuffer | null = null;
        if (fields.password) {
          passwordEncrypted = encryptString(fields.password, key) as unknown as ArrayBuffer;
        }

        let notesEncrypted: ArrayBuffer | null = null;
        if (fields.notes) {
          notesEncrypted = encryptString(fields.notes, key) as unknown as ArrayBuffer;
        }

        let otpSecretEncrypted: ArrayBuffer | null = null;
        let otpPeriod = OTP_DEFAULTS.PERIOD;
        let otpDigits = OTP_DEFAULTS.DIGITS;
        let otpAlgorithm = OTP_DEFAULTS.ALGORITHM;
        if (normalizedOtpConfig) {
          otpSecretEncrypted = encryptString(
            normalizedOtpConfig.secret,
            key,
          ) as unknown as ArrayBuffer;
          otpPeriod = normalizedOtpConfig.period;
          otpDigits = normalizedOtpConfig.digits;
          otpAlgorithm = normalizedOtpConfig.algorithm;
        }

        const item = itemRepo.create(folderId, {
          title: trimmedTitle,
          username: sanitizedUsername ?? '',
          passwordEncrypted,
          url: sanitizedUrl ?? '',
          urlMatchMode: normalizedUrlMatchMode,
          notesEncrypted,
          emoji: fields.emoji ?? null,
          coverImage: fields.coverImage ?? null,
          otpSecretEncrypted,
          otpPeriod,
          otpDigits,
          otpAlgorithm,
        });

        // SECURITY: Wipe encrypted buffers after they've been persisted to DB
        secureClear(passwordEncrypted as unknown as Buffer);
        secureClear(notesEncrypted as unknown as Buffer);
        secureClear(otpSecretEncrypted as unknown as Buffer);

        if (normalizedCustomFields !== null) {
          const encryptedCustomFields = encryptCustomFieldsForStorage(normalizedCustomFields, key);
          try {
            customFieldRepo.replaceForItem(item.id, encryptedCustomFields);
          } finally {
            // SECURITY: Wipe encrypted buffers after DB persistence
            wipeEncryptedCustomFieldBuffers(encryptedCustomFields);
          }
        }

        safeUpsertIndexedItem(item.id, key);

        const data = decryptItem(item, key);
        return { success: true, data };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error',
        };
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.ITEM_DUPLICATE,
    (
      _event,
      {
        itemId,
        options,
      }: {
        itemId: string;
        options?: ItemDuplicateOptions;
      },
    ) => {
      // Transient plaintext material collected for fresh-IV re-encryption;
      // every entry is wiped in the finally block below.
      const plaintexts: string[] = [];
      const encryptedBuffers: Buffer[] = [];

      try {
        if (!isDatabaseOpen()) {
          return { success: false, error: 'Database is not open.' };
        }

        const activeDek = getMasterKey();
        if (!activeDek) {
          return { success: false, error: 'No master key available. Unlock first.' };
        }

        try {
          assertValidId(itemId, 'item');
        } catch (error) {
          return {
            success: false,
            error: error instanceof Error ? error.message : 'Invalid item ID.',
          };
        }

        const normalizedOptions = normalizeDuplicateOptions(options);
        if ('error' in normalizedOptions) {
          return { success: false, error: normalizedOptions.error };
        }
        const opts = normalizedOptions.options;

        const sourceItem = itemRepo.getById(itemId);
        if (!sourceItem) {
          return { success: false, error: 'Item not found.' };
        }

        const existingTitles = itemRepo.getByFolder(sourceItem.folderId).map((item) => item.title);
        const newTitle = buildUniqueDuplicateTitle(sourceItem.title, existingTitles);

        // SECURITY: Fresh-IV re-encryption. Every copied secret field is
        // decrypted transiently and re-encrypted with a new random IV;
        // raw ciphertext is never copied between rows.
        let newPasswordEncrypted: ArrayBuffer | null = null;
        let newNotesEncrypted: ArrayBuffer | null = null;
        let newOtpSecretEncrypted: ArrayBuffer | null = null;

        let passwordBuf: Buffer | null = null;
        if (opts.includePassword && sourceItem.passwordEncrypted) {
          passwordBuf = Buffer.from(sourceItem.passwordEncrypted);
          const passwordPlaintext = decryptString(passwordBuf, activeDek);
          plaintexts.push(passwordPlaintext);
          const encrypted = encryptString(passwordPlaintext, activeDek);
          encryptedBuffers.push(encrypted);
          newPasswordEncrypted = encrypted as unknown as ArrayBuffer;
        }

        let notesBuf: Buffer | null = null;
        if (opts.includeNotes && sourceItem.notesEncrypted) {
          notesBuf = Buffer.from(sourceItem.notesEncrypted);
          const notesPlaintext = decryptString(notesBuf, activeDek);
          plaintexts.push(notesPlaintext);
          const encrypted = encryptString(notesPlaintext, activeDek);
          encryptedBuffers.push(encrypted);
          newNotesEncrypted = encrypted as unknown as ArrayBuffer;
        }

        let otpBuf: Buffer | null = null;
        if (opts.includeOtp && sourceItem.otpSecretEncrypted) {
          otpBuf = Buffer.from(sourceItem.otpSecretEncrypted);
          const otpPlaintext = decryptString(otpBuf, activeDek);
          plaintexts.push(otpPlaintext);
          const encrypted = encryptString(otpPlaintext, activeDek);
          encryptedBuffers.push(encrypted);
          newOtpSecretEncrypted = encrypted as unknown as ArrayBuffer;
        }

        // Pre-encrypt custom fields before opening the transaction so the
        // write phase stays minimal and cannot fail mid-transaction on a
        // decryption error.
        let newCustomFields: CustomFieldReplaceInput[] = [];
        if (opts.includeCustomFields) {
          newCustomFields = customFieldRepo.getByItemId(sourceItem.id).map((field) => {
            const fieldBuf = Buffer.from(field.valueEncrypted);
            try {
              const valuePlaintext = decryptString(fieldBuf, activeDek);
              plaintexts.push(valuePlaintext);
              const encrypted = encryptString(valuePlaintext, activeDek);
              encryptedBuffers.push(encrypted);
              return {
                label: field.label,
                fieldType: field.fieldType,
                valueEncrypted: encrypted as unknown as ArrayBuffer,
                sortOrder: field.sortOrder,
              };
            } finally {
              // SECURITY: Wipe the ciphertext copy after transient decryption
              secureClear(fieldBuf);
            }
          });
        }

        const sourceTags = opts.includeTags ? tagRepo.getByItem(sourceItem.id) : [];

        let newItem: Item | null = null;
        runInTransaction(() => {
          newItem = itemRepo.create(sourceItem.folderId, {
            title: newTitle,
            username: sourceItem.username,
            passwordEncrypted: newPasswordEncrypted,
            passwordUpdatedAt:
              opts.includePassword && sourceItem.passwordEncrypted ? Date.now() : null,
            url: sourceItem.url,
            urlMatchMode: sourceItem.urlMatchMode,
            notesEncrypted: newNotesEncrypted,
            emoji: sourceItem.emoji,
            coverImage: sourceItem.coverImage,
            otpSecretEncrypted: newOtpSecretEncrypted,
            otpPeriod: sourceItem.otpPeriod,
            otpDigits: sourceItem.otpDigits,
            otpAlgorithm: sourceItem.otpAlgorithm,
          });

          if (opts.includeCustomFields && newCustomFields.length > 0) {
            customFieldRepo.replaceForItem(newItem.id, newCustomFields, {
              transactional: false,
            });
          }

          for (const tag of sourceTags) {
            tagRepo.attachToItem(newItem.id, tag.id);
          }
          // Deliberately NOT copied: item_password_history and attachments.
        });

        if (!newItem) {
          return { success: false, error: 'Failed to duplicate item.' };
        }

        saveDatabase();
        safeUpsertIndexedItem(newItem.id, activeDek);

        const data = decryptItem(newItem, activeDek);
        return { success: true, data };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error',
        };
      } finally {
        // SECURITY: Wipe sensitive material before leaving scope
        for (const plaintext of plaintexts) {
          secureClearString(plaintext);
        }
        for (const encrypted of encryptedBuffers) {
          secureClear(encrypted);
        }
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.ITEM_UPDATE,
    (
      _event,
      {
        id,
        ...fields
      }: {
        id: string;
        title?: string;
        username?: string;
        password?: string | null;
        url?: string;
        urlMatchMode?: UrlMatchMode;
        notes?: string | null;
        emoji?: string | null;
        coverImage?: string | null;
        isFavorite?: boolean;
        sortOrder?: number;
        otpConfig?: TotpConfig | null;
        customFields?: CustomFieldInput[];
      },
    ) => {
      try {
        if (!isDatabaseOpen()) {
          return { success: false, error: 'Database is not open.' };
        }

        const key = getMasterKey();
        if (!key) {
          return { success: false, error: 'No master key available. Unlock first.' };
        }

        const existing = itemRepo.getById(id);
        if (!existing) {
          return { success: false, error: 'Item not found.' };
        }

        const updateFields: Partial<{
          title: string;
          username: string;
          passwordEncrypted: ArrayBuffer | null;
          passwordUpdatedAt: number | null;
          url: string;
          urlMatchMode: UrlMatchMode;
          notesEncrypted: ArrayBuffer | null;
          emoji: string | null;
          coverImage: string | null;
          isFavorite: boolean;
          sortOrder: number;
          otpSecretEncrypted: ArrayBuffer | null;
          otpPeriod: number;
          otpDigits: number;
          otpAlgorithm: string;
        }> = {};

        if (fields.title !== undefined)
          updateFields.title = sanitizeField('itemTitle', fields.title).trim();
        if (fields.username !== undefined)
          updateFields.username = sanitizeField('username', fields.username);
        if (fields.password !== undefined) {
          updateFields.passwordEncrypted = fields.password
            ? (encryptString(fields.password, key) as unknown as ArrayBuffer)
            : null;
        }
        if (fields.url !== undefined) updateFields.url = sanitizeField('url', fields.url);
        if (fields.urlMatchMode !== undefined) {
          if (!isValidUrlMatchMode(fields.urlMatchMode)) {
            return { success: false, error: 'Invalid URL match mode.' };
          }
          updateFields.urlMatchMode = fields.urlMatchMode;
        }
        if (fields.notes !== undefined) {
          updateFields.notesEncrypted = fields.notes
            ? (encryptString(fields.notes, key) as unknown as ArrayBuffer)
            : null;
        }

        if (
          updateFields.title !== undefined &&
          updateFields.title.length > MAX_FIELD_LENGTHS.ITEM_TITLE
        ) {
          return {
            success: false,
            error: `Item title must be ${MAX_FIELD_LENGTHS.ITEM_TITLE} characters or less.`,
          };
        }
        if (updateFields.title !== undefined) {
          if (updateFields.title.length === 0) {
            return { success: false, error: 'Item title is required.' };
          }
          const titleCharError = validateCharacters('itemTitle', updateFields.title);
          if (titleCharError) {
            return { success: false, error: 'Item title contains invalid characters.' };
          }
        }
        if (
          updateFields.username !== undefined &&
          updateFields.username.length > MAX_FIELD_LENGTHS.USERNAME
        ) {
          return {
            success: false,
            error: `Username must be ${MAX_FIELD_LENGTHS.USERNAME} characters or less.`,
          };
        }
        if (updateFields.username !== undefined) {
          const usernameCharError = validateCharacters('username', updateFields.username);
          if (usernameCharError) {
            return { success: false, error: 'Username contains invalid characters.' };
          }
        }
        if (fields.password && fields.password.length > MAX_FIELD_LENGTHS.PASSWORD) {
          return {
            success: false,
            error: `Password must be ${MAX_FIELD_LENGTHS.PASSWORD} characters or less.`,
          };
        }
        if (fields.password) {
          const passwordCharError = validateCharacters('password', fields.password);
          if (passwordCharError) {
            return { success: false, error: 'Password contains invalid characters.' };
          }
        }
        if (updateFields.url !== undefined && updateFields.url.length > MAX_FIELD_LENGTHS.URL) {
          return {
            success: false,
            error: `URL must be ${MAX_FIELD_LENGTHS.URL} characters or less.`,
          };
        }
        if (updateFields.url !== undefined) {
          const urlCharError = validateCharacters('url', updateFields.url);
          if (urlCharError) {
            return { success: false, error: 'URL contains invalid characters.' };
          }
        }
        if (fields.notes && fields.notes.length > MAX_FIELD_LENGTHS.NOTES) {
          return {
            success: false,
            error: `Notes must be ${MAX_FIELD_LENGTHS.NOTES} characters or less.`,
          };
        }
        if (fields.notes) {
          const notesCharError = validateCharacters('notes', fields.notes);
          if (notesCharError) {
            return { success: false, error: 'Notes contain invalid characters.' };
          }
        }

        // Validate custom fields before any persistence so a rejected
        // payload never partially applies the update.
        let normalizedCustomFields: NormalizedCustomField[] | null = null;
        if (fields.customFields !== undefined) {
          const customResult = validateAndSanitizeCustomFields(fields.customFields);
          if ('error' in customResult) {
            return { success: false, error: customResult.error };
          }
          normalizedCustomFields = customResult.fields;
        }

        let normalizedOtpConfig: TotpConfig | null | undefined;
        if (fields.otpConfig !== undefined && fields.otpConfig !== null) {
          const { sanitized, error } = sanitizeTotpConfig(fields.otpConfig);
          if (error) {
            return { success: false, error: 'Invalid OTP configuration: ' + error };
          }
          normalizedOtpConfig = sanitized;
          updateFields.otpSecretEncrypted = encryptString(
            sanitized.secret,
            key,
          ) as unknown as ArrayBuffer;
          updateFields.otpPeriod = sanitized.period;
          updateFields.otpDigits = sanitized.digits;
          updateFields.otpAlgorithm = sanitized.algorithm;
        } else if (fields.otpConfig === null) {
          normalizedOtpConfig = null;
          updateFields.otpSecretEncrypted = null;
        }

        if (updateFields.title !== undefined && updateFields.title !== existing.title) {
          const titleDuplicateExists = itemRepo.existsByFolderIdAndTitle(
            existing.folderId,
            updateFields.title,
            id,
          );
          if (titleDuplicateExists) {
            return {
              success: false,
              error: 'An item with this title already exists in this folder.',
            };
          }
        }

        if (fields.emoji !== undefined) updateFields.emoji = fields.emoji;
        if (fields.coverImage !== undefined) updateFields.coverImage = fields.coverImage;
        if (fields.isFavorite !== undefined) updateFields.isFavorite = fields.isFavorite;
        if (fields.sortOrder !== undefined) updateFields.sortOrder = fields.sortOrder;

        // Encrypted password history capture. Only runs after every
        // validation above has passed, so a rejected update never archives.
        if (fields.password !== undefined) {
          const newPlaintext = fields.password ?? '';

          // Decrypt the current password transiently to tell a genuine
          // change apart from an auto-save of the unchanged value. If the
          // stored blob cannot be decrypted, treat the password as changed
          // and still archive the raw ciphertext below.
          let oldPlaintext: string | null = null;
          let oldBuf: Buffer | null = null;
          if (existing.passwordEncrypted) {
            oldBuf = Buffer.from(existing.passwordEncrypted);
            try {
              oldPlaintext = decryptString(oldBuf, key);
            } catch {
              oldPlaintext = null;
            }
          }

          const passwordChanged = existing.passwordEncrypted
            ? oldPlaintext === null || oldPlaintext !== newPlaintext
            : newPlaintext !== '';

          if (passwordChanged) {
            if (existing.passwordEncrypted) {
              const latest = historyRepo.getLatestByItemId(id);
              const withinDebounce =
                latest !== null && Date.now() - latest.changedAt < PASSWORD_HISTORY_DEBOUNCE_MS;
              if (!withinDebounce) {
                const archivedBuf = Buffer.from(existing.passwordEncrypted);
                try {
                  historyRepo.add(
                    id,
                    archivedBuf as unknown as ArrayBuffer,
                    existing.passwordUpdatedAt ?? existing.updatedAt,
                  );
                  historyRepo.prune(id, PASSWORD_HISTORY_MAX_ENTRIES);
                } finally {
                  // SECURITY: Wipe the archived ciphertext copy
                  secureClear(archivedBuf);
                }
              }
            }
            updateFields.passwordUpdatedAt = newPlaintext ? Date.now() : null;
          }

          // SECURITY: Wipe transient plaintext/ciphertext buffers
          if (oldPlaintext !== null) {
            oldPlaintext = secureClearString(oldPlaintext);
          }
          secureClear(oldBuf);
        }

        // Encrypted item-level revision capture (notes, custom fields, OTP,
        // metadata). Best-effort: a revision failure must not block the update.
        try {
          const revisionPayload: ItemRevisionUpdatePayload = {};
          if (updateFields.title !== undefined) revisionPayload.title = updateFields.title;
          if (updateFields.username !== undefined) {
            revisionPayload.username = updateFields.username;
          }
          if (updateFields.url !== undefined) revisionPayload.url = updateFields.url;
          if (updateFields.urlMatchMode !== undefined) {
            revisionPayload.urlMatchMode = updateFields.urlMatchMode;
          }
          if (fields.notes !== undefined) {
            revisionPayload.notes = fields.notes ? fields.notes : null;
          }
          if (normalizedOtpConfig !== undefined) {
            revisionPayload.otpConfig = normalizedOtpConfig;
          }
          if (normalizedCustomFields !== null) {
            revisionPayload.customFields = normalizedCustomFields;
          }
          captureItemRevisionBeforeUpdate({ item: existing, payload: revisionPayload, dek: key });
        } catch (error) {
          logger.warn('Failed to capture item revision before update', {
            itemId: id,
            cause: error instanceof Error ? error.message : String(error),
          });
        }

        const item = itemRepo.update(id, updateFields);
        if (!item) {
          return { success: false, error: 'Failed to update item.' };
        }

        // SECURITY: Wipe encrypted buffers after they've been persisted to DB
        if (updateFields.passwordEncrypted !== undefined) {
          secureClear(updateFields.passwordEncrypted as unknown as Buffer);
        }
        if (updateFields.notesEncrypted !== undefined) {
          secureClear(updateFields.notesEncrypted as unknown as Buffer);
        }
        if (updateFields.otpSecretEncrypted !== undefined) {
          secureClear(updateFields.otpSecretEncrypted as unknown as Buffer);
        }

        if (normalizedCustomFields !== null) {
          const encryptedCustomFields = encryptCustomFieldsForStorage(normalizedCustomFields, key);
          try {
            customFieldRepo.replaceForItem(id, encryptedCustomFields);
          } finally {
            // SECURITY: Wipe encrypted buffers after DB persistence
            wipeEncryptedCustomFieldBuffers(encryptedCustomFields);
          }
        }

        safeUpsertIndexedItem(id, key);

        const data = decryptItem(item, key);
        return { success: true, data };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error',
        };
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.ITEM_GET_PASSWORD_HISTORY,
    (_event, { itemId }: { itemId: string }) => {
      try {
        if (!isDatabaseOpen()) {
          return { success: false, error: 'Database is not open.' };
        }

        const key = getMasterKey();
        if (!key) {
          return { success: false, error: 'No master key available. Unlock first.' };
        }

        const item = itemRepo.getById(itemId);
        if (!item) {
          return { success: false, error: 'Item not found.' };
        }

        // Decrypt on demand only: the renderer calls this when the user
        // opens the history drawer, never during normal item loads.
        const entries = historyRepo.getByItemId(itemId, PASSWORD_HISTORY_MAX_ENTRIES);
        const data: PasswordHistoryEntryDecrypted[] = [];
        for (const entry of entries) {
          const entryBuf = Buffer.from(entry.passwordEncrypted);
          try {
            data.push({
              id: entry.id,
              itemId: entry.itemId,
              password: decryptString(entryBuf, key),
              changedAt: entry.changedAt,
            });
          } catch {
            // Skip entries that cannot be decrypted (e.g. corrupted blob);
            // the remaining history is still usable.
          } finally {
            // SECURITY: Wipe the ciphertext copy after transient decryption
            secureClear(entryBuf);
          }
        }

        return { success: true, data };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error',
        };
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.ITEM_RESTORE_PASSWORD_HISTORY,
    (_event, { itemId, historyId }: { itemId: string; historyId: string }) => {
      try {
        if (!isDatabaseOpen()) {
          return { success: false, error: 'Database is not open.' };
        }

        const key = getMasterKey();
        if (!key) {
          return { success: false, error: 'No master key available. Unlock first.' };
        }

        const existing = itemRepo.getById(itemId);
        if (!existing) {
          return { success: false, error: 'Item not found.' };
        }

        const entry = historyRepo.getById(historyId);
        if (!entry || entry.itemId !== itemId) {
          return { success: false, error: 'Password history entry not found.' };
        }

        // Decrypt the password being restored (transiently).
        const restoredBuf = Buffer.from(entry.passwordEncrypted);
        let restoredPlaintext: string;
        try {
          restoredPlaintext = decryptString(restoredBuf, key);
        } catch {
          secureClear(restoredBuf);
          return { success: false, error: 'Failed to decrypt password history entry.' };
        }
        secureClear(restoredBuf);

        // Decrypt the current password transiently so we can archive it
        // below and avoid a pointless restore when values already match.
        let currentPlaintext: string | null = null;
        let currentBuf: Buffer | null = null;
        if (existing.passwordEncrypted) {
          currentBuf = Buffer.from(existing.passwordEncrypted);
          try {
            currentPlaintext = decryptString(currentBuf, key);
          } catch {
            currentPlaintext = null;
          }
        }

        if (currentPlaintext !== null && currentPlaintext === restoredPlaintext) {
          // Already the current password — nothing to archive or change.
          restoredPlaintext = secureClearString(restoredPlaintext);
          currentPlaintext = secureClearString(currentPlaintext);
          secureClear(currentBuf);
          return { success: true, data: decryptItem(existing, key) };
        }

        // Archive the password being replaced before restoring the old one.
        if (existing.passwordEncrypted) {
          const archivedBuf = Buffer.from(existing.passwordEncrypted);
          try {
            historyRepo.add(
              itemId,
              archivedBuf as unknown as ArrayBuffer,
              existing.passwordUpdatedAt ?? existing.updatedAt,
            );
            historyRepo.prune(itemId, PASSWORD_HISTORY_MAX_ENTRIES);
          } finally {
            // SECURITY: Wipe the archived ciphertext copy
            secureClear(archivedBuf);
          }
        }

        const restoredEncrypted = encryptString(restoredPlaintext, key) as unknown as ArrayBuffer;
        const updated = itemRepo.update(itemId, {
          passwordEncrypted: restoredEncrypted,
          passwordUpdatedAt: Date.now(),
        });

        // SECURITY: Wipe encrypted buffer and transient plaintexts
        secureClear(restoredEncrypted as unknown as Buffer);
        restoredPlaintext = secureClearString(restoredPlaintext);
        if (currentPlaintext !== null) {
          currentPlaintext = secureClearString(currentPlaintext);
        }
        secureClear(currentBuf);

        if (!updated) {
          return { success: false, error: 'Failed to restore password.' };
        }

        // The restored entry is now the current password; remove it from
        // history so it cannot be restored again as a duplicate.
        historyRepo.deleteById(entry.id);

        const data = decryptItem(updated, key);
        return { success: true, data };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error',
        };
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.ITEM_CLEAR_PASSWORD_HISTORY,
    (_event, { itemId }: { itemId: string }) => {
      try {
        if (!isDatabaseOpen()) {
          return { success: false, error: 'Database is not open.' };
        }

        const key = getMasterKey();
        if (!key) {
          return { success: false, error: 'No master key available. Unlock first.' };
        }

        const item = itemRepo.getById(itemId);
        if (!item) {
          return { success: false, error: 'Item not found.' };
        }

        historyRepo.clearByItemId(itemId);

        return { success: true };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error',
        };
      }
    },
  );

  ipcMain.handle(IPC_CHANNELS.ITEM_GET_REVISIONS, (_event, { itemId }: { itemId: string }) => {
    try {
      if (!isDatabaseOpen()) {
        return { success: false, error: 'Database is not open.' };
      }

      const key = getMasterKey();
      if (!key) {
        return { success: false, error: 'No master key available. Unlock first.' };
      }

      const item = itemRepo.getById(itemId);
      if (!item) {
        return { success: false, error: 'Item not found.' };
      }

      // Metadata-only: snapshot blobs are never decrypted for the list view.
      return { success: true, data: listItemRevisions(itemId) };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  });

  ipcMain.handle(
    IPC_CHANNELS.ITEM_GET_REVISION_DETAIL,
    (_event, { itemId, revisionId }: { itemId: string; revisionId: string }) => {
      try {
        if (!isDatabaseOpen()) {
          return { success: false, error: 'Database is not open.' };
        }

        const key = getMasterKey();
        if (!key) {
          return { success: false, error: 'No master key available. Unlock first.' };
        }

        const item = itemRepo.getById(itemId);
        if (!item) {
          return { success: false, error: 'Item not found.' };
        }

        const data = getItemRevisionDetail(itemId, revisionId, key);
        return { success: true, data };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error',
        };
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.ITEM_RESTORE_REVISION,
    (
      _event,
      {
        itemId,
        revisionId,
        fields,
      }: { itemId: string; revisionId: string; fields?: ItemRevisionFieldKey[] },
    ) => {
      try {
        if (!isDatabaseOpen()) {
          return { success: false, error: 'Database is not open.' };
        }

        const key = getMasterKey();
        if (!key) {
          return { success: false, error: 'No master key available. Unlock first.' };
        }

        const existing = itemRepo.getById(itemId);
        if (!existing) {
          return { success: false, error: 'Item not found.' };
        }

        const updated = restoreItemRevision(itemId, revisionId, key, fields);
        return { success: true, data: decryptItem(updated, key) };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error',
        };
      }
    },
  );

  ipcMain.handle(IPC_CHANNELS.ITEM_CLEAR_REVISIONS, (_event, { itemId }: { itemId: string }) => {
    try {
      if (!isDatabaseOpen()) {
        return { success: false, error: 'Database is not open.' };
      }

      const key = getMasterKey();
      if (!key) {
        return { success: false, error: 'No master key available. Unlock first.' };
      }

      const item = itemRepo.getById(itemId);
      if (!item) {
        return { success: false, error: 'Item not found.' };
      }

      clearItemRevisions(itemId);
      saveDatabase();
      recordAuditEvent({
        eventType: 'item_revisions_cleared',
        severity: 'warning',
        source: 'desktop',
        metadata: { itemId },
      });
      return { success: true };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  });

  ipcMain.handle(IPC_CHANNELS.ITEM_DELETE, (_event, { id }: { id: string }) => {
    try {
      if (!isDatabaseOpen()) {
        return { success: false, error: 'Database is not open.' };
      }

      const key = getMasterKey();
      if (!key) {
        return { success: false, error: 'No master key available. Unlock first.' };
      }

      const item = itemRepo.getById(id);
      if (!item) {
        return { success: false, error: 'Item not found.' };
      }

      const serialized = serializeItemForTrash(item);
      const encrypted = encryptString(serialized, key) as unknown as ArrayBuffer;
      trashRepo.add('item', id, item.folderId, encrypted);
      // SECURITY: Wipe encrypted buffer after storing in trash
      secureClear(encrypted as Buffer);

      itemRepo.delete(id);
      safeRemoveIndexedItem(id);

      return { success: true };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  });

  ipcMain.handle(IPC_CHANNELS.ITEM_RESTORE, (_event, { id }: { id: string }) => {
    try {
      if (!isDatabaseOpen()) {
        return { success: false, error: 'Database is not open.' };
      }

      const key = getMasterKey();
      if (!key) {
        return { success: false, error: 'No master key available. Unlock first.' };
      }

      const allTrash = trashRepo.getAll();
      const entry = allTrash.find((e) => e.originalType === 'item' && e.originalId === id);

      if (!entry) {
        return { success: false, error: 'Item not found in trash.' };
      }

      if (!entry.dataEncrypted) {
        return { success: false, error: 'No data in trash entry.' };
      }

      const encryptedBuf = Buffer.from(entry.dataEncrypted);
      const decrypted = decryptString(encryptedBuf, key);
      // SECURITY: Wipe sensitive material before leaving scope
      secureClear(encryptedBuf);

      const itemData = deserializeItemFromTrash(decrypted);
      // SECURITY: Wipe immutable string reference — V8 strings cannot be
      // zeroed in place, but we drop the reference to allow GC collection.
      secureClearString(decrypted);

      const db = getDatabase();
      if (!db) {
        return { success: false, error: 'Database not available.' };
      }

      if (itemData.folderId) {
        const folder = folderRepo.getById(itemData.folderId);
        if (!folder) {
          return { success: false, error: 'Original folder no longer exists.' };
        }
      }

      const now = Date.now();
      db.run(
        `INSERT INTO items (id, folder_id, title, username, password_encrypted, password_updated_at, url, url_match_mode, notes_encrypted, emoji, cover_image, created_at, updated_at, is_favorite, sort_order, otp_secret, otp_period, otp_digits, otp_algorithm)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          itemData.id,
          itemData.folderId,
          itemData.title,
          itemData.username ?? '',
          itemData.passwordEncrypted,
          itemData.passwordUpdatedAt ?? null,
          itemData.url ?? '',
          isValidUrlMatchMode(itemData.urlMatchMode)
            ? itemData.urlMatchMode
            : DEFAULT_URL_MATCH_MODE,
          itemData.notesEncrypted,
          itemData.emoji,
          itemData.coverImage,
          itemData.createdAt,
          now,
          itemData.isFavorite ? 1 : 0,
          itemData.sortOrder ?? 0,
          itemData.otpSecretEncrypted ?? null,
          itemData.otpPeriod ?? OTP_DEFAULTS.PERIOD,
          itemData.otpDigits ?? OTP_DEFAULTS.DIGITS,
          itemData.otpAlgorithm ?? OTP_DEFAULTS.ALGORITHM,
        ],
      );

      // Restore encrypted password history captured at delete time.
      // Older trash payloads have no history and simply restore the item.
      if (Array.isArray(itemData.passwordHistory) && itemData.passwordHistory.length > 0) {
        for (const historyEntry of itemData.passwordHistory) {
          if (historyEntry?.passwordEncrypted) {
            historyRepo.add(
              itemData.id,
              historyEntry.passwordEncrypted as unknown as ArrayBuffer,
              historyEntry.changedAt,
            );
            // SECURITY: Wipe the deserialized ciphertext buffer after insert
            secureClear(historyEntry.passwordEncrypted);
          }
        }
        historyRepo.prune(itemData.id, PASSWORD_HISTORY_MAX_ENTRIES);
      }

      // Restore encrypted custom fields captured at delete time. Older
      // trash payloads have no fields and simply restore the item.
      if (Array.isArray(itemData.customFields) && itemData.customFields.length > 0) {
        const restoredFields = itemData.customFields
          .filter(
            (field: { label?: unknown; valueEncrypted?: unknown }) =>
              field && typeof field.label === 'string' && field.valueEncrypted,
          )
          .slice(0, CUSTOM_FIELD_LIMITS.MAX_FIELDS_PER_ITEM)
          .map(
            (
              field: {
                label: string;
                fieldType: CustomFieldType;
                valueEncrypted: Buffer;
                sortOrder?: number;
              },
              index: number,
            ) => ({
              label: field.label,
              fieldType: field.fieldType,
              valueEncrypted: field.valueEncrypted as unknown as ArrayBuffer,
              sortOrder: typeof field.sortOrder === 'number' ? field.sortOrder : index,
            }),
          );
        if (restoredFields.length > 0) {
          customFieldRepo.replaceForItem(itemData.id, restoredFields);
        }
        // SECURITY: Wipe deserialized ciphertext buffers after insert
        for (const field of itemData.customFields) {
          if (field?.valueEncrypted) {
            secureClear(field.valueEncrypted);
          }
        }
      }

      // SECURITY: Wipe deserialized encrypted buffers after DB insert
      secureClear(itemData.passwordEncrypted);
      secureClear(itemData.notesEncrypted);
      secureClear(itemData.otpSecretEncrypted);

      trashRepo.removeByOriginalId(id);

      safeUpsertIndexedItem(itemData.id, key);

      const restored = itemRepo.getById(itemData.id);
      const tags = tagRepo.getByItem(itemData.id);
      const data = { ...restored, tags: tags.length > 0 ? tags : undefined };

      return { success: true, data };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  });

  ipcMain.handle(IPC_CHANNELS.ITEM_RECORD_USAGE, (_event, payload: { itemId: string }) => {
    try {
      if (!isDatabaseOpen()) {
        return { success: false, error: 'Database is not open.' };
      }
      const itemId = payload?.itemId;
      assertValidId(itemId, 'item');
      recordItemUsage(itemId, 'desktop');
      return { success: true };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  });

  ipcMain.handle(IPC_CHANNELS.ITEM_RESET_USAGE, () => {
    try {
      if (!isDatabaseOpen()) {
        return { success: false, error: 'Database is not open.' };
      }
      resetUsageHistory();
      recordAuditEvent({
        eventType: 'usage_stats_reset',
        severity: 'info',
        source: 'desktop',
      });
      saveDatabase();
      return { success: true };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  });

  ipcMain.handle(IPC_CHANNELS.ITEM_TOGGLE_FAVORITE, (_event, { id }: { id: string }) => {
    try {
      if (!isDatabaseOpen()) {
        return { success: false, error: 'Database is not open.' };
      }

      const item = itemRepo.getById(id);
      if (!item) {
        return { success: false, error: 'Item not found.' };
      }

      const updatedItem = itemRepo.update(id, {
        isFavorite: !item.isFavorite,
      });

      const tags = tagRepo.getByItem(id);
      const data = { ...updatedItem, tags: tags.length > 0 ? tags : undefined };

      return { success: true, data };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  });

  ipcMain.handle(IPC_CHANNELS.ITEM_GET_ALL, () => {
    try {
      if (!isDatabaseOpen()) {
        return { success: false, error: 'Database is not open.' };
      }
      const key = getMasterKey();
      if (!key) {
        return { success: false, error: 'No master key available. Unlock first.' };
      }
      const data = itemRepo.getAll();
      const itemsWithTags = data.map((item) => {
        decryptOtpForItem(item, key);
        const tags = tagRepo.getByItem(item.id);
        return { ...item, tags: tags.length > 0 ? tags : undefined };
      });
      return { success: true, data: itemsWithTags };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  });

  ipcMain.handle(
    IPC_CHANNELS.ITEM_MOVE,
    (_event, { itemId, targetFolderId }: { itemId: string; targetFolderId: string }) => {
      try {
        if (!isDatabaseOpen()) {
          return { success: false, error: 'Database is not open.' };
        }
        const key = getMasterKey();
        if (!key) {
          return { success: false, error: 'No master key available. Unlock first.' };
        }

        const item = itemRepo.getById(itemId);
        if (!item) {
          return { success: false, error: 'Item not found.' };
        }

        const targetFolder = folderRepo.getById(targetFolderId);
        if (!targetFolder) {
          return { success: false, error: 'Target folder not found.' };
        }

        // Already in the target folder: successful no-op.
        if (item.folderId === targetFolderId) {
          return { success: true, data: item };
        }

        if (itemRepo.existsByFolderIdAndTitle(targetFolderId, item.title, item.id)) {
          return {
            success: false,
            error: 'An item with this title already exists in the destination folder.',
          };
        }

        const moved = itemRepo.move(item.id, targetFolderId);
        saveDatabase();
        safeUpsertIndexedItem(item.id, key);

        return { success: true, data: moved };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error',
        };
      }
    },
  );

  ipcMain.handle(IPC_CHANNELS.ITEM_GET_FAVORITES, () => {
    try {
      if (!isDatabaseOpen()) {
        return { success: false, error: 'Database is not open.' };
      }
      const key = getMasterKey();
      if (!key) {
        return { success: false, error: 'No master key available. Unlock first.' };
      }
      const data = itemRepo.getFavorites();
      const itemsWithTags = data.map((item) => {
        decryptOtpForItem(item, key);
        const tags = tagRepo.getByItem(item.id);
        return { ...item, tags: tags.length > 0 ? tags : undefined };
      });
      return { success: true, data: itemsWithTags };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  });

  // ---------------------------------------------------------------------------
  // Bulk item operation handlers (Fase 3)
  // All handlers validate the batch, run inside one SQLite transaction,
  // call saveDatabase() at most once, and sync the search index in batch.
  // ---------------------------------------------------------------------------

  ipcMain.handle(
    IPC_CHANNELS.ITEM_BULK_MOVE,
    (_event, { itemIds, targetFolderId }: { itemIds: string[]; targetFolderId: string }) => {
      try {
        if (!isDatabaseOpen()) {
          return { success: false, error: 'Database is not open.' };
        }
        const key = getMasterKey();
        if (!key) {
          return { success: false, error: 'No master key available. Unlock first.' };
        }

        const validation = validateBulkItemIds(itemIds);
        if ('error' in validation) {
          return { success: false, error: validation.error };
        }

        try {
          assertValidId(targetFolderId, 'folder');
        } catch (error) {
          return {
            success: false,
            error: error instanceof Error ? error.message : 'Invalid target folder ID.',
          };
        }
        const targetFolder = folderRepo.getById(targetFolderId);
        if (!targetFolder) {
          return { success: false, error: 'Target folder not found.' };
        }

        const result: BulkOperationResult = { succeededIds: [], failed: [] };

        runInTransaction(() => {
          for (const itemId of validation.ids) {
            const item = itemRepo.getById(itemId);
            if (!item) {
              result.failed.push({ itemId, reason: 'ITEM_NOT_FOUND' });
              continue;
            }
            if (item.folderId === targetFolderId) {
              // Already in the destination folder: successful no-op.
              result.succeededIds.push(itemId);
              continue;
            }
            if (itemRepo.existsByFolderIdAndTitle(targetFolderId, item.title, item.id)) {
              result.failed.push({ itemId, reason: 'DUPLICATE_TITLE' });
              continue;
            }
            // itemRepo.move preserves password_updated_at.
            itemRepo.move(itemId, targetFolderId);
            result.succeededIds.push(itemId);
          }
        });

        if (result.succeededIds.length > 0) {
          saveDatabase();
          for (const itemId of result.succeededIds) {
            safeUpsertIndexedItem(itemId, key);
          }
        }

        return { success: true, data: result };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error',
        };
      }
    },
  );

  ipcMain.handle(IPC_CHANNELS.ITEM_BULK_DELETE, (_event, { itemIds }: { itemIds: string[] }) => {
    try {
      if (!isDatabaseOpen()) {
        return { success: false, error: 'Database is not open.' };
      }
      const key = getMasterKey();
      if (!key) {
        return { success: false, error: 'No master key available. Unlock first.' };
      }

      const validation = validateBulkItemIds(itemIds);
      if ('error' in validation) {
        return { success: false, error: validation.error };
      }

      const result: BulkOperationResult = { succeededIds: [], failed: [] };

      runInTransaction(() => {
        for (const itemId of validation.ids) {
          const item = itemRepo.getById(itemId);
          if (!item) {
            result.failed.push({ itemId, reason: 'ITEM_NOT_FOUND' });
            continue;
          }
          const serialized = serializeItemForTrash(item);
          const encrypted = encryptString(serialized, key) as unknown as ArrayBuffer;
          trashRepo.add('item', itemId, item.folderId, encrypted);
          // SECURITY: Wipe encrypted buffer after storing in trash
          secureClear(encrypted as Buffer);
          itemRepo.delete(itemId);
          result.succeededIds.push(itemId);
        }
      });

      if (result.succeededIds.length > 0) {
        saveDatabase();
        for (const itemId of result.succeededIds) {
          safeRemoveIndexedItem(itemId);
        }
      }

      return { success: true, data: result };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  });

  ipcMain.handle(
    IPC_CHANNELS.ITEM_BULK_ATTACH_TAG,
    (_event, { itemIds, tagId }: { itemIds: string[]; tagId: string }) => {
      try {
        if (!isDatabaseOpen()) {
          return { success: false, error: 'Database is not open.' };
        }
        const key = getMasterKey();
        if (!key) {
          return { success: false, error: 'No master key available. Unlock first.' };
        }

        const validation = validateBulkItemIds(itemIds);
        if ('error' in validation) {
          return { success: false, error: validation.error };
        }
        try {
          assertValidId(tagId, 'tag');
        } catch (error) {
          return {
            success: false,
            error: error instanceof Error ? error.message : 'Invalid tag ID.',
          };
        }
        if (!tagRepo.getById(tagId)) {
          return { success: false, error: 'Tag not found.' };
        }

        const result: BulkOperationResult = { succeededIds: [], failed: [] };

        runInTransaction(() => {
          for (const itemId of validation.ids) {
            if (!itemRepo.getById(itemId)) {
              result.failed.push({ itemId, reason: 'ITEM_NOT_FOUND' });
              continue;
            }
            tagRepo.attachToItem(itemId, tagId);
            result.succeededIds.push(itemId);
          }
        });

        if (result.succeededIds.length > 0) {
          saveDatabase();
          for (const itemId of result.succeededIds) {
            safeUpsertIndexedItem(itemId, key);
          }
        }

        return { success: true, data: result };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error',
        };
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.ITEM_BULK_DETACH_TAG,
    (_event, { itemIds, tagId }: { itemIds: string[]; tagId: string }) => {
      try {
        if (!isDatabaseOpen()) {
          return { success: false, error: 'Database is not open.' };
        }
        const key = getMasterKey();
        if (!key) {
          return { success: false, error: 'No master key available. Unlock first.' };
        }

        const validation = validateBulkItemIds(itemIds);
        if ('error' in validation) {
          return { success: false, error: validation.error };
        }
        try {
          assertValidId(tagId, 'tag');
        } catch (error) {
          return {
            success: false,
            error: error instanceof Error ? error.message : 'Invalid tag ID.',
          };
        }
        if (!tagRepo.getById(tagId)) {
          return { success: false, error: 'Tag not found.' };
        }

        const result: BulkOperationResult = { succeededIds: [], failed: [] };

        runInTransaction(() => {
          for (const itemId of validation.ids) {
            if (!itemRepo.getById(itemId)) {
              result.failed.push({ itemId, reason: 'ITEM_NOT_FOUND' });
              continue;
            }
            tagRepo.detachFromItem(itemId, tagId);
            result.succeededIds.push(itemId);
          }
        });

        if (result.succeededIds.length > 0) {
          saveDatabase();
          for (const itemId of result.succeededIds) {
            safeUpsertIndexedItem(itemId, key);
          }
        }

        return { success: true, data: result };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error',
        };
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.ITEM_BULK_TOGGLE_FAVORITE,
    (_event, { itemIds, isFavorite }: { itemIds: string[]; isFavorite: boolean }) => {
      try {
        if (!isDatabaseOpen()) {
          return { success: false, error: 'Database is not open.' };
        }
        const key = getMasterKey();
        if (!key) {
          return { success: false, error: 'No master key available. Unlock first.' };
        }

        const validation = validateBulkItemIds(itemIds);
        if ('error' in validation) {
          return { success: false, error: validation.error };
        }
        if (typeof isFavorite !== 'boolean') {
          return { success: false, error: 'Favorite flag must be a boolean.' };
        }

        const result: BulkOperationResult = { succeededIds: [], failed: [] };

        runInTransaction(() => {
          for (const itemId of validation.ids) {
            const item = itemRepo.getById(itemId);
            if (!item) {
              result.failed.push({ itemId, reason: 'ITEM_NOT_FOUND' });
              continue;
            }
            itemRepo.update(itemId, { isFavorite });
            result.succeededIds.push(itemId);
          }
        });

        if (result.succeededIds.length > 0) {
          saveDatabase();
          for (const itemId of result.succeededIds) {
            safeUpsertIndexedItem(itemId, key);
          }
        }

        return { success: true, data: result };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error',
        };
      }
    },
  );

  // ---------------------------------------------------------------------------
  // Tag handlers (preload contract returns raw values; errors reject)
  // ---------------------------------------------------------------------------

  ipcMain.handle(IPC_CHANNELS.TAG_GET_ALL, () => {
    if (!isDatabaseOpen()) {
      throw new Error('Database is not open.');
    }
    return tagRepo.getAll();
  });

  ipcMain.handle(IPC_CHANNELS.TAG_GET_ALL_WITH_COUNTS, () => {
    if (!isDatabaseOpen()) {
      throw new Error('Database is not open.');
    }
    return tagRepo.getAllWithCounts();
  });

  ipcMain.handle(
    IPC_CHANNELS.TAG_CREATE,
    (_event, { name, color }: { name: string; color?: string }) => {
      if (!isDatabaseOpen()) {
        throw new Error('Database is not open.');
      }
      if (typeof name !== 'string' || name.trim().length === 0) {
        throw new Error('Tag name is required.');
      }
      return tagRepo.create(name, color);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.TAG_ATTACH,
    (_event, { itemId, tagId }: { itemId: string; tagId: string }) => {
      if (!isDatabaseOpen()) {
        throw new Error('Database is not open.');
      }
      tagRepo.attachToItem(itemId, tagId);
      const key = getMasterKey();
      if (key) {
        safeUpsertIndexedItem(itemId, key);
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.TAG_DETACH,
    (_event, { itemId, tagId }: { itemId: string; tagId: string }) => {
      if (!isDatabaseOpen()) {
        throw new Error('Database is not open.');
      }
      tagRepo.detachFromItem(itemId, tagId);
      const key = getMasterKey();
      if (key) {
        safeUpsertIndexedItem(itemId, key);
      }
    },
  );

  ipcMain.handle(IPC_CHANNELS.ITEM_GET_ATTACHMENT_ITEM_IDS, () => {
    try {
      if (!isDatabaseOpen()) {
        return { success: false, error: 'Database is not open.' };
      }
      const db = getDatabase();
      if (!db) {
        return { success: false, error: 'Database is not open.' };
      }

      const stmt = db.prepare('SELECT DISTINCT item_id FROM attachments WHERE item_id IS NOT NULL');
      const itemIds: string[] = [];
      try {
        while (stmt.step()) {
          const row = stmt.getAsObject() as unknown as { item_id: string };
          if (typeof row.item_id === 'string' && row.item_id.length > 0) {
            itemIds.push(row.item_id);
          }
        }
      } finally {
        stmt.free();
      }
      return { success: true, data: itemIds };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  });

  ipcMain.handle(IPC_CHANNELS.TAG_UPDATE, (_event, { id, name, color }: TagUpdateInput) => {
    if (!isDatabaseOpen()) {
      throw new Error('Database is not open.');
    }
    const updated = tagRepo.update(id, { name, color });
    saveDatabase();

    const key = getMasterKey();
    if (key) {
      try {
        const db = getDatabase();
        if (db) {
          const stmt = db.prepare('SELECT DISTINCT item_id FROM item_tags WHERE tag_id = ?');
          const affectedItemIds: string[] = [];
          try {
            stmt.bind([id]);
            while (stmt.step()) {
              const row = stmt.getAsObject() as unknown as { item_id: string };
              if (typeof row.item_id === 'string' && row.item_id.length > 0) {
                affectedItemIds.push(row.item_id);
              }
            }
          } finally {
            stmt.free();
          }
          for (const itemId of affectedItemIds) {
            safeUpsertIndexedItem(itemId, key);
          }
        }
      } catch {
        // Search-index refresh is best-effort and must not fail the update.
      }
    }
    return updated;
  });

  ipcMain.handle(IPC_CHANNELS.TAG_DELETE, (_event, { id }: { id: string }) => {
    if (!isDatabaseOpen()) {
      throw new Error('Database is not open.');
    }

    // Capture affected items before deletion so their index docs can be
    // refreshed without the deleted tag.
    const affectedItemIds: string[] = [];
    try {
      const stmt = getDatabase().prepare('SELECT item_id FROM item_tags WHERE tag_id = ?');
      try {
        stmt.bind([id]);
        while (stmt.step()) {
          affectedItemIds.push((stmt.getAsObject() as { item_id: string }).item_id);
        }
      } finally {
        stmt.free();
      }
    } catch {
      // If the lookup fails, fall through to deletion without index refresh.
    }

    tagRepo.delete(id);

    const key = getMasterKey();
    if (key) {
      for (const itemId of affectedItemIds) {
        safeUpsertIndexedItem(itemId, key);
      }
    }
  });
}
