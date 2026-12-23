import { createHash } from 'node:crypto';
import {
  DUPLICATE_MERGE_CONFIG,
  CUSTOM_FIELD_LIMITS,
  PASSWORD_HISTORY_MAX_ENTRIES,
} from '../../shared/constants';
import { DEFAULT_URL_MATCH_MODE } from '../../shared/urlMatching';
import { assertValidId } from '../../shared/sqlSafety';
import { secureClear, secureClearString } from '../../shared/secureMemory';
import type {
  CustomFieldType,
  DuplicateMergeItemSummary,
  DuplicateMergeOptions,
  DuplicateMergePreview,
  DuplicateMergeRequest,
  DuplicateMergeResult,
  Item,
  Tag,
} from '../../shared/types';
import { encryptString, decryptString } from '../crypto/encryption';
import { getDatabase } from '../database/connection';
import { ItemRepository } from '../database/repositories/ItemRepository';
import { FolderRepository } from '../database/repositories/FolderRepository';
import { TagRepository } from '../database/repositories/TagRepository';
import { CustomFieldRepository } from '../database/repositories/CustomFieldRepository';
import { FileAttachmentRepository } from '../database/repositories/FileAttachmentRepository';
import { PasswordHistoryRepository } from '../database/repositories/PasswordHistoryRepository';
import { TrashRepository } from '../database/repositories/TrashRepository';

/**
 * Side-by-Side Duplicate Login Merge service (v0.15.0 Fase 3).
 *
 * SECURITY INVARIANTS:
 * - Preview never returns plaintext secrets: only metadata plus an 8-hex
 *   non-reversible SHA-256 password fingerprint for equality comparison.
 * - All mutation runs inside one SQLite transaction (ROLLBACK on any error).
 * - All transient plaintext strings/buffers are wiped with
 *   `secureClear()` / `secureClearString()` in the `finally` block.
 */

const itemRepo = new ItemRepository();
const folderRepo = new FolderRepository();
const tagRepo = new TagRepository();
const customFieldRepo = new CustomFieldRepository();
const attachmentRepo = new FileAttachmentRepository();
const historyRepo = new PasswordHistoryRepository();
const trashRepo = new TrashRepository();

const ALTERNATE_URL_LABEL = 'Alternate URL';
const APPENDED_NOTES_SEPARATOR = '\n\n---\n\n';

function fingerprint(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 8);
}

