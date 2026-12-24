import { ITEM_REVISION_CONFIG } from '../../shared/constants';
import { DEFAULT_URL_MATCH_MODE, isValidUrlMatchMode } from '../../shared/urlMatching';
import { getDatabase, isDatabaseOpen, saveDatabase } from '../database/connection';
import {
  CustomFieldRepository,
  type CustomFieldReplaceInput,
} from '../database/repositories/CustomFieldRepository';
import { ItemRepository } from '../database/repositories/ItemRepository';
import { ItemRevisionRepository } from '../database/repositories/ItemRevisionRepository';
import { encryptString, decryptString } from '../crypto/encryption';
import { secureClear, secureClearString } from '../../shared/secureMemory';
import { assertValidId } from '../../shared/sqlSafety';
import { logger } from '../../shared/logger';
import { upsertIndexedItem } from './searchIndexService';
import { recordAuditEvent } from './auditLogService';
import type {
  CustomFieldInput,
  CustomFieldType,
  Item,
  ItemRevisionDetail,
  ItemRevisionFieldKey,
  ItemRevisionMeta,
  ItemRevisionReason,
  ItemRevisionSnapshot,
  TotpConfig,
  UrlMatchMode,
} from '../../shared/types';

const revisionRepo = new ItemRevisionRepository();
const customFieldRepo = new CustomFieldRepository();
const itemRepo = new ItemRepository();

/** Tracked revision fields in canonical order. Password is intentionally excluded. */
export const REVISION_TRACKED_FIELDS: readonly ItemRevisionFieldKey[] = [
  'title',
  'username',
  'url',
  'urlMatchMode',
  'notes',
  'customFields',
  'otp',
];

const VALID_CUSTOM_FIELD_TYPES: CustomFieldType[] = ['text', 'hidden', 'url', 'date'];

/** Plaintext update payload compared against the persisted pre-edit state. */
export interface ItemRevisionUpdatePayload {
  title?: string;
  username?: string;
  url?: string;
  urlMatchMode?: UrlMatchMode;
  notes?: string | null;
  otpConfig?: TotpConfig | null;
  customFields?: CustomFieldInput[];
}

export interface CaptureItemRevisionParams {
  item: Item;
  payload: ItemRevisionUpdatePayload;
  dek: Buffer;
  reason?: ItemRevisionReason;
  now?: number;
}

type SnapshotCustomField = ItemRevisionSnapshot['customFields'][number];

function normalizeNotes(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value.length > 0 ? value : null;
}

function canonicalCustomFields(fields: SnapshotCustomField[]): SnapshotCustomField[] {
  return [...fields].sort(
    (a, b) =>
      a.sortOrder - b.sortOrder ||
      a.label.localeCompare(b.label) ||
      a.fieldType.localeCompare(b.fieldType) ||
      a.value.localeCompare(b.value),
  );
}

function customFieldsEqual(a: SnapshotCustomField[], b: SnapshotCustomField[]): boolean {
  if (a.length !== b.length) return false;
  const left = canonicalCustomFields(a);
  const right = canonicalCustomFields(b);
  for (let i = 0; i < left.length; i++) {
    if (
      left[i].label !== right[i].label ||
      left[i].fieldType !== right[i].fieldType ||
      left[i].value !== right[i].value ||
      left[i].sortOrder !== right[i].sortOrder
    ) {
      return false;
    }
  }
  return true;
}

function otpConfigsEqual(a: TotpConfig | null, b: TotpConfig | null): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.secret === b.secret &&
    a.period === b.period &&
    a.digits === b.digits &&
    a.algorithm === b.algorithm
  );
}

function normalizePayloadCustomFields(fields: CustomFieldInput[]): SnapshotCustomField[] {
  return fields.map((field, index) => ({
    label: field.label,
    fieldType: field.fieldType,
    value: field.value,
    sortOrder:
      typeof field.sortOrder === 'number' && Number.isFinite(field.sortOrder)
        ? Math.trunc(field.sortOrder)
        : index,
  }));
}

function decryptCustomFieldsSnapshot(itemId: string, dek: Buffer): SnapshotCustomField[] {
  const rows = customFieldRepo.getByItemId(itemId);
  const result: SnapshotCustomField[] = [];
  for (const row of rows) {
    const valueBuf = Buffer.from(row.valueEncrypted);
    try {
      result.push({
        label: row.label,
        fieldType: row.fieldType,
        value: decryptString(valueBuf, dek),
        sortOrder: row.sortOrder,
      });
    } catch {
      // Skip undecryptable custom fields; remaining fields stay restorable.
    } finally {
      secureClear(valueBuf);
    }
  }
  return result;
}

