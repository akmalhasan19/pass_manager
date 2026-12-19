import { nanoid } from 'nanoid';
import { getDatabase } from '../connection';
import { SECURITY_AUDIT_LOG_CONFIG } from '../../../shared/constants';
import type {
  AuditEventSeverity,
  AuditEventSource,
  AuditLogQueryOptions,
  AuditLogQueryResult,
  SecurityAuditEvent,
  SecurityAuditEventType,
} from '../../../shared/types';

/**
 * Repository for the encrypted Vault Security & Activity Audit Log
 * (`security_audit_log`).
 *
 * SECURITY:
 * - Lives entirely inside the encrypted SPDB file; nothing is written to disk
 *   outside the vault database.
 * - All SQL uses parameterized placeholders. Only metadata-whitelisted values
 *   (sanitized by `auditLogService`) are ever stored here.
 * - Bounded ring buffer: at most `SECURITY_AUDIT_LOG_CONFIG.MAX_ENTRIES`
 *   (500) rows are retained; older rows are pruned on every insert.
 */
export class AuditLogRepository {
  /**
   * Inserts one audit event and prunes the ring buffer to the newest
   * `SECURITY_AUDIT_LOG_CONFIG.MAX_ENTRIES` rows.
   */
  insert(event: SecurityAuditEvent): SecurityAuditEvent {
    const db = getDatabase();
    const id = event.id || nanoid();
    const metadataJson = event.metadata ? JSON.stringify(event.metadata) : null;

    db.run(
      `INSERT INTO security_audit_log
        (id, event_type, severity, source, summary, metadata_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        event.eventType,
        event.severity,
        event.source,
        event.summary,
        metadataJson,
        event.createdAt,
      ],
    );

    db.run(
      `DELETE FROM security_audit_log
       WHERE id NOT IN (
         SELECT id FROM security_audit_log
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?
       )`,
      [SECURITY_AUDIT_LOG_CONFIG.MAX_ENTRIES],
    );

    return { ...event, id };
  }

  /**
   * Queries events ordered newest-first with optional filters, substring
   * search on `summary`/`metadata_json`, and offset pagination.
   */
  query(options: AuditLogQueryOptions = {}): AuditLogQueryResult {
    const db = getDatabase();

    const clauses: string[] = [];
    const params: unknown[] = [];

    if (options.severity) {
      clauses.push('severity = ?');
      params.push(options.severity);
    }
    if (options.source) {
      clauses.push('source = ?');
      params.push(options.source);
    }
    if (options.eventType) {
      clauses.push('event_type = ?');
      params.push(options.eventType);
    }
    if (typeof options.search === 'string' && options.search.trim().length > 0) {
      const needle = options.search.trim();
      clauses.push(
        "(instr(lower(summary), lower(?)) > 0 OR instr(lower(COALESCE(metadata_json, '')), lower(?)) > 0)",
      );
      params.push(needle, needle);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';

    const rawLimit =
      typeof options.limit === 'number' && Number.isFinite(options.limit)
        ? Math.floor(options.limit)
        : SECURITY_AUDIT_LOG_CONFIG.DEFAULT_QUERY_LIMIT;
    const limit = Math.min(Math.max(rawLimit, 1), SECURITY_AUDIT_LOG_CONFIG.MAX_ENTRIES);
    const rawOffset =
      typeof options.offset === 'number' && Number.isFinite(options.offset)
        ? Math.floor(options.offset)
        : 0;
    const offset = Math.max(rawOffset, 0);

    const countStmt = db.prepare(`SELECT COUNT(*) AS total FROM security_audit_log ${where}`);
    countStmt.bind(params);
    let total = 0;
    if (countStmt.step()) {
      const row = countStmt.getAsObject() as { total?: number };
      total = Number(row.total) || 0;
    }
    countStmt.free();

    const stmt = db.prepare(
      `SELECT id, event_type, severity, source, summary, metadata_json, created_at
       FROM security_audit_log
       ${where}
       ORDER BY created_at DESC, rowid DESC
       LIMIT ? OFFSET ?`,
    );
    stmt.bind([...params, limit, offset]);

    const events: SecurityAuditEvent[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject() as Record<string, unknown>;
      events.push(this.rowToEvent(row));
    }
    stmt.free();

    return { events, total };
  }

  /** Deletes every row from the audit log. */
  clearAll(): void {
    const db = getDatabase();
    db.run('DELETE FROM security_audit_log');
  }

  private rowToEvent(row: Record<string, unknown>): SecurityAuditEvent {
    let metadata: Record<string, string | number | boolean> | null = null;
    if (typeof row.metadata_json === 'string' && row.metadata_json.length > 0) {
      try {
        const parsed = JSON.parse(row.metadata_json) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          metadata = parsed as Record<string, string | number | boolean>;
        }
      } catch {
        metadata = null;
      }
    }

    return {
      id: row.id as string,
      eventType: row.event_type as SecurityAuditEventType,
      severity: row.severity as AuditEventSeverity,
      source: row.source as AuditEventSource,
      summary: row.summary as string,
      metadata,
      createdAt: Number(row.created_at) || 0,
    };
  }
}
