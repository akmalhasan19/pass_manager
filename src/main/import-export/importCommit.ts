import { existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { nanoid } from 'nanoid';
import {
  CUSTOM_FIELD_LIMITS,
  MAX_FIELD_LENGTHS,
  PASSWORD_HISTORY_MAX_ENTRIES,
} from '../../shared/constants';
import {
  FILE_SIZE_LIMITS,
  isPathWithinDirectory,
  sanitizeFileName,
  validateFileUpload,
} from '../../shared/fileSecurity';
import { logger } from '../../shared/logger';
import { secureClear } from '../../shared/secureMemory';
import {
  isCustomFieldType,
  sanitizeCustomFieldLabel,
  sanitizeTotpConfig,
} from '../../shared/validation';
import type {
  DuplicateResolution,
  DuplicateResolutionMap,
  ImportAttachment,
  ImportItem,
  ImportPayload,
} from '../../shared/types';
import { atomicWriteFile, getDatabase } from '../database/connection';
import { CustomFieldRepository } from '../database/repositories/CustomFieldRepository';
import { FileAttachmentRepository } from '../database/repositories/FileAttachmentRepository';
import { FolderRepository } from '../database/repositories/FolderRepository';
import { ItemRepository } from '../database/repositories/ItemRepository';
import { PasswordHistoryRepository } from '../database/repositories/PasswordHistoryRepository';
import { TagRepository } from '../database/repositories/TagRepository';
import { decryptString, encryptBuffer, encryptString } from '../crypto/encryption';
import { resolveVaultAttachmentsDir } from '../file-system/vaultPathResolver';
import { getVaultById } from '../file-system/vaultRegistry';
import { appendSuffix } from './duplicateDetection';

/**
 * Full-fidelity import commit (folders, tags, favorites, TOTP, password
 * history, custom fields, attachments and `replace` resolutions).
 *
 * The whole commit runs inside ONE SQLite transaction. Files written for
 * attachments are tracked and removed again if the transaction rolls back.
 * All secrets are re-encrypted under the DEK of the TARGET vault (`key`).
 */

const itemRepo = new ItemRepository();
const folderRepo = new FolderRepository();
const tagRepo = new TagRepository();
const historyRepo = new PasswordHistoryRepository();
const customFieldRepo = new CustomFieldRepository();
const fileRepo = new FileAttachmentRepository();

const DEFAULT_IMPORT_FOLDER_NAME = 'Imported';
const DEFAULT_TAG_COLOR = '#6366f1';
const TAG_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export interface CommitImportInput {
  payload: ImportPayload;
  resolutionMap: DuplicateResolutionMap;
  /** DEK of the target (active) vault. */
  key: Buffer;
  vaultId: string;
}

export interface CommitImportResult {
  importedCount: number;
  replacedCount: number;
  foldersCreated: number;
  tagsCreated: number;
  attachmentsImported: number;
  attachmentsSkipped: number;
}

interface PlannedItem {
  item: ImportItem;
  action: 'create' | 'replace';
  existingItemId?: string;
}

/**
 * Resolves, for every payload item, whether it is created, replaced or
 * skipped. Duplicate resolutions are keyed by the ORIGINAL payload index, so
 * this must run on the unfiltered payload (indices shift once items are
 * skipped).
 */
export function buildImportPlan(
  payload: ImportPayload,
  resolutionMap: DuplicateResolutionMap,
): PlannedItem[] {
  const firstDupByIndex = new Map<number, string>();
  for (const dup of resolutionMap.items ?? []) {
    if (!firstDupByIndex.has(dup.importItemIndex)) {
      firstDupByIndex.set(dup.importItemIndex, dup.existingItemId);
    }
  }

  const plan: PlannedItem[] = [];
  payload.items.forEach((original, index) => {
    const existingItemId = firstDupByIndex.get(index);
    if (existingItemId === undefined) {
      plan.push({ item: original, action: 'create' });
      return;
    }

    const resolution: DuplicateResolution =
      resolutionMap.perItemResolutions?.[index] ?? resolutionMap.globalResolution;

    switch (resolution) {
      case 'skip':
        return;
      case 'rename':
        plan.push({
          item: { ...original, title: appendSuffix(original.title, payload.items) },
          action: 'create',
        });
        return;
      case 'replace':
        plan.push({ item: original, action: 'replace', existingItemId });
        return;
      default:
        // Unknown resolution: be conservative and do not touch anything.
        return;
    }
  });
  return plan;
}

function folderKey(parentId: string | null, name: string): string {
  return `${parentId ?? ''}\u0000${name.toLowerCase()}`;
}

interface FolderResolution {
  idMap: Map<string, string>;
  getCreatedCount: () => number;
  ensureDefaultFolder: () => string;
}

/**
 * Maps payload folders onto the target vault: reuses a folder with the same
 * name under the same (mapped) parent, creates it otherwise. Parents are
 * resolved before their children; cycles / dangling parents fall back to the
 * root so a malformed payload can never loop forever.
 */
function resolveFolders(payload: ImportPayload): FolderResolution {
  const lookup = new Map<string, string>();
  for (const folder of folderRepo.getFlatList()) {
    lookup.set(folderKey(folder.parentId, folder.name), folder.id);
  }

  const idMap = new Map<string, string>();
  let created = 0;

  const getOrCreate = (parentId: string | null, rawName: string, emoji: string | null): string => {
    const name = rawName.trim().slice(0, MAX_FIELD_LENGTHS.FOLDER_NAME);
    const key = folderKey(parentId, name);
    const existing = lookup.get(key);
    if (existing) return existing;
    const folder = folderRepo.create(parentId, name, emoji);
    lookup.set(key, folder.id);
    created++;
    return folder.id;
  };

  const folders = payload.folders.filter(
    (f) => typeof f.id === 'string' && f.id.length > 0 && f.name?.trim().length > 0,
  );
  const knownIds = new Set(folders.map((f) => f.id));
  let pending = [...folders];

  let progressed = true;
  while (pending.length > 0 && progressed) {
    progressed = false;
    const stillPending: typeof pending = [];
    for (const folder of pending) {
      const parentInPayload = !!folder.parentId && knownIds.has(folder.parentId);
      if (
        parentInPayload &&
        !idMap.has(folder.parentId as string) &&
        folder.parentId !== folder.id
      ) {
        stillPending.push(folder);
        continue;
      }
      const parentTarget =
        parentInPayload && folder.parentId !== folder.id
          ? (idMap.get(folder.parentId as string) ?? null)
          : null;
      idMap.set(folder.id, getOrCreate(parentTarget, folder.name, folder.emoji ?? null));
      progressed = true;
    }
    pending = stillPending;
  }

  // Cyclic parents: attach to the root rather than dropping the folder.
  for (const folder of pending) {
    idMap.set(folder.id, getOrCreate(null, folder.name, folder.emoji ?? null));
  }

  let defaultFolderId: string | null = null;
  const ensureDefaultFolder = (): string => {
    if (!defaultFolderId) {
      defaultFolderId = getOrCreate(null, DEFAULT_IMPORT_FOLDER_NAME, null);
    }
    return defaultFolderId;
  };

  return { idMap, getCreatedCount: () => created, ensureDefaultFolder };
}

/** Reuses tags case-insensitively by name, creates the missing ones. */
function resolveTags(payload: ImportPayload): { idMap: Map<string, string>; created: number } {
  const byLowerName = new Map<string, string>();
  for (const tag of tagRepo.getAll()) {
    byLowerName.set(tag.name.trim().toLowerCase(), tag.id);
  }

  const idMap = new Map<string, string>();
  let created = 0;
  for (const tag of payload.tags) {
    if (typeof tag.id !== 'string' || tag.id.length === 0) continue;
    const name = (tag.name ?? '').trim().slice(0, MAX_FIELD_LENGTHS.TAG_NAME);
    if (name.length === 0) continue;
    const lower = name.toLowerCase();
    let targetId = byLowerName.get(lower);
    if (!targetId) {
      const color = TAG_COLOR_RE.test(tag.color ?? '') ? tag.color : DEFAULT_TAG_COLOR;
      targetId = tagRepo.create(name, color).id;
      byLowerName.set(lower, targetId);
      created++;
    }
    idMap.set(tag.id, targetId);
  }
  return { idMap, created };
}

function encryptOptional(value: string | null | undefined, key: Buffer): ArrayBuffer | null {
  return value ? (encryptString(value, key) as unknown as ArrayBuffer) : null;
}

function wipe(buffer: ArrayBuffer | null): void {
  if (buffer) secureClear(buffer as unknown as Buffer);
}

interface OtpColumns {
  otpSecretEncrypted: ArrayBuffer;
  otpPeriod: number;
  otpDigits: number;
  otpAlgorithm: string;
}

function buildOtpColumns(item: ImportItem, key: Buffer): OtpColumns | null {
  if (!item.otp || typeof item.otp.secret !== 'string' || item.otp.secret.length === 0) {
    return null;
  }
  const { sanitized, error } = sanitizeTotpConfig(item.otp);
  if (error) {
    logger.warn('Skipping invalid TOTP configuration during import', { itemId: item.id });
    return null;
  }
  return {
    otpSecretEncrypted: encryptString(sanitized.secret, key) as unknown as ArrayBuffer,
    otpPeriod: sanitized.period,
    otpDigits: sanitized.digits,
    otpAlgorithm: sanitized.algorithm,
  };
}

function storeCustomFields(itemId: string, item: ImportItem, key: Buffer): void {
  if (!item.customFields || item.customFields.length === 0) return;

  const encryptedFields = item.customFields
    .slice(0, CUSTOM_FIELD_LIMITS.MAX_FIELDS_PER_ITEM)
    .filter(
      (field) =>
        field &&
        typeof field.label === 'string' &&
        field.label.trim().length > 0 &&
        isCustomFieldType(field.fieldType),
    )
    .map((field, index) => ({
      label: sanitizeCustomFieldLabel(field.label),
      fieldType: field.fieldType,
      valueEncrypted: encryptString(
        typeof field.value === 'string' ? field.value : '',
        key,
      ) as unknown as ArrayBuffer,
      sortOrder: typeof field.sortOrder === 'number' ? field.sortOrder : index,
    }));

  try {
    if (encryptedFields.length > 0) {
      // Join the import transaction instead of nesting a new one.
      customFieldRepo.replaceForItem(itemId, encryptedFields, { transactional: false });
    }
  } finally {
    // SECURITY: Wipe encrypted buffers after storing in database
    for (const field of encryptedFields) {
      wipe(field.valueEncrypted);
    }
  }
}

function storePasswordHistory(itemId: string, item: ImportItem, key: Buffer): void {
  if (!item.passwordHistory || item.passwordHistory.length === 0) return;
  for (const entry of item.passwordHistory) {
    if (!entry.password) continue;
    const encrypted = encryptString(entry.password, key) as unknown as ArrayBuffer;
    try {
      historyRepo.add(itemId, encrypted, entry.changedAt);
    } finally {
      wipe(encrypted);
    }
  }
  historyRepo.prune(itemId, PASSWORD_HISTORY_MAX_ENTRIES);
}

function attachTags(itemId: string, item: ImportItem, tagIdMap: Map<string, string>): void {
  const seen = new Set<string>();
  for (const oldTagId of item.tagIds ?? []) {
    const target = tagIdMap.get(oldTagId);
    if (!target || seen.has(target)) continue;
    if (seen.size >= MAX_FIELD_LENGTHS.MAX_TAGS_PER_ITEM) break;
    seen.add(target);
    tagRepo.attachToItem(itemId, target); // INSERT OR IGNORE
  }
}

function createItem(
  item: ImportItem,
  folderId: string,
  key: Buffer,
  tagIdMap: Map<string, string>,
): string {
  const passwordEncrypted = encryptOptional(item.password, key);
  const notesEncrypted = encryptOptional(item.notes, key);
  const otp = buildOtpColumns(item, key);

  try {
    const created = itemRepo.create(folderId, {
      title: item.title,
      username: item.username,
      passwordEncrypted,
      // Preserve the exported password-change timestamp when present;
      // otherwise create() stamps "now" for items with a password.
      passwordUpdatedAt: item.passwordUpdatedAt ?? undefined,
      url: item.url,
      urlMatchMode: item.urlMatchMode,
      notesEncrypted,
      emoji: item.emoji ?? null,
      coverImage: item.coverImage ?? null,
      ...(otp ?? {}),
    });

    if (item.isFavorite) {
      itemRepo.update(created.id, { isFavorite: true });
    }
    attachTags(created.id, item, tagIdMap);
    storePasswordHistory(created.id, item, key);
    storeCustomFields(created.id, item, key);
    return created.id;
  } finally {
    // SECURITY: Wipe encrypted buffers after storing in database
    wipe(passwordEncrypted);
    wipe(notesEncrypted);
    wipe(otp?.otpSecretEncrypted ?? null);
  }
}

/**
 * Overwrites an existing item with imported data. A changed password is
 * archived to `item_password_history` first. Secrets that are absent from the
 * import (empty password / no notes / no OTP) leave the existing values
 * untouched instead of wiping them.
 */
function replaceItem(
  existingItemId: string,
  item: ImportItem,
  key: Buffer,
  tagIdMap: Map<string, string>,
): string | null {
  let existing;
  try {
    existing = itemRepo.getById(existingItemId);
  } catch {
    existing = null;
  }
  if (!existing) return null;

  let passwordChanged = false;
  if (item.password) {
    if (existing.passwordEncrypted) {
      const oldBlob = Buffer.from(new Uint8Array(existing.passwordEncrypted));
      try {
        passwordChanged = decryptString(oldBlob, key) !== item.password;
      } catch {
        passwordChanged = true;
      } finally {
        secureClear(oldBlob);
      }
      if (passwordChanged) {
        // Archive the previous password (ciphertext is already under this DEK).
        historyRepo.add(existing.id, existing.passwordEncrypted, Date.now());
        historyRepo.prune(existing.id, PASSWORD_HISTORY_MAX_ENTRIES);
      }
    } else {
      passwordChanged = true;
    }
  }

  const passwordEncrypted = passwordChanged ? encryptOptional(item.password, key) : null;
  const notesEncrypted = encryptOptional(item.notes, key);
  const otp = buildOtpColumns(item, key);

  try {
    itemRepo.update(existing.id, {
      title: item.title,
      username: item.username,
      url: item.url,
      ...(item.urlMatchMode ? { urlMatchMode: item.urlMatchMode } : {}),
      ...(passwordEncrypted
        ? { passwordEncrypted, passwordUpdatedAt: item.passwordUpdatedAt ?? Date.now() }
        : {}),
      ...(notesEncrypted ? { notesEncrypted } : {}),
      ...(item.emoji ? { emoji: item.emoji } : {}),
      ...(item.coverImage ? { coverImage: item.coverImage } : {}),
      ...(item.isFavorite ? { isFavorite: true } : {}),
      ...(otp ?? {}),
    });
    attachTags(existing.id, item, tagIdMap);
    storeCustomFields(existing.id, item, key);
    return existing.id;
  } finally {
    wipe(passwordEncrypted);
    wipe(notesEncrypted);
    wipe(otp?.otpSecretEncrypted ?? null);
  }
}

function toBuffer(data: unknown): Buffer | null {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof Uint8Array) return Buffer.from(data);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  return null;
}

