import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { Database as SqlJsDatabase } from 'sql.js';
import { createTestDatabase, destroyTestDatabase } from '../../helpers/testDatabase';
import {
  clearPreUnlockAuditBuffer,
  flushPreUnlockAuditEvents,
  getPendingPreUnlockAuditEventCount,
  isValidAuditEventType,
  isValidAuditSeverity,
  isValidAuditSource,
  recordAuditEvent,
  recordPreUnlockAuditEvent,
  sanitizeAuditMetadata,
  sanitizeAuditSummary,
} from '@main/services/auditLogService';
import { AuditLogRepository } from '@main/database/repositories/AuditLogRepository';
import { SECURITY_AUDIT_LOG_CONFIG } from '@shared/constants';
import type { SecurityAuditEventType } from '@shared/types';

// ---------------------------------------------------------------------------
// Controllable connection mock: tests toggle open/active vault/db behaviour.
// ---------------------------------------------------------------------------
const mockState = vi.hoisted(() => ({
  db: null as SqlJsDatabase | null,
  open: false,
  activeVaultId: null as string | null,
  saveCalls: 0,
}));

vi.mock('@main/database/connection', () => ({
  getDatabase: () => mockState.db,
  getActiveVaultId: () => mockState.activeVaultId,
  isDatabaseOpen: () => mockState.open,
  saveDatabase: () => {
    mockState.saveCalls += 1;
  },
  initializeSqlJs: vi.fn().mockResolvedValue(undefined),
  closeDatabase: vi.fn(),
  openDatabase: vi.fn(),
}));

const repo = new AuditLogRepository();

