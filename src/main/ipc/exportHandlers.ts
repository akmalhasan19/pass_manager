import { ipcMain, dialog, BrowserWindow } from 'electron';
import { readFileSync } from 'node:fs';
import { IPC_CHANNELS } from '../../shared/ipcChannels';
import { secureClear } from '../../shared/secureMemory';
import {
  EXPORT_FORMAT_VERSION,
  EXPORT_MAGIC,
  EXPORT_FILE_EXTENSION,
  type ExportPayload,
  type ExportPayloadV2,
  type ExportMetadata,
  type ExportFolder,
  type ExportItem,
  type ExportItemV2,
  type ExportTag,
  type ExportAttachment,
  type ExportAttachmentV2,
  type EncryptedExportFile,
  type EncryptedExportFileV2,
  type ExportDataRequest,
  type ExportScope,
  type KdfParams,
  type PlainTextExportItemRich,
  type Folder,
  type Item,
} from '../../shared/types';
import { APP_NAME, APP_VERSION, EXPORT_V2, SCOPED_EXPORT_CONFIG } from '../../shared/constants';
import { assertValidId } from '../../shared/sqlSafety';
import { logger } from '../../shared/logger';
import {
  isDatabaseOpen,
  getDatabase,
  getActiveVaultId,
  atomicWriteFile,
} from '../database/connection';
import { getVaultById } from '../file-system/vaultRegistry';
import { resolveAttachmentFilePath } from '../file-system/vaultPathResolver';
import { FolderRepository } from '../database/repositories/FolderRepository';
import { ItemRepository } from '../database/repositories/ItemRepository';
import { PasswordHistoryRepository } from '../database/repositories/PasswordHistoryRepository';
import { CustomFieldRepository } from '../database/repositories/CustomFieldRepository';
import { TagRepository } from '../database/repositories/TagRepository';
import { getMasterKey } from './authHandlers';
import {
  encryptAES256GCM,
  decryptAES256GCM,
  decryptString,
  deserializeEncrypted,
  encryptString,
} from '../crypto/encryption';
import { DEFAULT_ARGON2ID_PARAMS } from '../crypto/argon2id';
import {
  DEFAULT_PBKDF2_ITERATIONS,
  deriveMasterKeyWithFallback,
  generateSalt,
} from '../crypto/keyDerivation';
import { itemsToCsv, itemsToJsonPlain } from '../import-export/plainTextFormats';
import { recordAuditEvent } from '../services/auditLogService';

interface ActiveVaultContext {
  vaultId: string;
  vaultName: string;
}

function getActiveVaultContext(): ActiveVaultContext | null {
  if (!isDatabaseOpen()) return null;
  const vaultId = getActiveVaultId();
  if (!vaultId) return null;
  const vault = getVaultById(vaultId);
  return { vaultId, vaultName: vault?.name ?? vaultId };
}

const folderRepo = new FolderRepository();
const itemRepo = new ItemRepository();
const historyRepo = new PasswordHistoryRepository();
const customFieldRepo = new CustomFieldRepository();
const tagRepo = new TagRepository();

type ExportFormat = 'encrypted-json' | 'json-plain' | 'csv';

function getExportFileFilter(format: ExportFormat): Electron.FileFilter {
  switch (format) {
    case 'encrypted-json':
      return { name: 'SecurePass Backup', extensions: ['spm'] };
    case 'json-plain':
      return { name: 'JSON File', extensions: ['json'] };
    case 'csv':
      return { name: 'CSV File', extensions: ['csv'] };
    default:
      return { name: 'All Files', extensions: ['*'] };
  }
}

function getExportExtension(format: ExportFormat): string {
  switch (format) {
    case 'encrypted-json':
      return EXPORT_FILE_EXTENSION;
    case 'json-plain':
      return '.json';
    case 'csv':
      return '.csv';
    default:
      return '';
  }
}

export function buildExportMetadata(
  itemCount: number,
  folderCount: number,
  tagCount: number,
  attachmentCount: number,
  vaultContext?: ActiveVaultContext | null,
  formatVersion: number = EXPORT_FORMAT_VERSION,
): ExportMetadata {
  return {
    appName: APP_NAME,
    appVersion: APP_VERSION,
    exportedAt: Date.now(),
    formatVersion,
    schemaVersion: 1,
    itemCount,
    folderCount,
    tagCount,
    attachmentCount,
    sourceVaultId: vaultContext?.vaultId,
    sourceVaultName: vaultContext?.vaultName,
  };
}

export function arrayBufferToBase64(buffer: ArrayBuffer | Uint8Array | null): string | null {
  if (!buffer) return null;
  return Buffer.from(buffer).toString('base64');
}

