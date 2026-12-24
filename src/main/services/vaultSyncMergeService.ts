import type { Database as SqlJsDatabase } from 'sql.js';
import { createHash } from 'node:crypto';
import { nanoid } from 'nanoid';
import type {
  MergeConflictItem,
  MergeEntityChoice,
  MergeItemSummary,
  SmartMergeCommitPayload,
  VaultMergePreview,
} from '../../shared/types';
import { ITEM_REVISION_CONFIG, PASSWORD_HISTORY_MAX_ENTRIES } from '../../shared/constants';
import { DEFAULT_URL_MATCH_MODE, isValidUrlMatchMode } from '../../shared/urlMatching';
import { secureClear, secureClearString } from '../../shared/secureMemory';
import { decryptString } from '../crypto/encryption';
import { openEphemeralDiskDatabase } from '../database/connection';

type BlobValue = Uint8Array | ArrayBuffer | Buffer | null;

interface FolderRow {
  id: string;
  parentId: string | null;
  name: string;
  emoji: string | null;
  coverImage: string | null;
  createdAt: number;
  updatedAt: number;
  sortOrder: number;
}

interface TagRow {
  id: string;
  name: string;
  color: string;
}

interface ItemRow {
  id: string;
  folderId: string | null;
  title: string;
  username: string;
  passwordEncrypted: BlobValue;
  passwordUpdatedAt: number | null;
  url: string;
  urlMatchMode: string;
  notesEncrypted: BlobValue;
  emoji: string | null;
  coverImage: string | null;
  createdAt: number;
  updatedAt: number;
  isFavorite: number;
  sortOrder: number;
  otpSecret: BlobValue;
  otpPeriod: number;
  otpDigits: number;
  otpAlgorithm: string;
  lastUsedAt: number | null;
  useCount: number;
}

interface CustomFieldRow {
  id: string;
  itemId: string;
  label: string;
  fieldType: string;
  valueEncrypted: BlobValue;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
}

interface HistoryRow {
  id: string;
  itemId: string;
  passwordEncrypted: BlobValue;
  changedAt: number;
}

interface ItemRevisionRow {
  id: string;
  itemId: string;
  snapshotEncrypted: BlobValue;
  changedFields: string;
  reason: string;
  createdAt: number;
}

interface TrashRow {
  id: string;
  originalType: 'folder' | 'item';
  originalId: string;
  originalParentId: string | null;
  dataEncrypted: BlobValue;
  deletedAt: number;
}

interface VaultSnapshot {
  folders: FolderRow[];
  tags: TagRow[];
  items: ItemRow[];
  fieldsByItem: Map<string, CustomFieldRow[]>;
  historyByItem: Map<string, HistoryRow[]>;
  itemRevisionsByItem: Map<string, ItemRevisionRow[]>;
  tagsByItem: Map<string, string[]>;
  trash: TrashRow[];
}

function queryRows(db: SqlJsDatabase, sql: string): Record<string, unknown>[] {
  const stmt = db.prepare(sql);
  const rows: Record<string, unknown>[] = [];
  try {
    while (stmt.step()) {
      rows.push(stmt.getAsObject());
    }
  } finally {
    stmt.free();
  }
  return rows;
}

/** Returns true when a table exists (idempotent guard for pre-v10 databases). */
function tableExists(db: SqlJsDatabase, tableName: string): boolean {
  const stmt = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1");
  try {
    stmt.bind([tableName]);
    return stmt.step();
  } finally {
    stmt.free();
  }
}