/**
 * Persists one imported attachment as a new encrypted file inside the target
 * vault's attachments directory. Returns the written path, or null when the
 * attachment was rejected (invalid name/type/size).
 */
function storeAttachment(
  attachment: ImportAttachment,
  targetItemId: string | null,
  targetFolderId: string | null,
  key: Buffer,
  vaultId: string,
  writtenFiles: string[],
): boolean {
  const raw = toBuffer(attachment.rawData);
  if (!raw || raw.length === 0) return false;

  const fileName = sanitizeFileName(attachment.fileName);
  const validation = validateFileUpload(fileName, raw.length, {
    maxSize: FILE_SIZE_LIMITS.ATTACHMENT,
  });
  if (!validation.valid) {
    logger.warn('Skipping attachment during import', { reason: validation.error });
    return false;
  }

  const attachmentsDir = resolveVaultAttachmentsDir(vaultId);
  if (!existsSync(attachmentsDir)) {
    mkdirSync(attachmentsDir, { recursive: true });
  }

  const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-120);
  const storageName = `${Date.now()}-${nanoid(8)}-${safeName}.enc`;
  const storagePath = join(attachmentsDir, storageName);
  if (!isPathWithinDirectory(attachmentsDir, storagePath)) {
    return false;
  }

  const encrypted = encryptBuffer(raw, key);
  try {
    atomicWriteFile(storagePath, encrypted);
    writtenFiles.push(storagePath);
  } finally {
    // SECURITY: Wipe encrypted buffer after writing to disk
    secureClear(encrypted);
  }

  // Portable vaults store the relative file name so attachments stay valid
  // when the folder is synced to another OS/machine.
  const storedPath = getVaultById(vaultId)?.storageMode === 'portable' ? storageName : storagePath;
  const mimeType =
    typeof attachment.mimeType === 'string' && attachment.mimeType.length > 0
      ? attachment.mimeType.slice(0, 255)
      : 'application/octet-stream';
  fileRepo.create(targetItemId, targetFolderId, fileName, mimeType, raw.length, storedPath);
  return true;
}