/**
 * Reads every attachment row and returns it re-wrapped for the legacy
 * `.spm` v1 payload. The on-disk path is resolved through
 * `resolveAttachmentFilePath()` so portable vaults (relative file names,
 * possibly synced from another OS) are always readable and never escape
 * the vault attachments directory.
 */
function readAllAttachments(vaultId?: string | null): ExportAttachment[] {
  const db = getDatabase();
  if (!db) return [];

  const stmt = db.prepare('SELECT * FROM attachments ORDER BY created_at ASC');
  const attachments: ExportAttachment[] = [];

  while (stmt.step()) {
    const row = stmt.getAsObject() as Record<string, unknown>;
    const storagePath = row.storage_path as string;
    let dataEncrypted: string | null = null;

    try {
      const filePath = vaultId ? resolveAttachmentFilePath(vaultId, storagePath) : storagePath;
      const fileBuffer = readFileSync(filePath);
      const key = getMasterKey();
      if (key) {
        const encrypted = encryptString(fileBuffer.toString('base64'), key);
        dataEncrypted = encrypted.toString('base64');
        // SECURITY: Wipe encrypted buffer after converting to base64
        secureClear(encrypted);
      }
      // SECURITY: Wipe plaintext file data after encryption
      secureClear(fileBuffer);
    } catch {
      // Skip attachments that cannot be read
    }

    if (dataEncrypted) {
      attachments.push({
        id: row.id as string,
        itemId: (row.item_id as string) ?? null,
        folderId: (row.folder_id as string) ?? null,
        fileName: row.file_name as string,
        mimeType: (row.mime_type as string) ?? 'application/octet-stream',
        fileSize: (row.file_size as number) ?? 0,
        dataEncrypted,
        createdAt: row.created_at as number,
      });
    }
  }

  stmt.free();
  return attachments;
}

export function buildEncryptedPayload(vaultContext?: ActiveVaultContext | null): ExportPayload {
  const folders = folderRepo.getFlatList().map(
    (f): ExportFolder => ({
      id: f.id,
      parentId: f.parentId,
      name: f.name,
      emoji: f.emoji,
      coverImage: f.coverImage,
      createdAt: f.createdAt,
      updatedAt: f.updatedAt,
      sortOrder: f.sortOrder,
    }),
  );

  const items = itemRepo.getAll().map((item): ExportItem => {
    const tagIds = tagRepo.getByItem(item.id).map((t) => t.id);
    // Encrypted password history entries (ciphertext only). The property is
    // omitted for items without history so older payloads stay compact and
    // remain readable by older versions.
    const historyEntries = historyRepo.getByItemId(item.id);
    const passwordHistory =
      historyEntries.length > 0
        ? historyEntries.map((entry) => ({
            passwordEncrypted: arrayBufferToBase64(entry.passwordEncrypted) ?? '',
            changedAt: entry.changedAt,
          }))
        : undefined;
    // Encrypted custom fields (ciphertext only). Omitted when the item has
    // none so payloads stay compact and older versions remain readable.
    const customFieldEntries = customFieldRepo.getByItemId(item.id);
    const customFields =
      customFieldEntries.length > 0
        ? customFieldEntries.map((field) => ({
            label: field.label,
            fieldType: field.fieldType,
            valueEncrypted: arrayBufferToBase64(field.valueEncrypted) ?? '',
            sortOrder: field.sortOrder,
          }))
        : undefined;
    return {
      id: item.id,
      folderId: item.folderId,
      title: item.title,
      username: item.username,
      passwordEncrypted: arrayBufferToBase64(item.passwordEncrypted),
      passwordUpdatedAt: item.passwordUpdatedAt ?? null,
      url: item.url,
      notesEncrypted: arrayBufferToBase64(item.notesEncrypted),
      emoji: item.emoji,
      coverImage: item.coverImage,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      isFavorite: item.isFavorite,
      sortOrder: item.sortOrder,
      tagIds,
      otpSecretEncrypted: arrayBufferToBase64(item.otpSecretEncrypted),
      otpPeriod: item.otpPeriod,
      otpDigits: item.otpDigits,
      otpAlgorithm: item.otpAlgorithm,
      ...(passwordHistory ? { passwordHistory } : {}),
      ...(customFields ? { customFields } : {}),
    };
  });

  const tags = tagRepo.getAll().map(
    (t): ExportTag => ({
      id: t.id,
      name: t.name,
      color: t.color,
    }),
  );

  const attachments = readAllAttachments(vaultContext?.vaultId);

  const metadata = buildExportMetadata(
    items.length,
    folders.length,
    tags.length,
    attachments.length,
    vaultContext,
  );

  return {
    formatVersion: EXPORT_FORMAT_VERSION,
    metadata,
    folders,
    items,
    tags,
    attachments,
  };
}

