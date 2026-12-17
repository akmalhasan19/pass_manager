import { getDatabase } from '../connection';
import { Tag, TagWithCount } from '../../../shared/types';
import { MAX_FIELD_LENGTHS } from '../../../shared/constants';
import { nanoid } from 'nanoid';
import { assertValidId } from '../../../shared/sqlSafety';

export class TagRepository {
  create(name: string, color: string = '#6366f1'): Tag {
    const db = getDatabase();
    if (!db) throw new Error('Database not open');

    const trimmedName = name.trim();
    if (trimmedName.length === 0) {
      throw new Error('Tag name is required.');
    }
    if (trimmedName.length > MAX_FIELD_LENGTHS.TAG_NAME) {
      throw new Error(`Tag name must be ${MAX_FIELD_LENGTHS.TAG_NAME} characters or less.`);
    }

    const id = nanoid();
    db.run('INSERT INTO tags (id, name, color) VALUES (?, ?, ?)', [id, trimmedName, color]);
    return { id, name: trimmedName, color };
  }

  getAll(): Tag[] {
    const db = getDatabase();
    if (!db) throw new Error('Database not open');

    const stmt = db.prepare('SELECT * FROM tags ORDER BY name ASC');
    const tags: Tag[] = [];

    while (stmt.step()) {
      const row = stmt.getAsObject() as Record<string, unknown>;
      tags.push({
        id: row.id as string,
        name: row.name as string,
        color: (row.color as string) ?? '#6366f1',
      });
    }

    stmt.free();
    return tags;
  }

  getAllWithCounts(): TagWithCount[] {
    const db = getDatabase();
    if (!db) throw new Error('Database not open');

    const stmt = db.prepare(
      `SELECT t.id, t.name, t.color, COUNT(it.item_id) AS item_count
       FROM tags t
       LEFT JOIN item_tags it ON t.id = it.tag_id
       GROUP BY t.id
       ORDER BY t.name COLLATE NOCASE ASC`,
    );
    const tags: TagWithCount[] = [];

    while (stmt.step()) {
      const row = stmt.getAsObject() as Record<string, unknown>;
      tags.push({
        id: row.id as string,
        name: row.name as string,
        color: (row.color as string) ?? '#6366f1',
        itemCount: Number(row.item_count ?? 0),
      });
    }

    stmt.free();
    return tags;
  }

  getById(id: string): Tag | null {
    assertValidId(id, 'tag');
    const db = getDatabase();
    if (!db) throw new Error('Database not open');

    const stmt = db.prepare('SELECT * FROM tags WHERE id = ?');
    stmt.bind([id]);

    if (stmt.step()) {
      const row = stmt.getAsObject() as Record<string, unknown>;
      stmt.free();
      return {
        id: row.id as string,
        name: row.name as string,
        color: (row.color as string) ?? '#6366f1',
      };
    }

    stmt.free();
    return null;
  }

  findByName(name: string): Tag | null {
    const db = getDatabase();
    if (!db) throw new Error('Database not open');

    const stmt = db.prepare('SELECT * FROM tags WHERE name = ?');
    stmt.bind([name]);

    if (stmt.step()) {
      const row = stmt.getAsObject() as Record<string, unknown>;
      stmt.free();
      return {
        id: row.id as string,
        name: row.name as string,
        color: (row.color as string) ?? '#6366f1',
      };
    }

    stmt.free();
    return null;
  }

  attachToItem(itemId: string, tagId: string): void {
    assertValidId(itemId, 'item');
    assertValidId(tagId, 'tag');
    const db = getDatabase();
    if (!db) throw new Error('Database not open');
    db.run('INSERT OR IGNORE INTO item_tags (item_id, tag_id) VALUES (?, ?)', [itemId, tagId]);
  }

  detachFromItem(itemId: string, tagId: string): void {
    assertValidId(itemId, 'item');
    assertValidId(tagId, 'tag');
    const db = getDatabase();
    if (!db) throw new Error('Database not open');
    db.run('DELETE FROM item_tags WHERE item_id = ? AND tag_id = ?', [itemId, tagId]);
  }

  getByItem(itemId: string): Tag[] {
    assertValidId(itemId, 'item');
    const db = getDatabase();
    if (!db) throw new Error('Database not open');

    const stmt = db.prepare(
      `SELECT tags.* FROM tags
       JOIN item_tags ON tags.id = item_tags.tag_id
       WHERE item_tags.item_id = ?
       ORDER BY tags.name ASC`,
    );
    stmt.bind([itemId]);

    const tags: Tag[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject() as Record<string, unknown>;
      tags.push({
        id: row.id as string,
        name: row.name as string,
        color: (row.color as string) ?? '#6366f1',
      });
    }

    stmt.free();
    return tags;
  }

  delete(id: string): void {
    assertValidId(id, 'tag');
    const db = getDatabase();
    if (!db) throw new Error('Database not open');

    db.run('DELETE FROM item_tags WHERE tag_id = ?', [id]);
    db.run('DELETE FROM tags WHERE id = ?', [id]);
  }
}
