import { ipcMain } from 'electron';
import { IPC_CHANNELS } from '../../shared/ipcChannels';
import { SECURITY_AUDIT_LOG_CONFIG } from '../../shared/constants';
import { logger } from '../../shared/logger';
import type { AuditLogQueryOptions, AuditLogQueryResult } from '../../shared/types';
import { isDatabaseOpen, saveDatabase } from '../database/connection';
import { AuditLogRepository } from '../database/repositories/AuditLogRepository';
import {
  isValidAuditEventType,
  isValidAuditSeverity,
  isValidAuditSource,
  recordAuditEvent,
} from '../services/auditLogService';

const auditRepo = new AuditLogRepository();

function parseQueryOptions(raw: unknown): { options?: AuditLogQueryOptions; error?: string } {
  if (raw === undefined || raw === null) {
    return { options: {} };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'Invalid audit log query options.' };
  }
  const input = raw as Record<string, unknown>;
  const options: AuditLogQueryOptions = {};

  if (input.severity !== undefined && input.severity !== null) {
    if (!isValidAuditSeverity(input.severity)) {
      return { error: 'Invalid severity filter.' };
    }
    options.severity = input.severity;
  }

  if (input.source !== undefined && input.source !== null) {
    if (!isValidAuditSource(input.source)) {
      return { error: 'Invalid source filter.' };
    }
    options.source = input.source;
  }

  if (input.eventType !== undefined && input.eventType !== null) {
    if (!isValidAuditEventType(input.eventType)) {
      return { error: 'Invalid event type filter.' };
    }
    options.eventType = input.eventType;
  }

  if (typeof input.search === 'string') {
    options.search = input.search.slice(0, 200);
  }

  if (input.limit !== undefined && input.limit !== null) {
    if (typeof input.limit !== 'number' || !Number.isFinite(input.limit)) {
      return { error: 'Invalid limit.' };
    }
    options.limit = Math.min(
      Math.max(Math.floor(input.limit), 1),
      SECURITY_AUDIT_LOG_CONFIG.MAX_ENTRIES,
    );
  }

  if (input.offset !== undefined && input.offset !== null) {
    if (typeof input.offset !== 'number' || !Number.isFinite(input.offset)) {
      return { error: 'Invalid offset.' };
    }
    options.offset = Math.max(Math.floor(input.offset), 0);
  }

  return { options };
}

/**
 * Registers audit-log IPC handlers (`audit:getEvents`, `audit:clear`).
 *
 * SECURITY: Query options are validated and whitelisted before reaching the
 * repository; all SQL remains parameterized. Clearing the log then records a
 * single `audit_log_cleared` warning event and persists the database.
 */
export function registerAuditHandlers(): void {
  ipcMain.handle(
    IPC_CHANNELS.AUDIT_GET_EVENTS,
    (
      _event,
      rawOptions: unknown,
    ): { success: boolean; data?: AuditLogQueryResult; error?: string } => {
      try {
        if (!isDatabaseOpen()) {
          return { success: false, error: 'Database is not open.' };
        }
        const { options, error } = parseQueryOptions(rawOptions);
        if (error || !options) {
          return { success: false, error: error ?? 'Invalid audit log query options.' };
        }
        const data = auditRepo.query(options);
        return { success: true, data };
      } catch (err) {
        logger.warn('Failed to query audit log', {
          cause: err instanceof Error ? err.message : String(err),
        });
        return {
          success: false,
          error: err instanceof Error ? err.message : 'Failed to query audit log.',
        };
      }
    },
  );

  ipcMain.handle(IPC_CHANNELS.AUDIT_CLEAR, (): { success: boolean; error?: string } => {
    try {
      if (!isDatabaseOpen()) {
        return { success: false, error: 'Database is not open.' };
      }
      auditRepo.clearAll();
      recordAuditEvent({
        eventType: 'audit_log_cleared',
        severity: 'warning',
        source: 'desktop',
      });
      saveDatabase();
      return { success: true };
    } catch (err) {
      logger.warn('Failed to clear audit log', {
        cause: err instanceof Error ? err.message : String(err),
      });
      return {
        success: false,
        error: err instanceof Error ? err.message : 'Failed to clear audit log.',
      };
    }
  });
}