function decryptOtpSnapshot(item: Item, dek: Buffer): TotpConfig | null {
  if (!item.otpSecretEncrypted) return null;
  const secretBuf = Buffer.from(item.otpSecretEncrypted);
  try {
    return {
      secret: decryptString(secretBuf, dek),
      period: item.otpPeriod,
      digits: item.otpDigits,
      algorithm: item.otpAlgorithm,
    };
  } finally {
    secureClear(secretBuf);
  }
}

/** Builds the plaintext snapshot of the currently persisted item state. */
function buildSnapshotFromItem(item: Item, dek: Buffer): ItemRevisionSnapshot {
  let notes: string | null = null;
  if (item.notesEncrypted) {
    const notesBuf = Buffer.from(item.notesEncrypted);
    try {
      notes = normalizeNotes(decryptString(notesBuf, dek));
    } finally {
      secureClear(notesBuf);
    }
  }

  return {
    version: 1,
    title: item.title,
    username: item.username,
    url: item.url,
    urlMatchMode: item.urlMatchMode ?? DEFAULT_URL_MATCH_MODE,
    notes,
    otp: decryptOtpSnapshot(item, dek),
    customFields: decryptCustomFieldsSnapshot(item.id, dek),
  };
}

function wipeSnapshot(snapshot: ItemRevisionSnapshot): void {
  if (snapshot.notes) snapshot.notes = secureClearString(snapshot.notes);
  if (snapshot.otp) {
    snapshot.otp.secret = secureClearString(snapshot.otp.secret);
    snapshot.otp = null;
  }
  for (const field of snapshot.customFields) {
    field.value = secureClearString(field.value);
  }
  snapshot.customFields.length = 0;
}

function isItemRevisionsEnabled(): boolean {
  if (!isDatabaseOpen()) return false;
  const db = getDatabase();
  if (!db) return false;

  const stmt = db.prepare('SELECT value FROM settings WHERE key = ?');
  let value: string | null = null;
  try {
    stmt.bind(['itemRevisionsEnabled']);
    if (stmt.step()) {
      const row = stmt.getAsObject() as Record<string, unknown>;
      if (typeof row.value === 'string') value = row.value;
    }
  } finally {
    stmt.free();
  }

  // Default enabled when the setting row is absent.
  return value !== 'false';
}

/**
 * Compares the persisted item state (`current`) against the incoming update
 * payload and returns the tracked fields that actually changed.
 *
 * Password-only updates as well as favorite/emoji/cover/sortOrder changes
 * are ignored by construction (they are not part of the payload contract).
 */
export function detectChangedRevisionFields(
  current: ItemRevisionSnapshot,
  payload: ItemRevisionUpdatePayload,
): ItemRevisionFieldKey[] {
  const changed = new Set<ItemRevisionFieldKey>();

  if (payload.title !== undefined && payload.title !== current.title) {
    changed.add('title');
  }
  if (payload.username !== undefined && payload.username !== current.username) {
    changed.add('username');
  }
  if (payload.url !== undefined && payload.url !== current.url) {
    changed.add('url');
  }
  if (
    payload.urlMatchMode !== undefined &&
    payload.urlMatchMode !== (current.urlMatchMode ?? DEFAULT_URL_MATCH_MODE)
  ) {
    changed.add('urlMatchMode');
  }
  if (payload.notes !== undefined && (payload.notes ?? '') !== (current.notes ?? '')) {
    changed.add('notes');
  }
  if (payload.otpConfig !== undefined && !otpConfigsEqual(current.otp, payload.otpConfig)) {
    changed.add('otp');
  }
  if (
    payload.customFields !== undefined &&
    !customFieldsEqual(current.customFields, normalizePayloadCustomFields(payload.customFields))
  ) {
    changed.add('customFields');
  }

  return REVISION_TRACKED_FIELDS.filter((key) => changed.has(key));
}

/**
 * Serializes the snapshot as JSON, trimming `notes` safely with a marker when
 * the payload exceeds `MAX_SNAPSHOT_BYTES`. Returns null when even an emptied
 * notes field cannot fit (extremely large custom fields).
 */
