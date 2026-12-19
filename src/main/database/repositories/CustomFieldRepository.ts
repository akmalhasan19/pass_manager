import { getDatabase } from '../connection';
import { CustomField, CustomFieldType } from '../../../shared/types';
import { nanoid } from 'nanoid';
import { assertValidId } from '../../../shared/sqlSafety';

/** Field payload accepted by {@link CustomFieldRepository.replaceForItem}. */
export interface CustomFieldReplaceInput {
  /** Existing field id (must belong to the item); omit for new fields. */
  id?: string;
  label: string;
  fieldType: CustomFieldType;
  /** AES-256-GCM ciphertext produced by the main-process encryption layer. */
  valueEncrypted: ArrayBuffer;
  sortOrder: number;
}

/**
 * Repository for encrypted custom fields (`item_custom_fields`).
 *
 * SECURITY: Stored values are AES-256-GCM ciphertext blobs produced by the
 * main-process encryption layer. This repository never sees plaintext
 * values; validation/encryption/decryption happen in the IPC handlers.
 * Labels are structured metadata (sanitized by the caller).
 */
export class CustomFieldRepository {
  getByItemId(itemId: string): CustomField[] {
    assertValidId(itemId, 'item');
    const db = getDatabase();
    if (!db) throw new Error('Database not open');

    const stmt = db.prepare(
      'SELECT * FROM item_custom_fields WHERE item_id = ? ORDER BY sort_order ASC, created_at ASC, rowid ASC',
    );
    stmt.bind([itemId]);

    const fields: CustomField[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject() as Record<string, unknown>;
      fields.push(this.rowToCustomField(row));
    }

    stmt.free();
    return fields;
  }

  /**
   * Mengambil seluruh custom field dengan `field_type` tertentu (mis. 'date' atau 'text')
   * dalam satu query terparameterisasi tanpa N+1, diurutkan per item lalu urutan tampil.
   * Field bertipe 'hidden' tidak pernah diambil oleh caller audit (v0.9.0 Fase 1).
   * Mengembalikan `[]` secara aman bila `fieldTypes` kosong (tanpa query SQL invalid).
   */
  getAllByFieldTypes(fieldTypes: readonly CustomFieldType[]): CustomField[] {
    if (fieldTypes.length === 0) return [];

    const db = getDatabase();
    if (!db) throw new Error('Database not open');

    const placeholders = fieldTypes.map(() => '?').join(', ');
    const stmt = db.prepare(
      `SELECT * FROM item_custom_fields WHERE field_type IN (${placeholders}) ORDER BY item_id ASC, sort_order ASC, created_at ASC`,
    );
    stmt.bind([...fieldTypes]);

    const fields: CustomField[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject() as Record<string, unknown>;
      fields.push(this.rowToCustomField(row));
    }

    stmt.free();
    return fields;
  }

  /**
   * Fase 3 (v0.10.0): jumlah custom field per item dalam 1 query agregasi
   * (tanpa N+1). Dipakai Quick Picker untuk menampilkan badge tanpa
   * memuat nilai terenkripsi satu per satu.
   */
  getCountsByItem(): Map<string, number> {
    const db = getDatabase();
    if (!db) throw new Error('Database not open');

    const stmt = db.prepare(
      'SELECT item_id, COUNT(*) AS cnt FROM item_custom_fields GROUP BY item_id',
    );
    const counts = new Map<string, number>();
    while (stmt.step()) {
      const row = stmt.getAsObject() as Record<string, unknown>;
      counts.set(row.item_id as string, Number(row.cnt));
    }
    stmt.free();
    return counts;
  }

  /** Mengambil satu custom field berdasarkan id (untuk lookup Quick Picker). */
  getById(id: string): CustomField | null {
    assertValidId(id, 'customField');
    const db = getDatabase();
    if (!db) throw new Error('Database not open');

    const stmt = db.prepare('SELECT * FROM item_custom_fields WHERE id = ?');
    stmt.bind([id]);

    let field: CustomField | null = null;
    if (stmt.step()) {
      field = this.rowToCustomField(stmt.getAsObject() as Record<string, unknown>);
    }
    stmt.free();
    return field;
  }

  /**
   * Atomically synchronizes an item's custom fields with the given list in
   * a single transaction: rows whose ids are absent from `fields` are
   * deleted, rows with a matching id are updated, and the rest are inserted
   * with fresh ids. A client-supplied id that does not belong to this item
   * is ignored (treated as a new field) so fields cannot be moved between
   * items. Returns the persisted fields in stored order.
   *
   * Pass `options.transactional: false` when the caller already owns a
   * transaction (e.g. the import commit handler); the sync then joins it
   * instead of starting a nested one.
   */
  replaceForItem(
    itemId: string,
    fields: CustomFieldReplaceInput[],
    options?: { transactional?: boolean },
  ): CustomField[] {
    assertValidId(itemId, 'item');
    const db = getDatabase();
    if (!db) throw new Error('Database not open');

    const transactional = options?.transactional !== false;
    const now = Date.now();
    const existingIds = new Set(this.getByItemId(itemId).map((f) => f.id));
    const keptIds = new Set(
      fields.map((f) => f.id).filter((id): id is string => !!id && existingIds.has(id)),
    );

    if (transactional) db.run('BEGIN TRANSACTION');
    try {
      // Delete removed fields.
      for (const existingId of existingIds) {
        if (!keptIds.has(existingId)) {
          db.run('DELETE FROM item_custom_fields WHERE id = ? AND item_id = ?', [
            existingId,
            itemId,
          ]);
        }
      }

      // Update kept fields and insert new ones.
      for (const field of fields) {
        if (field.id && existingIds.has(field.id)) {
          db.run(
            'UPDATE item_custom_fields SET label = ?, field_type = ?, value_encrypted = ?, sort_order = ?, updated_at = ? WHERE id = ? AND item_id = ?',
            [
              field.label,
              field.fieldType,
              field.valueEncrypted,
              field.sortOrder,
              now,
              field.id,
              itemId,
            ],
          );
        } else {
          db.run(
            'INSERT INTO item_custom_fields (id, item_id, label, field_type, value_encrypted, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            [
              nanoid(),
              itemId,
              field.label,
              field.fieldType,
              field.valueEncrypted,
              field.sortOrder,
              now,
              now,
            ],
          );
        }
      }

      if (transactional) db.run('COMMIT');
    } catch (error) {
      if (transactional) db.run('ROLLBACK');
      throw error;
    }

    return this.getByItemId(itemId);
  }

  /** Removes every custom field for an item. */
  deleteByItemId(itemId: string): void {
    assertValidId(itemId, 'item');
    const db = getDatabase();
    if (!db) throw new Error('Database not open');

    db.run('DELETE FROM item_custom_fields WHERE item_id = ?', [itemId]);
  }

  private rowToCustomField(row: Record<string, unknown>): CustomField {
    return {
      id: row.id as string,
      itemId: row.item_id as string,
      label: row.label as string,
      fieldType: row.field_type as CustomFieldType,
      valueEncrypted: row.value_encrypted as ArrayBuffer,
      sortOrder: row.sort_order as number,
      createdAt: row.created_at as number,
      updatedAt: row.updated_at as number,
    };
  }
}
