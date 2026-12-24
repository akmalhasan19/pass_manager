import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { Database as SqlJsDatabase } from 'sql.js';
import { createTestDatabase, destroyTestDatabase } from '../../helpers/testDatabase';
import { AuditLogRepository } from '@main/database/repositories/AuditLogRepository';
import { runMigrations } from '@main/database/migrations';
import { SECURITY_AUDIT_LOG_CONFIG } from '@shared/constants';
import type { SecurityAuditEvent } from '@shared/types';

// ---------------------------------------------------------------------------
// Mock the connection module so the repository (and migrations) use our
// in-memory test database.
// ---------------------------------------------------------------------------
const { getTestDb, setTestDb } = vi.hoisted(() => {
  let db: SqlJsDatabase | null = null;
  return {
    getTestDb: () => db,
    setTestDb: (d: SqlJsDatabase | null) => {
      db = d;
    },
  };
});

vi.mock('@main/database/connection', () => ({
  getDatabase: () => getTestDb(),
  initializeSqlJs: vi.fn().mockResolvedValue(undefined),
  isDatabaseOpen: () => true,
  saveDatabase: vi.fn(),
  closeDatabase: vi.fn(),
  openDatabase: vi.fn(),
}));

function makeEvent(overrides: Partial<SecurityAuditEvent> = {}): SecurityAuditEvent {
  return {
    id: '',
    eventType: 'vault_unlocked',
    severity: 'info',
    source: 'desktop',
    summary: 'Vault unlocked',
    metadata: null,
    createdAt: 1_000,
    ...overrides,
  };
}