function serializeSnapshotWithinLimit(snapshot: ItemRevisionSnapshot): string | null {
  const maxBytes = ITEM_REVISION_CONFIG.MAX_SNAPSHOT_BYTES;
  const fullJson = JSON.stringify(snapshot);
  if (Buffer.byteLength(fullJson, 'utf8') <= maxBytes) return fullJson;

  if (typeof snapshot.notes !== 'string' || snapshot.notes.length === 0) {
    return null;
  }

  const marker = '\n…[revision truncated]';
  let notes = snapshot.notes;
  while (notes.length > 0) {
    const currentBytes = Buffer.byteLength(JSON.stringify({ ...snapshot, notes }), 'utf8');
    const overflow = currentBytes - maxBytes;
    const removeChars = Math.max(1, Math.ceil(overflow / 4), Math.ceil(notes.length * 0.1));
    notes = notes.slice(0, Math.max(0, notes.length - removeChars));
    const candidate = { ...snapshot, notes: notes.length > 0 ? notes + marker : null };
    const json = JSON.stringify(candidate);
    if (Buffer.byteLength(json, 'utf8') <= maxBytes) return json;
  }
  return null;
}

function mergeChangedFields(
  a: readonly ItemRevisionFieldKey[],
  b: readonly ItemRevisionFieldKey[],
): ItemRevisionFieldKey[] {
  return REVISION_TRACKED_FIELDS.filter((key) => a.includes(key) || b.includes(key));
}

/**
 * Persists a snapshot revision, applying 60-second coalescing for consecutive
 * `edit` revisions and the FIFO ring-buffer prune (15 max per item).
 */
function storeRevision(
  itemId: string,
  snapshot: ItemRevisionSnapshot,
  changedFields: ItemRevisionFieldKey[],
  reason: ItemRevisionReason,
  dek: Buffer,
  now: number,
  coalesce: boolean,
): ItemRevisionMeta | null {
  if (changedFields.length === 0) return null;

  if (coalesce && reason === 'edit') {
    const latest = revisionRepo.getLatestByItemId(itemId);
    if (
      latest &&
      latest.reason === 'edit' &&
      now - latest.createdAt < ITEM_REVISION_CONFIG.COALESCE_WINDOW_MS
    ) {
      const union = mergeChangedFields(latest.changedFields, changedFields);
      const same =
        union.length === latest.changedFields.length &&
        union.every((key, index) => key === latest.changedFields[index]);
      if (!same) {
        revisionRepo.updateCoalesced(latest.id, union);
      }
      return { ...latest, changedFields: union };
    }
  }

  const serialized = serializeSnapshotWithinLimit(snapshot);
  if (serialized === null) {
    logger.warn('Item revision snapshot skipped: exceeds size limit', { itemId });
    return null;
  }

  let json: string = serialized;
  let encryptedBuf: Buffer | null = null;
  try {
    encryptedBuf = encryptString(json, dek);
    const meta = revisionRepo.add(
      itemId,
      encryptedBuf as unknown as ArrayBuffer,
      changedFields,
      reason,
      now,
    );
    revisionRepo.prune(itemId, ITEM_REVISION_CONFIG.MAX_REVISIONS_PER_ITEM);
    return meta;
  } finally {
    secureClear(encryptedBuf);
    json = secureClearString(json);
  }
}

/**
 * Captures the pre-update item state as an encrypted revision when at least
 * one tracked field changes. Respects the `itemRevisionsEnabled` setting.
 */
export function captureItemRevisionBeforeUpdate(
  params: CaptureItemRevisionParams,
): ItemRevisionMeta | null {
  const { item, payload, dek } = params;
  assertValidId(item.id, 'item');

  if (!isItemRevisionsEnabled()) return null;

  // Fast path: password-only / favorite-only updates carry no tracked fields.
  const hasTrackedField =
    payload.title !== undefined ||
    payload.username !== undefined ||
    payload.url !== undefined ||
    payload.urlMatchMode !== undefined ||
    payload.notes !== undefined ||
    payload.otpConfig !== undefined ||
    payload.customFields !== undefined;
  if (!hasTrackedField) return null;

  const reason = params.reason ?? 'edit';
  const now = params.now ?? Date.now();
  const snapshot = buildSnapshotFromItem(item, dek);
  try {
    const changedFields = detectChangedRevisionFields(snapshot, payload);
    if (changedFields.length === 0) return null;
    return storeRevision(item.id, snapshot, changedFields, reason, dek, now, reason === 'edit');
  } finally {
    wipeSnapshot(snapshot);
  }
}