function getScopedItemsForPlainText(scope?: ExportScope): Item[] {
  if (!scope || scope.type === 'all') return itemRepo.getAll();
  return resolveExportScope(
    scope,
    folderRepo.getFlatList(),
    loadAllItemsWithTags(),
    loadAllExportTags(),
  ).items;
}

function buildPlainTextItems(scope?: ExportScope): PlainTextExportItemRich[] {
  const key = getMasterKey();
  if (!key) return [];

  const allItems = getScopedItemsForPlainText(scope);
  const folders = folderRepo.getFlatList();
  const folderMap = new Map(folders.map((f) => [f.id, f.name]));

  return allItems.map((item): PlainTextExportItemRich => {
    let passwordBuf: Buffer | null = null;
    let password = '';
    if (item.passwordEncrypted) {
      passwordBuf = Buffer.from(item.passwordEncrypted);
      password = decryptString(passwordBuf, key);
    }

    let notesBuf: Buffer | null = null;
    let notes: string | null = null;
    if (item.notesEncrypted) {
      notesBuf = Buffer.from(item.notesEncrypted);
      notes = decryptString(notesBuf, key);
    }

    // SECURITY: Wipe temporary buffers containing encrypted data
    secureClear(passwordBuf);
    secureClear(notesBuf);

    const tags = tagRepo.getByItem(item.id).map((t) => t.name);

    return {
      title: item.title,
      username: item.username,
      password,
      url: item.url,
      notes: notes ? { html: notes, text: notes } : null,
      tags,
      folder: folderMap.get(item.folderId) ?? undefined,
      isFavorite: item.isFavorite,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    };
  });
}

function buildPlainTextItemsForCsv(scope?: ExportScope): Array<{
  title: string;
  username: string;
  password: string;
  url: string;
  notes: string;
  tags: string[];
}> {
  const key = getMasterKey();
  if (!key) return [];

  const allItems = getScopedItemsForPlainText(scope);

  return allItems.map((item) => {
    let passwordBuf: Buffer | null = null;
    let password = '';
    if (item.passwordEncrypted) {
      passwordBuf = Buffer.from(item.passwordEncrypted);
      password = decryptString(passwordBuf, key);
    }

    let notesBuf: Buffer | null = null;
    let notes = '';
    if (item.notesEncrypted) {
      notesBuf = Buffer.from(item.notesEncrypted);
      notes = decryptString(notesBuf, key);
    }

    // SECURITY: Wipe temporary buffers containing encrypted data
    secureClear(passwordBuf);
    secureClear(notesBuf);

    const tags = tagRepo.getByItem(item.id).map((t) => t.name);

    return {
      title: item.title,
      username: item.username,
      password,
      url: item.url,
      notes,
      tags,
    };
  });
}

export function serializeEncryptedExport(payload: ExportPayload, key: Buffer): EncryptedExportFile {
  const jsonString = JSON.stringify(payload);
  const plaintextBuf = Buffer.from(jsonString, 'utf-8');
  let encrypted;
  try {
    encrypted = encryptAES256GCM(plaintextBuf, key);
  } finally {
    // SECURITY: Wipe plaintext buffer after encryption
    secureClear(plaintextBuf);
  }

  const result: EncryptedExportFile = {
    magic: EXPORT_MAGIC,
    formatVersion: EXPORT_FORMAT_VERSION,
    encryptionAlgorithm: 'aes-256-gcm',
    iv: encrypted.iv.toString('base64'),
    authTag: encrypted.tag.toString('base64'),
    ciphertext: encrypted.ciphertext.toString('base64'),
  };

  // SECURITY: Wipe encrypted buffers after serialization
  secureClear(encrypted.iv);
  secureClear(encrypted.tag);
  secureClear(encrypted.ciphertext);

  return result;
}

// ---------------------------------------------------------------------------
// `.spm` v2 — passphrase-protected, vault-independent export
// ---------------------------------------------------------------------------

const EXPORT_PASSPHRASE_MAX_LENGTH = 1024;

/**
 * Validates the user-supplied export passphrase. Returns a human-readable
 * error, or `null` when the passphrase is acceptable.
 */
