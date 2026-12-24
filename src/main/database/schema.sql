-- SecurePass Manager Database Schema
-- Compatible with sql.js (SQLite compiled to WebAssembly)

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- Folders (hierarchical, self-referencing)
CREATE TABLE IF NOT EXISTS folders (
    id TEXT PRIMARY KEY,
    parent_id TEXT REFERENCES folders(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    emoji TEXT,
    cover_image TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    sort_order INTEGER DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_folders_parent ON folders(parent_id);

-- Password Items
CREATE TABLE IF NOT EXISTS items (
    id TEXT PRIMARY KEY,
    folder_id TEXT REFERENCES folders(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    username TEXT DEFAULT '',
    password_encrypted BLOB,
    password_updated_at INTEGER,
    url TEXT DEFAULT '',
    url_match_mode TEXT NOT NULL DEFAULT 'base_domain'
        CHECK (url_match_mode IN ('base_domain', 'host', 'host_port', 'exact', 'never')),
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
    otp_algorithm TEXT DEFAULT 'SHA1',
    last_used_at INTEGER,
    use_count INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_items_folder ON items(folder_id);
CREATE INDEX IF NOT EXISTS idx_items_favorite ON items(is_favorite);
-- idx_items_last_used is created by the v8 -> v9 migration AFTER the additive
-- last_used_at column exists, so legacy databases (schema_version 0 with an
-- old items table) are not broken by schema.sql before the ALTER TABLE runs.

-- Password History (encrypted previous passwords per item)
CREATE TABLE IF NOT EXISTS item_password_history (
    id TEXT PRIMARY KEY,
    item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    password_encrypted BLOB NOT NULL,
    changed_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_password_history_item ON item_password_history(item_id, changed_at DESC);

-- Item-Level Encrypted Revision History (Schema v10, capped ring buffer per item)
CREATE TABLE IF NOT EXISTS item_revisions (
    id TEXT PRIMARY KEY,
    item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    snapshot_encrypted BLOB NOT NULL,
    changed_fields TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT 'edit'
        CHECK (reason IN ('edit', 'restore', 'merge', 'duplicate')),
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_item_revisions_item
    ON item_revisions(item_id, created_at DESC);

-- Encrypted Custom Fields (Notion-like properties per item)
CREATE TABLE IF NOT EXISTS item_custom_fields (
    id TEXT PRIMARY KEY,
    item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    label TEXT NOT NULL,
    field_type TEXT NOT NULL DEFAULT 'text' CHECK (field_type IN ('text', 'hidden', 'url', 'date')),
    value_encrypted BLOB NOT NULL,
    sort_order INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_custom_fields_item ON item_custom_fields(item_id, sort_order ASC);

-- Tags
CREATE TABLE IF NOT EXISTS tags (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    color TEXT DEFAULT '#6366f1'
);

-- Item-Tag relationship (many-to-many)
CREATE TABLE IF NOT EXISTS item_tags (
    item_id TEXT REFERENCES items(id) ON DELETE CASCADE,
    tag_id TEXT REFERENCES tags(id) ON DELETE CASCADE,
    PRIMARY KEY (item_id, tag_id)
);

CREATE INDEX IF NOT EXISTS idx_item_tags_item ON item_tags(item_id);
CREATE INDEX IF NOT EXISTS idx_item_tags_tag ON item_tags(tag_id);

-- File Attachments
CREATE TABLE IF NOT EXISTS attachments (
    id TEXT PRIMARY KEY,
    item_id TEXT REFERENCES items(id) ON DELETE CASCADE,
    folder_id TEXT REFERENCES folders(id) ON DELETE CASCADE,
    file_name TEXT NOT NULL,
    mime_type TEXT,
    file_size INTEGER,
    storage_path TEXT NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_attachments_item ON attachments(item_id);

-- Trash / Recycle Bin
CREATE TABLE IF NOT EXISTS trash (
    id TEXT PRIMARY KEY,
    original_type TEXT NOT NULL CHECK (original_type IN ('folder', 'item')),
    original_id TEXT NOT NULL,
    original_parent_id TEXT,
    data_encrypted BLOB,
    deleted_at INTEGER NOT NULL
);

-- Vault Security & Activity Audit Log (Schema v7, metadata-only, capped ring buffer)
CREATE TABLE IF NOT EXISTS security_audit_log (
    id TEXT PRIMARY KEY,
    event_type TEXT NOT NULL,
    severity TEXT NOT NULL DEFAULT 'info' CHECK (severity IN ('info', 'warning', 'critical')),
    source TEXT NOT NULL DEFAULT 'desktop' CHECK (source IN ('desktop', 'extension', 'quick_picker', 'system')),
    summary TEXT NOT NULL,
    metadata_json TEXT,
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_security_audit_log_created ON security_audit_log(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_security_audit_log_type ON security_audit_log(event_type);

-- App Settings
CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

-- Schema version for migrations
CREATE TABLE IF NOT EXISTS schema_version (
    version INTEGER PRIMARY KEY,
    applied_at INTEGER NOT NULL
);

-- Default settings
INSERT OR IGNORE INTO settings (key, value) VALUES ('auto_lock_time', '300000');
INSERT OR IGNORE INTO settings (key, value) VALUES ('theme', 'system');
INSERT OR IGNORE INTO settings (key, value) VALUES ('default_password_length', '20');
INSERT OR IGNORE INTO settings (key, value) VALUES ('default_password_uppercase', 'true');
INSERT OR IGNORE INTO settings (key, value) VALUES ('default_password_lowercase', 'true');
INSERT OR IGNORE INTO settings (key, value) VALUES ('default_password_numbers', 'true');
INSERT OR IGNORE INTO settings (key, value) VALUES ('default_password_symbols', 'true');
INSERT OR IGNORE INTO settings (key, value) VALUES ('default_password_exclude_ambiguous', 'true');
INSERT OR IGNORE INTO settings (key, value) VALUES ('trash_auto_purge_days', '30');
INSERT OR IGNORE INTO settings (key, value) VALUES ('clipboardAutoClearSeconds', '45');
INSERT OR IGNORE INTO settings (key, value) VALUES ('globalShortcuts', '');
INSERT OR IGNORE INTO settings (key, value) VALUES ('autoBackupEnabled', 'true');
INSERT OR IGNORE INTO settings (key, value) VALUES ('autoBackupFrequency', 'daily');
INSERT OR IGNORE INTO settings (key, value) VALUES ('autoBackupMaxSnapshots', '7');
INSERT OR IGNORE INTO settings (key, value) VALUES ('autoBackupDir', '');
INSERT OR IGNORE INTO settings (key, value) VALUES ('searchIncludeNotes', 'true');
INSERT OR IGNORE INTO settings (key, value) VALUES ('searchIncludeCustomFields', 'true');
INSERT OR IGNORE INTO settings (key, value) VALUES ('closeToTray', 'true');
INSERT OR IGNORE INTO settings (key, value) VALUES ('startMinimized', 'false');
INSERT OR IGNORE INTO settings (key, value) VALUES ('launchAtStartup', 'false');
INSERT OR IGNORE INTO settings (key, value) VALUES ('defaultGeneratorMode', 'password');
INSERT OR IGNORE INTO settings (key, value) VALUES ('defaultPassphraseWords', '5');
INSERT OR IGNORE INTO settings (key, value) VALUES ('defaultPassphraseSeparator', '-');
INSERT OR IGNORE INTO settings (key, value) VALUES ('defaultPassphraseCapitalize', 'true');
INSERT OR IGNORE INTO settings (key, value) VALUES ('defaultPassphraseIncludeNumber', 'true');
INSERT OR IGNORE INTO settings (key, value) VALUES ('trackItemUsage', 'true');
INSERT OR IGNORE INTO settings (key, value) VALUES ('dormantAccountDays', '365');
INSERT OR IGNORE INTO settings (key, value) VALUES ('itemRevisionsEnabled', 'true');
INSERT OR IGNORE INTO settings (key, value) VALUES ('schema_version', '10');