/** Metadata-only list of revisions for an item (never decrypts snapshots). */
export function listItemRevisions(itemId: string): ItemRevisionMeta[] {
  assertValidId(itemId, 'item');
  return revisionRepo.getMetaByItemId(itemId, ITEM_REVISION_CONFIG.MAX_REVISIONS_PER_ITEM);
}

function parseSnapshotJson(json: string): ItemRevisionSnapshot {
  const parsed = JSON.parse(json) as Partial<ItemRevisionSnapshot> | null;
  if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) {
    throw new Error('Invalid revision snapshot.');
  }

  let otp: TotpConfig | null = null;
  if (parsed.otp && typeof parsed.otp === 'object') {
    const raw = parsed.otp as Partial<TotpConfig>;
    if (typeof raw.secret === 'string') {
      otp = {
        secret: raw.secret,
        period: typeof raw.period === 'number' ? raw.period : 30,
        digits: typeof raw.digits === 'number' ? raw.digits : 6,
        algorithm: typeof raw.algorithm === 'string' ? raw.algorithm : 'SHA1',
      };
    }
  }

  const customFields: SnapshotCustomField[] = [];
  if (Array.isArray(parsed.customFields)) {
    parsed.customFields.forEach((raw, index) => {
      if (!raw || typeof raw !== 'object') return;
      const field = raw as Partial<SnapshotCustomField>;
      const fieldType: CustomFieldType = VALID_CUSTOM_FIELD_TYPES.includes(
        field.fieldType as CustomFieldType,
      )
        ? (field.fieldType as CustomFieldType)
        : 'text';
      customFields.push({
        label: typeof field.label === 'string' ? field.label : '',
        fieldType,
        value: typeof field.value === 'string' ? field.value : '',
        sortOrder:
          typeof field.sortOrder === 'number' && Number.isFinite(field.sortOrder)
            ? Math.trunc(field.sortOrder)
            : index,
      });
    });
  }

  return {
    version: 1,
    title: typeof parsed.title === 'string' ? parsed.title : '',
    username: typeof parsed.username === 'string' ? parsed.username : '',
    url: typeof parsed.url === 'string' ? parsed.url : '',
    urlMatchMode: isValidUrlMatchMode(parsed.urlMatchMode)
      ? parsed.urlMatchMode
      : DEFAULT_URL_MATCH_MODE,
    notes: typeof parsed.notes === 'string' ? normalizeNotes(parsed.notes) : null,
    otp,
    customFields,
  };
}

/**
 * Loads and transiently decrypts one revision. Anti-IDOR: the revision must
 * belong to the requested `itemId`.
 */
export function getItemRevisionDetail(
  itemId: string,
  revisionId: string,
  dek: Buffer,
): ItemRevisionDetail {
  assertValidId(itemId, 'item');
  assertValidId(revisionId, 'item revision');

  const revision = revisionRepo.getById(revisionId);
  if (!revision || revision.itemId !== itemId) {
    throw new Error('Revision not found.');
  }

  const snapshotBuf = Buffer.from(revision.snapshotEncrypted);
  let plaintext = '';
  try {
    plaintext = decryptString(snapshotBuf, dek);
    const snapshot = parseSnapshotJson(plaintext);
    return {
      id: revision.id,
      itemId: revision.itemId,
      changedFields: revision.changedFields,
      reason: revision.reason,
      createdAt: revision.createdAt,
      snapshot,
    };
  } finally {
    secureClear(snapshotBuf);
    plaintext = secureClearString(plaintext);
  }
}

/** Removes all revisions for an item. */
export function clearItemRevisions(itemId: string): void {
  assertValidId(itemId, 'item');
  revisionRepo.clearByItemId(itemId);
}

function normalizeRestoreFields(fields?: ItemRevisionFieldKey[]): ItemRevisionFieldKey[] {
  if (fields === undefined) return [...REVISION_TRACKED_FIELDS];
  if (!Array.isArray(fields)) {
    throw new Error('Invalid restore fields.');
  }
  const requested = new Set(
    fields.filter((key): key is ItemRevisionFieldKey => REVISION_TRACKED_FIELDS.includes(key)),
  );
  const normalized = REVISION_TRACKED_FIELDS.filter((key) => requested.has(key));
  if (normalized.length === 0) {
    throw new Error('No fields selected to restore.');
  }
  return normalized;
}

/**
 * Restores selected fields from a revision in one atomic SQLite transaction.
 * Archives the current state as a `restore` revision first so the restore
 * itself can always be undone. Re-encrypts every restored field with fresh IVs.
 */