describe('auditLogService', () => {
  let db: SqlJsDatabase;

  beforeAll(async () => {
    db = await createTestDatabase();
  });

  afterAll(() => {
    destroyTestDatabase();
  });

  beforeEach(() => {
    mockState.db = db;
    mockState.open = false;
    mockState.activeVaultId = null;
    mockState.saveCalls = 0;
    clearPreUnlockAuditBuffer();
    db.run('DELETE FROM security_audit_log');
  });

  describe('descriptor validators', () => {
    it('accepts only whitelisted severities, sources and event types', () => {
      expect(isValidAuditSeverity('info')).toBe(true);
      expect(isValidAuditSeverity('warning')).toBe(true);
      expect(isValidAuditSeverity('critical')).toBe(true);
      expect(isValidAuditSeverity('debug')).toBe(false);
      expect(isValidAuditSeverity(undefined)).toBe(false);

      expect(isValidAuditSource('desktop')).toBe(true);
      expect(isValidAuditSource('extension')).toBe(true);
      expect(isValidAuditSource('quick_picker')).toBe(true);
      expect(isValidAuditSource('system')).toBe(true);
      expect(isValidAuditSource('unknown')).toBe(false);

      expect(isValidAuditEventType('vault_unlocked')).toBe(true);
      expect(isValidAuditEventType('audit_log_cleared')).toBe(true);
      expect(isValidAuditEventType('keyfile_rotated')).toBe(true);
      expect(isValidAuditEventType('arbitrary_event')).toBe(false);
      expect(isValidAuditEventType('toString')).toBe(false);
      expect(isValidAuditEventType(null)).toBe(false);
    });
  });

  describe('sanitizeAuditMetadata (whitelist sanitizer)', () => {
    it('drops sensitive and unknown keys while keeping whitelisted metadata', () => {
      const result = sanitizeAuditMetadata({
        password: 'SuperSecret!123',
        secret: 'otp-secret',
        dek: 'raw-dek-bytes',
        kek: 'raw-kek-bytes',
        keyfilePath: 'C:\\Users\\me\\vault.spkey',
        notes: 'private note',
        otpSecret: 'JBSWY3DPEHPK3PXP',
        token: 'token-value',
        domain: 'example.com',
        format: 'csv',
        itemCount: 3,
      });

      expect(result).toEqual({
        domain: 'example.com',
        format: 'csv',
        itemCount: 3,
      });
      expect(result).not.toHaveProperty('password');
      expect(result).not.toHaveProperty('secret');
      expect(result).not.toHaveProperty('dek');
      expect(result).not.toHaveProperty('keyfilePath');
      expect(result).not.toHaveProperty('notes');
    });

    it('accepts every whitelisted key with supported primitive values', () => {
      const input = {
        domain: 'github.com',
        format: 'encrypted-json',
        scope: 'all',
        itemCount: 5,
        trigger: 'manual',
        failedAttempts: 2,
        reason: 'invalid_password',
        strategy: 'merge',
        keyHint: 'ABCD-EFGH',
        keyfileFingerprint: 'a1b2c3d4',
        retryAfterMs: 2000,
        skippedCount: 1,
      };
      expect(sanitizeAuditMetadata(input)).toEqual(input);
    });

    it('returns null for non-object, null, array or completely filtered input', () => {
      expect(sanitizeAuditMetadata(null)).toBeNull();
      expect(sanitizeAuditMetadata(undefined)).toBeNull();
      expect(sanitizeAuditMetadata('string')).toBeNull();
      expect(sanitizeAuditMetadata(42)).toBeNull();
      expect(sanitizeAuditMetadata(['domain'])).toBeNull();
      expect(sanitizeAuditMetadata({ password: 'x', secret: 'y' })).toBeNull();
      expect(sanitizeAuditMetadata({ domain: '   ' })).toBeNull();
    });

    it('drops unsupported value types and non-finite numbers', () => {
      const result = sanitizeAuditMetadata({
        domain: { nested: 'value' },
        itemCount: Number.NaN,
        failedAttempts: Number.POSITIVE_INFINITY,
        skippedCount: null,
        scope: undefined,
        reason: ['array'],
        trigger: true,
      });
      expect(result).toEqual({ trigger: true });
    });

    it('strips control characters and truncates strings to 128 chars', () => {
      const withControl = 'exa\u0000mple\n.com\u007F';
      expect(sanitizeAuditMetadata({ domain: withControl })).toEqual({ domain: 'example.com' });

      const long = 'a'.repeat(300);
      const result = sanitizeAuditMetadata({ domain: long });
      expect(result?.domain).toBe('a'.repeat(128));
      expect((result?.domain as string).length).toBe(128);
    });

    it('trims whitespace around string metadata values', () => {
      expect(sanitizeAuditMetadata({ reason: '  manual  ' })).toEqual({ reason: 'manual' });
    });

    it('never lets serialized metadata exceed MAX_METADATA_BYTES', () => {
      const big = 'x'.repeat(128);
      const result = sanitizeAuditMetadata({
        domain: big,
        format: big,
        scope: big,
        trigger: big,
        reason: big,
        strategy: big,
        keyHint: big,
        keyfileFingerprint: big,
        itemCount: 123,
        failedAttempts: 456,
        retryAfterMs: 789,
        skippedCount: 1,
      });
      expect(result).not.toBeNull();
      const bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
      expect(bytes).toBeLessThanOrEqual(SECURITY_AUDIT_LOG_CONFIG.MAX_METADATA_BYTES);
      // Each field individually is still capped at 128 chars.
      for (const value of Object.values(result ?? {})) {
        if (typeof value === 'string') expect(value.length).toBeLessThanOrEqual(128);
      }
    });
  });

  describe('sanitizeAuditSummary', () => {
    it('strips control characters and truncates to MAX_SUMMARY_LENGTH', () => {
      expect(sanitizeAuditSummary('Vault\u0000 unlocked\n')).toBe('Vault unlocked');
      const long = 's'.repeat(SECURITY_AUDIT_LOG_CONFIG.MAX_SUMMARY_LENGTH + 50);
      const cleaned = sanitizeAuditSummary(long);
      expect(cleaned.length).toBe(SECURITY_AUDIT_LOG_CONFIG.MAX_SUMMARY_LENGTH);
    });
  });

  describe('recordAuditEvent (best-effort)', () => {
    it('does not write and returns null while the database is closed', () => {
      mockState.open = false;
      const result = recordAuditEvent({
        eventType: 'vault_locked',
        severity: 'info',
        source: 'desktop',
      });
      expect(result).toBeNull();
      expect(db.exec('SELECT COUNT(*) FROM security_audit_log')[0].values[0][0]).toBe(0);
    });

    it('persists sanitized events into the open database', () => {
      mockState.open = true;
      const inserted = recordAuditEvent({
        eventType: 'recovery_key_generated',
        severity: 'warning',
        source: 'desktop',
        metadata: { keyHint: 'ABCD-EFGH', password: 'must-be-dropped' },
        createdAt: 1_234,
      });
      expect(inserted).not.toBeNull();
      expect(inserted?.summary).toBe('Recovery key generated');
      expect(inserted?.metadata).toEqual({ keyHint: 'ABCD-EFGH' });
      expect(inserted?.createdAt).toBe(1_234);

      const result = repo.query();
      expect(result.total).toBe(1);
      expect(result.events[0]).toEqual(inserted);
    });

    it('uses a custom sanitized summary when provided', () => {
      mockState.open = true;
      const inserted = recordAuditEvent({
        eventType: 'vault_locked',
        severity: 'info',
        source: 'system',
        summary: '  Locked by OS\u0000  ',
        metadata: { reason: 'os_lock_screen' },
      });
      expect(inserted?.summary).toBe('Locked by OS');
      expect(inserted?.source).toBe('system');
    });

    it('rejects invalid descriptors without inserting', () => {
      mockState.open = true;
      const badSeverity = recordAuditEvent({
        eventType: 'vault_locked',
        severity: 'verbose' as never,
        source: 'desktop',
      });
      const badType = recordAuditEvent({
        eventType: 'not_an_event' as SecurityAuditEventType,
        severity: 'info',
        source: 'desktop',
      });
      const badSource = recordAuditEvent({
        eventType: 'vault_locked',
        severity: 'info',
        source: 'web' as never,
      });
      expect(badSeverity).toBeNull();
      expect(badType).toBeNull();
      expect(badSource).toBeNull();
      expect(repo.query().total).toBe(0);
    });

    it('never throws when the underlying repository fails', () => {
      mockState.open = true;
      mockState.db = {
        run: () => {
          throw new Error('simulated sqlite failure');
        },
      } as unknown as SqlJsDatabase;

      expect(() =>
        recordAuditEvent({
          eventType: 'vault_locked',
          severity: 'info',
          source: 'desktop',
        }),
      ).not.toThrow();
      expect(
        recordAuditEvent({
          eventType: 'vault_locked',
          severity: 'info',
          source: 'desktop',
        }),
      ).toBeNull();
    });
  });

  describe('RAM pre-unlock buffer', () => {
    it('ignores empty vault ids and invalid events', () => {
      recordPreUnlockAuditEvent('', {
        eventType: 'unlock_failed',
        severity: 'warning',
        source: 'desktop',
      });
      recordPreUnlockAuditEvent('vault-1', {
        eventType: 'not_real' as SecurityAuditEventType,
        severity: 'warning',
        source: 'desktop',
      });
      expect(getPendingPreUnlockAuditEventCount('')).toBe(0);
      expect(getPendingPreUnlockAuditEventCount('vault-1')).toBe(0);
    });

    it('caps the buffer at MAX_PRE_UNLOCK_BUFFER (50) per vault, dropping oldest', () => {
      for (let i = 1; i <= 55; i++) {
        recordPreUnlockAuditEvent('vault-1', {
          eventType: 'unlock_failed',
          severity: 'warning',
          source: 'desktop',
          summary: `failed-${i}`,
          metadata: { failedAttempts: i, password: `secret-${i}` },
          createdAt: 1_000 + i,
        });
      }
      expect(getPendingPreUnlockAuditEventCount('vault-1')).toBe(
        SECURITY_AUDIT_LOG_CONFIG.MAX_PRE_UNLOCK_BUFFER,
      );

      // A second vault keeps its own independent buffer.
      recordPreUnlockAuditEvent('vault-2', {
        eventType: 'unlock_failed',
        severity: 'warning',
        source: 'desktop',
        summary: 'other-vault',
      });
      expect(getPendingPreUnlockAuditEventCount('vault-2')).toBe(1);

      mockState.open = true;
      mockState.activeVaultId = 'vault-1';
      const flushed = flushPreUnlockAuditEvents('vault-1');
      expect(flushed).toBe(50);
      expect(getPendingPreUnlockAuditEventCount('vault-1')).toBe(0);
      expect(getPendingPreUnlockAuditEventCount('vault-2')).toBe(1);

      const events = repo.query({ limit: 500 }).events;
      const failedEvents = events.filter((e) => e.eventType === 'unlock_failed');
      expect(failedEvents).toHaveLength(50);
      // Oldest 5 (failed-1..failed-5) were dropped; newest 50 remain.
      const summaries = failedEvents.map((e) => e.summary);
      expect(summaries).toContain('failed-55');
      expect(summaries).toContain('failed-6');
      expect(summaries).not.toContain('failed-5');
      expect(summaries).not.toContain('failed-1');
      // Sanitizer still applies to buffered events.
      for (const event of failedEvents) {
        expect(event.metadata).not.toHaveProperty('password');
      }
    });

    it('does not flush while the database is closed or another vault is active', () => {
      recordPreUnlockAuditEvent('vault-1', {
        eventType: 'unlock_failed',
        severity: 'warning',
        source: 'desktop',
        summary: 'pending',
      });

      mockState.open = false;
      mockState.activeVaultId = 'vault-1';
      expect(flushPreUnlockAuditEvents('vault-1')).toBe(0);
      expect(getPendingPreUnlockAuditEventCount('vault-1')).toBe(1);

      mockState.open = true;
      mockState.activeVaultId = 'vault-2';
      expect(flushPreUnlockAuditEvents('vault-1')).toBe(0);
      expect(getPendingPreUnlockAuditEventCount('vault-1')).toBe(1);
      expect(repo.query().total).toBe(0);
    });

    it('flushes queued events plus vault_unlocked, saves the DB, and clears the buffer', () => {
      recordPreUnlockAuditEvent('vault-1', {
        eventType: 'unlock_failed',
        severity: 'warning',
        source: 'desktop',
        metadata: { failedAttempts: 1, reason: 'invalid_password', secret: 'drop-me' },
        createdAt: 1_000,
      });
      recordPreUnlockAuditEvent('vault-1', {
        eventType: 'unlock_throttled',
        severity: 'critical',
        source: 'desktop',
        metadata: { failedAttempts: 4, retryAfterMs: 2000 },
        createdAt: 1_001,
      });

      mockState.open = true;
      mockState.activeVaultId = 'vault-1';
      mockState.saveCalls = 0;

      const flushed = flushPreUnlockAuditEvents('vault-1', { trigger: 'password', password: 'x' });
      expect(flushed).toBe(2);
      expect(getPendingPreUnlockAuditEventCount('vault-1')).toBe(0);
      expect(mockState.saveCalls).toBe(1);

      const result = repo.query({ limit: 10 });
      expect(result.total).toBe(3);
      // Newest first: vault_unlocked, unlock_throttled, unlock_failed
      expect(result.events[0].eventType).toBe('vault_unlocked');
      expect(result.events[0].severity).toBe('info');
      expect(result.events[0].source).toBe('desktop');
      expect(result.events[0].metadata).toEqual({ trigger: 'password' });

      expect(result.events[1].eventType).toBe('unlock_throttled');
      expect(result.events[1].severity).toBe('critical');
      expect(result.events[1].metadata).toEqual({ failedAttempts: 4, retryAfterMs: 2000 });

      expect(result.events[2].eventType).toBe('unlock_failed');
      expect(result.events[2].severity).toBe('warning');
      expect(result.events[2].metadata).toEqual({
        failedAttempts: 1,
        reason: 'invalid_password',
      });
      expect(JSON.stringify(result.events[2].metadata)).not.toContain('drop-me');
    });

    it('does not flush one vault buffer into another vault database', () => {
      recordPreUnlockAuditEvent('vault-2', {
        eventType: 'unlock_failed',
        severity: 'warning',
        source: 'desktop',
      });
      mockState.open = true;
      mockState.activeVaultId = 'vault-1';
      expect(flushPreUnlockAuditEvents('vault-2')).toBe(0);
      expect(repo.query().total).toBe(0);
      expect(getPendingPreUnlockAuditEventCount('vault-2')).toBe(1);
    });

    it('never throws if the flush fails (best-effort)', () => {
      recordPreUnlockAuditEvent('vault-1', {
        eventType: 'unlock_failed',
        severity: 'warning',
        source: 'desktop',
      });
      mockState.open = true;
      mockState.activeVaultId = 'vault-1';
      mockState.db = {
        run: () => {
          throw new Error('simulated flush failure');
        },
      } as unknown as SqlJsDatabase;

      expect(() => flushPreUnlockAuditEvents('vault-1')).not.toThrow();
      expect(flushPreUnlockAuditEvents('vault-1')).toBe(0);
      // Buffer is retained when the transaction could not be started/committed.
      expect(getPendingPreUnlockAuditEventCount('vault-1')).toBe(1);
    });

    it('clearPreUnlockAuditBuffer wipes every vault buffer (before-quit)', () => {
      recordPreUnlockAuditEvent('vault-1', {
        eventType: 'unlock_failed',
        severity: 'warning',
        source: 'desktop',
      });
      recordPreUnlockAuditEvent('vault-2', {
        eventType: 'unlock_throttled',
        severity: 'critical',
        source: 'desktop',
      });
      expect(getPendingPreUnlockAuditEventCount('vault-1')).toBe(1);
      expect(getPendingPreUnlockAuditEventCount('vault-2')).toBe(1);

      clearPreUnlockAuditBuffer();

      expect(getPendingPreUnlockAuditEventCount('vault-1')).toBe(0);
      expect(getPendingPreUnlockAuditEventCount('vault-2')).toBe(0);
      expect(repo.query().total).toBe(0);
    });
  });
});