export function validateExportPassphrase(passphrase: unknown): string | null {
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    return 'An export passphrase is required for encrypted backups.';
  }
  if (passphrase.length < EXPORT_V2.MIN_PASSPHRASE_LENGTH) {
    return `Export passphrase must be at least ${EXPORT_V2.MIN_PASSPHRASE_LENGTH} characters.`;
  }
  if (passphrase.length > EXPORT_PASSPHRASE_MAX_LENGTH) {
    return `Export passphrase must be at most ${EXPORT_PASSPHRASE_MAX_LENGTH} characters.`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Scoped / selective `.spm` v2 export (v0.9.0)
// ---------------------------------------------------------------------------

export interface ResolvedExportScope {
  folders: ExportFolder[];
  items: Item[];
  tags: ExportTag[];
  /** Set itemId untuk menyaring attachment yang relevan saja. */
  itemIdSet: Set<string>;
  /** Set folderId untuk menyaring attachment level folder (jika ada). */
  folderIdSet: Set<string>;
  /** Slug aman untuk nama file default save dialog. */
  fileNameSlug: string;
}

export type ExportScopeValidationResult =
  | { valid: true; scope: ExportScope }
  | { valid: false; error: string };

/** Sanitasi segmen nama file: hanya `a-z`, `0-9`, dan `-`. */
export function sanitizeExportSlug(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Validates and normalizes an export scope. Deduplicates `itemIds` and
 * enforces `SCOPED_EXPORT_CONFIG.MAX_SELECTED_ITEMS`.
 */
export function validateExportScope(scope?: ExportScope): ExportScopeValidationResult {
  if (scope === undefined) {
    return { valid: true, scope: { type: 'all' } };
  }
  if (scope === null || typeof scope !== 'object') {
    return { valid: false, error: 'Invalid export scope.' };
  }

  switch (scope.type) {
    case 'all':
      return { valid: true, scope: { type: 'all' } };
    case 'items': {
      const rawIds = (scope as { itemIds?: unknown }).itemIds;
      if (!Array.isArray(rawIds) || rawIds.length === 0) {
        return { valid: false, error: 'No items selected for export.' };
      }
      if (rawIds.length > SCOPED_EXPORT_CONFIG.MAX_SELECTED_ITEMS) {
        return {
          valid: false,
          error: `Cannot export more than ${SCOPED_EXPORT_CONFIG.MAX_SELECTED_ITEMS} items at once.`,
        };
      }
      const uniqueIds: string[] = [];
      const seen = new Set<string>();
      try {
        for (const raw of rawIds) {
          if (typeof raw !== 'string') {
            return { valid: false, error: 'Invalid item ID.' };
          }
          assertValidId(raw, 'item');
          if (!seen.has(raw)) {
            seen.add(raw);
            uniqueIds.push(raw);
          }
        }
      } catch (error) {
        return {
          valid: false,
          error: error instanceof Error ? error.message : 'Invalid item ID.',
        };
      }
      return { valid: true, scope: { type: 'items', itemIds: uniqueIds } };
    }
    case 'folder': {
      const folderId = (scope as { folderId?: unknown }).folderId;
      if (typeof folderId !== 'string') {
        return { valid: false, error: 'Invalid folder ID.' };
      }
      try {
        assertValidId(folderId, 'folder');
      } catch (error) {
        return {
          valid: false,
          error: error instanceof Error ? error.message : 'Invalid folder ID.',
        };
      }
      const includeSubfolders = (scope as { includeSubfolders?: unknown }).includeSubfolders;
      if (includeSubfolders !== undefined && typeof includeSubfolders !== 'boolean') {
        return { valid: false, error: 'Invalid export scope.' };
      }
      return {
        valid: true,
        scope: {
          type: 'folder',
          folderId,
          includeSubfolders: includeSubfolders !== false,
        },
      };
    }
    default:
      return { valid: false, error: 'Invalid export scope.' };
  }
}

function toExportFolder(folder: Folder, parentId: string | null = folder.parentId): ExportFolder {
  return {
    id: folder.id,
    parentId,
    name: folder.name,
    emoji: folder.emoji,
    coverImage: folder.coverImage,
    createdAt: folder.createdAt,
    updatedAt: folder.updatedAt,
    sortOrder: folder.sortOrder,
  };
}

function getItemTagIds(item: Item): string[] {
  return (item.tags ?? []).map((tag) => tag.id);
}

/**
 * Pure scope resolver with strict referential closure for folders, tags,
 * and attachments. Throws an `Error` with a user-facing message when the
 * scope selects nothing or references a missing folder.
 */
export function resolveExportScope(
  scope: ExportScope | undefined,
  allFolders: Folder[],
  allItems: Item[],
  allTags: ExportTag[],
): ResolvedExportScope {
  const normalized: ExportScope = scope ?? { type: 'all' };

  if (normalized.type === 'all') {
    return {
      folders: allFolders.map((f) => toExportFolder(f)),
      items: allItems,
      tags: allTags,
      itemIdSet: new Set(allItems.map((item) => item.id)),
      folderIdSet: new Set(allFolders.map((folder) => folder.id)),
      fileNameSlug: '',
    };
  }

  if (normalized.type === 'items') {
    const requestedSet = new Set(normalized.itemIds);
    const selectedItems = allItems.filter((item) => requestedSet.has(item.id));
    if (selectedItems.length === 0) {
      throw new Error('No matching items found to export.');
    }

    // Folder closure minimal: only folders directly containing selected items.
    // Folders whose parent is outside the exported set are re-rooted.
    const folderById = new Map(allFolders.map((folder) => [folder.id, folder]));
    const selectedFolderIds = new Set<string>();
    for (const item of selectedItems) {
      if (folderById.has(item.folderId)) selectedFolderIds.add(item.folderId);
    }
    const folders = allFolders
      .filter((folder) => selectedFolderIds.has(folder.id))
      .map((folder) =>
        toExportFolder(
          folder,
          folder.parentId && selectedFolderIds.has(folder.parentId) ? folder.parentId : null,
        ),
      );

    const referencedTagIds = new Set<string>();
    for (const item of selectedItems) {
      for (const tagId of getItemTagIds(item)) referencedTagIds.add(tagId);
    }
    const tags = allTags.filter((tag) => referencedTagIds.has(tag.id));

    const fileNameSlug =
      selectedItems.length === 1
        ? sanitizeExportSlug(selectedItems[0].title) || 'item'
        : `selected-${selectedItems.length}-items`;

    return {
      folders,
      items: selectedItems,
      tags,
      itemIdSet: new Set(selectedItems.map((item) => item.id)),
      folderIdSet: new Set(folders.map((folder) => folder.id)),
      fileNameSlug,
    };
  }

  if (normalized.type === 'folder') {
    const target = allFolders.find((folder) => folder.id === normalized.folderId);
    if (!target) {
      throw new Error('Folder not found.');
    }

    const includeSubfolders = normalized.includeSubfolders !== false;
    const exportedFolderIds = new Set<string>([target.id]);

    if (includeSubfolders) {
      const childrenByParent = new Map<string, Folder[]>();
      for (const folder of allFolders) {
        if (!folder.parentId) continue;
        const children = childrenByParent.get(folder.parentId);
        if (children) {
          children.push(folder);
        } else {
          childrenByParent.set(folder.parentId, [folder]);
        }
      }
      // BFS cycle-safe traversal guarded by `visited`.
      const visited = new Set<string>([target.id]);
      const queue: string[] = [target.id];
      while (queue.length > 0) {
        const currentId = queue.shift() as string;
        for (const child of childrenByParent.get(currentId) ?? []) {
          if (visited.has(child.id)) continue;
          visited.add(child.id);
          exportedFolderIds.add(child.id);
          queue.push(child.id);
        }
      }
    }

    const exportedItems = allItems.filter((item) => exportedFolderIds.has(item.folderId));
    if (exportedItems.length === 0) {
      throw new Error('Selected folder has no items to export.');
    }

    // Re-root the target folder; internal subfolders keep their parentId.
    const folders = allFolders
      .filter((folder) => exportedFolderIds.has(folder.id))
      .map((folder) => toExportFolder(folder, folder.id === target.id ? null : folder.parentId));

    const referencedTagIds = new Set<string>();
    for (const item of exportedItems) {
      for (const tagId of getItemTagIds(item)) referencedTagIds.add(tagId);
    }
    const tags = allTags.filter((tag) => referencedTagIds.has(tag.id));

    const folderSlug = sanitizeExportSlug(target.name);
    const fileNameSlug = folderSlug ? `folder-${folderSlug}` : 'folder';

    return {
      folders,
      items: exportedItems,
      tags,
      itemIdSet: new Set(exportedItems.map((item) => item.id)),
      folderIdSet: new Set(folders.map((folder) => folder.id)),
      fileNameSlug,
    };
  }

  throw new Error('Invalid export scope.');
}

function loadAllItemsWithTags(): Item[] {
  return itemRepo.getAll().map((item) => ({
    ...item,
    tags: tagRepo.getByItem(item.id),
  }));
}

function loadAllExportTags(): ExportTag[] {
  return tagRepo.getAll().map(
    (tag): ExportTag => ({
      id: tag.id,
      name: tag.name,
      color: tag.color,
    }),
  );
}

/**
 * Decrypts a vault-encrypted blob into a transient plaintext string.
 * The ciphertext copy is wiped immediately after use. Throws on failure so
 * an export can never silently drop data.
 */
function decryptBlobToString(blob: ArrayBuffer | null, key: Buffer, what: string): string | null {
  if (!blob) return null;
  const buf = Buffer.from(blob);
  try {
    return decryptString(buf, key);
  } catch {
    throw new Error(`Failed to decrypt ${what} for export. The vault data may be corrupted.`);
  } finally {
    // SECURITY: Wipe temporary buffer containing encrypted data
    secureClear(buf);
  }
}

/**
 * Reads and decrypts every attachment file into plaintext (base64) so it can
 * be re-encrypted under the single export key. Files that no longer exist on
 * disk are skipped (and logged) instead of aborting the whole export.
 */
function readAllAttachmentsV2(
  vaultId: string | null,
  key: Buffer,
  filter?: { itemIds?: Set<string>; folderIds?: Set<string> },
): ExportAttachmentV2[] {
  const db = getDatabase();
  if (!db) return [];

  const stmt = db.prepare('SELECT * FROM attachments ORDER BY created_at ASC');
  const attachments: ExportAttachmentV2[] = [];

  try {
    while (stmt.step()) {
      const row = stmt.getAsObject() as Record<string, unknown>;
      if (filter) {
        const itemId = (row.item_id as string) ?? null;
        const folderId = (row.folder_id as string) ?? null;
        const matchesItem =
          itemId !== null && filter.itemIds !== undefined && filter.itemIds.has(itemId);
        const matchesFolder =
          folderId !== null && filter.folderIds !== undefined && filter.folderIds.has(folderId);
        if (!matchesItem && !matchesFolder) {
          // Out-of-scope attachment: never read or decrypt from disk.
          continue;
        }
      }
      const storagePath = row.storage_path as string;
      let fileBuffer: Buffer | null = null;
      let rawData: Buffer | null = null;

      try {
        const filePath = vaultId ? resolveAttachmentFilePath(vaultId, storagePath) : storagePath;
        fileBuffer = readFileSync(filePath);
        rawData = decryptAES256GCM(deserializeEncrypted(fileBuffer), key);
        attachments.push({
          id: row.id as string,
          itemId: (row.item_id as string) ?? null,
          folderId: (row.folder_id as string) ?? null,
          fileName: row.file_name as string,
          mimeType: (row.mime_type as string) ?? 'application/octet-stream',
          fileSize: rawData.length,
          dataBase64: rawData.toString('base64'),
          createdAt: row.created_at as number,
        });
      } catch {
        logger.warn('Skipping unreadable attachment during export', {
          attachmentId: row.id as string,
        });
      } finally {
        // SECURITY: Wipe encrypted + decrypted file buffers
        secureClear(fileBuffer);
        secureClear(rawData);
      }
    }
  } finally {
    stmt.free();
  }

  return attachments;
}

/**
 * Builds the portable `.spm` v2 payload. Every secret (password, notes,
 * TOTP, history, custom fields, attachment bytes) is decrypted transiently
 * with the vault DEK so the caller can wrap the whole payload in ONE
 * envelope keyed from the export passphrase. The result contains plaintext
 * and must only be passed to `serializeEncryptedExportV2()`.
 */
export function buildPortableExportPayload(
  vaultContext: ActiveVaultContext | null | undefined,
  masterKey: Buffer,
  scope?: ExportScope,
): ExportPayloadV2 {
  const resolved = resolveExportScope(
    scope,
    folderRepo.getFlatList(),
    loadAllItemsWithTags(),
    loadAllExportTags(),
  );
  const folders = resolved.folders;

  const items = resolved.items.map((item): ExportItemV2 => {
    const tagIds = getItemTagIds(item);
    const password = decryptBlobToString(item.passwordEncrypted, masterKey, 'password');
    const notes = decryptBlobToString(item.notesEncrypted, masterKey, 'notes');
    const otpSecret = decryptBlobToString(item.otpSecretEncrypted, masterKey, 'OTP secret');

    const historyEntries = historyRepo.getByItemId(item.id);
    const passwordHistory = historyEntries.map((entry) => ({
      password: decryptBlobToString(entry.passwordEncrypted, masterKey, 'password history') ?? '',
      changedAt: entry.changedAt,
    }));

    const customFieldEntries = customFieldRepo.getByItemId(item.id);
    const customFields = customFieldEntries.map((field) => ({
      label: field.label,
      fieldType: field.fieldType,
      value: decryptBlobToString(field.valueEncrypted, masterKey, 'custom field') ?? '',
      sortOrder: field.sortOrder,
    }));

    return {
      id: item.id,
      folderId: item.folderId,
      title: item.title,
      username: item.username,
      password,
      url: item.url,
      urlMatchMode: item.urlMatchMode,
      notes,
      emoji: item.emoji,
      coverImage: item.coverImage,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      passwordUpdatedAt: item.passwordUpdatedAt ?? null,
      isFavorite: item.isFavorite,
      sortOrder: item.sortOrder,
      tagIds,
      otp: otpSecret
        ? {
            secret: otpSecret,
            period: item.otpPeriod,
            digits: item.otpDigits,
            algorithm: item.otpAlgorithm,
          }
        : null,
      ...(passwordHistory.length > 0 ? { passwordHistory } : {}),
      ...(customFields.length > 0 ? { customFields } : {}),
    };
  });

  const tags = resolved.tags;

  const attachmentFilter =
    scope === undefined || scope.type === 'all'
      ? undefined
      : scope.type === 'items'
        ? { itemIds: resolved.itemIdSet }
        : { itemIds: resolved.itemIdSet, folderIds: resolved.folderIdSet };

  const attachments = readAllAttachmentsV2(
    vaultContext?.vaultId ?? null,
    masterKey,
    attachmentFilter,
  );

  return {
    formatVersion: EXPORT_V2.FORMAT_VERSION,
    metadata: buildExportMetadata(
      items.length,
      folders.length,
      tags.length,
      attachments.length,
      vaultContext,
      EXPORT_V2.FORMAT_VERSION,
    ),
    folders,
    items,
    tags,
    attachments,
  };
}

/**
 * Wraps a `.spm` v2 payload in a single AES-256-GCM envelope keyed from the
 * export passphrase (Argon2id; PBKDF2 header if Argon2id is unavailable) and
 * authenticated with the `SPM:v2:export` AAD.
 *
 * SECURITY: `exportKey`, the plaintext JSON buffer and the salt copy are all
 * wiped with `secureClear()` in `finally`.
 */
export async function serializeEncryptedExportV2(
  payload: ExportPayloadV2,
  exportPassphrase: string,
): Promise<EncryptedExportFileV2> {
  const passphraseError = validateExportPassphrase(exportPassphrase);
  if (passphraseError) {
    throw new Error(passphraseError);
  }

  const salt = generateSalt(EXPORT_V2.SALT_BYTES);
  const aad = Buffer.from(EXPORT_V2.AAD_PREFIX, 'utf-8');
  let exportKey: Buffer | null = null;
  let plaintextBuf: Buffer | null = null;

  try {
    const derived = await deriveMasterKeyWithFallback(
      exportPassphrase,
      salt,
      DEFAULT_ARGON2ID_PARAMS,
    );
    exportKey = derived.key;

    // If Argon2id was unavailable the key was derived with PBKDF2: the header
    // must describe what was actually used so any machine can re-derive it.
    const kdfAlgorithm: 'argon2id' | 'pbkdf2' = derived.fallbackOccurred ? 'pbkdf2' : 'argon2id';
    const kdfParams: KdfParams = derived.fallbackOccurred
      ? { algorithm: 'pbkdf2', iterations: DEFAULT_PBKDF2_ITERATIONS }
      : { ...DEFAULT_ARGON2ID_PARAMS };

    plaintextBuf = Buffer.from(JSON.stringify(payload), 'utf-8');
    const encrypted = encryptAES256GCM(plaintextBuf, exportKey, aad);

    const result: EncryptedExportFileV2 = {
      magic: EXPORT_MAGIC,
      formatVersion: 2,
      encryptionAlgorithm: 'aes-256-gcm',
      iv: encrypted.iv.toString('base64'),
      authTag: encrypted.tag.toString('base64'),
      ciphertext: encrypted.ciphertext.toString('base64'),
      kdfAlgorithm,
      kdfParams,
      salt: salt.toString('base64'),
      aad: aad.toString('base64'),
    };

    secureClear(encrypted.iv);
    secureClear(encrypted.tag);
    secureClear(encrypted.ciphertext);
    return result;
  } finally {
    secureClear(plaintextBuf);
    secureClear(exportKey);
    secureClear(salt);
    secureClear(aad);
  }
}

const EXPORT_FORMATS: readonly ExportFormat[] = ['encrypted-json', 'json-plain', 'csv'];

function isExportFormat(value: unknown): value is ExportFormat {
  return typeof value === 'string' && (EXPORT_FORMATS as readonly string[]).includes(value);
}

export function registerExportHandlers(): void {
  ipcMain.handle(
    IPC_CHANNELS.EXPORT_DATA,
    async (
      event,
      request: ExportDataRequest,
    ): Promise<{
      success: boolean;
      data?: { filePath: string };
      filePath?: string;
      error?: string;
    }> => {
      try {
        const format = request?.format;
        if (!isExportFormat(format)) {
          return { success: false, error: 'Unsupported export format.' };
        }

        if (!isDatabaseOpen()) {
          return { success: false, error: 'Database is not open.' };
        }

        const key = getMasterKey();
        if (!key) {
          return { success: false, error: 'No master key available. Unlock first.' };
        }

        // Validate the passphrase BEFORE asking the user for a destination file.
        let exportPassphrase: string | undefined;
        if (format === 'encrypted-json') {
          const passphraseError = validateExportPassphrase(request.exportPassphrase);
          if (passphraseError) {
            return { success: false, error: passphraseError };
          }
          exportPassphrase = request.exportPassphrase;
        }

        const scopeValidation = validateExportScope(request.scope);
        if (!scopeValidation.valid) {
          return { success: false, error: scopeValidation.error };
        }
        const exportScope = scopeValidation.scope;

        const vaultCtx = getActiveVaultContext();

        // Pre-flight scope resolution BEFORE asking for a destination file so
        // empty selections / missing folders fail fast without a save dialog.
        let fileNameSlug = '';
        if (exportScope.type !== 'all') {
          try {
            const preflight = resolveExportScope(
              exportScope,
              folderRepo.getFlatList(),
              loadAllItemsWithTags(),
              loadAllExportTags(),
            );
            fileNameSlug = preflight.fileNameSlug;
          } catch (error) {
            return {
              success: false,
              error: error instanceof Error ? error.message : 'Invalid export scope.',
            };
          }
        }

        const win =
          BrowserWindow.getFocusedWindow() ??
          (event?.sender && typeof BrowserWindow.fromWebContents === 'function'
            ? BrowserWindow.fromWebContents(event.sender)
            : null) ??
          (typeof BrowserWindow.getAllWindows === 'function'
            ? (BrowserWindow.getAllWindows()[0] ?? null)
            : null);
        if (!win) {
          return { success: false, error: 'No active window.' };
        }

        const vaultSlug = vaultCtx ? sanitizeExportSlug(vaultCtx.vaultName) : '';
        const fileNameParts = ['securepass-export'];
        if (vaultSlug) fileNameParts.push(vaultSlug);
        if (fileNameSlug) fileNameParts.push(fileNameSlug);
        fileNameParts.push(new Date().toISOString().slice(0, 10));
        const defaultFileName = `${fileNameParts.join('-')}${getExportExtension(format)}`;
        const result = await dialog.showSaveDialog(win, {
          defaultPath: defaultFileName,
          filters: [getExportFileFilter(format)],
          title: 'Export Data',
        });

        if (result.canceled || !result.filePath) {
          return { success: false, error: 'User cancelled export.' };
        }

        const filePath = result.filePath;
        const sendProgress = (percent: number, phase: string) => {
          win.webContents.send(IPC_CHANNELS.EXPORT_PROGRESS, { percent, phase });
        };

        sendProgress(0, 'preparing');
        let exportedItemCount = 0;

        switch (format) {
          case 'encrypted-json': {
            sendProgress(10, 'reading-data');
            const payload = buildPortableExportPayload(vaultCtx, key, exportScope);
            exportedItemCount = payload.items.length;
            sendProgress(40, 'encrypting');
            const encryptedFile = await serializeEncryptedExportV2(
              payload,
              exportPassphrase as string,
            );
            sendProgress(70, 'writing');
            atomicWriteFile(filePath, Buffer.from(JSON.stringify(encryptedFile, null, 2), 'utf-8'));
            sendProgress(100, 'done');
            break;
          }
          case 'json-plain': {
            sendProgress(10, 'reading-data');
            const items = buildPlainTextItems(exportScope);
            exportedItemCount = items.length;
            sendProgress(50, 'serializing');
            const fileContent = itemsToJsonPlain(items);
            sendProgress(70, 'writing');
            atomicWriteFile(filePath, Buffer.from(fileContent, 'utf-8'));
            sendProgress(100, 'done');
            break;
          }
          case 'csv': {
            sendProgress(10, 'reading-data');
            const items = buildPlainTextItemsForCsv(exportScope);
            exportedItemCount = items.length;
            sendProgress(50, 'serializing');
            const fileContent = itemsToCsv(items);
            sendProgress(70, 'writing');
            atomicWriteFile(filePath, Buffer.from(fileContent, 'utf-8'));
            sendProgress(100, 'done');
            break;
          }
          default:
            return { success: false, error: `Unsupported export format: ${format}` };
        }

        recordAuditEvent({
          eventType: 'vault_exported',
          severity: 'warning',
          source: 'desktop',
          metadata: {
            format,
            scope: exportScope.type,
            itemCount: exportedItemCount,
          },
        });

        return { success: true, data: { filePath }, filePath };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error during export.',
        };
      }
    },
  );
}
