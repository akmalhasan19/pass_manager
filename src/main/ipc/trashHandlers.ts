import { ipcMain } from 'electron';
import { IPC_CHANNELS } from '../../shared/ipcChannels';
import {
  CUSTOM_FIELD_LIMITS,
  OTP_DEFAULTS,
  PASSWORD_HISTORY_MAX_ENTRIES,
  TRASH_RESTORE_FALLBACK_FOLDER_NAME,
} from '../../shared/constants';
import { assertValidId } from '../../shared/sqlSafety';
import { normalizeForComparison } from '../../shared/validation';
import { DEFAULT_URL_MATCH_MODE, isValidUrlMatchMode } from '../../shared/urlMatching';
import type {
  CustomFieldType,
  TrashEntry,
  TrashEntryView,
  TrashPurgeResult,
} from '../../shared/types';
import { CustomFieldRepository } from '../database/repositories/CustomFieldRepository';
import { FolderRepository } from '../database/repositories/FolderRepository';
import { ItemRepository } from '../database/repositories/ItemRepository';
import { PasswordHistoryRepository } from '../database/repositories/PasswordHistoryRepository';
import { TagRepository } from '../database/repositories/TagRepository';
import { TrashRepository } from '../database/repositories/TrashRepository';
import {
  getActiveVaultId,
  getDatabase,
  isDatabaseOpen,
  saveDatabase,
} from '../database/connection';
import { getMasterKey } from './authHandlers';
import { decryptString } from '../crypto/encryption';
import { secureClear, secureClearString } from '../../shared/secureMemory';
import { secureOverwriteAndUnlink } from './fileHandlers';
import { resolveAttachmentFilePath } from '../file-system/vaultPathResolver';
import { upsertIndexedItem } from '../services/searchIndexService';
import { logger } from '../../shared/logger';

const DAY_MS = 24 * 60 * 60 * 1000;

const folderRepo = new FolderRepository();
const itemRepo = new ItemRepository();
const historyRepo = new PasswordHistoryRepository();
const customFieldRepo = new CustomFieldRepository();
const tagRepo = new TagRepository();
const trashRepo = new TrashRepository();

function genericTitle(type: 'folder' | 'item'): string {
  return type === 'folder' ? 'Folder' : 'Item';
}

/**
 * Decrypts a trash payload for metadata extraction or restore. The temporary
 * encrypted buffer and decrypted JSON string are always wiped in `finally`.
 */
function decryptTrashPayload(entry: TrashEntry, key: Buffer): Record<string, unknown> {
  if (!entry.dataEncrypted) {
    throw new Error('No data in trash entry.');
  }
  const encryptedBuf = Buffer.from(entry.dataEncrypted as unknown as ArrayBuffer);
  let decrypted: string | null = null;
  try {
    decrypted = decryptString(encryptedBuf, key);
    return JSON.parse(decrypted) as Record<string, unknown>;
  } finally {
    secureClear(encryptedBuf);
    if (decrypted !== null) {
      secureClearString(decrypted);
    }
  }
}

/**
 * Builds the safe Trash display view. Only title/name, username, and emoji
 * leave the main process — password, notes, and OTP secret are never copied.
 */
function toTrashEntryView(entry: TrashEntry, key: Buffer): TrashEntryView {
  const base = {
    id: entry.id,
    originalType: entry.originalType,
    originalId: entry.originalId,
    originalParentId: entry.originalParentId,
    deletedAt: entry.deletedAt,
  };

  if (!entry.dataEncrypted) {
    return {
      ...base,
      title: genericTitle(entry.originalType),
      subtitle: null,
      emoji: null,
      isCorrupted: true,
    };
  }

  const encryptedBuf = Buffer.from(entry.dataEncrypted as unknown as ArrayBuffer);
  let decrypted: string | null = null;
  try {
    decrypted = decryptString(encryptedBuf, key);
    const parsed = JSON.parse(decrypted) as Record<string, unknown>;
    const rawTitle = entry.originalType === 'folder' ? parsed.name : parsed.title;
    const title =
      typeof rawTitle === 'string' && rawTitle.trim().length > 0
        ? rawTitle
        : genericTitle(entry.originalType);
    const subtitle =
      entry.originalType === 'item' &&
      typeof parsed.username === 'string' &&
      parsed.username.length > 0
        ? parsed.username
        : null;
    const emoji = typeof parsed.emoji === 'string' && parsed.emoji.length > 0 ? parsed.emoji : null;
    return { ...base, title, subtitle, emoji };
  } catch {
    return {
      ...base,
      title: genericTitle(entry.originalType),
      subtitle: null,
      emoji: null,
      isCorrupted: true,
    };
  } finally {
    secureClear(encryptedBuf);
    if (decrypted !== null) {
      secureClearString(decrypted);
    }
  }
}

