import { nanoid } from 'nanoid';
import { SECURITY_AUDIT_LOG_CONFIG } from '../../shared/constants';
import { logger } from '../../shared/logger';
import type {
  AuditEventSeverity,
  AuditEventSource,
  SecurityAuditEvent,
  SecurityAuditEventType,
} from '../../shared/types';
import {
  getDatabase,
  getActiveVaultId,
  isDatabaseOpen,
  saveDatabase,
} from '../database/connection';
import { AuditLogRepository } from '../database/repositories/AuditLogRepository';

/**
 * Vault Security & Activity Audit Log service.
 *
 * SECURITY:
 * - Metadata is filtered through an explicit whitelist; any key outside the
 *   whitelist is dropped silently. Passwords, OTP secrets, notes, DEK/KEK,
 *   and keyfile paths are therefore structurally impossible to persist.
 * - Events that occur while the vault is locked (unlock_failed,
 *   unlock_throttled) live only in a RAM buffer per vault and are flushed
 *   into the encrypted database once the vault is unlocked.
 * - All operations are best-effort: failures are logged as warnings and never
 *   propagate to the primary user operation.
 */

const ALLOWED_METADATA_KEYS = [
  'domain',
  'format',
  'scope',
  'itemCount',
  'trigger',
  'failedAttempts',
  'reason',
  'strategy',
  'keyHint',
  'keyfileFingerprint',
  'retryAfterMs',
  'skippedCount',
  'clientLabel',
  'browser',
  'keyFingerprint',
  'breachedCount',
  'restoreMode',
  'itemId',
  'mergedCount',
  'transferredCount',
  'transferMode',
  'targetVaultId',
  'sourceVaultId',
  'revisionId',
  'syncOutcome',
  'remoteHost',
  'attachmentCount',
  'fieldType',
  'retryAttempt',
] as const;

const MAX_METADATA_STRING_LENGTH = 128;

const VALID_SEVERITIES: readonly AuditEventSeverity[] = ['info', 'warning', 'critical'];
const VALID_SOURCES: readonly AuditEventSource[] = [
  'desktop',
  'extension',
  'quick_picker',
  'system',
];

export function isValidAuditSeverity(value: unknown): value is AuditEventSeverity {
  return typeof value === 'string' && (VALID_SEVERITIES as readonly string[]).includes(value);
}

export function isValidAuditSource(value: unknown): value is AuditEventSource {
  return typeof value === 'string' && (VALID_SOURCES as readonly string[]).includes(value);
}

export function isValidAuditEventType(value: unknown): value is SecurityAuditEventType {
  return (
    typeof value === 'string' && Object.prototype.hasOwnProperty.call(DEFAULT_SUMMARIES, value)
  );
}

const DEFAULT_SUMMARIES: Record<SecurityAuditEventType, string> = {
  vault_unlocked: 'Vault unlocked',
  vault_locked: 'Vault locked',
  unlock_failed: 'Vault unlock failed',
  unlock_throttled: 'Vault unlock throttled',
  master_password_changed: 'Master password changed',
  recovery_key_generated: 'Recovery key generated',
  recovery_key_used: 'Vault recovered with recovery key',
  keyfile_enabled: 'Keyfile enabled',
  keyfile_rotated: 'Keyfile rotated',
  keyfile_removed: 'Keyfile removed',
  vault_exported: 'Vault exported',
  bulk_otp_exported: 'Bulk OTP codes exported',
  bulk_otp_imported: 'Bulk OTP accounts imported',
  sync_conflict_resolved: 'Sync conflict resolved',
  vault_restored: 'Vault restored from backup',
  snapshot_restored: 'Vault snapshot restored',
  snapshot_verify_failed: 'Vault snapshot verification failed',
  vault_converted_portable: 'Vault converted to portable',
  extension_credential_read: 'Credential read by browser extension',
  extension_item_created: 'Item created via browser extension',
  extension_item_updated: 'Item updated via browser extension',
  extension_paired: 'Browser extension paired',
  extension_pairing_rejected: 'Browser extension pairing rejected',
  extension_revoked: 'Browser extension access revoked',
  extension_card_read: 'Card details read by browser extension',
  extension_custom_field_copied: 'Custom field copied via browser extension',
  hibp_breach_check_completed: 'Breached password check completed',
  items_merged: 'Duplicate items merged',
  items_transferred_out: 'Items transferred to another vault',
  items_transferred_in: 'Items transferred from another vault',
  usage_stats_reset: 'Usage statistics reset',
  audit_log_cleared: 'Audit log cleared',
  item_revision_restored: 'Item revision restored',
  item_revisions_cleared: 'Item revisions cleared',
  webdav_config_updated: 'WebDAV sync configuration updated',
  webdav_sync_completed: 'WebDAV sync completed',
  webdav_sync_conflict: 'WebDAV sync conflict detected',
  webdav_sync_failed: 'WebDAV sync failed',
  webdav_sync_retried: 'WebDAV pending sync recovered by auto-retry',
  webdav_vault_connected: 'Vault connected from WebDAV',
};

