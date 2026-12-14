import { getDatabase } from '../connection';
import { PasswordHistoryEntry } from '../../../shared/types';
import { PASSWORD_HISTORY_MAX_ENTRIES } from '../../../shared/constants';
import { nanoid } from 'nanoid';
import { assertValidId } from '../../../shared/sqlSafety';

/**
 * Repository for encrypted password history (`item_password_history`).
 *
 * SECURITY: Stored values are AES-256-GCM ciphertext blobs produced by the
 * main-process encryption layer. This repository never sees plaintext
 * passwords; encryption/decryption happens in the IPC handlers.
 */
export class PasswordHistoryRepository {
  add(
    itemId: string,
    passwordEncrypted: ArrayBuffer,
    changedAt: number = Date.now(),
  ): PasswordHistoryEntry {
    assertValidId(itemId, 'item');
    const db = getDatabase();
    if (!db) throw new Error('Database not open');

    const id = nanoid();
    db.run(
      'INSERT INTO item_password_history (id, item_id, password_encrypted, changed_at) VALUES (?, ?, ?, ?)',
      [id, itemId, passwordEncrypted, changedAt],
    );

    return { id, itemId, passwordEncrypted, changedAt };
  }

  getByItemId(
    itemId: string,
    limit: number = PASSWORD_HISTORY_MAX_ENTRIES,
  ): PasswordHistoryEntry[] {
    assertValidId(itemId, 'item');
    const db = getDatabase();
    if (!db) throw new Error('Database not open');

    const stmt = db.prepare(
      'SELECT * FROM item_password_history WHERE item_id = ? ORDER BY changed_at DESC, rowid DESC LIMIT ?',
    );
    stmt.bind([itemId, limit]);

    const entries: PasswordHistoryEntry[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject() as Record<string, unknown>;
      entries.push(this.rowToEntry(row));
    }

    stmt.free();
    return entries;
  }

  getById(id: string): PasswordHistoryEntry | null {
    assertValidId(id, 'password history entry');
    const db = getDatabase();
    if (!db) throw new Error('Database not open');

    const stmt = db.prepare('SELECT * FROM item_password_history WHERE id = ?');
    stmt.bind([id]);

    if (stmt.step()) {
      const row = stmt.getAsObject() as Record<string, unknown>;
      stmt.free();
      return this.rowToEntry(row);
    }

    stmt.free();
    return null;
  }

  getLatestByItemId(itemId: string): PasswordHistoryEntry | null {
    const entries = this.getByItemId(itemId, 1);
    return entries.length > 0 ? entries[0] : null;
  }

  /**
   * Deletes the oldest entries (FIFO) so at most `maxEntries` remain,
   * keeping the newest ones ordered by `changed_at DESC`.
   */
  prune(itemId: string, maxEntries: number = PASSWORD_HISTORY_MAX_ENTRIES): void {
    assertValidId(itemId, 'item');
    const db = getDatabase();
    if (!db) throw new Error('Database not open');

    db.run(
      `DELETE FROM item_password_history
       WHERE item_id = ?
         AND id NOT IN (
           SELECT id FROM item_password_history
           WHERE item_id = ?
           ORDER BY changed_at DESC, rowid DESC
           LIMIT ?
         )`,
      [itemId, itemId, maxEntries],
    );
  }

  /** Removes every history entry for an item (user-initiated "Clear history"). */
  clearByItemId(itemId: string): void {
    assertValidId(itemId, 'item');
    const db = getDatabase();
    if (!db) throw new Error('Database not open');

    db.run('DELETE FROM item_password_history WHERE item_id = ?', [itemId]);
  }

  /**
   * Removes every history entry for an item. Used as defense-in-depth cleanup
   * when the owning item is deleted (in addition to the FK ON DELETE CASCADE).
   */
  deleteByItemId(itemId: string): void {
    this.clearByItemId(itemId);
  }

  /** Removes a single history entry (e.g. after it has been restored). */
  deleteById(id: string): void {
    assertValidId(id, 'password history entry');
    const db = getDatabase();
    if (!db) throw new Error('Database not open');

    db.run('DELETE FROM item_password_history WHERE id = ?', [id]);
  }

  private rowToEntry(row: Record<string, unknown>): PasswordHistoryEntry {
    return {
      id: row.id as string,
      itemId: row.item_id as string,
      passwordEncrypted: row.password_encrypted as ArrayBuffer,
      changedAt: row.changed_at as number,
    };
  }
}
