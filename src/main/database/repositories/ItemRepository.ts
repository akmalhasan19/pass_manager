import { getDatabase } from '../connection';
import { Item } from '../../../shared/types';
import { OTP_DEFAULTS } from '../../../shared/constants';
import { DEFAULT_URL_MATCH_MODE, isValidUrlMatchMode } from '../../../shared/urlMatching';
import { nanoid } from 'nanoid';
import { normalizeForComparison } from '../../../shared/validation';
import { assertValidId, prepareLikePattern } from '../../../shared/sqlSafety';

export class ItemRepository {
  create(
    folderId: string,
    fields: {
      title: string;
      username?: string;
      passwordEncrypted?: ArrayBuffer | null;
      /**
       * When the password was last changed. Defaults to `now` when a password
       * is set, or `null` when no password is present. Pass explicitly to
       * preserve the original timestamp (e.g. during import).
       */
      passwordUpdatedAt?: number | null;
      url?: string;
      urlMatchMode?: Item['urlMatchMode'];
      notesEncrypted?: ArrayBuffer | null;
      emoji?: string | null;
      coverImage?: string | null;
      otpSecretEncrypted?: ArrayBuffer | null;
      otpPeriod?: number;
      otpDigits?: number;
      otpAlgorithm?: string;
    },
  ): Item {
    const db = getDatabase();
    if (!db) throw new Error('Database not open');

    const id = nanoid();
    const now = Date.now();

    const stmt = db.prepare(
      'SELECT COALESCE(MAX(sort_order), -1) as max_order FROM items WHERE folder_id = ?',
    );
    stmt.bind([folderId]);
    let maxOrder = -1;
    if (stmt.step()) {
      maxOrder = (stmt.getAsObject().max_order as number) + 1;
    }
    stmt.free();

    const passwordUpdatedAt =
      fields.passwordUpdatedAt !== undefined
        ? fields.passwordUpdatedAt
        : fields.passwordEncrypted
          ? now
          : null;

    db.run(
      `INSERT INTO items (id, folder_id, title, username, password_encrypted, password_updated_at, url, url_match_mode, notes_encrypted, emoji, cover_image, created_at, updated_at, sort_order, otp_secret, otp_period, otp_digits, otp_algorithm)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        folderId,
        fields.title,
        fields.username ?? '',
        fields.passwordEncrypted ?? null,
        passwordUpdatedAt,
        fields.url ?? '',
        isValidUrlMatchMode(fields.urlMatchMode) ? fields.urlMatchMode : DEFAULT_URL_MATCH_MODE,
        fields.notesEncrypted ?? null,
        fields.emoji ?? null,
        fields.coverImage ?? null,
        now,
        now,
        maxOrder + 1,
        fields.otpSecretEncrypted ?? null,
        fields.otpPeriod ?? OTP_DEFAULTS.PERIOD,
        fields.otpDigits ?? OTP_DEFAULTS.DIGITS,
        fields.otpAlgorithm ?? OTP_DEFAULTS.ALGORITHM,
      ],
    );

    return this.getById(id)!;
  }

  getById(id: string): Item | null {
    assertValidId(id, 'item');
    const db = getDatabase();
    if (!db) throw new Error('Database not open');

    const stmt = db.prepare('SELECT * FROM items WHERE id = ?');
    stmt.bind([id]);

    if (stmt.step()) {
      const row = stmt.getAsObject() as Record<string, unknown>;
      stmt.free();
      return this.rowToItem(row);
    }

    stmt.free();
    return null;
  }

  getByFolder(folderId: string): Item[] {
    assertValidId(folderId, 'folder');
    const db = getDatabase();
    if (!db) throw new Error('Database not open');

    const stmt = db.prepare('SELECT * FROM items WHERE folder_id = ? ORDER BY sort_order ASC');
    stmt.bind([folderId]);

    const items: Item[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject() as Record<string, unknown>;
      items.push(this.rowToItem(row));
    }

    stmt.free();
    return items;
  }

  update(
    id: string,
    fields: Partial<{
      title: string;
      username: string;
      passwordEncrypted: ArrayBuffer | null;
      /**
       * Timestamp of the last password change. The IPC layer sets this only
       * when the password value actually changes; metadata-only edits must
       * leave it untouched so password-age calculations stay accurate.
       */
      passwordUpdatedAt: number | null;
      url: string;
      urlMatchMode: Item['urlMatchMode'];
      notesEncrypted: ArrayBuffer | null;
      emoji: string | null;
      coverImage: string | null;
      isFavorite: boolean;
      sortOrder: number;
      otpSecretEncrypted: ArrayBuffer | null;
      otpPeriod: number;
      otpDigits: number;
      otpAlgorithm: string;
    }>,
  ): Item | null {
    assertValidId(id, 'item');
    const db = getDatabase();
    if (!db) throw new Error('Database not open');

    const sets: string[] = [];
    const params: unknown[] = [];
    const now = Date.now();

    if (fields.title !== undefined) {
      sets.push('title = ?');
      params.push(fields.title);
    }
    if (fields.username !== undefined) {
      sets.push('username = ?');
      params.push(fields.username);
    }
    if (fields.passwordEncrypted !== undefined) {
      sets.push('password_encrypted = ?');
      params.push(fields.passwordEncrypted);
    }
    if (fields.passwordUpdatedAt !== undefined) {
      sets.push('password_updated_at = ?');
      params.push(fields.passwordUpdatedAt);
    }
    if (fields.url !== undefined) {
      sets.push('url = ?');
      params.push(fields.url);
    }
    if (fields.urlMatchMode !== undefined) {
      sets.push('url_match_mode = ?');
      params.push(
        isValidUrlMatchMode(fields.urlMatchMode) ? fields.urlMatchMode : DEFAULT_URL_MATCH_MODE,
      );
    }
    if (fields.notesEncrypted !== undefined) {
      sets.push('notes_encrypted = ?');
      params.push(fields.notesEncrypted);
    }
    if (fields.emoji !== undefined) {
      sets.push('emoji = ?');
      params.push(fields.emoji);
    }
    if (fields.coverImage !== undefined) {
      sets.push('cover_image = ?');
      params.push(fields.coverImage);
    }
    if (fields.isFavorite !== undefined) {
      sets.push('is_favorite = ?');
      params.push(fields.isFavorite ? 1 : 0);
    }
    if (fields.sortOrder !== undefined) {
      sets.push('sort_order = ?');
      params.push(fields.sortOrder);
    }
    if (fields.otpSecretEncrypted !== undefined) {
      sets.push('otp_secret = ?', 'otp_period = ?', 'otp_digits = ?', 'otp_algorithm = ?');
      params.push(
        fields.otpSecretEncrypted,
        fields.otpPeriod ?? OTP_DEFAULTS.PERIOD,
        fields.otpDigits ?? OTP_DEFAULTS.DIGITS,
        fields.otpAlgorithm ?? OTP_DEFAULTS.ALGORITHM,
      );
    }

    if (sets.length === 0) return this.getById(id);

    sets.push('updated_at = ?');
    params.push(now);
    params.push(id);

    db.run(`UPDATE items SET ${sets.join(', ')} WHERE id = ?`, params);
    return this.getById(id);
  }

  delete(id: string): void {
    assertValidId(id, 'item');
    const db = getDatabase();
    if (!db) throw new Error('Database not open');

    db.run('DELETE FROM attachments WHERE item_id = ?', [id]);
    db.run('DELETE FROM item_tags WHERE item_id = ?', [id]);
    // SECURITY: Explicitly remove encrypted password history entries as
    // defense-in-depth (in addition to the FK ON DELETE CASCADE).
    db.run('DELETE FROM item_password_history WHERE item_id = ?', [id]);
    // SECURITY: Explicitly remove encrypted item revisions as defense-in-depth
    // (in addition to the FK ON DELETE CASCADE).
    db.run('DELETE FROM item_revisions WHERE item_id = ?', [id]);
    // SECURITY: Explicitly remove encrypted custom fields as
    // defense-in-depth (in addition to the FK ON DELETE CASCADE).
    db.run('DELETE FROM item_custom_fields WHERE item_id = ?', [id]);
    db.run('DELETE FROM items WHERE id = ?', [id]);
  }

  /**
   * Move an item to another folder, appending it at the end of the
   * target folder (`MAX(sort_order) + 1`). `password_updated_at` is
   * deliberately left untouched so password-age audits stay accurate.
   */
  move(id: string, targetFolderId: string): Item | null {
    assertValidId(id, 'item');
    assertValidId(targetFolderId, 'folder');
    const db = getDatabase();
    if (!db) throw new Error('Database not open');

    const stmt = db.prepare(
      'SELECT COALESCE(MAX(sort_order), -1) as max_order FROM items WHERE folder_id = ?',
    );
    stmt.bind([targetFolderId]);
    let nextSortOrder = 0;
    if (stmt.step()) {
      nextSortOrder = (stmt.getAsObject().max_order as number) + 1;
    }
    stmt.free();

    db.run('UPDATE items SET folder_id = ?, sort_order = ?, updated_at = ? WHERE id = ?', [
      targetFolderId,
      nextSortOrder,
      Date.now(),
      id,
    ]);

    return this.getById(id);
  }

  /**
   * Increment usage counters for many items in one pass (local usage tracking).
   * Does NOT touch `updated_at`. Caller owns the transaction and `saveDatabase()`.
   * @returns the number of rows updated.
   */
  batchIncrementUsage(
    entries: Array<{ itemId: string; count: number; lastUsedAt: number }>,
  ): number {
    const db = getDatabase();
    if (!db) throw new Error('Database not open');
    let updated = 0;
    for (const entry of entries) {
      assertValidId(entry.itemId, 'item');
      const count = Math.max(1, Math.floor(entry.count));
      db.run(
        `UPDATE items
         SET use_count = COALESCE(use_count, 0) + ?,
             last_used_at = MAX(COALESCE(last_used_at, 0), ?)
         WHERE id = ?`,
        [count, entry.lastUsedAt, entry.itemId],
      );
      updated += db.getRowsModified();
    }
    return updated;
  }

  /** Reset all local usage history. Does NOT touch `updated_at`. */
  resetAllUsage(): void {
    const db = getDatabase();
    if (!db) throw new Error('Database not open');
    db.run('UPDATE items SET last_used_at = NULL, use_count = 0');
  }

  getFavorites(): Item[] {
    const db = getDatabase();
    if (!db) throw new Error('Database not open');

    const stmt = db.prepare('SELECT * FROM items WHERE is_favorite = 1 ORDER BY updated_at DESC');
    const items: Item[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject() as Record<string, unknown>;
      items.push(this.rowToItem(row));
    }
    stmt.free();
    return items;
  }

  getByFolderIdList(folderIds: string[]): Item[] {
    if (folderIds.length === 0) return [];
    folderIds.forEach((id) => assertValidId(id, 'folder'));

    const db = getDatabase();
    if (!db) throw new Error('Database not open');

    const placeholders = folderIds.map(() => '?').join(',');
    const stmt = db.prepare(
      `SELECT * FROM items WHERE folder_id IN (${placeholders}) ORDER BY sort_order ASC`,
    );
    stmt.bind(folderIds);

    const items: Item[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject() as Record<string, unknown>;
      items.push(this.rowToItem(row));
    }

    stmt.free();
    return items;
  }

  getAll(): Item[] {
    const db = getDatabase();
    if (!db) throw new Error('Database not open');

    const stmt = db.prepare('SELECT * FROM items ORDER BY updated_at DESC');
    const items: Item[] = [];

    while (stmt.step()) {
      const row = stmt.getAsObject() as Record<string, unknown>;
      items.push(this.rowToItem(row));
    }

    stmt.free();
    return items;
  }

  search(query: string): Item[] {
    const db = getDatabase();
    if (!db) throw new Error('Database not open');

    const items: Item[] = [];
    const seen = new Set<string>();

    const searchInTable = (sql: string, params: unknown[]) => {
      const stmt = db.prepare(sql);
      stmt.bind(params);

      while (stmt.step()) {
        const row = stmt.getAsObject() as Record<string, unknown>;
        const id = row.id as string;
        if (!seen.has(id)) {
          seen.add(id);
          items.push(this.rowToItem(row));
        }
      }

      stmt.free();
    };

    const pattern = prepareLikePattern(query);
    if (!pattern) return [];

    searchInTable(
      'SELECT * FROM items WHERE title LIKE ? ESCAPE ? ORDER BY sort_order ASC LIMIT 20',
      [pattern, '\\'],
    );
    searchInTable(
      'SELECT * FROM items WHERE username LIKE ? ESCAPE ? ORDER BY sort_order ASC LIMIT 10',
      [pattern, '\\'],
    );
    searchInTable(
      'SELECT * FROM items WHERE url LIKE ? ESCAPE ? ORDER BY sort_order ASC LIMIT 10',
      [pattern, '\\'],
    );

    if (query.length > 2) {
      try {
        searchInTable(
          `SELECT items.* FROM items
           JOIN item_tags ON items.id = item_tags.item_id
           JOIN tags ON item_tags.tag_id = tags.id
           WHERE tags.name LIKE ? ESCAPE ?
           ORDER BY items.sort_order ASC LIMIT 10`,
          [pattern, '\\'],
        );
      } catch {
        // Tags table might not have matching entries
      }
    }

    return items.slice(0, 20);
  }

  /**
   * Check if an item with the same title (case-insensitive) exists in the same folder.
   * Uses normalizeForComparison for Unicode-aware comparison.
   * @param folderId - The folder ID to check within
   * @param title - The item title to check
   * @param excludeId - Optional item ID to exclude (for rename operations)
   * @returns true if a duplicate exists, false otherwise
   */
  existsByFolderIdAndTitle(folderId: string, title: string, excludeId?: string): boolean {
    assertValidId(folderId, 'folder');
    if (excludeId) assertValidId(excludeId, 'item');
    const db = getDatabase();
    if (!db) throw new Error('Database not open');

    const normalizedInput = normalizeForComparison(title);
    const stmt = db.prepare('SELECT id, title FROM items WHERE folder_id = ?');
    stmt.bind([folderId]);

    let duplicateFound = false;
    while (stmt.step()) {
      const row = stmt.getAsObject() as { id: string; title: string };
      if (excludeId && row.id === excludeId) continue;
      if (normalizeForComparison(row.title) === normalizedInput) {
        duplicateFound = true;
        break;
      }
    }
    stmt.free();

    return duplicateFound;
  }

  private rowToItem(row: Record<string, unknown>): Item {
    const otpSecretEncrypted = (row.otp_secret as ArrayBuffer) ?? null;

    return {
      id: row.id as string,
      folderId: row.folder_id as string,
      title: row.title as string,
      username: (row.username as string) ?? '',
      passwordEncrypted: (row.password_encrypted as ArrayBuffer) ?? null,
      url: (row.url as string) ?? '',
      urlMatchMode: isValidUrlMatchMode(row.url_match_mode)
        ? row.url_match_mode
        : DEFAULT_URL_MATCH_MODE,
      notesEncrypted: (row.notes_encrypted as ArrayBuffer) ?? null,
      emoji: (row.emoji as string) ?? null,
      coverImage: (row.cover_image as string) ?? null,
      createdAt: row.created_at as number,
      updatedAt: row.updated_at as number,
      passwordUpdatedAt: (row.password_updated_at as number) ?? null,
      lastUsedAt: (row.last_used_at as number) ?? null,
      useCount: (row.use_count as number) ?? 0,
      isFavorite: (row.is_favorite as number) === 1,
      sortOrder: (row.sort_order as number) ?? 0,
      otp: null, // Decrypted by IPC handler
      otpSecretEncrypted,
      otpPeriod: (row.otp_period as number) ?? OTP_DEFAULTS.PERIOD,
      otpDigits: (row.otp_digits as number) ?? OTP_DEFAULTS.DIGITS,
      otpAlgorithm: (row.otp_algorithm as string) ?? OTP_DEFAULTS.ALGORITHM,
    };
  }
}
