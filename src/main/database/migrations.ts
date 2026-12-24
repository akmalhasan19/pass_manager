import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { app } from 'electron';
import type { Database as SqlJsDatabase } from 'sql.js';
import {
  runMany,
  getDatabase,
  openDatabaseForVault,
  saveDatabase,
  closeDatabase,
} from './connection';
import { encryptString } from '../crypto/encryption';
import { secureClear } from '../../shared/secureMemory';

const CURRENT_VERSION = 10;

export function getAuthPath(): string {
  const userDataPath = app?.getPath?.('userData') ?? join(process.cwd(), 'data');
  if (!existsSync(userDataPath)) {
    mkdirSync(userDataPath, { recursive: true });
  }
  return join(userDataPath, 'auth.json');
}

export function getVaultPath(): string {
  const userDataPath = app?.getPath?.('userData') ?? join(process.cwd(), 'data');
  return join(userDataPath, 'vault.enc');
}

export function dbExists(): boolean {
  const vaultPath = getVaultPath();
  return existsSync(vaultPath);
}

export function authFileExists(): boolean {
  const authPath = getAuthPath();
  return existsSync(authPath);
}

export function isInitialized(): boolean {
  return dbExists();
}

export function runSchema(db?: SqlJsDatabase): void {
  const schemaPath = join(app.getAppPath(), 'src', 'main', 'database', 'schema.sql');
  const schema = readFileSync(schemaPath, 'utf-8');

  const statements = schema
    .split(';')
    .map((s) => s.replace(/--.*$/gm, '').trim())
    .filter((s) => s.length > 0)
    .map((s) => s + ';');

  if (db) {
    for (let i = 0; i < statements.length; i++) {
      try {
        db.run(statements[i]);
      } catch (cause) {
        throw new Error(
          `Schema statement ${i} failed: ${statements[i].slice(0, 80)} — ${cause instanceof Error ? cause.message : String(cause)}`,
        );
      }
    }
  } else {
    runMany(statements);
  }
}

function getCurrentSchemaVersion(db?: SqlJsDatabase): number {
  try {
    const result = runQueryOnDb('SELECT value FROM settings WHERE key = ?', ['schema_version'], db);
    return parseInt(result as string, 10) || 0;
  } catch {
    return 0;
  }
}

function runQueryOnDb(sql: string, params: unknown[] = [], db?: SqlJsDatabase): unknown {
  const targetDb = db ?? getDatabase();
  if (!targetDb) throw new Error('Database not open');
  const stmt = targetDb.prepare(sql);
  stmt.bind(params);
  if (stmt.step()) {
    const row = stmt.getAsObject();
    stmt.free();
    return Object.values(row)[0];
  }
  stmt.free();
  return null;
}

/**
 * Returns true when `table` already has a column named `column`
 * (used for idempotent ALTER TABLE migrations).
 */
function hasTableColumn(targetDb: SqlJsDatabase, table: string, column: string): boolean {
  const stmt = targetDb.prepare(`PRAGMA table_info(${table})`);
  let found = false;
  try {
    while (stmt.step()) {
      const row = stmt.getAsObject() as { name?: string };
      if (row.name === column) {
        found = true;
        break;
      }
    }
  } finally {
    stmt.free();
  }
  return found;
}

/**
 * Safely adds a column to a table, ignoring errors if the column already exists.
 * SQLite does not support IF NOT EXISTS for ADD COLUMN, so we catch the
 * "duplicate column name" error and continue.
 */
function addColumnIfMissing(targetDb: SqlJsDatabase, sql: string): void {
  try {
    targetDb.run(sql);
  } catch (cause) {
    const msg = cause instanceof Error ? cause.message : String(cause);
    if (!msg.includes('duplicate column')) {
      throw cause;
    }
  }
}

