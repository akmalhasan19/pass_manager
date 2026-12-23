import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Database as SqlJsDatabase } from 'sql.js';
import { nanoid } from 'nanoid';
import { logger } from '../../shared/logger';
import { secureClear, secureClearString } from '../../shared/secureMemory';
import { assertValidId } from '../../shared/sqlSafety';
import { CROSS_VAULT_TRANSFER_CONFIG, PASSWORD_HISTORY_MAX_ENTRIES } from '../../shared/constants';
import { DEFAULT_URL_MATCH_MODE, isValidUrlMatchMode } from '../../shared/urlMatching';
import type {
  CrossVaultInspectTargetResult,
  CrossVaultTargetFolder,
  CrossVaultTransferRequest,
  CrossVaultTransferResult,
  CrossVaultUnlockTargetRequest,
  Item,
} from '../../shared/types';
import {
  decryptString,
  encryptBuffer,
  encryptString,
  decryptAES256GCM,
} from '../crypto/encryption';
import { deriveDbSubkey } from '../crypto/envelopeCrypto';
import {
  atomicWriteFile,
  encryptDatabaseBlob,
  getDatabase,
  getActiveVaultId,
  isDatabaseOpen,
  openEphemeralDiskDatabase,
  saveDatabase,
} from '../database/connection';
import { runMigrations } from '../database/migrations';
import { ItemRepository } from '../database/repositories/ItemRepository';
import { TagRepository } from '../database/repositories/TagRepository';
import { CustomFieldRepository } from '../database/repositories/CustomFieldRepository';
import { PasswordHistoryRepository } from '../database/repositories/PasswordHistoryRepository';
import { FileAttachmentRepository } from '../database/repositories/FileAttachmentRepository';
import { TrashRepository } from '../database/repositories/TrashRepository';
import { getVaultById } from '../file-system/vaultRegistry';
import { resolveVaultAttachmentsDir } from '../file-system/vaultPathResolver';
import { unwrapNonActiveVaultDek, type TargetVaultAuthResult } from '../ipc/authHandlers';
import { secureOverwriteAndUnlink, resolveAttachmentStoragePath } from '../ipc/fileHandlers';
import { createVaultSnapshot } from './autoBackupService';
import { recordAuditEvent } from './auditLogService';
import { removeIndexedItem } from './searchIndexService';

type BlobValue = Uint8Array | ArrayBuffer | Buffer | null;

export type TransferErrorCode =
  | 'KEYFILE_REQUIRED'
  | 'INVALID_CREDENTIALS'
  | 'THROTTLED'
  | 'VAULT_UNAVAILABLE'
  | 'VALIDATION';

export class CrossVaultTransferError extends Error {
  public readonly code: TransferErrorCode;
  public readonly retryAfterMs?: number;
  public readonly throttled?: boolean;
  public readonly failedAttempts?: number;

  constructor(
    message: string,
    code: TransferErrorCode,
    extra?: { retryAfterMs?: number; throttled?: boolean; failedAttempts?: number },
  ) {
    super(message);
    this.name = 'CrossVaultTransferError';
    this.code = code;
    this.retryAfterMs = extra?.retryAfterMs;
    this.throttled = extra?.throttled;
    this.failedAttempts = extra?.failedAttempts;
  }
}

function toTransferError(
  result: Exclude<TargetVaultAuthResult, { ok: true }>,
): CrossVaultTransferError {
  const code: TransferErrorCode =
    result.code === 'KEYFILE_REQUIRED'
      ? 'KEYFILE_REQUIRED'
      : result.code === 'THROTTLED'
        ? 'THROTTLED'
        : result.code === 'VAULT_UNAVAILABLE'
          ? 'VAULT_UNAVAILABLE'
          : 'INVALID_CREDENTIALS';
  return new CrossVaultTransferError(result.error, code, {
    retryAfterMs: result.retryAfterMs,
    throttled: result.throttled,
    failedAttempts: result.failedAttempts,
  });
}

function asBlob(value: unknown): Buffer | null {
  if (value === null || value === undefined) return null;
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (value instanceof ArrayBuffer) return Buffer.from(new Uint8Array(value));
  return null;
}