function asBlob(value: unknown): BlobValue {
  if (value instanceof Uint8Array || value instanceof ArrayBuffer || Buffer.isBuffer(value)) {
    return value as BlobValue;
  }
  return null;
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asNullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function asNullableNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Returns a detached copy of an encrypted blob suitable for binding in SQL. */
function copyBlob(blob: BlobValue): Buffer | null {
  if (blob === null || blob === undefined) return null;
  if (Buffer.isBuffer(blob)) return Buffer.from(blob);
  if (blob instanceof Uint8Array) return Buffer.from(blob);
  if (blob instanceof ArrayBuffer) return Buffer.from(new Uint8Array(blob));
  return null;
}

function loadVaultSnapshot(db: SqlJsDatabase): VaultSnapshot {
  const folders: FolderRow[] = queryRows(
    db,
    'SELECT id, parent_id, name, emoji, cover_image, created_at, updated_at, sort_order FROM folders',
  ).map((row) => ({
    id: asString(row.id),
    parentId: asNullableString(row.parent_id),
    name: asString(row.name),
    emoji: asNullableString(row.emoji),
    coverImage: asNullableString(row.cover_image),
    createdAt: asNumber(row.created_at),
    updatedAt: asNumber(row.updated_at),
    sortOrder: asNumber(row.sort_order),
  }));

  const tags: TagRow[] = queryRows(db, 'SELECT id, name, color FROM tags').map((row) => ({
    id: asString(row.id),
    name: asString(row.name),
    color: asString(row.color, '#6366f1'),
  }));

  // Older disk databases (pre-v8) have no `url_match_mode` column; fall back
  // to the default so a smart merge never fails on schema mismatch.
  const hasUrlMatchColumn = queryRows(db, 'PRAGMA table_info(items)').some(
    (row) => row.name === 'url_match_mode',
  );
  const urlMatchColumnExpr = hasUrlMatchColumn
    ? 'url_match_mode'
    : `'${DEFAULT_URL_MATCH_MODE}' AS url_match_mode`;

  // Older disk databases (pre-v9) have no usage-tracking columns.
  const itemColumns = new Set(
    queryRows(db, 'PRAGMA table_info(items)').map((row) => asString(row.name)),
  );
  const usageColumnsExpr = `${
    itemColumns.has('last_used_at') ? 'last_used_at' : 'NULL AS last_used_at'
  }, ${itemColumns.has('use_count') ? 'use_count' : '0 AS use_count'}`;

  const items: ItemRow[] = queryRows(
    db,
    `SELECT id, folder_id, title, username, password_encrypted, password_updated_at,
            url, ${urlMatchColumnExpr}, notes_encrypted, emoji, cover_image, created_at, updated_at,
            is_favorite, sort_order, otp_secret, otp_period, otp_digits, otp_algorithm,
            ${usageColumnsExpr}
     FROM items`,
  ).map((row) => ({
    id: asString(row.id),
    folderId: asNullableString(row.folder_id),
    title: asString(row.title),
    username: asString(row.username),
    passwordEncrypted: asBlob(row.password_encrypted),
    passwordUpdatedAt: asNullableNumber(row.password_updated_at),
    url: asString(row.url),
    urlMatchMode: isValidUrlMatchMode(row.url_match_mode)
      ? row.url_match_mode
      : DEFAULT_URL_MATCH_MODE,
    notesEncrypted: asBlob(row.notes_encrypted),
    emoji: asNullableString(row.emoji),
    coverImage: asNullableString(row.cover_image),
    createdAt: asNumber(row.created_at),
    updatedAt: asNumber(row.updated_at),
    isFavorite: asNumber(row.is_favorite),
    sortOrder: asNumber(row.sort_order),
    otpSecret: asBlob(row.otp_secret),
    otpPeriod: asNumber(row.otp_period, 30),
    otpDigits: asNumber(row.otp_digits, 6),
    otpAlgorithm: asString(row.otp_algorithm, 'SHA1'),
    lastUsedAt: asNullableNumber(row.last_used_at),
    useCount: asNumber(row.use_count),
  }));

  const fieldsByItem = new Map<string, CustomFieldRow[]>();
  for (const row of queryRows(
    db,
    `SELECT id, item_id, label, field_type, value_encrypted, sort_order, created_at, updated_at
     FROM item_custom_fields ORDER BY sort_order ASC, created_at ASC, rowid ASC`,
  )) {
    const field: CustomFieldRow = {
      id: asString(row.id),
      itemId: asString(row.item_id),
      label: asString(row.label),
      fieldType: asString(row.field_type, 'text'),
      valueEncrypted: asBlob(row.value_encrypted),
      sortOrder: asNumber(row.sort_order),
      createdAt: asNumber(row.created_at),
      updatedAt: asNumber(row.updated_at),
    };
    const list = fieldsByItem.get(field.itemId) ?? [];
    list.push(field);
    fieldsByItem.set(field.itemId, list);
  }

  const historyByItem = new Map<string, HistoryRow[]>();
  for (const row of queryRows(
    db,
    'SELECT id, item_id, password_encrypted, changed_at FROM item_password_history',
  )) {
    const entry: HistoryRow = {
      id: asString(row.id),
      itemId: asString(row.item_id),
      passwordEncrypted: asBlob(row.password_encrypted),
      changedAt: asNumber(row.changed_at),
    };
    const list = historyByItem.get(entry.itemId) ?? [];
    list.push(entry);
    historyByItem.set(entry.itemId, list);
  }

  const itemRevisionsByItem = new Map<string, ItemRevisionRow[]>();
  if (tableExists(db, 'item_revisions')) {
    for (const row of queryRows(
      db,
      'SELECT id, item_id, snapshot_encrypted, changed_fields, reason, created_at FROM item_revisions',
    )) {
      const entry: ItemRevisionRow = {
        id: asString(row.id),
        itemId: asString(row.item_id),
        snapshotEncrypted: asBlob(row.snapshot_encrypted),
        changedFields: asString(row.changed_fields, '[]'),
        reason: asString(row.reason, 'edit'),
        createdAt: asNumber(row.created_at),
      };
      if (!entry.id || !entry.itemId) continue;
      const list = itemRevisionsByItem.get(entry.itemId) ?? [];
      list.push(entry);
      itemRevisionsByItem.set(entry.itemId, list);
    }
  }

  const tagsByItem = new Map<string, string[]>();
  for (const row of queryRows(db, 'SELECT item_id, tag_id FROM item_tags')) {
    const itemId = asString(row.item_id);
    const tagId = asString(row.tag_id);
    if (!itemId || !tagId) continue;
    const list = tagsByItem.get(itemId) ?? [];
    list.push(tagId);
    tagsByItem.set(itemId, list);
  }

  const trash: TrashRow[] = queryRows(
    db,
    'SELECT id, original_type, original_id, original_parent_id, data_encrypted, deleted_at FROM trash',
  ).map((row) => ({
    id: asString(row.id),
    originalType: row.original_type === 'folder' ? 'folder' : 'item',
    originalId: asString(row.original_id),
    originalParentId: asNullableString(row.original_parent_id),
    dataEncrypted: asBlob(row.data_encrypted),
    deletedAt: asNumber(row.deleted_at),
  }));

  return {
    folders,
    tags,
    items,
    fieldsByItem,
    historyByItem,
    itemRevisionsByItem,
    tagsByItem,
    trash,
  };
}

/**
 * Decrypts a field for comparison only. The ciphertext copy is wiped in
 * `finally`; callers MUST wipe the returned string with `secureClearString`.
 */
function decryptForComparison(blob: BlobValue, key: Buffer): string | null {
  if (blob === null || blob === undefined) return null;
  const buf = copyBlob(blob);
  if (!buf) return null;
  try {
    return decryptString(buf, key);
  } finally {
    secureClear(buf);
  }
}

/** Compares two encrypted plaintext values and wipes every intermediate. */
function encryptedValuesEqual(a: BlobValue, b: BlobValue, key: Buffer): boolean {
  if ((a === null || a === undefined) && (b === null || b === undefined)) return true;
  let left: string | null = null;
  let right: string | null = null;
  try {
    left = decryptForComparison(a, key);
    right = decryptForComparison(b, key);
    return (left ?? '') === (right ?? '');
  } catch {
    return false;
  } finally {
    if (left !== null) secureClearString(left);
    if (right !== null) secureClearString(right);
  }
}

/**
 * Builds an order-insensitive content fingerprint for custom fields. Values
 * are decrypted only momentarily and hashed; no plaintext leaves this scope.
 */
function customFieldFingerprint(fields: CustomFieldRow[], key: Buffer): string[] {
  return fields
    .map((field) => {
      let plain: string | null = null;
      let valueHash = '__undecryptable__';
      try {
        plain = decryptForComparison(field.valueEncrypted, key) ?? '';
        valueHash = createHash('sha256').update(plain, 'utf8').digest('hex');
      } catch {
        valueHash = '__undecryptable__';
      } finally {
        if (plain !== null) secureClearString(plain);
      }
      return `${field.label}\u0000${field.fieldType}\u0000${field.sortOrder}\u0000${valueHash}`;
    })
    .sort();
}

function differingFieldsForItems(
  local: ItemRow,
  disk: ItemRow,
  localFields: CustomFieldRow[],
  diskFields: CustomFieldRow[],
  key: Buffer,
): string[] {
  const diff: string[] = [];
  if (local.title !== disk.title) diff.push('title');
  if (local.username !== disk.username) diff.push('username');
  if (local.url !== disk.url) diff.push('url');
  if (local.urlMatchMode !== disk.urlMatchMode) diff.push('urlMatchMode');
  if ((local.folderId ?? null) !== (disk.folderId ?? null)) diff.push('folderId');
  if ((local.emoji ?? null) !== (disk.emoji ?? null)) diff.push('emoji');
  if ((local.coverImage ?? null) !== (disk.coverImage ?? null)) diff.push('coverImage');
  if (local.isFavorite !== disk.isFavorite) diff.push('favorite');
  if (local.sortOrder !== disk.sortOrder) diff.push('sortOrder');
  if (!encryptedValuesEqual(local.passwordEncrypted, disk.passwordEncrypted, key)) {
    diff.push('password');
  }
  if (!encryptedValuesEqual(local.notesEncrypted, disk.notesEncrypted, key)) {
    diff.push('notes');
  }
  const otpDiff =
    !encryptedValuesEqual(local.otpSecret, disk.otpSecret, key) ||
    local.otpPeriod !== disk.otpPeriod ||
    local.otpDigits !== disk.otpDigits ||
    local.otpAlgorithm !== disk.otpAlgorithm;
  if (otpDiff) diff.push('otp');
  const localFp = customFieldFingerprint(localFields, key);
  const diskFp = customFieldFingerprint(diskFields, key);
  if (localFp.length !== diskFp.length || localFp.some((entry, index) => entry !== diskFp[index])) {
    diff.push('customFields');
  }
  return diff;
}

function toItemSummary(
  item: ItemRow,
  fields: CustomFieldRow[],
  passwordChanged: boolean,
): MergeItemSummary {
  return {
    id: item.id,
    title: item.title,
    username: item.username,
    url: item.url,
    folderId: item.folderId ?? '',
    updatedAt: item.updatedAt,
    hasOtp: item.otpSecret !== null && item.otpSecret !== undefined,
    customFieldCount: fields.length,
    passwordChanged,
  };
}

function latestTrashByOriginalId(trash: TrashRow[]): Map<string, TrashRow> {
  const map = new Map<string, TrashRow>();
  for (const entry of trash) {
    const existing = map.get(entry.originalId);
    if (!existing || entry.deletedAt > existing.deletedAt) {
      map.set(entry.originalId, entry);
    }
  }
  return map;
}

function computePreviewFromSnapshots(
  local: VaultSnapshot,
  disk: VaultSnapshot,
  key: Buffer,
  vaultId: string,
): VaultMergePreview {
  const localFolders = new Map(local.folders.map((f) => [f.id, f]));
  const localTags = new Map(local.tags.map((t) => [t.id, t]));
  const localTagNames = new Set(local.tags.map((t) => t.name.toLowerCase()));
  const localItems = new Map(local.items.map((item) => [item.id, item]));
  const diskItemIds = new Set(disk.items.map((item) => item.id));
  const localItemTrash = latestTrashByOriginalId(
    local.trash.filter((entry) => entry.originalType === 'item'),
  );
  const diskItemTrash = latestTrashByOriginalId(
    disk.trash.filter((entry) => entry.originalType === 'item'),
  );

  let foldersAddedFromDisk = 0;
  let foldersUpdatedFromDisk = 0;
  for (const folder of disk.folders) {
    const localFolder = localFolders.get(folder.id);
    if (!localFolder) {
      foldersAddedFromDisk++;
    } else if (folder.updatedAt > localFolder.updatedAt) {
      foldersUpdatedFromDisk++;
    }
  }

  let tagsMerged = 0;
  for (const tag of disk.tags) {
    if (localTags.has(tag.id)) continue;
    if (localTagNames.has(tag.name.toLowerCase())) {
      tagsMerged++;
      continue;
    }
    tagsMerged++;
  }

  let itemsAddedFromDisk = 0;
  let itemsUpdatedFromDisk = 0;
  let itemsAddedLocally = 0;
  let itemsUpdatedLocally = 0;
  const conflicts: MergeConflictItem[] = [];

  for (const diskItem of disk.items) {
    const localItem = localItems.get(diskItem.id);
    if (!localItem) {
      const localTrash = localItemTrash.get(diskItem.id);
      if (localTrash && localTrash.deletedAt > diskItem.updatedAt) {
        continue; // Local deletion wins over the older disk item.
      }
      itemsAddedFromDisk++;
      continue;
    }

    const localFields = local.fieldsByItem.get(localItem.id) ?? [];
    const diskFields = disk.fieldsByItem.get(diskItem.id) ?? [];
    const differingFields = differingFieldsForItems(
      localItem,
      diskItem,
      localFields,
      diskFields,
      key,
    );

    if (differingFields.length === 0) {
      if (diskItem.updatedAt > localItem.updatedAt) {
        itemsUpdatedFromDisk++;
      } else if (localItem.updatedAt > diskItem.updatedAt) {
        itemsUpdatedLocally++;
      }
      continue;
    }

    conflicts.push({
      itemId: diskItem.id,
      local: toItemSummary(localItem, localFields, differingFields.includes('password')),
      disk: toItemSummary(diskItem, diskFields, differingFields.includes('password')),
      differingFields,
    });
  }

  for (const localItem of local.items) {
    if (diskItemIds.has(localItem.id)) continue;
    const diskTrash = diskItemTrash.get(localItem.id);
    if (diskTrash && diskTrash.deletedAt > localItem.updatedAt) {
      continue; // Disk deletion wins; item will be removed.
    }
    itemsAddedLocally++;
  }

  conflicts.sort((a, b) => a.itemId.localeCompare(b.itemId));

  return {
    vaultId,
    autoMergeable: {
      foldersAddedFromDisk,
      foldersUpdatedFromDisk,
      itemsAddedFromDisk,
      itemsUpdatedFromDisk,
      itemsAddedLocally,
      itemsUpdatedLocally,
      tagsMerged,
    },
    conflicts,
    canAutoMergeCleanly: conflicts.length === 0,
  };
}

/**
 * Computes an item-level merge preview between the active local database and
 * the encrypted vault file on disk. Only metadata leaves this function; no
 * password, notes, OTP secret, or custom field value is ever returned.
 */
export function inspectVaultMerge(
  activeDb: SqlJsDatabase,
  diskPath: string,
  dek: Buffer,
  vaultId: string,
): VaultMergePreview {
  const ephemeral = openEphemeralDiskDatabase(diskPath, dek, vaultId);
  try {
    const local = loadVaultSnapshot(activeDb);
    const disk = loadVaultSnapshot(ephemeral.database);
    return computePreviewFromSnapshots(local, disk, dek, vaultId);
  } finally {
    ephemeral.close();
  }
}

function topologicalFolderOrder(folders: FolderRow[]): FolderRow[] {
  const byId = new Map(folders.map((folder) => [folder.id, folder]));
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const ordered: FolderRow[] = [];

  const visit = (folder: FolderRow): void => {
    if (visited.has(folder.id) || visiting.has(folder.id)) return;
    visiting.add(folder.id);
    if (folder.parentId) {
      const parent = byId.get(folder.parentId);
      if (parent) visit(parent);
    }
    visiting.delete(folder.id);
    visited.add(folder.id);
    ordered.push(folder);
  };

  const sorted = [...folders].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  for (const folder of sorted) visit(folder);
  return ordered;
}

function mergeFolders(db: SqlJsDatabase, local: VaultSnapshot, disk: VaultSnapshot): Set<string> {
  const localById = new Map(local.folders.map((folder) => [folder.id, folder]));
  const folderIds = new Set(local.folders.map((folder) => folder.id));

  const diskOnly = disk.folders.filter((folder) => !localById.has(folder.id));
  for (const folder of topologicalFolderOrder(diskOnly)) {
    const parentId = folder.parentId && folderIds.has(folder.parentId) ? folder.parentId : null;
    db.run(
      `INSERT INTO folders (id, parent_id, name, emoji, cover_image, created_at, updated_at, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        folder.id,
        parentId,
        folder.name,
        folder.emoji,
        folder.coverImage,
        folder.createdAt,
        folder.updatedAt,
        folder.sortOrder,
      ],
    );
    folderIds.add(folder.id);
  }

  for (const folder of disk.folders) {
    const localFolder = localById.get(folder.id);
    if (!localFolder || folder.updatedAt <= localFolder.updatedAt) continue;
    const parentId = folder.parentId && folderIds.has(folder.parentId) ? folder.parentId : null;
    db.run(
      `UPDATE folders
       SET parent_id = ?, name = ?, emoji = ?, cover_image = ?, created_at = ?, updated_at = ?, sort_order = ?
       WHERE id = ?`,
      [
        parentId,
        folder.name,
        folder.emoji,
        folder.coverImage,
        folder.createdAt,
        folder.updatedAt,
        folder.sortOrder,
        folder.id,
      ],
    );
  }

  return folderIds;
}

function mergeTags(
  db: SqlJsDatabase,
  local: VaultSnapshot,
  disk: VaultSnapshot,
): Map<string, string> {
  const localById = new Map(local.tags.map((tag) => [tag.id, tag]));
  const localByName = new Map(local.tags.map((tag) => [tag.name.toLowerCase(), tag]));
  const mapping = new Map<string, string>();

  for (const tag of disk.tags) {
    if (localById.has(tag.id)) {
      mapping.set(tag.id, tag.id);
      continue;
    }
    const sameName = localByName.get(tag.name.toLowerCase());
    if (sameName) {
      mapping.set(tag.id, sameName.id);
      continue;
    }
    db.run('INSERT INTO tags (id, name, color) VALUES (?, ?, ?)', [tag.id, tag.name, tag.color]);
    const inserted: TagRow = { ...tag };
    localById.set(tag.id, inserted);
    localByName.set(tag.name.toLowerCase(), inserted);
    mapping.set(tag.id, tag.id);
  }

  return mapping;
}

function insertCustomFields(
  db: SqlJsDatabase,
  targetItemId: string,
  fields: CustomFieldRow[],
  preserveIds: boolean,
): void {
  for (const field of fields) {
    db.run(
      `INSERT INTO item_custom_fields
        (id, item_id, label, field_type, value_encrypted, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        preserveIds ? field.id : nanoid(),
        targetItemId,
        field.label,
        field.fieldType,
        copyBlob(field.valueEncrypted),
        field.sortOrder,
        field.createdAt,
        field.updatedAt,
      ],
    );
  }
}

function replaceCustomFields(
  db: SqlJsDatabase,
  targetItemId: string,
  fields: CustomFieldRow[],
): void {
  db.run('DELETE FROM item_custom_fields WHERE item_id = ?', [targetItemId]);
  insertCustomFields(db, targetItemId, fields, true);
}

function unionCustomFields(
  db: SqlJsDatabase,
  targetItemId: string,
  fields: CustomFieldRow[],
): void {
  for (const field of fields) {
    const stmt = db.prepare(
      `SELECT id FROM item_custom_fields
       WHERE id = ? OR (item_id = ? AND label = ? AND field_type = ? AND sort_order = ?)
       LIMIT 1`,
    );
    let exists = false;
    try {
      stmt.bind([field.id, targetItemId, field.label, field.fieldType, field.sortOrder]);
      exists = stmt.step();
    } finally {
      stmt.free();
    }
    if (exists) continue;
    insertCustomFields(db, targetItemId, [field], true);
  }
}

function historyEntryExists(db: SqlJsDatabase, itemId: string, changedAt: number): boolean {
  const stmt = db.prepare(
    'SELECT 1 FROM item_password_history WHERE item_id = ? AND changed_at = ? LIMIT 1',
  );
  try {
    stmt.bind([itemId, changedAt]);
    return stmt.step();
  } finally {
    stmt.free();
  }
}

function pruneHistory(db: SqlJsDatabase, itemId: string): void {
  db.run(
    `DELETE FROM item_password_history
     WHERE item_id = ?
       AND id NOT IN (
         SELECT id FROM item_password_history
         WHERE item_id = ?
         ORDER BY changed_at DESC, rowid DESC
         LIMIT ?
       )`,
    [itemId, itemId, PASSWORD_HISTORY_MAX_ENTRIES],
  );
}

function addHistoryRow(
  db: SqlJsDatabase,
  itemId: string,
  passwordEncrypted: BlobValue,
  changedAt: number,
): void {
  const blob = copyBlob(passwordEncrypted);
  if (!blob || blob.length === 0) return;
  if (historyEntryExists(db, itemId, changedAt)) return;
  db.run(
    'INSERT INTO item_password_history (id, item_id, password_encrypted, changed_at) VALUES (?, ?, ?, ?)',
    [nanoid(), itemId, blob, changedAt],
  );
}

function unionHistory(db: SqlJsDatabase, targetItemId: string, rows: HistoryRow[]): void {
  let added = false;
  for (const row of rows) {
    const before = historyEntryExists(db, targetItemId, row.changedAt);
    addHistoryRow(db, targetItemId, row.passwordEncrypted, row.changedAt);
    if (!before) added = true;
  }
  if (added) pruneHistory(db, targetItemId);
}

const VALID_REVISION_REASONS = new Set(['edit', 'restore', 'merge', 'duplicate']);

function pruneItemRevisions(db: SqlJsDatabase, itemId: string): void {
  if (!tableExists(db, 'item_revisions')) return;
  db.run(
    `DELETE FROM item_revisions
     WHERE item_id = ?
       AND id NOT IN (
         SELECT id FROM item_revisions
         WHERE item_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?
       )`,
    [itemId, itemId, ITEM_REVISION_CONFIG.MAX_REVISIONS_PER_ITEM],
  );
}

function unionItemRevisions(
  db: SqlJsDatabase,
  targetItemId: string,
  rows: ItemRevisionRow[],
): void {
  if (rows.length === 0 || !tableExists(db, 'item_revisions')) return;

  const existingIds = new Set<string>();
  const selectStmt = db.prepare('SELECT id FROM item_revisions WHERE item_id = ?');
  try {
    selectStmt.bind([targetItemId]);
    while (selectStmt.step()) {
      const row = selectStmt.getAsObject() as Record<string, unknown>;
      existingIds.add(asString(row.id));
    }
  } finally {
    selectStmt.free();
  }

  let added = false;
  for (const row of rows) {
    if (existingIds.has(row.id)) continue;
    const blob = copyBlob(row.snapshotEncrypted);
    if (!blob || blob.length === 0) continue;
    const reason = VALID_REVISION_REASONS.has(row.reason) ? row.reason : 'edit';
    db.run(
      `INSERT OR IGNORE INTO item_revisions
         (id, item_id, snapshot_encrypted, changed_fields, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [row.id, targetItemId, blob, row.changedFields || '[]', reason, row.createdAt],
    );
    existingIds.add(row.id);
    added = true;
  }

  if (added) pruneItemRevisions(db, targetItemId);
}

function deleteItemRevisionsForItem(db: SqlJsDatabase, itemId: string): void {
  if (!tableExists(db, 'item_revisions')) return;
  db.run('DELETE FROM item_revisions WHERE item_id = ?', [itemId]);
}

function setItemTags(
  db: SqlJsDatabase,
  itemId: string,
  diskTagIds: string[],
  tagMapping: Map<string, string>,
  replace: boolean,
): void {
  if (replace) {
    db.run('DELETE FROM item_tags WHERE item_id = ?', [itemId]);
  }
  for (const diskTagId of diskTagIds) {
    const mapped = tagMapping.get(diskTagId) ?? diskTagId;
    db.run('INSERT OR IGNORE INTO item_tags (item_id, tag_id) VALUES (?, ?)', [itemId, mapped]);
  }
}

function insertItem(
  db: SqlJsDatabase,
  source: ItemRow,
  id: string,
  title: string,
  folderId: string | null,
): void {
  db.run(
    `INSERT INTO items
      (id, folder_id, title, username, password_encrypted, password_updated_at, url, url_match_mode,
       notes_encrypted, emoji, cover_image, created_at, updated_at, is_favorite, sort_order,
       otp_secret, otp_period, otp_digits, otp_algorithm, last_used_at, use_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      folderId,
      title,
      source.username,
      copyBlob(source.passwordEncrypted),
      source.passwordUpdatedAt,
      source.url,
      source.urlMatchMode,
      copyBlob(source.notesEncrypted),
      source.emoji,
      source.coverImage,
      source.createdAt,
      source.updatedAt,
      source.isFavorite,
      source.sortOrder,
      copyBlob(source.otpSecret),
      source.otpPeriod,
      source.otpDigits,
      source.otpAlgorithm,
      source.lastUsedAt,
      source.useCount,
    ],
  );
}

function updateItemFromRow(db: SqlJsDatabase, source: ItemRow, folderId: string | null): void {
  db.run(
    `UPDATE items SET
       folder_id = ?, title = ?, username = ?, password_encrypted = ?, password_updated_at = ?,
       url = ?, url_match_mode = ?, notes_encrypted = ?, emoji = ?, cover_image = ?, created_at = ?, updated_at = ?,
       is_favorite = ?, sort_order = ?, otp_secret = ?, otp_period = ?, otp_digits = ?, otp_algorithm = ?,
       last_used_at = ?, use_count = ?
     WHERE id = ?`,
    [
      folderId,
      source.title,
      source.username,
      copyBlob(source.passwordEncrypted),
      source.passwordUpdatedAt,
      source.url,
      source.urlMatchMode,
      copyBlob(source.notesEncrypted),
      source.emoji,
      source.coverImage,
      source.createdAt,
      source.updatedAt,
      source.isFavorite,
      source.sortOrder,
      copyBlob(source.otpSecret),
      source.otpPeriod,
      source.otpDigits,
      source.otpAlgorithm,
      source.lastUsedAt,
      source.useCount,
      source.id,
    ],
  );
}

function archiveIfPasswordDiffers(
  db: SqlJsDatabase,
  itemId: string,
  localItem: ItemRow,
  diskItem: ItemRow,
  key: Buffer,
  choice: 'local' | 'disk',
): void {
  if (encryptedValuesEqual(localItem.passwordEncrypted, diskItem.passwordEncrypted, key)) {
    return;
  }
  const unselected = choice === 'local' ? diskItem : localItem;
  if (!unselected.passwordEncrypted) return;
  addHistoryRow(
    db,
    itemId,
    unselected.passwordEncrypted,
    unselected.passwordUpdatedAt ?? unselected.updatedAt,
  );
  pruneHistory(db, itemId);
}

function resolveChoice(
  mergeChoices: SmartMergeCommitPayload | undefined,
  itemId: string,
  localUpdatedAt: number,
  diskUpdatedAt: number,
): MergeEntityChoice {
  const requested = mergeChoices?.itemChoices?.[itemId];
  if (requested === 'local' || requested === 'disk' || requested === 'both') {
    return requested;
  }
  return diskUpdatedAt > localUpdatedAt ? 'disk' : 'local';
}

function copyDiskChildren(
  db: SqlJsDatabase,
  sourceItemId: string,
  targetItemId: string,
  snapshot: VaultSnapshot,
  tagMapping: Map<string, string>,
  preserveCustomFieldIds: boolean,
): void {
  insertCustomFields(
    db,
    targetItemId,
    snapshot.fieldsByItem.get(sourceItemId) ?? [],
    preserveCustomFieldIds,
  );
  unionHistory(db, targetItemId, snapshot.historyByItem.get(sourceItemId) ?? []);
  unionItemRevisions(db, targetItemId, snapshot.itemRevisionsByItem.get(sourceItemId) ?? []);
  setItemTags(db, targetItemId, snapshot.tagsByItem.get(sourceItemId) ?? [], tagMapping, false);
}

function mergeTrash(
  db: SqlJsDatabase,
  disk: VaultSnapshot,
  finalItemIds: Set<string>,
  resurrectedLocalTrashIds: Set<string>,
  removedLocalItemIds: Set<string>,
  suppressedDiskTrashIds: Set<string>,
  folderIds: Set<string>,
): void {
  for (const originalId of resurrectedLocalTrashIds) {
    db.run('DELETE FROM trash WHERE original_type = ? AND original_id = ?', ['item', originalId]);
  }
  for (const originalId of removedLocalItemIds) {
    db.run('DELETE FROM trash WHERE original_type = ? AND original_id = ?', ['item', originalId]);
  }

  for (const entry of disk.trash) {
    if (entry.originalType === 'item') {
      if (suppressedDiskTrashIds.has(entry.originalId)) continue;
      if (finalItemIds.has(entry.originalId)) continue;
    } else if (folderIds.has(entry.originalId)) {
      continue;
    }
    db.run(
      `INSERT OR IGNORE INTO trash
        (id, original_type, original_id, original_parent_id, data_encrypted, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        entry.id,
        entry.originalType,
        entry.originalId,
        entry.originalParentId,
        copyBlob(entry.dataEncrypted),
        entry.deletedAt,
      ],
    );
  }
}

/**
 * Executes the smart item-level merge in a single SQLite transaction on the
 * active local database. The disk database is opened RAM-only and wiped in
 * `finally`; no plaintext database is ever written to disk.
 */
export function executeSmartMerge(
  activeDb: SqlJsDatabase,
  diskPath: string,
  dek: Buffer,
  vaultId: string,
  mergeChoices?: SmartMergeCommitPayload,
): VaultMergePreview {
  const ephemeral = openEphemeralDiskDatabase(diskPath, dek, vaultId);
  try {
    const local = loadVaultSnapshot(activeDb);
    const disk = loadVaultSnapshot(ephemeral.database);
    const preview = computePreviewFromSnapshots(local, disk, dek, vaultId);

    // Usage tracking (v0.16.0): merge counters with Math.max so neither side
    // loses history, even for items otherwise identical on both sides.
    {
      const diskUsage = new Map(disk.items.map((item) => [item.id, item]));
      for (const localItem of local.items) {
        const diskItem = diskUsage.get(localItem.id);
        if (!diskItem) continue;
        const lastUsedAt =
          localItem.lastUsedAt === null && diskItem.lastUsedAt === null
            ? null
            : Math.max(localItem.lastUsedAt ?? 0, diskItem.lastUsedAt ?? 0);
        const useCount = Math.max(localItem.useCount, diskItem.useCount);
        if (lastUsedAt !== localItem.lastUsedAt || useCount !== localItem.useCount) {
          activeDb.run('UPDATE items SET last_used_at = ?, use_count = ? WHERE id = ?', [
            lastUsedAt,
            useCount,
            localItem.id,
          ]);
        }
        localItem.lastUsedAt = lastUsedAt;
        localItem.useCount = useCount;
        diskItem.lastUsedAt = lastUsedAt;
        diskItem.useCount = useCount;
      }
    }

    const localItems = new Map(local.items.map((item) => [item.id, item]));
    const diskItems = new Map(disk.items.map((item) => [item.id, item]));
    const localItemTrash = latestTrashByOriginalId(
      local.trash.filter((entry) => entry.originalType === 'item'),
    );
    const diskItemTrash = latestTrashByOriginalId(
      disk.trash.filter((entry) => entry.originalType === 'item'),
    );

    const finalItemIds = new Set<string>();
    const resurrectedLocalTrashIds = new Set<string>();
    const removedLocalItemIds = new Set<string>();
    const suppressedDiskTrashIds = new Set<string>();

    activeDb.run('BEGIN TRANSACTION');
    try {
      const folderIds = mergeFolders(activeDb, local, disk);
      const tagMapping = mergeTags(activeDb, local, disk);

      const effectiveFolderId = (folderId: string | null): string | null =>
        folderId && folderIds.has(folderId) ? folderId : null;

      // 1. Items only present on disk (respecting a newer local deletion).
      for (const diskItem of disk.items) {
        if (localItems.has(diskItem.id)) continue;
        const localTrash = localItemTrash.get(diskItem.id);
        if (localTrash && localTrash.deletedAt > diskItem.updatedAt) {
          continue;
        }
        if (localTrash) resurrectedLocalTrashIds.add(diskItem.id);
        insertItem(
          activeDb,
          diskItem,
          diskItem.id,
          diskItem.title,
          effectiveFolderId(diskItem.folderId),
        );
        copyDiskChildren(activeDb, diskItem.id, diskItem.id, disk, tagMapping, true);
        finalItemIds.add(diskItem.id);
      }

      // 2. Items only present locally (respecting a newer disk deletion).
      for (const localItem of local.items) {
        if (diskItems.has(localItem.id)) continue;
        const diskTrash = diskItemTrash.get(localItem.id);
        if (diskTrash && diskTrash.deletedAt > localItem.updatedAt) {
          activeDb.run('DELETE FROM item_tags WHERE item_id = ?', [localItem.id]);
          activeDb.run('DELETE FROM item_custom_fields WHERE item_id = ?', [localItem.id]);
          activeDb.run('DELETE FROM item_password_history WHERE item_id = ?', [localItem.id]);
          deleteItemRevisionsForItem(activeDb, localItem.id);
          activeDb.run('DELETE FROM items WHERE id = ?', [localItem.id]);
          removedLocalItemIds.add(localItem.id);
          continue;
        }
        if (diskTrash) suppressedDiskTrashIds.add(localItem.id);
        finalItemIds.add(localItem.id);
      }

      // 3. Items present on both sides.
      for (const diskItem of disk.items) {
        const localItem = localItems.get(diskItem.id);
        if (!localItem) continue;

        const localFields = local.fieldsByItem.get(localItem.id) ?? [];
        const diskFields = disk.fieldsByItem.get(diskItem.id) ?? [];
        const diskHistory = disk.historyByItem.get(diskItem.id) ?? [];
        const diskRevisions = disk.itemRevisionsByItem.get(diskItem.id) ?? [];
        const diskTags = disk.tagsByItem.get(diskItem.id) ?? [];
        const differingFields = differingFieldsForItems(
          localItem,
          diskItem,
          localFields,
          diskFields,
          dek,
        );

        if (differingFields.length === 0) {
          unionCustomFields(activeDb, localItem.id, diskFields);
          unionHistory(activeDb, localItem.id, diskHistory);
          unionItemRevisions(activeDb, localItem.id, diskRevisions);
          setItemTags(activeDb, localItem.id, diskTags, tagMapping, false);
          if (diskItem.updatedAt > localItem.updatedAt) {
            activeDb.run('UPDATE items SET updated_at = ? WHERE id = ?', [
              diskItem.updatedAt,
              localItem.id,
            ]);
          }
          finalItemIds.add(localItem.id);
          continue;
        }

        const choice = resolveChoice(
          mergeChoices,
          diskItem.id,
          localItem.updatedAt,
          diskItem.updatedAt,
        );

        if (choice === 'local') {
          archiveIfPasswordDiffers(activeDb, localItem.id, localItem, diskItem, dek, 'local');
          unionHistory(activeDb, localItem.id, diskHistory);
          unionItemRevisions(activeDb, localItem.id, diskRevisions);
          finalItemIds.add(localItem.id);
          continue;
        }

        if (choice === 'disk') {
          archiveIfPasswordDiffers(activeDb, localItem.id, localItem, diskItem, dek, 'disk');
          updateItemFromRow(activeDb, diskItem, effectiveFolderId(diskItem.folderId));
          replaceCustomFields(activeDb, localItem.id, diskFields);
          setItemTags(activeDb, localItem.id, diskTags, tagMapping, true);
          unionHistory(activeDb, localItem.id, diskHistory);
          unionItemRevisions(activeDb, localItem.id, diskRevisions);
          finalItemIds.add(localItem.id);
          continue;
        }

        // 'both': keep the local item and insert the disk version as a copy.
        const copyId = nanoid();
        insertItem(
          activeDb,
          diskItem,
          copyId,
          `${diskItem.title} (Conflict Copy)`,
          effectiveFolderId(diskItem.folderId),
        );
        copyDiskChildren(activeDb, diskItem.id, copyId, disk, tagMapping, false);
        finalItemIds.add(localItem.id);
        finalItemIds.add(copyId);
      }

      mergeTrash(
        activeDb,
        disk,
        finalItemIds,
        resurrectedLocalTrashIds,
        removedLocalItemIds,
        suppressedDiskTrashIds,
        folderIds,
      );

      activeDb.run('COMMIT');
    } catch (error) {
      try {
        activeDb.run('ROLLBACK');
      } catch {
        // Best-effort rollback; rethrow the original error.
      }
      throw error;
    }

    return preview;
  } finally {
    ephemeral.close();
  }
}
