import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  closeDatabase,
  getDatabase,
  initializeSqlJs,
  isDatabaseOpen,
  openDatabaseForVault,
} from '../../../src/main/database/connection';
import { migrateVaultDatabase, runSchema } from '../../../src/main/database/migrations';
import { createVaultMetadata } from '../../../src/main/file-system/storageManager';
import { invalidateRegistryCache } from '../../../src/main/file-system/vaultRegistry';

const testDataDir = join(process.cwd(), 'test-data', 'migration-per-vault');

vi.mock('electron', () => ({
  app: {
    getAppPath: () => process.cwd(),
    getPath: (name: string) => {
      if (name !== 'userData') {
        throw new Error(`Unexpected Electron path request: ${name}`);
      }
      return testDataDir;
    },
  },
}));

function resetTestData(): void {
  try {
    closeDatabase();
  } catch {
    // Ignore close errors during cleanup
  }
  invalidateRegistryCache();
  rmSync(testDataDir, { recursive: true, force: true });
  mkdirSync(testDataDir, { recursive: true });
}

/**
 * Helper: opens a vault database, reads the schema_version from its settings
 * table, then closes it. Returns the version number (0 if not set).
 */
function readSchemaVersion(vaultId: string): number {
  openDatabaseForVault(vaultId);
  try {
    const db = getDatabase();
    const stmt = db.prepare("SELECT value FROM settings WHERE key = 'schema_version'");
    let version = 0;
    if (stmt.step()) {
      const row = stmt.getAsObject() as { value: string };
      version = parseInt(row.value, 10) || 0;
    }
    stmt.free();
    return version;
  } finally {
    closeDatabase();
  }
}

