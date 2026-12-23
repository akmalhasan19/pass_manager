import { ipcMain } from 'electron';
import { IPC_CHANNELS } from '../../shared/ipcChannels';
import { HIBP_CACHE_KEY, USAGE_TRACKING_CONFIG } from '../../shared/constants';
import type {
  BreachCheckReport,
  BreachedPasswordEntry,
  DuplicateMergeRequest,
  DuplicateMergeResult,
  Item,
  PersistedBreachCache,
  PersistedBreachEntry,
} from '../../shared/types';
import { ItemRepository } from '../database/repositories/ItemRepository';
import { CustomFieldRepository } from '../database/repositories/CustomFieldRepository';
import { getDatabase, isDatabaseOpen, saveDatabase } from '../database/connection';
import { getMasterKey } from './authHandlers';
import { decryptString } from '../crypto/encryption';
import {
  analyzeHealth,
  isExpiryFieldCandidate,
  type DecryptedExpiryFieldInput,
} from '../crypto/passwordHealth';
import { secureClear, secureClearString } from '../../shared/secureMemory';
import { checkVaultBreaches, HIBP_NETWORK_UNAVAILABLE } from '../services/hibpService';
import { recordAuditEvent } from '../services/auditLogService';
import { recordVaultActivity } from '../services/autoLockService';
import { upsertIndexedItem, removeIndexedItem } from '../services/searchIndexService';
import {
  buildDuplicateMergePreview,
  executeDuplicateMerge,
} from '../services/duplicateMergeService';

const itemRepo = new ItemRepository();
const customFieldRepo = new CustomFieldRepository();

let breachCheckInProgress = false;

// ---------------------------------------------------------------------------
// Persistent HIBP breach cache (v0.13.0 Fase 2)
// Stored in the encrypted SPDB `settings` table under HIBP_CACHE_KEY. Never
// contains plaintext passwords or SHA-1 hashes — only itemId, breachCount and
// a passwordUpdatedAt snapshot for auto-invalidation.
// ---------------------------------------------------------------------------

function writeBreachCacheValue(cache: PersistedBreachCache): void {
  const db = getDatabase();
  if (!db) return;
  db.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', [
    HIBP_CACHE_KEY,
    JSON.stringify(cache),
  ]);
  saveDatabase();
}

function readSettingsRawValue(key: string): string | null {
  const db = getDatabase();
  if (!db) return null;
  const stmt = db.prepare('SELECT value FROM settings WHERE key = ?');
  try {
    stmt.bind([key]);
    if (!stmt.step()) return null;
    const row = stmt.getAsObject() as { value?: unknown };
    return typeof row.value === 'string' ? row.value : null;
  } finally {
    stmt.free();
  }
}

/** Reads `dormantAccountDays` from settings (clamped), falling back to the default. */
function readDormantAccountDays(): number {
  const raw = readSettingsRawValue('dormantAccountDays');
  const parsed = raw === null ? NaN : Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return USAGE_TRACKING_CONFIG.DEFAULT_DORMANT_DAYS;
  }
  return Math.min(
    USAGE_TRACKING_CONFIG.MAX_DORMANT_DAYS,
    Math.max(USAGE_TRACKING_CONFIG.MIN_DORMANT_DAYS, parsed),
  );
}

function isValidPersistedEntry(value: unknown): value is PersistedBreachEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.breachCount === 'number' &&
    Number.isFinite(entry.breachCount) &&
    entry.breachCount > 0 &&
    typeof entry.passwordUpdatedAt === 'number' &&
    Number.isFinite(entry.passwordUpdatedAt)
  );
}

/**
 * Persists a breach report into the encrypted `settings` table. Only items
 * flagged as breached are stored, with a snapshot of
 * `item.passwordUpdatedAt ?? item.updatedAt` for later invalidation.
 */
export function writeBreachCache(report: BreachCheckReport, items: Item[]): void {
  const itemById = new Map(items.map((item) => [item.id, item]));
  const breachedItems: Record<string, PersistedBreachEntry> = {};

  for (const entry of report.breachedItems) {
    if (!entry || typeof entry.itemId !== 'string' || entry.breachCount <= 0) continue;
    const item = itemById.get(entry.itemId);
    if (!item) continue;
    breachedItems[entry.itemId] = {
      breachCount: entry.breachCount,
      passwordUpdatedAt: item.passwordUpdatedAt ?? item.updatedAt,
    };
  }

  writeBreachCacheValue({
    version: 1,
    checkedAt: report.checkedAt,
    totalChecked: report.totalChecked,
    failedCount: report.failedCount,
    breachedItems,
  });
}