function wipeAttachmentFile(storagePath: string): void {
  try {
    const vaultId = getActiveVaultId();
    if (!vaultId) {
      return;
    }
    const resolvedPath = resolveAttachmentFilePath(vaultId, storagePath);
    secureOverwriteAndUnlink(resolvedPath);
  } catch (error) {
    logger.warn('Failed to remove attachment blob for trash entry', {
      cause: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Deletes every attachment record and encrypted blob related to a trash
 * entry. Blob paths come from still-present attachment rows plus the
 * `attachments` snapshot captured inside the encrypted trash payload at
 * delete time (rows are removed from `attachments` during soft delete).
 */
function cleanupTrashEntryAttachments(entry: TrashEntry, key: Buffer | null): void {
  const db = getDatabase();
  if (!db) {
    return;
  }

  const column = entry.originalType === 'folder' ? 'folder_id' : 'item_id';
  const storagePaths: string[] = [];

  const stmt = db.prepare(`SELECT storage_path FROM attachments WHERE ${column} = ?`);
  try {
    stmt.bind([entry.originalId]);
    while (stmt.step()) {
      const row = stmt.getAsObject() as { storage_path?: string };
      if (typeof row.storage_path === 'string' && row.storage_path) {
        storagePaths.push(row.storage_path);
      }
    }
  } finally {
    stmt.free();
  }
  db.run(`DELETE FROM attachments WHERE ${column} = ?`, [entry.originalId]);

  if (key && entry.dataEncrypted) {
    try {
      const payload = decryptTrashPayload(entry, key);
      if (Array.isArray(payload.attachments)) {
        for (const item of payload.attachments) {
          if (typeof item === 'string' && item) {
            storagePaths.push(item);
          } else if (
            item &&
            typeof item === 'object' &&
            typeof (item as { storagePath?: unknown }).storagePath === 'string'
          ) {
            storagePaths.push((item as { storagePath: string }).storagePath);
          }
        }
      }
    } catch {
      // Corrupted payload: nothing else to clean beyond attachment rows.
    }
  }

  for (const storagePath of storagePaths) {
    wipeAttachmentFile(storagePath);
  }
}

/**
 * Defense-in-depth cleanup of encrypted item revisions belonging to a trashed
 * item (the rows are already removed on item delete / FK cascade, but a
 * permanent delete must never leave orphaned revision rows behind).
 */
function cleanupTrashEntryRevisions(entry: TrashEntry): void {
  if (entry.originalType !== 'item') return;
  const db = getDatabase();
  if (!db) return;
  try {
    assertValidId(entry.originalId, 'item');
    db.run('DELETE FROM item_revisions WHERE item_id = ?', [entry.originalId]);
  } catch {
    // Best-effort cleanup; never block trash operations.
  }
}

function readTrashAutoPurgeDays(): number {
  const db = getDatabase();
  if (!db) {
    return 0;
  }
  const stmt = db.prepare('SELECT value FROM settings WHERE key = ?');
  try {
    stmt.bind(['trash_auto_purge_days']);
    if (!stmt.step()) {
      return 0;
    }
    const row = stmt.getAsObject() as { value?: string };
    const days = Number.parseInt(String(row.value ?? ''), 10);
    return Number.isFinite(days) ? days : 0;
  } finally {
    stmt.free();
  }
}

/**
 * Permanently removes trash entries older than `retentionDays` and cleans
 * up related attachment blobs. Never saves the DB itself — callers decide
 * whether to persist.
 */
export function purgeExpiredTrash(retentionDays: number): TrashPurgeResult {
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
    return { purgedCount: 0, retentionDays };
  }
  if (!isDatabaseOpen()) {
    return { purgedCount: 0, retentionDays };
  }
  const key = getMasterKey();
  const cutoff = Date.now() - retentionDays * DAY_MS;
  let purgedCount = 0;

  for (const entry of trashRepo.getAll()) {
    if (entry.deletedAt >= cutoff) {
      continue;
    }
    cleanupTrashEntryAttachments(entry, key);
    trashRepo.remove(entry.id);
    purgedCount += 1;
  }

  return { purgedCount, retentionDays };
}

/**
 * Reads `trash_auto_purge_days`, runs {@link purgeExpiredTrash}, and saves
 * the database only when something was purged. A missing or non-positive
 * value skips the purge entirely.
 */
export function runAutoPurgeFromSettings(): TrashPurgeResult {
  if (!isDatabaseOpen()) {
    return { purgedCount: 0, retentionDays: 0 };
  }
  const retentionDays = readTrashAutoPurgeDays();
  if (retentionDays <= 0) {
    return { purgedCount: 0, retentionDays };
  }
  const result = purgeExpiredTrash(retentionDays);
  if (result.purgedCount > 0) {
    saveDatabase();
  }
  return result;
}

function safeUpsertIndexedItem(itemId: string, key: Buffer): void {
  try {
    upsertIndexedItem(itemId, key);
  } catch (error) {
    logger.warn('Failed to update search index for restored item', {
      itemId,
      cause: error instanceof Error ? error.message : String(error),
    });
  }
}

function decodeBase64(value: unknown): Buffer | null {
  if (typeof value !== 'string' || value.length === 0) {
    return null;
  }
  return Buffer.from(value, 'base64');
}

function ensureFallbackFolder(): string {
  const existing = folderRepo
    .getFlatList()
    .find(
      (folder) =>
        folder.parentId === null &&
        normalizeForComparison(folder.name) ===
          normalizeForComparison(TRASH_RESTORE_FALLBACK_FOLDER_NAME),
    );
  if (existing) {
    return existing.id;
  }
  return folderRepo.create(null, TRASH_RESTORE_FALLBACK_FOLDER_NAME, '📦').id;
}

interface FolderSnapshot {
  id: string;
  parentId: string | null;
  name: string;
  emoji: string | null;
  coverImage: string | null;
  createdAt: number;
  updatedAt: number;
  sortOrder: number;
}

function parseFolderSnapshot(payload: Record<string, unknown>, fallbackId: string): FolderSnapshot {
  return {
    id: typeof payload.id === 'string' && payload.id ? payload.id : fallbackId,
    parentId: typeof payload.parentId === 'string' ? payload.parentId : null,
    name: typeof payload.name === 'string' && payload.name ? payload.name : 'Folder',
    emoji: typeof payload.emoji === 'string' ? payload.emoji : null,
    coverImage: typeof payload.coverImage === 'string' ? payload.coverImage : null,
    createdAt: typeof payload.createdAt === 'number' ? payload.createdAt : Date.now(),
    updatedAt: typeof payload.updatedAt === 'number' ? payload.updatedAt : Date.now(),
    sortOrder: typeof payload.sortOrder === 'number' ? payload.sortOrder : 0,
  };
}

function restoreFolder(
  originalId: string,
  key: Buffer,
): { success: boolean; data?: unknown; error?: string } {
  const folderEntries = trashRepo
    .getAll()
    .filter((entry) => entry.originalType === 'folder' && entry.originalId === originalId);

  if (folderEntries.length === 0) {
    return { success: false, error: 'Folder not found in trash.' };
  }
  folderEntries.sort((a, b) => (a.deletedAt ?? 0) - (b.deletedAt ?? 0));
  const entry = folderEntries[0];

  let folderData: FolderSnapshot;
  try {
    folderData = parseFolderSnapshot(decryptTrashPayload(entry, key), entry.originalId);
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Failed to decrypt trash entry.',
    };
  }

  if (folderRepo.getById(folderData.id)) {
    return { success: false, error: 'Folder already exists.' };
  }

  const db = getDatabase();
  if (!db) {
    return { success: false, error: 'Database not available.' };
  }

  const now = Date.now();
  // Fallback to root when the original parent folder no longer exists.
  const effectiveParent =
    folderData.parentId && folderRepo.getById(folderData.parentId) ? folderData.parentId : null;

  db.run(
    `INSERT INTO folders (id, parent_id, name, emoji, cover_image, created_at, updated_at, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      folderData.id,
      effectiveParent,
      folderData.name,
      folderData.emoji,
      folderData.coverImage,
      folderData.createdAt,
      now,
      folderData.sortOrder,
    ],
  );
  trashRepo.removeByOriginalId(originalId);

  // Restore descendant folders (parent before child) whose parent chain is valid.
  const descendantEntries = trashRepo
    .getAll()
    .filter((e) => e.originalType === 'folder' && e.originalId !== originalId)
    .sort((a, b) => (a.deletedAt ?? 0) - (b.deletedAt ?? 0));

  for (const desc of descendantEntries) {
    let childData: FolderSnapshot;
    try {
      childData = parseFolderSnapshot(decryptTrashPayload(desc, key), desc.originalId);
    } catch {
      continue;
    }
    if (folderRepo.getById(childData.id)) {
      continue;
    }
    const childParent =
      childData.parentId && folderRepo.getById(childData.parentId) ? childData.parentId : null;
    db.run(
      `INSERT OR IGNORE INTO folders (id, parent_id, name, emoji, cover_image, created_at, updated_at, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        childData.id,
        childParent,
        childData.name,
        childData.emoji,
        childData.coverImage,
        childData.createdAt,
        now,
        childData.sortOrder,
      ],
    );
    trashRepo.removeByOriginalId(desc.originalId);
  }

  saveDatabase();
  return { success: true, data: folderRepo.getTree() };
}

function restoreItem(
  originalId: string,
  key: Buffer,
): { success: boolean; data?: unknown; error?: string } {
  const entries = trashRepo
    .getAll()
    .filter((entry) => entry.originalType === 'item' && entry.originalId === originalId);
  if (entries.length === 0) {
    return { success: false, error: 'Item not found in trash.' };
  }
  const entry = entries[0];

  let payload: Record<string, unknown>;
  try {
    payload = decryptTrashPayload(entry, key);
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Failed to decrypt trash entry.',
    };
  }

  const itemId =
    typeof payload.id === 'string' && payload.id.length > 0 ? payload.id : entry.originalId;
  try {
    assertValidId(itemId, 'item');
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Invalid item ID.',
    };
  }

  if (itemRepo.getById(itemId)) {
    return { success: false, error: 'Item already exists.' };
  }

  const db = getDatabase();
  if (!db) {
    return { success: false, error: 'Database not available.' };
  }

  const sourceFolderId = typeof payload.folderId === 'string' ? payload.folderId : null;
  const folderId =
    sourceFolderId && folderRepo.getById(sourceFolderId) ? sourceFolderId : ensureFallbackFolder();

  const passwordEncrypted = decodeBase64(payload.passwordEncrypted);
  const notesEncrypted = decodeBase64(payload.notesEncrypted);
  const otpSecretEncrypted = decodeBase64(payload.otpSecretEncrypted);

  const passwordHistory: Array<{ passwordEncrypted: Buffer; changedAt: number }> = [];
  if (Array.isArray(payload.passwordHistory)) {
    for (const raw of payload.passwordHistory) {
      if (
        raw &&
        typeof raw === 'object' &&
        typeof (raw as { passwordEncrypted?: unknown }).passwordEncrypted === 'string'
      ) {
        const buf = decodeBase64((raw as { passwordEncrypted: string }).passwordEncrypted);
        if (buf) {
          passwordHistory.push({
            passwordEncrypted: buf,
            changedAt:
              typeof (raw as { changedAt?: unknown }).changedAt === 'number'
                ? (raw as { changedAt: number }).changedAt
                : 0,
          });
        }
      }
    }
  }

  const customFields: Array<{
    label: string;
    fieldType: CustomFieldType;
    valueEncrypted: Buffer;
    sortOrder: number;
  }> = [];
  if (Array.isArray(payload.customFields)) {
    for (const raw of payload.customFields) {
      if (
        raw &&
        typeof raw === 'object' &&
        typeof (raw as { label?: unknown }).label === 'string' &&
        typeof (raw as { valueEncrypted?: unknown }).valueEncrypted === 'string'
      ) {
        const buf = decodeBase64((raw as { valueEncrypted: string }).valueEncrypted);
        if (buf) {
          customFields.push({
            label: (raw as { label: string }).label,
            fieldType: ((raw as { fieldType?: unknown }).fieldType ?? 'text') as CustomFieldType,
            valueEncrypted: buf,
            sortOrder:
              typeof (raw as { sortOrder?: unknown }).sortOrder === 'number'
                ? (raw as { sortOrder: number }).sortOrder
                : customFields.length,
          });
        }
      }
    }
  }

  const now = Date.now();
  try {
    db.run(
      `INSERT INTO items (id, folder_id, title, username, password_encrypted, password_updated_at, url, url_match_mode, notes_encrypted, emoji, cover_image, created_at, updated_at, is_favorite, sort_order, otp_secret, otp_period, otp_digits, otp_algorithm)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        itemId,
        folderId,
        typeof payload.title === 'string' && payload.title ? payload.title : genericTitle('item'),
        typeof payload.username === 'string' ? payload.username : '',
        passwordEncrypted,
        typeof payload.passwordUpdatedAt === 'number' ? payload.passwordUpdatedAt : null,
        typeof payload.url === 'string' ? payload.url : '',
        isValidUrlMatchMode(payload.urlMatchMode) ? payload.urlMatchMode : DEFAULT_URL_MATCH_MODE,
        notesEncrypted,
        typeof payload.emoji === 'string' ? payload.emoji : null,
        typeof payload.coverImage === 'string' ? payload.coverImage : null,
        typeof payload.createdAt === 'number' ? payload.createdAt : now,
        now,
        payload.isFavorite ? 1 : 0,
        typeof payload.sortOrder === 'number' ? payload.sortOrder : 0,
        otpSecretEncrypted,
        typeof payload.otpPeriod === 'number' ? payload.otpPeriod : OTP_DEFAULTS.PERIOD,
        typeof payload.otpDigits === 'number' ? payload.otpDigits : OTP_DEFAULTS.DIGITS,
        typeof payload.otpAlgorithm === 'string' ? payload.otpAlgorithm : OTP_DEFAULTS.ALGORITHM,
      ],
    );

    if (passwordHistory.length > 0) {
      for (const historyEntry of passwordHistory) {
        historyRepo.add(
          itemId,
          historyEntry.passwordEncrypted as unknown as ArrayBuffer,
          historyEntry.changedAt,
        );
      }
      historyRepo.prune(itemId, PASSWORD_HISTORY_MAX_ENTRIES);
    }

    if (customFields.length > 0) {
      customFieldRepo.replaceForItem(
        itemId,
        customFields.slice(0, CUSTOM_FIELD_LIMITS.MAX_FIELDS_PER_ITEM).map((field) => ({
          label: field.label,
          fieldType: field.fieldType,
          valueEncrypted: field.valueEncrypted as unknown as ArrayBuffer,
          sortOrder: field.sortOrder,
        })),
      );
    }

    if (Array.isArray(payload.tags)) {
      for (const rawTagId of payload.tags) {
        if (typeof rawTagId !== 'string' || rawTagId.length === 0) {
          continue;
        }
        try {
          if (tagRepo.getById(rawTagId)) {
            tagRepo.attachToItem(itemId, rawTagId);
          }
        } catch {
          // Skip unknown or invalid tag IDs; the item still restores.
        }
      }
    }

    // Restore attachment records (encrypted blobs were never deleted on soft
    // delete). Entries without an ID come from older trash payloads.
    if (Array.isArray(payload.attachments)) {
      for (const raw of payload.attachments) {
        if (!raw || typeof raw !== 'object') {
          continue;
        }
        const att = raw as Record<string, unknown>;
        if (
          typeof att.id !== 'string' ||
          att.id.length === 0 ||
          typeof att.storagePath !== 'string' ||
          att.storagePath.length === 0
        ) {
          continue;
        }
        try {
          assertValidId(att.id, 'attachment');
        } catch {
          continue;
        }
        db.run(
          `INSERT OR IGNORE INTO attachments (id, item_id, folder_id, file_name, mime_type, file_size, storage_path, created_at)
           VALUES (?, ?, NULL, ?, ?, ?, ?, ?)`,
          [
            att.id,
            itemId,
            typeof att.fileName === 'string' && att.fileName ? att.fileName : 'file',
            typeof att.mimeType === 'string' && att.mimeType
              ? att.mimeType
              : 'application/octet-stream',
            typeof att.fileSize === 'number' ? att.fileSize : 0,
            att.storagePath,
            typeof att.createdAt === 'number' ? att.createdAt : now,
          ],
        );
      }
    }
  } finally {
    secureClear(passwordEncrypted);
    secureClear(notesEncrypted);
    secureClear(otpSecretEncrypted);
    for (const historyEntry of passwordHistory) {
      secureClear(historyEntry.passwordEncrypted);
    }
    for (const field of customFields) {
      secureClear(field.valueEncrypted);
    }
  }

  trashRepo.removeByOriginalId(originalId);
  safeUpsertIndexedItem(itemId, key);
  saveDatabase();

  const restored = itemRepo.getById(itemId);
  const tags = tagRepo.getByItem(itemId);
  return {
    success: true,
    data: { ...restored, tags: tags.length > 0 ? tags : undefined },
  };
}

export function registerTrashHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.TRASH_GET, () => {
    try {
      if (!isDatabaseOpen()) {
        return { success: false, error: 'Database is not open.' };
      }
      const key = getMasterKey();
      if (!key) {
        return { success: false, error: 'No master key available. Unlock first.' };
      }

      const data: TrashEntryView[] = trashRepo
        .getAll()
        .map((entry) => toTrashEntryView(entry, key));
      return { success: true, data };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  });

  ipcMain.handle(
    IPC_CHANNELS.TRASH_RESTORE,
    (
      _event,
      { originalId, originalType }: { originalId: string; originalType: 'folder' | 'item' },
    ) => {
      try {
        if (!isDatabaseOpen()) {
          return { success: false, error: 'Database is not open.' };
        }
        const key = getMasterKey();
        if (!key) {
          return { success: false, error: 'No master key available. Unlock first.' };
        }
        if (originalType !== 'folder' && originalType !== 'item') {
          return { success: false, error: 'Invalid trash entry type.' };
        }
        assertValidId(originalId, 'original ID');

        return originalType === 'folder'
          ? restoreFolder(originalId, key)
          : restoreItem(originalId, key);
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error',
        };
      }
    },
  );

  ipcMain.handle(IPC_CHANNELS.TRASH_PERMANENT_DELETE, (_event, { id }: { id: string }) => {
    try {
      if (!isDatabaseOpen()) {
        return { success: false, error: 'Database is not open.' };
      }
      const entry = trashRepo.getById(id);
      if (!entry) {
        return { success: false, error: 'Trash entry not found.' };
      }
      const key = getMasterKey();
      cleanupTrashEntryAttachments(entry, key);
      cleanupTrashEntryRevisions(entry);
      trashRepo.remove(id);
      saveDatabase();
      return { success: true };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  });

  ipcMain.handle(IPC_CHANNELS.TRASH_EMPTY, () => {
    try {
      if (!isDatabaseOpen()) {
        return { success: false, error: 'Database is not open.' };
      }
      const key = getMasterKey();
      for (const entry of trashRepo.getAll()) {
        cleanupTrashEntryAttachments(entry, key);
        cleanupTrashEntryRevisions(entry);
      }
      trashRepo.empty();
      saveDatabase();
      return { success: true };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  });

  ipcMain.handle(IPC_CHANNELS.TRASH_PURGE, () => {
    try {
      if (!isDatabaseOpen()) {
        return { success: false, error: 'Database is not open.' };
      }
      const data = runAutoPurgeFromSettings();
      return { success: true, data };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  });
}