describe('Per-vault migration', () => {
  beforeAll(async () => {
    await initializeSqlJs();
  });

  beforeEach(() => {
    resetTestData();
  });

  afterEach(() => {
    resetTestData();
  });

  it('creates schema and sets schema_version in a new vault database', () => {
    const vault = createVaultMetadata({ name: 'Personal' });

    // Database file should not exist yet (registry entry only)
    expect(existsSync(vault.databasePath)).toBe(false);

    migrateVaultDatabase(vault.id);

    // Database file should now exist with the schema applied
    expect(existsSync(vault.databasePath)).toBe(true);

    // Schema version should be set to CURRENT_VERSION (10)
    const version = readSchemaVersion(vault.id);
    expect(version).toBe(10);
  });

  it('creates all expected tables in the vault database', () => {
    const vault = createVaultMetadata({ name: 'Work' });
    migrateVaultDatabase(vault.id);

    openDatabaseForVault(vault.id);
    try {
      const db = getDatabase();
      const tables = [
        'folders',
        'items',
        'item_password_history',
        'item_custom_fields',
        'tags',
        'item_tags',
        'attachments',
        'trash',
        'security_audit_log',
        'settings',
      ];

      for (const table of tables) {
        const stmt = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?");
        stmt.bind([table]);
        const found = stmt.step();
        stmt.free();
        expect(found, `Table "${table}" should exist`).toBe(true);
      }
    } finally {
      closeDatabase();
    }
  });

  it('is idempotent — running migration twice does not corrupt data', () => {
    const vault = createVaultMetadata({ name: 'Personal' });

    migrateVaultDatabase(vault.id);

    // Insert some data
    openDatabaseForVault(vault.id);
    try {
      const db = getDatabase();
      db.run("INSERT INTO settings (key, value) VALUES ('custom_key', 'custom_value')");
    } finally {
      closeDatabase();
    }

    // Run migration again
    migrateVaultDatabase(vault.id);

    // Data should still be there
    openDatabaseForVault(vault.id);
    try {
      const db = getDatabase();
      const stmt = db.prepare("SELECT value FROM settings WHERE key = 'custom_key'");
      expect(stmt.step()).toBe(true);
      const row = stmt.getAsObject() as { value: string };
      expect(row.value).toBe('custom_value');
      stmt.free();

      // Schema version should still be 8
      const versionStmt = db.prepare("SELECT value FROM settings WHERE key = 'schema_version'");
      expect(versionStmt.step()).toBe(true);
      const versionRow = versionStmt.getAsObject() as { value: string };
      expect(parseInt(versionRow.value, 10)).toBe(10);
      versionStmt.free();
    } finally {
      closeDatabase();
    }
  });

  it('migrates each vault independently with separate schema versions', () => {
    const personal = createVaultMetadata({ name: 'Personal' });
    const work = createVaultMetadata({ name: 'Work' });

    // Migrate both vaults
    migrateVaultDatabase(personal.id);
    migrateVaultDatabase(work.id);

    // Both should have schema version 8
    expect(readSchemaVersion(personal.id)).toBe(10);
    expect(readSchemaVersion(work.id)).toBe(10);

    // Insert vault-specific data into Personal
    openDatabaseForVault(personal.id);
    try {
      const db = getDatabase();
      db.run("INSERT INTO settings (key, value) VALUES ('owner', 'personal')");
    } finally {
      closeDatabase();
    }

    // Insert different vault-specific data into Work
    openDatabaseForVault(work.id);
    try {
      const db = getDatabase();
      db.run("INSERT INTO settings (key, value) VALUES ('owner', 'work')");
    } finally {
      closeDatabase();
    }

    // Verify isolation: each vault has its own data
    openDatabaseForVault(personal.id);
    try {
      const db = getDatabase();
      const stmt = db.prepare("SELECT value FROM settings WHERE key = 'owner'");
      expect(stmt.step()).toBe(true);
      expect((stmt.getAsObject() as { value: string }).value).toBe('personal');
      stmt.free();
    } finally {
      closeDatabase();
    }

    openDatabaseForVault(work.id);
    try {
      const db = getDatabase();
      const stmt = db.prepare("SELECT value FROM settings WHERE key = 'owner'");
      expect(stmt.step()).toBe(true);
      expect((stmt.getAsObject() as { value: string }).value).toBe('work');
      stmt.free();
    } finally {
      closeDatabase();
    }
  });

  it('does not leave the database open after migration completes', () => {
    const vault = createVaultMetadata({ name: 'Personal' });

    expect(isDatabaseOpen()).toBe(false);
    migrateVaultDatabase(vault.id);
    expect(isDatabaseOpen()).toBe(false);
  });

  it('closes the database even if migration throws', () => {
    const vault = createVaultMetadata({ name: 'Personal' });

    // First, create a valid database
    migrateVaultDatabase(vault.id);

    // Now try to migrate a non-existent vault — this should throw
    // but still leave the database closed
    expect(() => migrateVaultDatabase('non-existent-vault-id')).toThrow();
    expect(isDatabaseOpen()).toBe(false);
  });

  it('allows normal database operations after migration', () => {
    const vault = createVaultMetadata({ name: 'Personal' });
    migrateVaultDatabase(vault.id);

    // Open for use
    openDatabaseForVault(vault.id);
    try {
      const db = getDatabase();

      // Should be able to create a folder
      db.run(
        "INSERT INTO folders (id, name, created_at, updated_at) VALUES ('f1', 'Test Folder', 0, 0)",
      );

      const stmt = db.prepare('SELECT name FROM folders WHERE id = ?');
      stmt.bind(['f1']);
      expect(stmt.step()).toBe(true);
      expect((stmt.getAsObject() as { name: string }).name).toBe('Test Folder');
      stmt.free();
    } finally {
      closeDatabase();
    }
  });

  it('migrates a version-1 database (no OTP columns) and adds OTP columns with correct defaults', () => {
    const vault = createVaultMetadata({ name: 'Legacy v1' });

    // Simulate a version-1 database: open, create schema manually without OTP columns,
    // insert an item, set schema_version to 1, close.
    openDatabaseForVault(vault.id);
    try {
      const db = getDatabase();
      // Create a minimal items table without OTP columns (mimics v1 schema)
      db.run(`CREATE TABLE IF NOT EXISTS items (
        id TEXT PRIMARY KEY,
        folder_id TEXT,
        title TEXT NOT NULL,
        username TEXT DEFAULT '',
        password_encrypted BLOB,
        url TEXT DEFAULT '',
        notes_encrypted BLOB,
        emoji TEXT,
        cover_image TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        is_favorite INTEGER DEFAULT 0,
        sort_order INTEGER DEFAULT 0
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS folders (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        name TEXT NOT NULL,
        emoji TEXT,
        cover_image TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        sort_order INTEGER DEFAULT 0
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
      db.run(`INSERT INTO settings (key, value) VALUES ('schema_version', '1')`);
      // Insert a legacy item without OTP columns
      db.run(
        "INSERT INTO items (id, folder_id, title, created_at, updated_at) VALUES ('legacy-1', NULL, 'Legacy Item', 0, 0)",
      );
    } finally {
      closeDatabase();
    }

    // Now migrate — should detect version 1 and add OTP columns
    migrateVaultDatabase(vault.id);

    // Verify OTP columns exist and existing item has correct defaults
    openDatabaseForVault(vault.id);
    try {
      const db = getDatabase();

      // Verify OTP columns exist by querying them
      const stmt = db.prepare(
        'SELECT otp_secret, otp_period, otp_digits, otp_algorithm FROM items WHERE id = ?',
      );
      stmt.bind(['legacy-1']);
      expect(stmt.step()).toBe(true);
      const row = stmt.getAsObject() as {
        otp_secret: unknown;
        otp_period: number;
        otp_digits: number;
        otp_algorithm: string;
      };
      stmt.free();

      // otp_secret should be NULL for existing items (no OTP configured)
      expect(row.otp_secret).toBeNull();
      // Other OTP fields should have sensible defaults
      expect(row.otp_period).toBe(30);
      expect(row.otp_digits).toBe(6);
      expect(row.otp_algorithm).toBe('SHA1');

      // Verify schema_version was updated to CURRENT_VERSION (10)
      const versionStmt = db.prepare("SELECT value FROM settings WHERE key = 'schema_version'");
      expect(versionStmt.step()).toBe(true);
      const versionRow = versionStmt.getAsObject() as { value: string };
      expect(parseInt(versionRow.value, 10)).toBe(10);
      versionStmt.free();
    } finally {
      closeDatabase();
    }
  });

  it('old database without OTP columns is still openable after migration (backward compatibility)', () => {
    const vault = createVaultMetadata({ name: 'Old DB Compat' });

    // Simulate an even older database: version 0 (no schema_version set at all)
    openDatabaseForVault(vault.id);
    try {
      const db = getDatabase();
      // Create the old v0 schema manually — items table without OTP columns, no settings table.
      // Include folder_id since schema.sql creates an index on it (runSchema uses IF NOT EXISTS).
      db.run(`CREATE TABLE IF NOT EXISTS items (
        id TEXT PRIMARY KEY,
        folder_id TEXT,
        title TEXT NOT NULL,
        username TEXT DEFAULT '',
        password_encrypted BLOB,
        url TEXT DEFAULT '',
        notes_encrypted BLOB,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        is_favorite INTEGER DEFAULT 0,
        sort_order INTEGER DEFAULT 0
      )`);
      db.run(
        "INSERT INTO items (id, title, created_at, updated_at) VALUES ('old-1', 'Old Item', 0, 0)",
      );
      // No schema_version setting — mimics pre-versioned database
    } finally {
      closeDatabase();
    }

    // Migrate — should detect version 0 and run full schema, then upgrade to v3
    migrateVaultDatabase(vault.id);

    // Verify the database is openable and has OTP columns
    openDatabaseForVault(vault.id);
    try {
      const db = getDatabase();

      // Verify the old item still exists
      const stmt = db.prepare('SELECT title FROM items WHERE id = ?');
      stmt.bind(['old-1']);
      expect(stmt.step()).toBe(true);
      const row = stmt.getAsObject() as { title: string };
      expect(row.title).toBe('Old Item');
      stmt.free();

      // Verify OTP columns exist on the old item
      const otpStmt = db.prepare(
        'SELECT otp_secret, otp_period, otp_digits, otp_algorithm FROM items WHERE id = ?',
      );
      otpStmt.bind(['old-1']);
      expect(otpStmt.step()).toBe(true);
      const otpRow = otpStmt.getAsObject() as {
        otp_secret: unknown;
        otp_period: number;
        otp_digits: number;
        otp_algorithm: string;
      };
      otpStmt.free();

      expect(otpRow.otp_secret).toBeNull();
      expect(otpRow.otp_period).toBe(30);
      expect(otpRow.otp_digits).toBe(6);
      expect(otpRow.otp_algorithm).toBe('SHA1');

      // Verify schema_version is set to 10
      const versionStmt = db.prepare("SELECT value FROM settings WHERE key = 'schema_version'");
      expect(versionStmt.step()).toBe(true);
      const versionRow = versionStmt.getAsObject() as { value: string };
      expect(parseInt(versionRow.value, 10)).toBe(10);
      versionStmt.free();
    } finally {
      closeDatabase();
    }
  });

  it('runSchema with explicit db parameter creates tables correctly', async () => {
    // Test the db-parameter overload of runSchema
    const { createDatabase } = await import('../../../src/main/database/connection');
    const db = createDatabase();

    runSchema(db);

    // Verify tables exist
    const tables = ['folders', 'items', 'tags', 'settings'];
    for (const table of tables) {
      const stmt = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?");
      stmt.bind([table]);
      const found = stmt.step();
      stmt.free();
      expect(found, `Table "${table}" should exist in explicit-db schema`).toBe(true);
    }

    db.close();
  });

  it('migrates a version-7 database to v8: adds url_match_mode with base_domain default (idempotent)', () => {
    const vault = createVaultMetadata({ name: 'Legacy v7' });

    // Simulate a version-7 database: items table without url_match_mode.
    openDatabaseForVault(vault.id);
    try {
      const db = getDatabase();
      db.run(`CREATE TABLE IF NOT EXISTS items (
        id TEXT PRIMARY KEY,
        folder_id TEXT,
        title TEXT NOT NULL,
        username TEXT DEFAULT '',
        password_encrypted BLOB,
        password_updated_at INTEGER,
        url TEXT DEFAULT '',
        notes_encrypted BLOB,
        emoji TEXT,
        cover_image TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        is_favorite INTEGER DEFAULT 0,
        sort_order INTEGER DEFAULT 0,
        otp_secret BLOB,
        otp_period INTEGER DEFAULT 30,
        otp_digits INTEGER DEFAULT 6,
        otp_algorithm TEXT DEFAULT 'SHA1'
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS folders (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        name TEXT NOT NULL,
        emoji TEXT,
        cover_image TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        sort_order INTEGER DEFAULT 0
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
      db.run(`INSERT INTO settings (key, value) VALUES ('schema_version', '7')`);
      db.run(
        "INSERT INTO items (id, title, url, created_at, updated_at) VALUES ('v7-item', 'V7 Item', 'https://example.com', 1, 2)",
      );
    } finally {
      closeDatabase();
    }

    migrateVaultDatabase(vault.id);
    // Idempotent: a second run must not fail or change the stored value.
    migrateVaultDatabase(vault.id);

    openDatabaseForVault(vault.id);
    try {
      const db = getDatabase();

      const versionStmt = db.prepare("SELECT value FROM settings WHERE key = 'schema_version'");
      expect(versionStmt.step()).toBe(true);
      expect(parseInt((versionStmt.getAsObject() as { value: string }).value, 10)).toBe(10);
      versionStmt.free();

      const stmt = db.prepare('SELECT title, url_match_mode FROM items WHERE id = ?');
      stmt.bind(['v7-item']);
      expect(stmt.step()).toBe(true);
      const row = stmt.getAsObject() as { title: string; url_match_mode: string };
      stmt.free();
      expect(row.title).toBe('V7 Item');
      expect(row.url_match_mode).toBe('base_domain');
    } finally {
      closeDatabase();
    }
  });

  it('migrates a version-3 database to v4: backfills password_updated_at and preserves existing data', () => {
    const vault = createVaultMetadata({ name: 'Legacy v3' });

    // Simulate a version-3 database: OTP columns present, but no
    // password_updated_at column and no v4 tables/settings defaults.
    openDatabaseForVault(vault.id);
    try {
      const db = getDatabase();
      db.run(`CREATE TABLE IF NOT EXISTS items (
        id TEXT PRIMARY KEY,
        folder_id TEXT,
        title TEXT NOT NULL,
        username TEXT DEFAULT '',
        password_encrypted BLOB,
        url TEXT DEFAULT '',
        notes_encrypted BLOB,
        emoji TEXT,
        cover_image TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        is_favorite INTEGER DEFAULT 0,
        sort_order INTEGER DEFAULT 0,
        otp_secret BLOB,
        otp_period INTEGER DEFAULT 30,
        otp_digits INTEGER DEFAULT 6,
        otp_algorithm TEXT DEFAULT 'SHA1'
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS folders (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        name TEXT NOT NULL,
        emoji TEXT,
        cover_image TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        sort_order INTEGER DEFAULT 0
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
      db.run(`INSERT INTO settings (key, value) VALUES ('schema_version', '3')`);
      // Item WITH a password: password_updated_at should backfill to updated_at (2000).
      db.run(
        "INSERT INTO items (id, title, password_encrypted, created_at, updated_at) VALUES ('v3-with-pw', 'Has Password', X'0102', 1000, 2000)",
      );
      // Item WITHOUT a password: password_updated_at should stay NULL.
      db.run(
        "INSERT INTO items (id, title, created_at, updated_at) VALUES ('v3-no-pw', 'No Password', 1000, 3000)",
      );
    } finally {
      closeDatabase();
    }

    migrateVaultDatabase(vault.id);
    // Idempotent: a second run must not change the backfilled values.
    migrateVaultDatabase(vault.id);

    openDatabaseForVault(vault.id);
    try {
      const db = getDatabase();

      // Schema version upgraded to 8
      const versionStmt = db.prepare("SELECT value FROM settings WHERE key = 'schema_version'");
      expect(versionStmt.step()).toBe(true);
      expect(parseInt((versionStmt.getAsObject() as { value: string }).value, 10)).toBe(10);
      versionStmt.free();

      // Existing data preserved; password_updated_at backfilled from updated_at
      const withPwStmt = db.prepare('SELECT title, password_updated_at FROM items WHERE id = ?');
      withPwStmt.bind(['v3-with-pw']);
      expect(withPwStmt.step()).toBe(true);
      const withPw = withPwStmt.getAsObject() as {
        title: string;
        password_updated_at: number;
      };
      withPwStmt.free();
      expect(withPw.title).toBe('Has Password');
      expect(withPw.password_updated_at).toBe(2000);

      // Item without a password keeps a NULL password_updated_at
      const noPwStmt = db.prepare('SELECT password_updated_at FROM items WHERE id = ?');
      noPwStmt.bind(['v3-no-pw']);
      expect(noPwStmt.step()).toBe(true);
      expect(
        (noPwStmt.getAsObject() as { password_updated_at: unknown }).password_updated_at,
      ).toBeNull();
      noPwStmt.free();

      // New v4 tables and indexes exist
      for (const name of [
        'item_password_history',
        'item_custom_fields',
        'idx_password_history_item',
        'idx_custom_fields_item',
      ]) {
        const stmt = db.prepare('SELECT name FROM sqlite_master WHERE name = ?');
        stmt.bind([name]);
        expect(stmt.step(), `"${name}" should exist after v4 migration`).toBe(true);
        stmt.free();
      }

      // New default settings were inserted
      const clipboardStmt = db.prepare(
        "SELECT value FROM settings WHERE key = 'clipboardAutoClearSeconds'",
      );
      expect(clipboardStmt.step()).toBe(true);
      expect((clipboardStmt.getAsObject() as { value: string }).value).toBe('45');
      clipboardStmt.free();

      const shortcutsStmt = db.prepare("SELECT value FROM settings WHERE key = 'globalShortcuts'");
      expect(shortcutsStmt.step()).toBe(true);
      expect((shortcutsStmt.getAsObject() as { value: string }).value).toBe('');
      shortcutsStmt.free();
    } finally {
      closeDatabase();
    }
  });
});