function reEncryptString(blob: BlobValue, fromKey: Buffer, toKey: Buffer): Buffer | null {
  const buf = asBlob(blob);
  if (!buf) return null;
  let plain = '';
  try {
    plain = decryptString(buf, fromKey);
    return encryptString(plain, toKey);
  } finally {
    plain = secureClearString(plain);
    secureClear(buf);
  }
}

function decryptAttachmentBlob(blob: Buffer, key: Buffer): Buffer {
  const ivLen = blob.readUInt8(0);
  const tagLen = blob.readUInt8(1);
  const iv = blob.subarray(2, 2 + ivLen);
  const tag = blob.subarray(2 + ivLen, 2 + ivLen + tagLen);
  const ciphertext = blob.subarray(2 + ivLen + tagLen);
  return decryptAES256GCM({ ciphertext, iv, tag }, key);
}

function serializeItemForTrash(
  item: Item,
  ctx: {
    history: PasswordHistoryRepository;
    customFields: CustomFieldRepository;
    attachments: FileAttachmentRepository;
    tags: TagRepository;
  },
): string {
  const b64 = (v: ArrayBuffer | null) => {
    if (!v) return null;
    const buf = Buffer.from(v);
    const s = buf.toString('base64');
    secureClear(buf);
    return s;
  };
  const passwordHistory = ctx.history
    .getByItemId(item.id, PASSWORD_HISTORY_MAX_ENTRIES)
    .map((e) => ({
      passwordEncrypted: b64(e.passwordEncrypted),
      changedAt: e.changedAt,
    }));
  const customFields = ctx.customFields.getByItemId(item.id).map((f) => ({
    label: f.label,
    fieldType: f.fieldType,
    valueEncrypted: b64(f.valueEncrypted),
    sortOrder: f.sortOrder,
  }));
  const attachments = ctx.attachments.getByItem(item.id).map((a) => ({
    id: a.id,
    fileName: a.fileName,
    mimeType: a.mimeType,
    fileSize: a.fileSize,
    storagePath: a.storagePath,
    createdAt: a.createdAt,
  }));
  const tagIds = ctx.tags.getByItem(item.id).map((t) => t.id);
  return JSON.stringify({
    id: item.id,
    folderId: item.folderId,
    title: item.title,
    username: item.username,
    passwordEncrypted: b64(item.passwordEncrypted),
    passwordUpdatedAt: item.passwordUpdatedAt ?? null,
    url: item.url,
    urlMatchMode: item.urlMatchMode ?? DEFAULT_URL_MATCH_MODE,
    notesEncrypted: b64(item.notesEncrypted),
    emoji: item.emoji,
    coverImage: item.coverImage,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    isFavorite: item.isFavorite,
    sortOrder: item.sortOrder,
    otpSecretEncrypted: b64(item.otpSecretEncrypted),
    otpPeriod: item.otpPeriod,
    otpDigits: item.otpDigits,
    otpAlgorithm: item.otpAlgorithm,
    passwordHistory,
    customFields,
    tags: tagIds,
    attachments,
  });
}

function queryRows(
  db: SqlJsDatabase,
  sql: string,
  params: unknown[] = [],
): Record<string, unknown>[] {
  const stmt = db.prepare(sql);
  stmt.bind(params);
  const rows: Record<string, unknown>[] = [];
  try {
    while (stmt.step()) rows.push(stmt.getAsObject());
  } finally {
    stmt.free();
  }
  return rows;
}

export async function inspectTransferTarget(
  req: CrossVaultUnlockTargetRequest,
  activeVaultId: string,
): Promise<CrossVaultInspectTargetResult> {
  if (!req || typeof req.targetVaultId !== 'string' || !req.targetVaultId) {
    throw new CrossVaultTransferError('Target vault is required.', 'VALIDATION');
  }
  if (req.targetVaultId === activeVaultId) {
    throw new CrossVaultTransferError(
      'Target vault must differ from the active vault.',
      'VALIDATION',
    );
  }
  const targetVault = getVaultById(req.targetVaultId);
  if (!targetVault) {
    throw new CrossVaultTransferError('Target vault not found.', 'VAULT_UNAVAILABLE');
  }
  if (!existsSync(targetVault.databasePath)) {
    throw new CrossVaultTransferError('Target vault database file not found.', 'VAULT_UNAVAILABLE');
  }

  const auth = await unwrapNonActiveVaultDek(
    req.targetVaultId,
    req.masterPassword,
    req.keyfilePath,
  );
  if (!auth.ok) throw toTransferError(auth);

  let ephemeral: ReturnType<typeof openEphemeralDiskDatabase> | null = null;
  try {
    ephemeral = openEphemeralDiskDatabase(targetVault.databasePath, auth.dek, req.targetVaultId);
    const rows = queryRows(
      ephemeral.database,
      'SELECT id, parent_id, name, emoji FROM folders ORDER BY sort_order ASC, created_at ASC, name ASC',
    );
    const folders: CrossVaultTargetFolder[] = rows.map((r) => ({
      id: r.id as string,
      parentId: (r.parent_id as string | null) ?? null,
      name: r.name as string,
      emoji: (r.emoji as string | null) ?? null,
    }));
    return { targetVaultId: req.targetVaultId, targetVaultName: targetVault.name, folders };
  } finally {
    ephemeral?.close();
    ephemeral = null;
    secureClear(auth.dek);
  }
}