export function restoreItemRevision(
  itemId: string,
  revisionId: string,
  dek: Buffer,
  fields?: ItemRevisionFieldKey[],
): Item {
  assertValidId(itemId, 'item');
  assertValidId(revisionId, 'item revision');

  const restoreFields = normalizeRestoreFields(fields);
  const apply = new Set<ItemRevisionFieldKey>(restoreFields);

  const existing = itemRepo.getById(itemId);
  if (!existing) {
    throw new Error('Item not found.');
  }

  const detail = getItemRevisionDetail(itemId, revisionId, dek);
  const snapshot = detail.snapshot;
  const currentSnapshot = buildSnapshotFromItem(existing, dek);
  const encryptedBuffers: Buffer[] = [];

  try {
    const updateFields: Parameters<ItemRepository['update']>[1] = {};

    if (apply.has('title')) updateFields.title = snapshot.title;
    if (apply.has('username')) updateFields.username = snapshot.username;
    if (apply.has('url')) updateFields.url = snapshot.url;
    if (apply.has('urlMatchMode')) {
      updateFields.urlMatchMode = snapshot.urlMatchMode ?? DEFAULT_URL_MATCH_MODE;
    }
    if (apply.has('notes')) {
      if (snapshot.notes) {
        const notesBuf = encryptString(snapshot.notes, dek);
        encryptedBuffers.push(notesBuf);
        updateFields.notesEncrypted = notesBuf as unknown as ArrayBuffer;
      } else {
        updateFields.notesEncrypted = null;
      }
    }
    if (apply.has('otp')) {
      if (snapshot.otp && snapshot.otp.secret) {
        const otpBuf = encryptString(snapshot.otp.secret, dek);
        encryptedBuffers.push(otpBuf);
        updateFields.otpSecretEncrypted = otpBuf as unknown as ArrayBuffer;
        updateFields.otpPeriod = snapshot.otp.period;
        updateFields.otpDigits = snapshot.otp.digits;
        updateFields.otpAlgorithm = snapshot.otp.algorithm;
      } else {
        updateFields.otpSecretEncrypted = null;
      }
    }

    let encryptedCustomFields: CustomFieldReplaceInput[] | null = null;
    if (apply.has('customFields')) {
      encryptedCustomFields = snapshot.customFields.map((field, index) => {
        const valueBuf = encryptString(field.value, dek);
        encryptedBuffers.push(valueBuf);
        return {
          label: field.label,
          fieldType: field.fieldType,
          valueEncrypted: valueBuf as unknown as ArrayBuffer,
          sortOrder:
            typeof field.sortOrder === 'number' && Number.isFinite(field.sortOrder)
              ? Math.trunc(field.sortOrder)
              : index,
        };
      });
    }

    const db = getDatabase();
    if (!db) throw new Error('Database not open');

    db.run('BEGIN TRANSACTION');
    try {
      // 1. Archive the current state so the restore is undoable.
      storeRevision(itemId, currentSnapshot, restoreFields, 'restore', dek, Date.now(), false);

      // 2. Apply restored fields with fresh-IV encryption.
      const hasItemFieldUpdate = Object.keys(updateFields).length > 0;
      if (hasItemFieldUpdate) {
        const updated = itemRepo.update(itemId, updateFields);
        if (!updated) throw new Error('Failed to update item.');
      } else if (apply.has('customFields')) {
        // Ensure sync/updated_at reflects custom-field-only restores.
        db.run('UPDATE items SET updated_at = ? WHERE id = ?', [Date.now(), itemId]);
      }

      if (encryptedCustomFields !== null) {
        customFieldRepo.replaceForItem(itemId, encryptedCustomFields, { transactional: false });
      }

      db.run('COMMIT');
    } catch (error) {
      try {
        db.run('ROLLBACK');
      } catch {
        // Ignore rollback failure; preserve the original error.
      }
      throw error;
    }

    saveDatabase();

    try {
      upsertIndexedItem(itemId, dek);
    } catch (error) {
      logger.warn('Failed to update search index after revision restore', {
        itemId,
        cause: error instanceof Error ? error.message : String(error),
      });
    }

    recordAuditEvent({
      eventType: 'item_revision_restored',
      severity: 'info',
      source: 'desktop',
      metadata: { itemId, revisionId },
    });

    const updated = itemRepo.getById(itemId);
    if (!updated) throw new Error('Item not found after restore.');
    return updated;
  } finally {
    for (const buf of encryptedBuffers) {
      secureClear(buf);
    }
    wipeSnapshot(snapshot);
    wipeSnapshot(currentSnapshot);
  }
}