/**
 * Reads the persisted HIBP breach cache, validates each entry against the
 * current item list (drops deleted/trashed items and entries whose password
 * changed since the check), and lazily prunes stale entries from the DB.
 * Returns `null` when no valid cache exists.
 */
export function readAndValidateBreachCache(items: Item[]): BreachCheckReport | null {
  const raw = readSettingsRawValue(HIBP_CACHE_KEY);
  if (!raw) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

  const cache = parsed as Partial<PersistedBreachCache>;
  if (cache.version !== 1) return null;
  if (typeof cache.checkedAt !== 'number' || !Number.isFinite(cache.checkedAt)) return null;
  if (typeof cache.totalChecked !== 'number' || !Number.isFinite(cache.totalChecked)) return null;
  if (typeof cache.failedCount !== 'number' || !Number.isFinite(cache.failedCount)) return null;
  if (
    !cache.breachedItems ||
    typeof cache.breachedItems !== 'object' ||
    Array.isArray(cache.breachedItems)
  ) {
    return null;
  }

  const itemById = new Map(items.map((item) => [item.id, item]));
  const validEntries: Record<string, PersistedBreachEntry> = {};
  const breachedList: BreachedPasswordEntry[] = [];
  let pruned = false;

  for (const [itemId, entry] of Object.entries(cache.breachedItems)) {
    if (!isValidPersistedEntry(entry)) {
      pruned = true;
      continue;
    }
    const item = itemById.get(itemId);
    if (!item) {
      pruned = true;
      continue;
    }
    const currentSnapshot = item.passwordUpdatedAt ?? item.updatedAt;
    if (currentSnapshot !== entry.passwordUpdatedAt) {
      pruned = true;
      continue;
    }
    validEntries[itemId] = entry;
    breachedList.push({
      itemId,
      title: item.title,
      breachCount: entry.breachCount,
    });
  }

  if (pruned) {
    try {
      writeBreachCacheValue({
        version: 1,
        checkedAt: cache.checkedAt,
        totalChecked: cache.totalChecked,
        failedCount: cache.failedCount,
        breachedItems: validEntries,
      });
    } catch {
      // Lazy prune is best-effort; the validated report is still returned.
    }
  }

  return {
    checkedAt: cache.checkedAt,
    totalChecked: cache.totalChecked,
    breachedCount: breachedList.length,
    breachedItems: breachedList,
    failedCount: cache.failedCount,
  };
}