function valueHash(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function decryptBlob(
  blob: ArrayBuffer | null,
  dek: Buffer,
  transientBuffers: Buffer[],
): string | null {
  if (!blob) return null;
  const buf = Buffer.from(blob);
  transientBuffers.push(buf);
  try {
    return decryptString(buf, dek);
  } catch {
    return null;
  }
}

function customFieldKey(label: string, fieldType: string, value: string): string {
  return `${label.toLowerCase()}|${fieldType}|${valueHash(value)}`;
}

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function validateItemIds(primaryItemId: string, duplicateItemIds: string[]): string[] {
  if (typeof primaryItemId !== 'string' || primaryItemId.length === 0) {
    throw new Error('Primary item ID is required.');
  }
  assertValidId(primaryItemId, 'item');
  if (!Array.isArray(duplicateItemIds)) {
    throw new Error('Duplicate item IDs must be an array.');
  }
  for (const id of duplicateItemIds) {
    if (typeof id !== 'string' || id.length === 0) {
      throw new Error('Invalid duplicate item ID.');
    }
    assertValidId(id, 'item');
  }
  const seen = new Set<string>();
  for (const id of [primaryItemId, ...duplicateItemIds]) {
    if (seen.has(id)) {
      throw new Error('Item IDs must be unique.');
    }
    seen.add(id);
  }
  const total = duplicateItemIds.length + 1;
  if (total < DUPLICATE_MERGE_CONFIG.MIN_ITEMS || total > DUPLICATE_MERGE_CONFIG.MAX_ITEMS) {
    throw new Error(
      `Merge requires between ${DUPLICATE_MERGE_CONFIG.MIN_ITEMS} and ${DUPLICATE_MERGE_CONFIG.MAX_ITEMS} items.`,
    );
  }
  return [primaryItemId, ...duplicateItemIds];
}

function validateOptions(
  options: DuplicateMergeOptions,
  allIds: readonly string[],
): Required<DuplicateMergeOptions> {
  if (!options || typeof options !== 'object') {
    throw new Error('Merge options are required.');
  }
  if (options.notesStrategy !== 'keep_primary' && options.notesStrategy !== 'append_others') {
    throw new Error('Invalid notes merge strategy.');
  }
  for (const key of [
    'mergeTags',
    'mergeCustomFields',
    'mergeAdditionalUrls',
    'moveAttachments',
    'preserveFavorite',
  ] as const) {
    if (typeof options[key] !== 'boolean') {
      throw new Error(`Merge option "${key}" must be a boolean.`);
    }
  }
  const allowed = new Set(allIds);
  if (options.keepPasswordFromItemId !== undefined) {
    if (!allowed.has(options.keepPasswordFromItemId)) {
      throw new Error('Password source item is not part of this merge.');
    }
  }
  if (options.keepOtpFromItemId !== undefined) {
    if (!allowed.has(options.keepOtpFromItemId)) {
      throw new Error('TOTP source item is not part of this merge.');
    }
  }
  return options as Required<DuplicateMergeOptions>;
}

function readDecryptedNotes(
  item: Item,
  dek: Buffer,
  transientStrings: string[],
  transientBuffers: Buffer[],
): string | null {
  const value = decryptBlob(item.notesEncrypted, dek, transientBuffers);
  if (value === null) return null;
  transientStrings.push(value);
  return value;
}

function readDecryptedPassword(
  item: Item,
  dek: Buffer,
  transientStrings: string[],
  transientBuffers: Buffer[],
): string | null {
  const value = decryptBlob(item.passwordEncrypted, dek, transientBuffers);
  if (value === null) return null;
  transientStrings.push(value);
  return value;
}

/**
 * Builds a zero-secret merge preview for the given item IDs. Plaintext
 * passwords and notes are decrypted transiently only to compute metadata
 * (8-hex fingerprint / lengths) and wiped before returning.
 */
export function buildDuplicateMergePreview(itemIds: string[], dek: Buffer): DuplicateMergePreview {
  if (!Array.isArray(itemIds)) {
    throw new Error('Item IDs must be an array.');
  }
  if (
    itemIds.length < DUPLICATE_MERGE_CONFIG.MIN_ITEMS ||
    itemIds.length > DUPLICATE_MERGE_CONFIG.MAX_ITEMS
  ) {
    throw new Error(
      `Merge requires between ${DUPLICATE_MERGE_CONFIG.MIN_ITEMS} and ${DUPLICATE_MERGE_CONFIG.MAX_ITEMS} items.`,
    );
  }
  const seen = new Set<string>();
  for (const id of itemIds) {
    if (typeof id !== 'string' || id.length === 0) {
      throw new Error('Invalid item ID.');
    }
    assertValidId(id, 'item');
    if (seen.has(id)) {
      throw new Error('Item IDs must be unique.');
    }
    seen.add(id);
  }

  const transientStrings: string[] = [];
  const transientBuffers: Buffer[] = [];

  try {
    const summaries: DuplicateMergeItemSummary[] = [];

    for (const id of itemIds) {
      const item = itemRepo.getById(id);
      if (!item) {
        throw new Error('Item not found.');
      }
      const folder = folderRepo.getById(item.folderId);
      const passwordPlain = readDecryptedPassword(item, dek, transientStrings, transientBuffers);
      const hasPassword = !!passwordPlain && passwordPlain.length > 0;
      const notesPlain = readDecryptedNotes(item, dek, transientStrings, transientBuffers);
      const tags: Tag[] = tagRepo.getByItem(id);
      const fields = customFieldRepo.getByItemId(id);
      const attachmentCount = attachmentRepo.getByItem(id).length;

      summaries.push({
        id: item.id,
        folderId: item.folderId,
        folderName: folder?.name ?? '',
        title: item.title,
        username: item.username,
        url: item.url,
        urlMatchMode: item.urlMatchMode ?? DEFAULT_URL_MATCH_MODE,
        emoji: item.emoji,
        isFavorite: item.isFavorite,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        passwordUpdatedAt: item.passwordUpdatedAt ?? null,
        hasPassword,
        passwordFingerprint: hasPassword && passwordPlain ? fingerprint(passwordPlain) : null,
        hasOtp: !!item.otpSecretEncrypted,
        hasNotes: !!notesPlain && notesPlain.length > 0,
        notesPreviewLength: notesPlain?.length ?? 0,
        tags,
        customFieldLabels: fields.map((field) => field.label),
        attachmentCount,
      });
    }

    const fingerprints = new Set(
      summaries
        .map((summary) => summary.passwordFingerprint)
        .filter((fp): fp is string => typeof fp === 'string' && fp.length > 0),
    );

    const completeness = (summary: DuplicateMergeItemSummary): number =>
      (summary.hasOtp ? 1 : 0) +
      (summary.hasNotes ? 1 : 0) +
      summary.tags.length +
      summary.customFieldLabels.length +
      summary.attachmentCount +
      (summary.hasPassword ? 1 : 0);

    const recommendedPrimary = [...summaries].sort((a, b) => {
      if (a.hasOtp !== b.hasOtp) return a.hasOtp ? -1 : 1;
      const diff = completeness(b) - completeness(a);
      if (diff !== 0) return diff;
      return b.updatedAt - a.updatedAt;
    })[0];

    return {
      items: summaries,
      hasDifferingPasswords: fingerprints.size >= 2,
      recommendedPrimaryId: recommendedPrimary?.id ?? summaries[0].id,
    };
  } finally {
    // SECURITY: Wipe sensitive material before leaving scope
    for (const value of transientStrings) {
      secureClearString(value);
    }
    for (const buf of transientBuffers) {
      secureClear(buf);
    }
  }
}

function serializeItemForTrash(item: Item): string {
  const toBase64 = (blob: ArrayBuffer | null): string | null => {
    if (!blob) return null;
    const buf = Buffer.from(blob);
    try {
      return buf.toString('base64');
    } finally {
      secureClear(buf);
    }
  };

  const passwordHistory = historyRepo
    .getByItemId(item.id, PASSWORD_HISTORY_MAX_ENTRIES)
    .map((entry) => {
      const entryBuf = Buffer.from(entry.passwordEncrypted);
      try {
        return { passwordEncrypted: entryBuf.toString('base64'), changedAt: entry.changedAt };
      } finally {
        secureClear(entryBuf);
      }
    });

  const customFields = customFieldRepo.getByItemId(item.id).map((field) => {
    const fieldBuf = Buffer.from(field.valueEncrypted);
    try {
      return {
        label: field.label,
        fieldType: field.fieldType,
        valueEncrypted: fieldBuf.toString('base64'),
        sortOrder: field.sortOrder,
      };
    } finally {
      secureClear(fieldBuf);
    }
  });

  const attachments = attachmentRepo.getByItem(item.id).map((attachment) => ({
    id: attachment.id,
    fileName: attachment.fileName,
    mimeType: attachment.mimeType,
    fileSize: attachment.fileSize,
    storagePath: attachment.storagePath,
    createdAt: attachment.createdAt,
  }));

  const tagIds = tagRepo.getByItem(item.id).map((tag) => tag.id);

  return JSON.stringify({
    id: item.id,
    folderId: item.folderId,
    title: item.title,
    username: item.username,
    passwordEncrypted: toBase64(item.passwordEncrypted),
    passwordUpdatedAt: item.passwordUpdatedAt ?? null,
    url: item.url,
    urlMatchMode: item.urlMatchMode ?? DEFAULT_URL_MATCH_MODE,
    notesEncrypted: toBase64(item.notesEncrypted),
    emoji: item.emoji,
    coverImage: item.coverImage,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    isFavorite: item.isFavorite,
    sortOrder: item.sortOrder,
    otpSecretEncrypted: toBase64(item.otpSecretEncrypted),
    otpPeriod: item.otpPeriod,
    otpDigits: item.otpDigits,
    otpAlgorithm: item.otpAlgorithm,
    passwordHistory,
    customFields,
    tags: tagIds,
    attachments,
  });
}

/**
 * Executes the duplicate merge atomically in one SQLite transaction.
 */
export function executeDuplicateMerge(
  request: DuplicateMergeRequest,
  dek: Buffer,
): DuplicateMergeResult {
  if (!request || typeof request !== 'object') {
    throw new Error('Merge request is required.');
  }
  const allIds = validateItemIds(request.primaryItemId, request.duplicateItemIds);
  const primaryItemId = request.primaryItemId;
  const options = validateOptions(request.options, allIds);

  const db = getDatabase();
  if (!db) {
    throw new Error('Database not open');
  }

  const transientStrings: string[] = [];
  const transientBuffers: Buffer[] = [];
  const encryptedBuffers: Buffer[] = [];
  let trashedPayload: string | null = null;
  let encryptedTrash: Buffer | null = null;

  try {
    db.run('BEGIN TRANSACTION');
    try {
      const items: Item[] = allIds.map((id) => {
        const item = itemRepo.getById(id);
        if (!item) {
          throw new Error('Item not found.');
        }
        return item;
      });
      const primary = items.find((item) => item.id === primaryItemId)!;
      const duplicates = items.filter((item) => item.id !== primaryItemId);

      // --- Password selection & history archiving ---
      const requestedSourceId = options.keepPasswordFromItemId ?? primaryItemId;
      let passwordSource = items.find((item) => item.id === requestedSourceId)!;
      let finalPasswordPlain = readDecryptedPassword(
        passwordSource,
        dek,
        transientStrings,
        transientBuffers,
      );
      if (
        (!finalPasswordPlain || finalPasswordPlain.length === 0) &&
        passwordSource.id !== primaryItemId
      ) {
        passwordSource = primary;
        finalPasswordPlain = readDecryptedPassword(
          passwordSource,
          dek,
          transientStrings,
          transientBuffers,
        );
      }
      const finalFingerprint =
        finalPasswordPlain && finalPasswordPlain.length > 0
          ? fingerprint(finalPasswordPlain)
          : null;

      const primaryPasswordPlain = readDecryptedPassword(
        primary,
        dek,
        transientStrings,
        transientBuffers,
      );

      let archivedPasswordCount = 0;
      const historyHashes = new Set<string>();
      for (const entry of historyRepo.getByItemId(primaryItemId, PASSWORD_HISTORY_MAX_ENTRIES)) {
        const plain = decryptBlob(
          entry.passwordEncrypted as unknown as ArrayBuffer,
          dek,
          transientBuffers,
        );
        if (plain !== null) {
          transientStrings.push(plain);
          historyHashes.add(valueHash(plain));
        }
      }

      const addHistoryEntry = (plain: string, changedAt: number): void => {
        const hash = valueHash(plain);
        if (historyHashes.has(hash)) return;
        const encrypted = encryptString(plain, dek);
        encryptedBuffers.push(encrypted);
        historyRepo.add(primaryItemId, encrypted as unknown as ArrayBuffer, changedAt);
        historyHashes.add(hash);
        archivedPasswordCount += 1;
      };

      // Union existing password history from duplicates (re-dedup by plaintext hash).
      for (const dup of duplicates) {
        for (const entry of historyRepo.getByItemId(dup.id, PASSWORD_HISTORY_MAX_ENTRIES)) {
          const plain = decryptBlob(
            entry.passwordEncrypted as unknown as ArrayBuffer,
            dek,
            transientBuffers,
          );
          if (plain === null || plain.length === 0) continue;
          transientStrings.push(plain);
          // Preserve original changedAt ordering; cap happens after all inserts.
          const hash = valueHash(plain);
          if (historyHashes.has(hash)) continue;
          const encrypted = encryptString(plain, dek);
          encryptedBuffers.push(encrypted);
          historyRepo.add(primaryItemId, encrypted as unknown as ArrayBuffer, entry.changedAt);
          historyHashes.add(hash);
          archivedPasswordCount += 1;
        }
      }

      // Archive every non-empty password that differs from the final password.
      const now = Date.now();
      for (const item of items) {
        if (item.id === passwordSource.id) continue;
        const plain = readDecryptedPassword(item, dek, transientStrings, transientBuffers);
        if (!plain || plain.length === 0) continue;
        if (finalFingerprint && fingerprint(plain) === finalFingerprint) continue;
        const before = archivedPasswordCount;
        addHistoryEntry(plain, now);
        if (archivedPasswordCount === before) {
          // Already archived via duplicate history union; nothing more to do.
        }
      }
      historyRepo.prune(primaryItemId, PASSWORD_HISTORY_MAX_ENTRIES);

      // --- TOTP preservation (re-encrypt with fresh IV) ---
      let otpSource: Item | undefined;
      if (options.keepOtpFromItemId) {
        otpSource = items.find((item) => item.id === options.keepOtpFromItemId);
      } else if (primary.otpSecretEncrypted) {
        otpSource = primary;
      } else {
        otpSource = items.find((item) => item.otpSecretEncrypted);
      }

      let freshOtpSecretEncrypted: ArrayBuffer | null | undefined;
      let freshOtpPeriod: number | undefined;
      let freshOtpDigits: number | undefined;
      let freshOtpAlgorithm: string | undefined;
      if (otpSource?.otpSecretEncrypted) {
        const otpSecret = decryptBlob(otpSource.otpSecretEncrypted, dek, transientBuffers);
        if (otpSecret !== null) {
          transientStrings.push(otpSecret);
          const encrypted = encryptString(otpSecret, dek);
          encryptedBuffers.push(encrypted);
          freshOtpSecretEncrypted = encrypted as unknown as ArrayBuffer;
          freshOtpPeriod = otpSource.otpPeriod;
          freshOtpDigits = otpSource.otpDigits;
          freshOtpAlgorithm = otpSource.otpAlgorithm;
        }
      }

      // --- Notes merge ---
      const primaryNotesPlain = readDecryptedNotes(
        primary,
        dek,
        transientStrings,
        transientBuffers,
      );
      let mergedNotes: string | null = primaryNotesPlain;
      if (options.notesStrategy === 'append_others') {
        let combined = primaryNotesPlain ?? '';
        for (const dup of duplicates) {
          const dupNotes = readDecryptedNotes(dup, dek, transientStrings, transientBuffers);
          if (!dupNotes) continue;
          const trimmed = dupNotes.trim();
          if (trimmed.length === 0) continue;
          if (combined.trim().length === 0) {
            combined = dupNotes;
          } else if (combined.includes(dupNotes)) {
            continue;
          } else {
            combined = `${combined}${APPENDED_NOTES_SEPARATOR}${dupNotes}`;
          }
        }
        mergedNotes = combined.length > 0 ? combined : null;
      }
      let freshNotesEncrypted: ArrayBuffer | null | undefined;
      if (mergedNotes !== (primaryNotesPlain ?? null)) {
        if (mergedNotes && mergedNotes.length > 0) {
          transientStrings.push(mergedNotes);
          const encrypted = encryptString(mergedNotes, dek);
          encryptedBuffers.push(encrypted);
          freshNotesEncrypted = encrypted as unknown as ArrayBuffer;
        }
      }

      // --- Password update (fresh IV when changed) ---
      let freshPasswordEncrypted: ArrayBuffer | null | undefined;
      if (
        finalPasswordPlain &&
        finalPasswordPlain.length > 0 &&
        finalPasswordPlain !== (primaryPasswordPlain ?? '')
      ) {
        const encrypted = encryptString(finalPasswordPlain, dek);
        encryptedBuffers.push(encrypted);
        freshPasswordEncrypted = encrypted as unknown as ArrayBuffer;
      }

      // --- Tags union ---
      let addedTagCount = 0;
      if (options.mergeTags) {
        const existingTagIds = new Set(tagRepo.getByItem(primaryItemId).map((tag) => tag.id));
        for (const dup of duplicates) {
          for (const tag of tagRepo.getByItem(dup.id)) {
            if (existingTagIds.has(tag.id)) continue;
            tagRepo.attachToItem(primaryItemId, tag.id);
            existingTagIds.add(tag.id);
            addedTagCount += 1;
          }
        }
      }

      // --- Custom fields & alternate URLs union ---
      let addedCustomFieldCount = 0;
      if (options.mergeCustomFields || options.mergeAdditionalUrls) {
        const existingFields = customFieldRepo.getByItemId(primaryItemId);
        const seenKeys = new Set<string>();
        const existingUrlValues = new Set<string>();

        for (const field of existingFields) {
          const value = decryptBlob(field.valueEncrypted, dek, transientBuffers);
          if (value === null) continue;
          transientStrings.push(value);
          seenKeys.add(customFieldKey(field.label, field.fieldType, value));
          if (field.fieldType === 'url') {
            existingUrlValues.add(value.trim().toLowerCase());
          }
        }

        const pendingFields: Array<{ label: string; fieldType: CustomFieldType; value: string }> =
          [];
        const totalFieldLimit = CUSTOM_FIELD_LIMITS.MAX_FIELDS_PER_ITEM;

        for (const dup of duplicates) {
          if (options.mergeCustomFields) {
            for (const field of customFieldRepo.getByItemId(dup.id)) {
              const value = decryptBlob(field.valueEncrypted, dek, transientBuffers);
              if (value === null) continue;
              transientStrings.push(value);
              const key = customFieldKey(field.label, field.fieldType, value);
              if (seenKeys.has(key)) continue;
              if (existingFields.length + pendingFields.length >= totalFieldLimit) continue;
              seenKeys.add(key);
              pendingFields.push({ label: field.label, fieldType: field.fieldType, value });
            }
          }

          if (options.mergeAdditionalUrls) {
            const dupUrl = dup.url.trim();
            if (!dupUrl || dupUrl === primary.url.trim() || !isValidHttpUrl(dupUrl)) continue;
            if (existingUrlValues.has(dupUrl.toLowerCase())) continue;
            const key = customFieldKey(ALTERNATE_URL_LABEL, 'url', dupUrl);
            if (seenKeys.has(key)) continue;
            if (existingFields.length + pendingFields.length >= totalFieldLimit) continue;
            seenKeys.add(key);
            existingUrlValues.add(dupUrl.toLowerCase());
            pendingFields.push({ label: ALTERNATE_URL_LABEL, fieldType: 'url', value: dupUrl });
          }
        }

        if (pendingFields.length > 0) {
          let nextSortOrder = existingFields.length;
          const replaceInput = [
            ...existingFields.map((field) => ({
              id: field.id,
              label: field.label,
              fieldType: field.fieldType,
              valueEncrypted: field.valueEncrypted,
              sortOrder: field.sortOrder,
            })),
            ...pendingFields.map((field) => {
              const encrypted = encryptString(field.value, dek);
              encryptedBuffers.push(encrypted);
              addedCustomFieldCount += 1;
              return {
                label: field.label,
                fieldType: field.fieldType,
                valueEncrypted: encrypted as unknown as ArrayBuffer,
                sortOrder: nextSortOrder++,
              };
            }),
          ];
          customFieldRepo.replaceForItem(primaryItemId, replaceInput, { transactional: false });
        }
      }

      // --- Attachments re-parenting (before soft-delete) ---
      let movedAttachmentCount = 0;
      if (options.moveAttachments) {
        for (const dup of duplicates) {
          movedAttachmentCount += attachmentRepo.reparentItemAttachments(dup.id, primaryItemId);
        }
      }

      // --- Primary item update ---
      const preserveFavorite = options.preserveFavorite && items.some((item) => item.isFavorite);
      const updateFields: Parameters<ItemRepository['update']>[1] = {};
      if (freshPasswordEncrypted !== undefined) {
        updateFields.passwordEncrypted = freshPasswordEncrypted;
        updateFields.passwordUpdatedAt = now;
      }
      if (freshNotesEncrypted !== undefined) {
        updateFields.notesEncrypted = freshNotesEncrypted;
      }
      if (freshOtpSecretEncrypted) {
        updateFields.otpSecretEncrypted = freshOtpSecretEncrypted;
        updateFields.otpPeriod = freshOtpPeriod;
        updateFields.otpDigits = freshOtpDigits;
        updateFields.otpAlgorithm = freshOtpAlgorithm;
      }
      if (preserveFavorite && !primary.isFavorite) {
        updateFields.isFavorite = true;
      }
      if (Object.keys(updateFields).length > 0) {
        itemRepo.update(primaryItemId, updateFields);
      }

      // --- Soft-delete duplicates into Trash (encrypted DEK) ---
      const trashedItemIds: string[] = [];
      for (const dup of duplicates) {
        trashedPayload = serializeItemForTrash(dup);
        encryptedTrash = encryptString(trashedPayload, dek);
        trashRepo.add('item', dup.id, dup.folderId, encryptedTrash as unknown as ArrayBuffer);
        secureClear(encryptedTrash);
        encryptedTrash = null;
        secureClearString(trashedPayload);
        trashedPayload = null;
        itemRepo.delete(dup.id);
        trashedItemIds.push(dup.id);
      }

      db.run('COMMIT');

      return {
        primaryItemId,
        mergedCount: duplicates.length,
        trashedItemIds,
        archivedPasswordCount,
        movedAttachmentCount,
        addedTagCount,
        addedCustomFieldCount,
      };
    } catch (error) {
      try {
        db.run('ROLLBACK');
      } catch {
        // Transaction may already be closed; preserve the original error.
      }
      throw error;
    }
  } finally {
    // SECURITY: Wipe sensitive material before leaving scope
    for (const value of transientStrings) {
      secureClearString(value);
    }
    for (const buf of transientBuffers) {
      secureClear(buf);
    }
    for (const buf of encryptedBuffers) {
      secureClear(buf);
    }
    if (encryptedTrash) {
      secureClear(encryptedTrash);
    }
    if (trashedPayload) {
      secureClearString(trashedPayload);
    }
  }
}