/**
 * Default severity per event type (v0.16.0). Callers may pass an explicit
 * severity; this map supplies the documented default (`info`) for the
 * cross-vault transfer and usage-reset events when none is valid.
 */
export const DEFAULT_AUDIT_EVENT_SEVERITIES: Partial<
  Record<SecurityAuditEventType, AuditEventSeverity>
> = {
  items_transferred_out: 'info',
  items_transferred_in: 'info',
  usage_stats_reset: 'info',
  item_revision_restored: 'info',
  item_revisions_cleared: 'warning',
  webdav_config_updated: 'info',
  webdav_sync_completed: 'info',
  webdav_sync_conflict: 'warning',
  webdav_sync_failed: 'warning',
  webdav_sync_retried: 'info',
  webdav_vault_connected: 'info',
};

export interface RecordAuditEventInput {
  eventType: SecurityAuditEventType;
  severity: AuditEventSeverity;
  source: AuditEventSource;
  /** Optional custom summary; defaults to a generic non-sensitive label. */
  summary?: string;
  metadata?: Record<string, unknown> | null;
  createdAt?: number;
}

interface SanitizedEventFields {
  eventType: SecurityAuditEventType;
  severity: AuditEventSeverity;
  source: AuditEventSource;
  summary: string;
  metadata: Record<string, string | number | boolean> | null;
  createdAt: number;
}

type PendingAuditEvent = SanitizedEventFields;

/** RAM-only per-vault buffer for events recorded while the vault is locked. */
const pendingPreUnlockEvents = new Map<string, PendingAuditEvent[]>();

const auditRepo = new AuditLogRepository();

function stripControlChars(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001F\u007F]/g, '');
}

/** Truncates and strips control characters from a summary. */
export function sanitizeAuditSummary(summary: string): string {
  return stripControlChars(summary).trim().slice(0, SECURITY_AUDIT_LOG_CONFIG.MAX_SUMMARY_LENGTH);
}

function sanitizeMetadataString(value: string): string {
  return stripControlChars(value).trim().slice(0, MAX_METADATA_STRING_LENGTH);
}

/**
 * Filters audit metadata through the explicit key whitelist.
 *
 * - Unknown keys are dropped silently.
 * - Strings are stripped of control characters and truncated to 128 chars.
 * - Non-finite numbers and unsupported value types are dropped.
 * - The serialized JSON never exceeds `SECURITY_AUDIT_LOG_CONFIG.MAX_METADATA_BYTES`.
 */
export function sanitizeAuditMetadata(
  input: unknown,
): Record<string, string | number | boolean> | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return null;
  }
  const source = input as Record<string, unknown>;
  const result: Record<string, string | number | boolean> = {};

  for (const key of ALLOWED_METADATA_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(source, key)) continue;
    const raw = source[key];

    let clean: string | number | boolean;
    if (typeof raw === 'string') {
      clean = sanitizeMetadataString(raw);
      if (clean.length === 0) continue;
    } else if (typeof raw === 'number') {
      if (!Number.isFinite(raw)) continue;
      clean = raw;
    } else if (typeof raw === 'boolean') {
      clean = raw;
    } else {
      continue;
    }

    const candidate = { ...result, [key]: clean };
    if (
      Buffer.byteLength(JSON.stringify(candidate), 'utf8') >
      SECURITY_AUDIT_LOG_CONFIG.MAX_METADATA_BYTES
    ) {
      continue;
    }
    result[key] = clean;
  }

  return Object.keys(result).length > 0 ? result : null;
}