export function registerHealthHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.HEALTH_ANALYZE, (_event, { oldDays }: { oldDays?: number } = {}) => {
    try {
      if (!isDatabaseOpen()) {
        return { success: false, error: 'Database is not open.' };
      }

      const key = getMasterKey();
      if (!key) {
        return { success: false, error: 'No master key available. Unlock first.' };
      }

      const items = itemRepo.getAll();
      const passwords = new Map<string, string>();
      const customDateFields: DecryptedExpiryFieldInput[] = [];
      const expiryFieldBuffers: Buffer[] = [];

      try {
        for (const item of items) {
          if (item.passwordEncrypted) {
            try {
              const passwordBuf = Buffer.from(item.passwordEncrypted);
              const decrypted = decryptString(passwordBuf, key);
              passwords.set(item.id, decrypted);
            } catch {
              // Skip items that can't be decrypted
            }
          }
        }

        // v0.9.0 Fase 1: expiry scan terarah — hanya field 'date'/'text' yang
        // dibaca dari DB; baris 'hidden' TIDAK PERNAH disentuh. Di antara
        // kandidat tersebut, hanya yang labelnya kandidat expiry yang didekripsi.
        const candidateFields = customFieldRepo.getAllByFieldTypes(['date', 'text']);
        for (const field of candidateFields) {
          if (!isExpiryFieldCandidate(field.fieldType, field.label)) continue;
          try {
            const valueBuf = Buffer.from(field.valueEncrypted);
            expiryFieldBuffers.push(valueBuf);
            const value = decryptString(valueBuf, key);
            customDateFields.push({ itemId: field.itemId, fieldLabel: field.label, value });
          } catch {
            // Skip fields that can't be decrypted
          }
        }

        const report = analyzeHealth(items, passwords, {
          oldDays,
          customDateFields,
          dormantDays: readDormantAccountDays(),
        });

        return { success: true, data: report };
      } finally {
        // SECURITY: Wipe sensitive material before leaving scope.
        // JavaScript strings are immutable, so complete memory wipe cannot be
        // guaranteed, but clearing references (and ciphertext buffers) ensures
        // no plaintext is held longer than necessary.
        for (const [, value] of passwords) {
          secureClearString(value);
        }
        passwords.clear();
        for (const field of customDateFields) {
          secureClearString(field.value);
        }
        for (const buf of expiryFieldBuffers) {
          secureClear(buf);
        }
      }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  });

  ipcMain.handle(IPC_CHANNELS.HEALTH_CHECK_BREACHES, async (event) => {
    if (breachCheckInProgress) {
      return { success: false, error: 'Breach check already in progress.' };
    }

    breachCheckInProgress = true;
    try {
      if (!isDatabaseOpen()) {
        return { success: false, error: 'Database is not open.' };
      }

      const key = getMasterKey();
      if (!key) {
        return { success: false, error: 'No master key available. Unlock first.' };
      }

      const items = itemRepo.getAll();

      const report = await checkVaultBreaches(items, key, (progress) => {
        try {
          if (!event.sender.isDestroyed()) {
            event.sender.send(IPC_CHANNELS.HEALTH_BREACH_PROGRESS, progress);
          }
        } catch {
          // Renderer window may have closed mid-check; the audit result is
          // still returned to the original caller via the invoke response.
        }
      });

      // Persist results unless every prefix failed (offline/partial outage).
      if (report.failedCount < report.totalChecked) {
        try {
          writeBreachCache(report, items);
        } catch {
          // Cache persistence is best-effort; the check result is still returned.
        }
      }

      recordAuditEvent({
        eventType: 'hibp_breach_check_completed',
        severity: 'info',
        source: 'desktop',
        metadata: {
          itemCount: report.totalChecked,
          breachedCount: report.breachedCount,
        },
      });

      return { success: true, data: report };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      if (message === HIBP_NETWORK_UNAVAILABLE) {
        return { success: false, error: HIBP_NETWORK_UNAVAILABLE };
      }
      return { success: false, error: message };
    } finally {
      breachCheckInProgress = false;
    }
  });

  ipcMain.handle(IPC_CHANNELS.HEALTH_GET_CACHED_BREACHES, () => {
    try {
      if (!isDatabaseOpen()) {
        return { success: false, error: 'Database is not open.' };
      }
      const items = itemRepo.getAll();
      return { success: true, data: readAndValidateBreachCache(items) };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  });

  ipcMain.handle(IPC_CHANNELS.HEALTH_CLEAR_CACHED_BREACHES, () => {
    try {
      if (!isDatabaseOpen()) {
        return { success: false, error: 'Database is not open.' };
      }
      const db = getDatabase();
      if (!db) {
        return { success: false, error: 'Database not available.' };
      }
      db.run('DELETE FROM settings WHERE key = ?', [HIBP_CACHE_KEY]);
      saveDatabase();
      return { success: true };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  });

  ipcMain.handle(
    IPC_CHANNELS.HEALTH_PREVIEW_DUPLICATE_MERGE,
    (_event, { itemIds }: { itemIds: string[] } = { itemIds: [] }) => {
      try {
        if (!isDatabaseOpen()) {
          return { success: false, error: 'Database is not open.' };
        }
        const key = getMasterKey();
        if (!key) {
          return { success: false, error: 'No master key available. Unlock first.' };
        }
        const preview = buildDuplicateMergePreview(itemIds, key);
        return { success: true, data: preview };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error',
        };
      }
    },
  );

  ipcMain.handle(IPC_CHANNELS.HEALTH_MERGE_DUPLICATES, (_event, request: DuplicateMergeRequest) => {
    try {
      if (!isDatabaseOpen()) {
        return { success: false, error: 'Database is not open.' };
      }
      const key = getMasterKey();
      if (!key) {
        return { success: false, error: 'No master key available. Unlock first.' };
      }
      const result: DuplicateMergeResult = executeDuplicateMerge(request, key);

      saveDatabase();

      try {
        for (const mergedId of result.trashedItemIds) {
          removeIndexedItem(mergedId);
        }
        upsertIndexedItem(result.primaryItemId, key);
      } catch {
        // Best-effort search index refresh; repository search stays correct.
      }

      recordVaultActivity('desktop');

      try {
        // Prune stale HIBP cache entries for the removed/changed items.
        readAndValidateBreachCache(itemRepo.getAll());
      } catch {
        // Cache prune is best-effort and must never fail the merge.
      }

      recordAuditEvent({
        eventType: 'items_merged',
        severity: 'info',
        source: 'desktop',
        metadata: { itemId: result.primaryItemId, mergedCount: result.mergedCount },
      });

      return { success: true, data: result };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  });
}
