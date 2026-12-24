import { getDatabase } from '../connection';
import { nanoid } from 'nanoid';
import { assertValidId } from '../../../shared/sqlSafety';
import { ITEM_REVISION_CONFIG } from '../../../shared/constants';
import type {
  ItemRevisionFieldKey,
  ItemRevisionMeta,
  ItemRevisionReason,
} from '../../../shared/types';

/** Full revision row including the encrypted snapshot blob (main-process only). */
export interface ItemRevisionRecord extends ItemRevisionMeta {
  snapshotEncrypted: ArrayBuffer;
}

const VALID_REASONS: ItemRevisionReason[] = ['edit', 'restore', 'merge', 'duplicate'];

const VALID_FIELD_KEYS: ItemRevisionFieldKey[] = [
  'title',
  'username',
  'url',
  'urlMatchMode',
  'notes',
  'customFields',
  'otp',
];

function parseChangedFields(raw: unknown): ItemRevisionFieldKey[] {
  if (typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (value): value is ItemRevisionFieldKey =>
        typeof value === 'string' && VALID_FIELD_KEYS.includes(value as ItemRevisionFieldKey),
    );
  } catch {
    return [];
  }
}

function parseReason(raw: unknown): ItemRevisionReason {
  return typeof raw === 'string' && VALID_REASONS.includes(raw as ItemRevisionReason)
    ? (raw as ItemRevisionReason)
    : 'edit';
}

function toArrayBuffer(value: unknown): ArrayBuffer {
  if (value instanceof ArrayBuffer) return value;
  if (ArrayBuffer.isView(value)) {
    const view = value as Uint8Array;
    const copy = new Uint8Array(view.byteLength);
    copy.set(view);
    return copy.buffer;
  }
  if (Array.isArray(value)) {
    return new Uint8Array(value as number[]).buffer;
  }
  throw new Error('Invalid encrypted revision snapshot');
}

/**
 * Repository for encrypted item-level revision history (`item_revisions`).
 *
 * SECURITY: Stored snapshots are AES-256-GCM ciphertext blobs produced by the
 * main-process encryption layer. This repository never sees plaintext
 * snapshots; encryption/decryption happens in `itemRevisionService`.
 */
export class ItemRevisionRepository {
  add(
    itemId: string,
    snapshotEncrypted: ArrayBuffer,
    changedFields: ItemRevisionFieldKey[],
    reason: ItemRevisionReason = 'edit',
    createdAt: number = Date.now(),
  ): ItemRevisionMeta {
    assertValidId(itemId, 'item');
    const db = getDatabase();
    if (!db) throw new Error('Database not open');

    const id = nanoid();
    const normalizedFields = VALID_FIELD_KEYS.filter((key) => changedFields.includes(key));
    db.run(
      `INSERT INTO item_revisions
         (id, item_id, snapshot_encrypted, changed_fields, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [id, itemId, snapshotEncrypted, JSON.stringify(normalizedFields), reason, createdAt],
    );

    return {
      id,
      itemId,
      changedFields: normalizedFields,
      reason,
      createdAt,
    };
  }

  /** Metadata-only list (never selects `snapshot_encrypted`). */
  getMetaByItemId(
    itemId: string,
    limit: number = ITEM_REVISION_CONFIG.MAX_REVISIONS_PER_ITEM,
  ): ItemRevisionMeta[] {
    assertValidId(itemId, 'item');
    const db = getDatabase();
    if (!db) throw new Error('Database not open');

    const stmt = db.prepare(
      `SELECT id, item_id, changed_fields, reason, created_at
       FROM item_revisions
       WHERE item_id = ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?`,
    );
    stmt.bind([itemId, limit]);

    const entries: ItemRevisionMeta[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject() as Record<string, unknown>;
      entries.push(this.rowToMeta(row));
    }

    stmt.free();
    return entries;
  }

  getById(id: string): ItemRevisionRecord | null {
    assertValidId(id, 'item revision');
    const db = getDatabase();
    if (!db) throw new Error('Database not open');

    const stmt = db.prepare('SELECT * FROM item_revisions WHERE id = ?');
    stmt.bind([id]);

    if (stmt.step()) {
      const row = stmt.getAsObject() as Record<string, unknown>;
      stmt.free();
      return this.rowToRecord(row);
    }

    stmt.free();
    return null;
  }

  /** Returns the newest revision metadata for an item (metadata-only). */
  getLatestByItemId(itemId: string): ItemRevisionMeta | null {
    const entries = this.getMetaByItemId(itemId, 1);
    return entries.length > 0 ? entries[0] : null;
  }

  /** Updates the `changed_fields` union on an existing revision during coalescing. */
  updateCoalesced(id: string, changedFields: ItemRevisionFieldKey[]): void {
    assertValidId(id, 'item revision');
    const db = getDatabase();
    if (!db) throw new Error('Database not open');

    const normalizedFields = VALID_FIELD_KEYS.filter((key) => changedFields.includes(key));
    db.run('UPDATE item_revisions SET changed_fields = ? WHERE id = ?', [
      JSON.stringify(normalizedFields),
      id,
    ]);
  }

  /**
   * Deletes the oldest revisions (FIFO) so at most `maxEntries` remain,
   * keeping the newest ones ordered by `created_at DESC`.
   */
  prune(itemId: string, maxEntries: number = ITEM_REVISION_CONFIG.MAX_REVISIONS_PER_ITEM): void {
    assertValidId(itemId, 'item');
    const db = getDatabase();
    if (!db) throw new Error('Database not open');

    db.run(
      `DELETE FROM item_revisions
       WHERE item_id = ?
         AND id NOT IN (
           SELECT id FROM item_revisions
           WHERE item_id = ?
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?
         )`,
      [itemId, itemId, maxEntries],
    );
  }

  /** Removes every revision for an item (user-initiated "Clear revisions"). */
  clearByItemId(itemId: string): void {
    assertValidId(itemId, 'item');
    const db = getDatabase();
    if (!db) throw new Error('Database not open');

    db.run('DELETE FROM item_revisions WHERE item_id = ?', [itemId]);
  }

  /**
   * Removes every revision for an item. Used as defense-in-depth cleanup when
   * the owning item is deleted (in addition to the FK ON DELETE CASCADE).
   */
  deleteByItemId(itemId: string): void {
    this.clearByItemId(itemId);
  }

  private rowToMeta(row: Record<string, unknown>): ItemRevisionMeta {
    return {
      id: row.id as string,
      itemId: row.item_id as string,
      changedFields: parseChangedFields(row.changed_fields),
      reason: parseReason(row.reason),
      createdAt: row.created_at as number,
    };
  }

  private rowToRecord(row: Record<string, unknown>): ItemRevisionRecord {
    return {
      ...this.rowToMeta(row),
      snapshotEncrypted: toArrayBuffer(row.snapshot_encrypted),
    };
  }
}