describe('AuditLogRepository', () => {
  let db: SqlJsDatabase;
  const repo = new AuditLogRepository();

  beforeAll(async () => {
    db = await createTestDatabase();
    setTestDb(db);
  });

  afterAll(() => {
    setTestDb(null);
    destroyTestDatabase();
  });

  beforeEach(() => {
    db.run('DELETE FROM security_audit_log');
  });

  describe('insert & query', () => {
    it('inserts a row, assigns a missing id, and round-trips metadata', () => {
      const inserted = repo.insert(
        makeEvent({
          eventType: 'vault_exported',
          severity: 'warning',
          source: 'desktop',
          summary: 'Vault exported',
          metadata: { format: 'csv', scope: 'all', itemCount: 12 },
          createdAt: 5_000,
        }),
      );
      expect(inserted.id).toBeTruthy();

      const result = repo.query();
      expect(result.total).toBe(1);
      expect(result.events).toEqual([inserted]);
      expect(result.events[0].metadata).toEqual({ format: 'csv', scope: 'all', itemCount: 12 });
    });

    it('keeps a provided id and stores null metadata as null', () => {
      repo.insert(makeEvent({ id: 'fixed-id', metadata: null, createdAt: 10 }));
      const result = repo.query({ eventType: 'vault_unlocked' });
      expect(result.total).toBe(1);
      expect(result.events[0].id).toBe('fixed-id');
      expect(result.events[0].metadata).toBeNull();
    });

    it('returns events ordered newest-first (created_at DESC)', () => {
      repo.insert(makeEvent({ id: 'a', summary: 'first', createdAt: 100 }));
      repo.insert(makeEvent({ id: 'b', summary: 'second', createdAt: 200 }));
      repo.insert(makeEvent({ id: 'c', summary: 'third', createdAt: 300 }));

      const result = repo.query();
      expect(result.total).toBe(3);
      expect(result.events.map((e) => e.id)).toEqual(['c', 'b', 'a']);
    });

    it('breaks created_at ties using insertion order (newest rowid first)', () => {
      repo.insert(makeEvent({ id: 'older-tie', createdAt: 500 }));
      repo.insert(makeEvent({ id: 'newer-tie', createdAt: 500 }));
      const result = repo.query();
      expect(result.events.map((e) => e.id)).toEqual(['newer-tie', 'older-tie']);
    });
  });

  describe('ring-buffer pruning', () => {
    it('prunes older entries so at most MAX_ENTRIES rows are retained', () => {
      const overflow = 5;
      const total = SECURITY_AUDIT_LOG_CONFIG.MAX_ENTRIES + overflow;
      for (let i = 0; i < total; i++) {
        repo.insert(makeEvent({ id: `evt-${i}`, summary: `event-${i}`, createdAt: 1_000 + i }));
      }

      const result = repo.query({ limit: SECURITY_AUDIT_LOG_CONFIG.MAX_ENTRIES });
      expect(result.total).toBe(SECURITY_AUDIT_LOG_CONFIG.MAX_ENTRIES);
      expect(result.events).toHaveLength(SECURITY_AUDIT_LOG_CONFIG.MAX_ENTRIES);
      // The newest overflow count was kept...
      expect(result.events[0].id).toBe(`evt-${total - 1}`);
      // ...and the oldest `overflow` entries were dropped.
      expect(result.events[result.events.length - 1].id).toBe(`evt-${overflow}`);

      const rawCount = db.exec('SELECT COUNT(*) FROM security_audit_log');
      expect(Number(rawCount[0].values[0][0])).toBe(SECURITY_AUDIT_LOG_CONFIG.MAX_ENTRIES);
    });

    it('does not prune when below the limit', () => {
      for (let i = 0; i < 10; i++) {
        repo.insert(makeEvent({ id: `small-${i}`, createdAt: i }));
      }
      expect(repo.query().total).toBe(10);
    });
  });

  describe('query filters, search & pagination', () => {
    beforeEach(() => {
      repo.insert(
        makeEvent({
          id: 'e1',
          eventType: 'vault_locked',
          severity: 'info',
          source: 'system',
          summary: 'Vault locked',
          metadata: { reason: 'os_lock_screen' },
          createdAt: 100,
        }),
      );
      repo.insert(
        makeEvent({
          id: 'e2',
          eventType: 'vault_exported',
          severity: 'warning',
          source: 'desktop',
          summary: 'Vault exported',
          metadata: { format: 'json-plain', domain: 'Example.COM' },
          createdAt: 200,
        }),
      );
      repo.insert(
        makeEvent({
          id: 'e3',
          eventType: 'unlock_throttled',
          severity: 'critical',
          source: 'desktop',
          summary: 'Vault unlock throttled',
          metadata: { failedAttempts: 4, retryAfterMs: 2000 },
          createdAt: 300,
        }),
      );
      repo.insert(
        makeEvent({
          id: 'e4',
          eventType: 'extension_credential_read',
          severity: 'info',
          source: 'extension',
          summary: 'Credential read by browser extension',
          metadata: { domain: 'github.com' },
          createdAt: 400,
        }),
      );
    });

    it('filters by severity', () => {
      const critical = repo.query({ severity: 'critical' });
      expect(critical.total).toBe(1);
      expect(critical.events.map((e) => e.id)).toEqual(['e3']);

      const warning = repo.query({ severity: 'warning' });
      expect(warning.events.map((e) => e.id)).toEqual(['e2']);
    });

    it('filters by source', () => {
      const extension = repo.query({ source: 'extension' });
      expect(extension.total).toBe(1);
      expect(extension.events[0].id).toBe('e4');

      const system = repo.query({ source: 'system' });
      expect(system.events.map((e) => e.id)).toEqual(['e1']);
    });

    it('filters by eventType', () => {
      const exported = repo.query({ eventType: 'vault_exported' });
      expect(exported.total).toBe(1);
      expect(exported.events[0].id).toBe('e2');
    });

    it('combines filters with AND semantics', () => {
      const none = repo.query({ severity: 'critical', source: 'extension' });
      expect(none.total).toBe(0);
      expect(none.events).toEqual([]);

      const match = repo.query({ severity: 'info', source: 'extension' });
      expect(match.events.map((e) => e.id)).toEqual(['e4']);
    });

    it('searches summary and metadata_json as case-insensitive substrings', () => {
      const bySummary = repo.query({ search: 'THROTTLED' });
      expect(bySummary.events.map((e) => e.id)).toEqual(['e3']);

      const byMetadata = repo.query({ search: 'os_lock_screen' });
      expect(byMetadata.events.map((e) => e.id)).toEqual(['e1']);

      const byMetadataLower = repo.query({ search: 'example.com' });
      expect(byMetadataLower.events.map((e) => e.id)).toEqual(['e2']);

      const noMatch = repo.query({ search: 'nonexistent-token' });
      expect(noMatch.total).toBe(0);
      expect(noMatch.events).toEqual([]);
    });

    it('treats whitespace-only search as no search', () => {
      expect(repo.query({ search: '   ' }).total).toBe(4);
    });

    it('paginates with limit and offset while reporting the filtered total', () => {
      const page1 = repo.query({ limit: 2, offset: 0 });
      expect(page1.total).toBe(4);
      expect(page1.events.map((e) => e.id)).toEqual(['e4', 'e3']);

      const page2 = repo.query({ limit: 2, offset: 2 });
      expect(page2.total).toBe(4);
      expect(page2.events.map((e) => e.id)).toEqual(['e2', 'e1']);

      const beyond = repo.query({ limit: 2, offset: 10 });
      expect(beyond.total).toBe(4);
      expect(beyond.events).toEqual([]);
    });

    it('clamps limit and offset to safe bounds', () => {
      // limit 0 -> clamped to 1 row
      expect(repo.query({ limit: 0 }).events).toHaveLength(1);
      // negative limit -> clamped to 1 row
      expect(repo.query({ limit: -10 }).events).toHaveLength(1);
      // huge limit -> clamped to MAX_ENTRIES (not a problem here with 4 rows)
      expect(repo.query({ limit: 999_999 }).events).toHaveLength(4);
      // negative offset -> clamped to 0
      expect(repo.query({ offset: -5 }).events.map((e) => e.id)).toEqual(['e4', 'e3', 'e2', 'e1']);
    });

    it('treats non-finite limit/offset as defaults', () => {
      expect(repo.query({ limit: Number.NaN, offset: Number.NaN }).events).toHaveLength(4);
    });
  });

  describe('clearAll', () => {
    it('deletes every audit log row', () => {
      repo.insert(makeEvent({ createdAt: 1 }));
      repo.insert(makeEvent({ createdAt: 2 }));
      expect(repo.query().total).toBe(2);

      repo.clearAll();

      expect(repo.query().total).toBe(0);
      expect(repo.query().events).toEqual([]);
    });
  });

  describe('v6 -> v7 migration idempotency', () => {
    it('creates table and indexes when upgrading a v6 database', () => {
      db.run('DROP TABLE IF EXISTS security_audit_log');
      db.run("DELETE FROM settings WHERE key = 'schema_version'");
      db.run("INSERT INTO settings (key, value) VALUES ('schema_version', '6')");

      runMigrations(db);

      const tables = db.exec(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'security_audit_log'",
      );
      expect(tables).toHaveLength(1);
      expect(tables[0].values[0][0]).toBe('security_audit_log');

      const indexes = db.exec(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_security_audit_log_created', 'idx_security_audit_log_type') ORDER BY name",
      );
      expect(indexes[0].values.map((row) => row[0])).toEqual([
        'idx_security_audit_log_created',
        'idx_security_audit_log_type',
      ]);

      const version = db.exec("SELECT value FROM settings WHERE key = 'schema_version'");
      expect(version[0].values[0][0]).toBe('10');
    });

    it('re-running the v7 migration is idempotent and preserves existing rows', () => {
      db.run('DROP TABLE IF EXISTS security_audit_log');
      db.run("DELETE FROM settings WHERE key = 'schema_version'");
      db.run("INSERT INTO settings (key, value) VALUES ('schema_version', '6')");
      runMigrations(db);

      // Insert an audit row after the first migration.
      repo.insert(makeEvent({ id: 'keep-me', summary: 'Preserved event', createdAt: 42 }));

      // Force the migration block to run a second time.
      db.run("UPDATE settings SET value = '6' WHERE key = 'schema_version'");
      expect(() => runMigrations(db)).not.toThrow();

      const result = repo.query();
      expect(result.total).toBe(1);
      expect(result.events[0].id).toBe('keep-me');
      expect(result.events[0].summary).toBe('Preserved event');

      const version = db.exec("SELECT value FROM settings WHERE key = 'schema_version'");
      expect(version[0].values[0][0]).toBe('10');
    });
  });
});