export function commitImportPayload(input: CommitImportInput): CommitImportResult {
  const { payload, resolutionMap, key, vaultId } = input;
  const db = getDatabase();
  if (!db) {
    throw new Error('Database not available.');
  }

  const plan = buildImportPlan(payload, resolutionMap);
  const writtenFiles: string[] = [];

  const result: CommitImportResult = {
    importedCount: 0,
    replacedCount: 0,
    foldersCreated: 0,
    tagsCreated: 0,
    attachmentsImported: 0,
    attachmentsSkipped: 0,
  };

  db.run('BEGIN TRANSACTION');
  try {
    const folders = resolveFolders(payload);
    const tags = resolveTags(payload);

    const itemIdMap = new Map<string, string>();
    const replacedTargets = new Set<string>();

    for (const planned of plan) {
      const { item } = planned;

      let targetId: string | null = null;
      if (planned.action === 'replace' && planned.existingItemId) {
        targetId = replaceItem(planned.existingItemId, item, key, tags.idMap);
        if (targetId) {
          replacedTargets.add(targetId);
          result.replacedCount++;
        }
      }

      if (!targetId) {
        const mappedFolder = item.folderId ? folders.idMap.get(item.folderId) : undefined;
        const folderId = mappedFolder ?? folders.ensureDefaultFolder();
        targetId = createItem(item, folderId, key, tags.idMap);
        result.importedCount++;
      }

      if (item.id) {
        itemIdMap.set(item.id, targetId);
      }
    }

    for (const attachment of payload.attachments) {
      const targetItemId = attachment.itemId ? (itemIdMap.get(attachment.itemId) ?? null) : null;
      const targetFolderId = attachment.folderId
        ? (folders.idMap.get(attachment.folderId) ?? null)
        : null;

      // Orphans (their item was skipped / never existed) have nowhere to live.
      if (!targetItemId && !targetFolderId) {
        result.attachmentsSkipped++;
        continue;
      }

      // A replaced item may already carry this exact file: do not duplicate it.
      if (
        targetItemId &&
        replacedTargets.has(targetItemId) &&
        fileRepo
          .getByItem(targetItemId)
          .some((a) => a.fileName === sanitizeFileName(attachment.fileName))
      ) {
        result.attachmentsSkipped++;
        continue;
      }

      if (storeAttachment(attachment, targetItemId, targetFolderId, key, vaultId, writtenFiles)) {
        result.attachmentsImported++;
      } else {
        result.attachmentsSkipped++;
      }
    }

    result.foldersCreated = folders.getCreatedCount();
    result.tagsCreated = tags.created;

    db.run('COMMIT');
    return result;
  } catch (error) {
    try {
      db.run('ROLLBACK');
    } catch {
      // Transaction may already be closed; nothing else to undo in the DB.
    }
    // Remove attachment files written by the failed transaction.
    for (const filePath of writtenFiles) {
      try {
        if (existsSync(filePath)) unlinkSync(filePath);
      } catch {
        // Best-effort cleanup
      }
    }
    throw error;
  }
}