export function runMigrations(db?: SqlJsDatabase, encryptionKey?: Buffer): void {
  const currentVersion = getCurrentSchemaVersion(db);

  if (currentVersion < CURRENT_VERSION) {
    const targetDb = db ?? getDatabase();
    if (!targetDb) throw new Error('Database not open');

    if (currentVersion === 0) {
      runSchema(db);
    }

    if (currentVersion < 2) {
      addColumnIfMissing(targetDb, 'ALTER TABLE items ADD COLUMN otp_secret BLOB');
      addColumnIfMissing(targetDb, 'ALTER TABLE items ADD COLUMN otp_period INTEGER DEFAULT 30');
      addColumnIfMissing(targetDb, 'ALTER TABLE items ADD COLUMN otp_digits INTEGER DEFAULT 6');
      addColumnIfMissing(
        targetDb,
        "ALTER TABLE items ADD COLUMN otp_algorithm TEXT DEFAULT 'SHA1'",
      );
    }

    if (currentVersion < 3) {
      // SECURITY: Migrate otp_secret from plaintext TEXT to encrypted BLOB.
      // For existing vaults, encrypt any plaintext secrets using the master key.
      // New vaults have no items, so this is a no-op when encryptionKey is absent.
      if (encryptionKey) {
        const stmt = targetDb.prepare(
          'SELECT id, otp_secret, otp_period, otp_digits, otp_algorithm FROM items WHERE otp_secret IS NOT NULL',
        );
        interface PlaintextOtpRow {
          id: string;
          otp_secret: string;
          otp_period: number;
          otp_digits: number;
          otp_algorithm: string;
        }
        const rows: PlaintextOtpRow[] = [];
        while (stmt.step()) {
          const row = stmt.getAsObject() as Record<string, unknown>;
          rows.push({
            id: row.id as string,
            otp_secret: row.otp_secret as string,
            otp_period: (row.otp_period as number) ?? 30,
            otp_digits: (row.otp_digits as number) ?? 6,
            otp_algorithm: (row.otp_algorithm as string) ?? 'SHA1',
          });
        }
        stmt.free();

        for (const row of rows) {
          const encryptedBuf = encryptString(row.otp_secret, encryptionKey);
          targetDb.run(
            'UPDATE items SET otp_secret = ?, otp_period = ?, otp_digits = ?, otp_algorithm = ? WHERE id = ?',
            [
              encryptedBuf as unknown as ArrayBuffer,
              row.otp_period,
              row.otp_digits,
              row.otp_algorithm,
              row.id,
            ],
          );
          secureClear(encryptedBuf);
        }
      }
    }

    if (currentVersion < 4) {
      // v3 -> v4: accurate password age, password history, custom fields.
      addColumnIfMissing(targetDb, 'ALTER TABLE items ADD COLUMN password_updated_at INTEGER');
      targetDb.run(
        'UPDATE items SET password_updated_at = updated_at WHERE password_encrypted IS NOT NULL AND password_updated_at IS NULL',
      );
      targetDb.run(`CREATE TABLE IF NOT EXISTS item_password_history (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
        password_encrypted BLOB NOT NULL,
        changed_at INTEGER NOT NULL
      )`);
      targetDb.run(
        'CREATE INDEX IF NOT EXISTS idx_password_history_item ON item_password_history(item_id, changed_at DESC)',
      );
      targetDb.run(`CREATE TABLE IF NOT EXISTS item_custom_fields (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
        label TEXT NOT NULL,
        field_type TEXT NOT NULL DEFAULT 'text' CHECK (field_type IN ('text', 'hidden', 'url', 'date')),
        value_encrypted BLOB NOT NULL,
        sort_order INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`);
      targetDb.run(
        'CREATE INDEX IF NOT EXISTS idx_custom_fields_item ON item_custom_fields(item_id, sort_order ASC)',
      );
      targetDb.run(
        "INSERT OR IGNORE INTO settings (key, value) VALUES ('clipboardAutoClearSeconds', '45')",
      );
      targetDb.run("INSERT OR IGNORE INTO settings (key, value) VALUES ('globalShortcuts', '')");
    }

    if (currentVersion < 5) {
      // v4 -> v5: auto-backup defaults and deep-search toggles.
      targetDb.run(
        "INSERT OR IGNORE INTO settings (key, value) VALUES ('autoBackupEnabled', 'true')",
      );
      targetDb.run(
        "INSERT OR IGNORE INTO settings (key, value) VALUES ('autoBackupFrequency', 'daily')",
      );
      targetDb.run(
        "INSERT OR IGNORE INTO settings (key, value) VALUES ('autoBackupMaxSnapshots', '7')",
      );
      targetDb.run("INSERT OR IGNORE INTO settings (key, value) VALUES ('autoBackupDir', '')");
      targetDb.run(
        "INSERT OR IGNORE INTO settings (key, value) VALUES ('searchIncludeNotes', 'true')",
      );
      targetDb.run(
        "INSERT OR IGNORE INTO settings (key, value) VALUES ('searchIncludeCustomFields', 'true')",
      );
    }

    if (currentVersion < 6) {
      // v5 -> v6: background lifecycle & passphrase generator defaults.
      // Idempotent: INSERT OR IGNORE never overwrites existing user values.
      targetDb.run("INSERT OR IGNORE INTO settings (key, value) VALUES ('closeToTray', 'true')");
      targetDb.run(
        "INSERT OR IGNORE INTO settings (key, value) VALUES ('startMinimized', 'false')",
      );
      targetDb.run(
        "INSERT OR IGNORE INTO settings (key, value) VALUES ('launchAtStartup', 'false')",
      );
      targetDb.run(
        "INSERT OR IGNORE INTO settings (key, value) VALUES ('defaultGeneratorMode', 'password')",
      );
      targetDb.run(
        "INSERT OR IGNORE INTO settings (key, value) VALUES ('defaultPassphraseWords', '5')",
      );
      targetDb.run(
        "INSERT OR IGNORE INTO settings (key, value) VALUES ('defaultPassphraseSeparator', '-')",
      );
      targetDb.run(
        "INSERT OR IGNORE INTO settings (key, value) VALUES ('defaultPassphraseCapitalize', 'true')",
      );
      targetDb.run(
        "INSERT OR IGNORE INTO settings (key, value) VALUES ('defaultPassphraseIncludeNumber', 'true')",
      );
    }

    if (currentVersion < 7) {
      // v6 -> v7: encrypted, metadata-only security audit log ring buffer.
      // Idempotent: CREATE TABLE/INDEX IF NOT EXISTS and INSERT OR REPLACE.
      targetDb.run(`CREATE TABLE IF NOT EXISTS security_audit_log (
        id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        severity TEXT NOT NULL DEFAULT 'info' CHECK (severity IN ('info', 'warning', 'critical')),
        source TEXT NOT NULL DEFAULT 'desktop' CHECK (source IN ('desktop', 'extension', 'quick_picker', 'system')),
        summary TEXT NOT NULL,
        metadata_json TEXT,
        created_at INTEGER NOT NULL
      )`);
      targetDb.run(
        'CREATE INDEX IF NOT EXISTS idx_security_audit_log_created ON security_audit_log(created_at DESC)',
      );
      targetDb.run(
        'CREATE INDEX IF NOT EXISTS idx_security_audit_log_type ON security_audit_log(event_type)',
      );
      targetDb.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('schema_version', '7')");
    }

    if (currentVersion < 8) {
      // v7 -> v8: per-item URL match strategy for precision autofill.
      // Idempotent: check pragma table_info before ALTER TABLE.
      if (!hasTableColumn(targetDb, 'items', 'url_match_mode')) {
        targetDb.run(
          "ALTER TABLE items ADD COLUMN url_match_mode TEXT NOT NULL DEFAULT 'base_domain'",
        );
      }
      targetDb.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('schema_version', '8')");
    }

    if (currentVersion < 9) {
      // v8 -> v9: local usage tracking (last_used_at / use_count) + dormant audit settings.
      // Idempotent: check pragma table_info before ALTER TABLE; INSERT OR IGNORE for settings.
      if (!hasTableColumn(targetDb, 'items', 'last_used_at')) {
        targetDb.run('ALTER TABLE items ADD COLUMN last_used_at INTEGER');
      }
      if (!hasTableColumn(targetDb, 'items', 'use_count')) {
        targetDb.run('ALTER TABLE items ADD COLUMN use_count INTEGER NOT NULL DEFAULT 0');
      }
      targetDb.run('CREATE INDEX IF NOT EXISTS idx_items_last_used ON items(last_used_at DESC)');
      targetDb.run("INSERT OR IGNORE INTO settings (key, value) VALUES ('trackItemUsage', 'true')");
      targetDb.run(
        "INSERT OR IGNORE INTO settings (key, value) VALUES ('dormantAccountDays', '365')",
      );
      targetDb.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('schema_version', '9')");
    }

    if (currentVersion < 10) {
      // v9 -> v10: encrypted item-level revision history (notes, custom fields, OTP, metadata).
      // Idempotent: CREATE TABLE/INDEX IF NOT EXISTS and INSERT OR IGNORE/REPLACE.
      targetDb.run(`CREATE TABLE IF NOT EXISTS item_revisions (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
        snapshot_encrypted BLOB NOT NULL,
        changed_fields TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT 'edit'
            CHECK (reason IN ('edit', 'restore', 'merge', 'duplicate')),
        created_at INTEGER NOT NULL
      )`);
      targetDb.run(
        'CREATE INDEX IF NOT EXISTS idx_item_revisions_item ON item_revisions(item_id, created_at DESC)',
      );
      targetDb.run(
        "INSERT OR IGNORE INTO settings (key, value) VALUES ('itemRevisionsEnabled', 'true')",
      );
      targetDb.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('schema_version', '10')");
    }

    targetDb.run('UPDATE settings SET value = ? WHERE key = ?', [
      String(CURRENT_VERSION),
      'schema_version',
    ]);
  }
}

export function initializeDatabase(): void {
  runSchema();
  runMigrations();
}

/**
 * Runs schema and migrations on a specific vault's database.
 *
 * Opens the vault database, applies any pending migrations, saves, and closes.
 * The active database state is restored to whatever was open before (if any)
 * by closing the vault database after migration completes.
 *
 * @param vaultId - The vault whose database should be migrated.
 * @param encryptionKey - Optional master key for encrypting existing plaintext secrets during migration.
 * @throws {Error} If the vault database cannot be opened, migrated, or saved.
 *   The error message is safe to display to the user and does not leak sensitive data.
 */
export function migrateVaultDatabase(vaultId: string, encryptionKey?: Buffer): void {
  openDatabaseForVault(vaultId, encryptionKey);
  try {
    runMigrations(undefined, encryptionKey);
    saveDatabase();
  } finally {
    try {
      closeDatabase();
    } catch {
      // Close errors during migration cleanup are non-fatal; the migration
      // either succeeded or already threw above.
    }
  }
}