function buildSanitizedEvent(input: RecordAuditEventInput): SanitizedEventFields | null {
  const severity: AuditEventSeverity | undefined =
    input && typeof input === 'object' && isValidAuditSeverity(input.severity)
      ? input.severity
      : input && typeof input === 'object' && isValidAuditEventType(input.eventType)
        ? DEFAULT_AUDIT_EVENT_SEVERITIES[input.eventType]
        : undefined;
  if (
    !input ||
    typeof input !== 'object' ||
    !isValidAuditEventType(input.eventType) ||
    !severity ||
    !isValidAuditSource(input.source)
  ) {
    logger.warn('Audit event rejected: invalid event descriptor', {
      eventType: typeof input?.eventType === 'string' ? input.eventType.slice(0, 64) : 'unknown',
    });
    return null;
  }

  const summary = sanitizeAuditSummary(
    typeof input.summary === 'string' && input.summary.trim().length > 0
      ? input.summary
      : DEFAULT_SUMMARIES[input.eventType],
  );

  return {
    eventType: input.eventType,
    severity,
    source: input.source,
    summary,
    metadata: sanitizeAuditMetadata(input.metadata),
    createdAt:
      typeof input.createdAt === 'number' && Number.isFinite(input.createdAt)
        ? input.createdAt
        : Date.now(),
  };
}

/**
 * Records an audit event into the currently open vault database.
 *
 * Best-effort: never throws. Returns the inserted event, or null when the
 * event was dropped or could not be persisted.
 */
export function recordAuditEvent(input: RecordAuditEventInput): SecurityAuditEvent | null {
  try {
    if (!isDatabaseOpen()) {
      return null;
    }
    const fields = buildSanitizedEvent(input);
    if (!fields) return null;

    const event: SecurityAuditEvent = { id: nanoid(), ...fields };
    return auditRepo.insert(event);
  } catch (error) {
    logger.warn('Failed to record audit event', {
      eventType: typeof input?.eventType === 'string' ? input.eventType.slice(0, 64) : 'unknown',
      cause: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Buffers an audit event in RAM for a vault that is currently locked.
 * Keeps at most `SECURITY_AUDIT_LOG_CONFIG.MAX_PRE_UNLOCK_BUFFER` events
 * per vault (oldest dropped first). Never throws.
 */
export function recordPreUnlockAuditEvent(vaultId: string, input: RecordAuditEventInput): void {
  try {
    if (typeof vaultId !== 'string' || vaultId.length === 0) return;
    const fields = buildSanitizedEvent(input);
    if (!fields) return;

    const queue = pendingPreUnlockEvents.get(vaultId) ?? [];
    queue.push(fields);
    while (queue.length > SECURITY_AUDIT_LOG_CONFIG.MAX_PRE_UNLOCK_BUFFER) {
      queue.shift();
    }
    pendingPreUnlockEvents.set(vaultId, queue);
  } catch (error) {
    logger.warn('Failed to buffer pre-unlock audit event', {
      cause: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Flushes the RAM pre-unlock buffer for `vaultId` into the now-open vault
 * database inside a single transaction, then records `vault_unlocked` and
 * persists the database.
 *
 * Best-effort: if the database is not open or belongs to another vault, the
 * buffer is retained and 0 is returned. Never throws.
 */
export function flushPreUnlockAuditEvents(
  vaultId: string,
  unlockMetadata?: Record<string, unknown> | null,
): number {
  const pending = pendingPreUnlockEvents.get(vaultId) ?? [];
  try {
    if (!isDatabaseOpen() || getActiveVaultId() !== vaultId) {
      return 0;
    }

    const unlockedFields = buildSanitizedEvent({
      eventType: 'vault_unlocked',
      severity: 'info',
      source: 'desktop',
      metadata: unlockMetadata ?? null,
      createdAt: Date.now(),
    });
    if (!unlockedFields) return 0;

    const db = getDatabase();
    db.run('BEGIN TRANSACTION');
    try {
      for (const pendingEvent of pending) {
        auditRepo.insert({ id: nanoid(), ...pendingEvent });
      }
      auditRepo.insert({ id: nanoid(), ...unlockedFields });
      db.run('COMMIT');
    } catch (txError) {
      try {
        db.run('ROLLBACK');
      } catch {
        // Transaction may already have ended; surface the original error.
      }
      throw txError;
    }

    pendingPreUnlockEvents.delete(vaultId);

    try {
      saveDatabase();
    } catch (saveError) {
      logger.warn('Failed to persist audit log after unlock flush', {
        vaultId,
        cause: saveError instanceof Error ? saveError.message : String(saveError),
      });
    }

    return pending.length;
  } catch (error) {
    logger.warn('Failed to flush pre-unlock audit events', {
      vaultId,
      cause: error instanceof Error ? error.message : String(error),
    });
    return 0;
  }
}

/** Clears the RAM pre-unlock buffer (called on `before-quit`). */
export function clearPreUnlockAuditBuffer(): void {
  pendingPreUnlockEvents.clear();
}

/** Number of buffered pre-unlock events for a vault (diagnostics/tests). */
export function getPendingPreUnlockAuditEventCount(vaultId: string): number {
  return pendingPreUnlockEvents.get(vaultId)?.length ?? 0;
}