export async function executeCrossVaultTransfer(
  req: CrossVaultTransferRequest,
  activeVaultId: string,
  activeDek: Buffer,
): Promise<CrossVaultTransferResult> {
  if (!req || typeof req !== 'object') {
    throw new CrossVaultTransferError('Transfer request is required.', 'VALIDATION');
  }
  if (req.targetVaultId === activeVaultId) {
    throw new CrossVaultTransferError(
      'Target vault must differ from the active vault.',
      'VALIDATION',
    );
  }
  assertValidId(req.targetVaultId, 'target vault');
  if (
    !Array.isArray(req.itemIds) ||
    req.itemIds.length < CROSS_VAULT_TRANSFER_CONFIG.MIN_ITEMS ||
    req.itemIds.length > CROSS_VAULT_TRANSFER_CONFIG.MAX_ITEMS
  ) {
    throw new CrossVaultTransferError(
      `Transfer must include between ${CROSS_VAULT_TRANSFER_CONFIG.MIN_ITEMS} and ${CROSS_VAULT_TRANSFER_CONFIG.MAX_ITEMS} items.`,
      'VALIDATION',
    );
  }
  for (const id of req.itemIds) assertValidId(id, 'item');
  if (new Set(req.itemIds).size !== req.itemIds.length) {
    throw new CrossVaultTransferError('Duplicate item IDs are not allowed.', 'VALIDATION');
  }
  if (req.mode !== 'copy' && req.mode !== 'move') {
    throw new CrossVaultTransferError('Invalid transfer mode.', 'VALIDATION');
  }
  if (req.targetFolderId !== null && req.targetFolderId !== undefined) {
    assertValidId(req.targetFolderId, 'folder');
  }
  if (getActiveVaultId() !== activeVaultId) {
    throw new CrossVaultTransferError('Active vault mismatch.', 'VAULT_UNAVAILABLE');
  }
  if (!isDatabaseOpen()) {
    throw new CrossVaultTransferError('Source database is not open.', 'VAULT_UNAVAILABLE');
  }

  const itemRepo = new ItemRepository();
  const sourceItems: Item[] = [];
  for (const id of req.itemIds) {
    const item = itemRepo.getById(id);
    if (!item) {
      throw new CrossVaultTransferError(
        'One or more items were not found in the source vault.',
        'VALIDATION',
      );
    }
    sourceItems.push(item);
  }

  const targetVault = getVaultById(req.targetVaultId);
  if (!targetVault) {
    throw new CrossVaultTransferError('Target vault not found.', 'VAULT_UNAVAILABLE');
  }
  if (!existsSync(targetVault.databasePath)) {
    throw new CrossVaultTransferError('Target vault database file not found.', 'VAULT_UNAVAILABLE');
  }

  const auth = await unwrapNonActiveVaultDek(
    req.targetVaultId,
    req.masterPassword,
    req.keyfilePath,
  );
  if (!auth.ok) throw toTransferError(auth);
  const targetDek = auth.dek;

  // Best-effort safety snapshot of the target vault before modification.
  // `pre_transfer` is not a registered AutoBackupTrigger; use the closest
  // existing data-safety trigger and never fail the transfer on snapshot error.
  try {
    createVaultSnapshot(req.targetVaultId, 'pre_conflict');
  } catch (e) {
    logger.warn('Cross-vault transfer: safety snapshot failed (continuing)', {
      targetVaultId: req.targetVaultId,
      cause: e instanceof Error ? e.message : String(e),
    });
  }

  let ephemeral: ReturnType<typeof openEphemeralDiskDatabase> | null = null;
  let targetDbSubkey: Buffer | null = null;
  let committed = false;
  const writtenAttachmentPaths: string[] = [];
  let copiedAttachmentCount = 0;

  try {
    ephemeral = openEphemeralDiskDatabase(targetVault.databasePath, targetDek, req.targetVaultId);
    const targetDb = ephemeral.database;

    // Migrate older target schema before inserting (idempotent).
    runMigrations(targetDb, targetDek);

    // Target is not openable/valid if core tables missing after migration.
    const check = queryRows(
      targetDb,
      "SELECT name FROM sqlite_master WHERE type='table' AND name='items'",
    );
    if (check.length === 0) {
      throw new CrossVaultTransferError('Target vault database is invalid.', 'VAULT_UNAVAILABLE');
    }

    const tagRepo = new TagRepository();
    const customFieldRepo = new CustomFieldRepository();
    const historyRepo = new PasswordHistoryRepository();
    const attachmentRepo = new FileAttachmentRepository();

    targetDb.run('BEGIN TRANSACTION');
    try {
      // Resolve target folder.
      let targetFolderId: string;
      if (req.targetFolderId) {
        const found = queryRows(targetDb, 'SELECT id FROM folders WHERE id = ?', [
          req.targetFolderId,
        ]);
        if (found.length === 0) {
          throw new CrossVaultTransferError(
            'Target folder not found in target vault.',
            'VALIDATION',
          );
        }
        targetFolderId = req.targetFolderId;
      } else {
        const existing = queryRows(
          targetDb,
          'SELECT id FROM folders WHERE name = ? ORDER BY created_at ASC LIMIT 1',
          [CROSS_VAULT_TRANSFER_CONFIG.DEFAULT_TARGET_FOLDER_NAME],
        );
        if (existing.length > 0) {
          targetFolderId = existing[0].id as string;
        } else {
          targetFolderId = nanoid();
          const now = Date.now();
          targetDb.run(
            'INSERT INTO folders (id, parent_id, name, emoji, cover_image, created_at, updated_at, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            [
              targetFolderId,
              null,
              CROSS_VAULT_TRANSFER_CONFIG.DEFAULT_TARGET_FOLDER_NAME,
              null,
              null,
              now,
              now,
              0,
            ],
          );
        }
      }

      // Existing tags in target for case-insensitive dedup.
      const targetTags = queryRows(targetDb, 'SELECT id, name, color FROM tags');
      const tagByLowerName = new Map<string, { id: string; color: string }>();
      for (const t of targetTags) {
        tagByLowerName.set(String(t.name).toLowerCase(), {
          id: t.id as string,
          color: (t.color as string) ?? '#6366f1',
        });
      }

      const targetAttachmentsDir = resolveVaultAttachmentsDir(req.targetVaultId);
      if (req.includeAttachments) mkdirSync(targetAttachmentsDir, { recursive: true });

      for (const sourceItem of sourceItems) {
        const newItemId = nanoid();
        const now = Date.now();

        const newPassword = reEncryptString(sourceItem.passwordEncrypted, activeDek, targetDek);
        const newNotes = reEncryptString(sourceItem.notesEncrypted, activeDek, targetDek);
        const newOtp = reEncryptString(sourceItem.otpSecretEncrypted, activeDek, targetDek);
        try {
          targetDb.run(
            `INSERT INTO items
             (id, folder_id, title, username, password_encrypted, password_updated_at, url, url_match_mode,
              notes_encrypted, emoji, cover_image, created_at, updated_at, is_favorite, sort_order,
              otp_secret, otp_period, otp_digits, otp_algorithm, last_used_at, use_count)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              newItemId,
              targetFolderId,
              sourceItem.title,
              sourceItem.username ?? '',
              newPassword as unknown as ArrayBuffer | null,
              sourceItem.passwordUpdatedAt ?? null,
              sourceItem.url ?? '',
              isValidUrlMatchMode(sourceItem.urlMatchMode)
                ? sourceItem.urlMatchMode
                : DEFAULT_URL_MATCH_MODE,
              newNotes as unknown as ArrayBuffer | null,
              sourceItem.emoji ?? null,
              sourceItem.coverImage ?? null,
              sourceItem.createdAt,
              now,
              sourceItem.isFavorite ? 1 : 0,
              sourceItem.sortOrder ?? 0,
              newOtp as unknown as ArrayBuffer | null,
              sourceItem.otpPeriod ?? 30,
              sourceItem.otpDigits ?? 6,
              sourceItem.otpAlgorithm ?? 'SHA1',
              null,
              0,
            ],
          );
        } finally {
          secureClear(newPassword);
          secureClear(newNotes);
          secureClear(newOtp);
        }

        // Custom fields: fresh-IV re-encryption.
        for (const field of customFieldRepo.getByItemId(sourceItem.id)) {
          const reEncrypted = reEncryptString(field.valueEncrypted, activeDek, targetDek);
          try {
            if (reEncrypted) {
              targetDb.run(
                'INSERT INTO item_custom_fields (id, item_id, label, field_type, value_encrypted, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
                [
                  nanoid(),
                  newItemId,
                  field.label,
                  field.fieldType,
                  reEncrypted as unknown as ArrayBuffer,
                  field.sortOrder ?? 0,
                  field.createdAt ?? now,
                  field.updatedAt ?? now,
                ],
              );
            }
          } finally {
            secureClear(reEncrypted);
          }
        }

        // Password history (optional).
        if (req.includePasswordHistory) {
          for (const entry of historyRepo.getByItemId(
            sourceItem.id,
            PASSWORD_HISTORY_MAX_ENTRIES,
          )) {
            const reEncrypted = reEncryptString(entry.passwordEncrypted, activeDek, targetDek);
            try {
              if (reEncrypted) {
                targetDb.run(
                  'INSERT INTO item_password_history (id, item_id, password_encrypted, changed_at) VALUES (?, ?, ?, ?)',
                  [nanoid(), newItemId, reEncrypted as unknown as ArrayBuffer, entry.changedAt],
                );
              }
            } finally {
              secureClear(reEncrypted);
            }
          }
        }

        // Tags: dedup case-insensitive by name.
        for (const tag of tagRepo.getByItem(sourceItem.id)) {
          const key = tag.name.toLowerCase();
          let targetTagId = tagByLowerName.get(key)?.id;
          if (!targetTagId) {
            targetTagId = nanoid();
            targetDb.run('INSERT INTO tags (id, name, color) VALUES (?, ?, ?)', [
              targetTagId,
              tag.name,
              tag.color ?? '#6366f1',
            ]);
            tagByLowerName.set(key, { id: targetTagId, color: tag.color ?? '#6366f1' });
          }
          targetDb.run('INSERT OR IGNORE INTO item_tags (item_id, tag_id) VALUES (?, ?)', [
            newItemId,
            targetTagId,
          ]);
        }

        // Attachments: decrypt with activeDek -> re-encrypt with targetDek -> atomic write.
        if (req.includeAttachments) {
          for (const att of attachmentRepo.getByItem(sourceItem.id)) {
            const resolved = resolveAttachmentStoragePath(activeVaultId, att.storagePath);
            if (!resolved) continue;
            let encryptedBlob: Buffer | null = null;
            let plain: Buffer | null = null;
            let reEncrypted: Buffer | null = null;
            try {
              encryptedBlob = readFileSync(resolved);
              plain = decryptAttachmentBlob(encryptedBlob, activeDek);
              reEncrypted = encryptBuffer(plain, targetDek);
            } finally {
              secureClear(encryptedBlob);
              secureClear(plain);
            }
            try {
              if (!reEncrypted) continue;
              const storageName = `${Date.now()}-${nanoid()}-${basename(att.fileName).replace(/[^a-zA-Z0-9._-]/g, '_')}.enc`;
              const storagePath = join(targetAttachmentsDir, storageName);
              atomicWriteFile(storagePath, reEncrypted);
              writtenAttachmentPaths.push(storagePath);
              copiedAttachmentCount += 1;
              const storedPath = targetVault.storageMode === 'portable' ? storageName : storagePath;
              targetDb.run(
                'INSERT INTO attachments (id, item_id, folder_id, file_name, mime_type, file_size, storage_path, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
                [
                  nanoid(),
                  newItemId,
                  null,
                  att.fileName,
                  att.mimeType ?? null,
                  att.fileSize ?? null,
                  storedPath,
                  att.createdAt ?? now,
                ],
              );
            } finally {
              secureClear(reEncrypted);
            }
          }
        }
      }

      // Audit items_transferred_in directly on target DB (AuditLogRepository binds to active DB only).
      const auditId = nanoid();
      const auditNow = Date.now();
      const metadata = JSON.stringify({
        transferredCount: sourceItems.length,
        transferMode: req.mode,
        sourceVaultId: activeVaultId,
        targetVaultId: req.targetVaultId,
      });
      targetDb.run(
        `INSERT INTO security_audit_log (id, event_type, severity, source, summary, metadata_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          auditId,
          'items_transferred_in',
          'info',
          'desktop',
          'Items transferred from another vault',
          metadata,
          auditNow,
        ],
      );

      targetDb.run('COMMIT');
    } catch (e) {
      try {
        targetDb.run('ROLLBACK');
      } catch {
        // Transaction may already have ended.
      }
      throw e;
    }

    // Export & atomically write target DB BEFORE touching source.
    targetDbSubkey = deriveDbSubkey(targetDek);
    let rawSqlite: Buffer | null = null;
    let encryptedBlob: Buffer | null = null;
    try {
      rawSqlite = Buffer.from(targetDb.export());
      encryptedBlob = encryptDatabaseBlob(rawSqlite, targetDbSubkey, req.targetVaultId);
      atomicWriteFile(targetVault.databasePath, encryptedBlob);
    } finally {
      secureClear(rawSqlite);
      secureClear(encryptedBlob);
      rawSqlite = null;
      encryptedBlob = null;
    }
    committed = true;

    // Resolve folder id for result (re-read after commit is unnecessary; recompute deterministically).
    let resultFolderId: string;
    {
      if (req.targetFolderId) {
        resultFolderId = req.targetFolderId;
      } else {
        const rows = queryRows(
          targetDb,
          'SELECT id FROM folders WHERE name = ? ORDER BY created_at ASC LIMIT 1',
          [CROSS_VAULT_TRANSFER_CONFIG.DEFAULT_TARGET_FOLDER_NAME],
        );
        resultFolderId = (rows[0]?.id as string) ?? '';
      }
    }

    const trashedSourceIds: string[] = [];

    if (req.mode === 'move') {
      const trashRepo = new TrashRepository();
      const sourceDb = getDatabase();
      sourceDb.run('BEGIN TRANSACTION');
      try {
        for (const item of sourceItems) {
          const serialized = serializeItemForTrash(item, {
            history: historyRepo,
            customFields: customFieldRepo,
            attachments: attachmentRepo,
            tags: tagRepo,
          });
          const encrypted = encryptString(serialized, activeDek) as unknown as ArrayBuffer;
          try {
            trashRepo.add('item', item.id, item.folderId, encrypted);
          } finally {
            secureClear(encrypted as Buffer);
          }
          itemRepo.delete(item.id);
          trashedSourceIds.push(item.id);
        }
        sourceDb.run('COMMIT');
      } catch (e) {
        try {
          sourceDb.run('ROLLBACK');
        } catch {
          // ignore
        }
        throw e;
      }
    }

    // Audit the outgoing transfer on the source vault for BOTH copy and move.
    recordAuditEvent({
      eventType: 'items_transferred_out',
      severity: 'info',
      source: 'desktop',
      metadata: {
        transferredCount: sourceItems.length,
        transferMode: req.mode,
        targetVaultId: req.targetVaultId,
        sourceVaultId: activeVaultId,
      },
    });
    saveDatabase();
    for (const id of trashedSourceIds) removeIndexedItem(id);

    return {
      targetVaultId: req.targetVaultId,
      mode: req.mode,
      transferredCount: sourceItems.length,
      copiedAttachmentCount,
      trashedSourceIds,
      targetFolderId: resultFolderId,
    };
  } catch (error) {
    if (!committed) {
      for (const p of writtenAttachmentPaths) {
        try {
          secureOverwriteAndUnlink(p);
        } catch {
          // best-effort rollback
        }
      }
    }
    throw error;
  } finally {
    ephemeral?.close();
    ephemeral = null;
    secureClear(targetDbSubkey);
    targetDbSubkey = null;
    secureClear(targetDek);
  }
}
