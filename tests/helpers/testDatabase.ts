import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const FTS5_RELATED = /items_fts|fts5/i;

let SQL: Awaited<ReturnType<typeof initSqlJs>> | null = null;
let db: SqlJsDatabase | null = null;

function getSchemaStatements(): string[] {
  const schemaPath = join(__dirname, '..', '..', 'src', 'main', 'database', 'schema.sql');
  const schema = readFileSync(schemaPath, 'utf-8');

  const noComments = schema
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n');

  return noComments
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map((s) => s + ';');
}

function createDatabaseFromSchema(sql: Awaited<ReturnType<typeof initSqlJs>>): SqlJsDatabase {
  const database = new sql.Database();
  database.run('PRAGMA foreign_keys = ON');
  database.run('PRAGMA journal_mode = MEMORY');

  for (const stmt of getSchemaStatements()) {
    if (FTS5_RELATED.test(stmt)) continue;
    try {
      database.run(stmt);
    } catch {
      // Skip statements that fail (e.g., FTS5-dependent triggers)
    }
  }

  return database;
}

export async function createTestDatabase(): Promise<SqlJsDatabase> {
  if (!SQL) {
    SQL = await initSqlJs();
  }

  db = createDatabaseFromSchema(SQL);
  return db;
}

/**
 * Creates an independent in-memory schema database that is not tracked by
 * `destroyTestDatabase()` (useful for two-vault tests). Callers must close it.
 */
export async function createIsolatedTestDatabase(): Promise<SqlJsDatabase> {
  if (!SQL) {
    SQL = await initSqlJs();
  }
  return createDatabaseFromSchema(SQL);
}

export function destroyTestDatabase(): void {
  if (db) {
    try {
      db.close();
    } catch {
      /* ignore */
    }
    db = null;
  }
  SQL = null;
}
