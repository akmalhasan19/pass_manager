/**
 * Local Usage Tracking Service (v0.16.0)
 *
 * Records `last_used_at` / `use_count` per item when the user copies a
 * credential, uses the Quick Picker, or the browser extension fetches a
 * credential. Data never leaves the device (it lives in the encrypted vault).
 *
 * Design:
 * - Updates are buffered in RAM (`pendingUpdates`) and flushed to SQLite in
 *   one transaction with a single `saveDatabase()` (debounced 2s).
 * - A per-item dedup window (10s) makes "copy username + copy password" within
 *   one login count as a single use.
 * - Respects the `trackItemUsage` privacy setting (read from the vault DB).
 * - `clearUsageTrackingState()` drops timers and maps on lock.
 * - Only item IDs and counters are held in RAM — never secrets.
 */

import { USAGE_TRACKING_CONFIG } from '../../shared/constants';
import { logger } from '../../shared/logger';
import { getDatabase, isDatabaseOpen, saveDatabase } from '../database/connection';
import { ItemRepository } from '../database/repositories/ItemRepository';
import { resetIndexedUsage, updateIndexedItemUsage } from './searchIndexService';

export type UsageSource = 'desktop' | 'quick_picker' | 'extension';

interface PendingUsage {
  count: number;
  lastUsedAt: number;
}

const itemRepo = new ItemRepository();

const pendingUpdates = new Map<string, PendingUsage>();
const lastRecordedByItem = new Map<string, number>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function isTrackingEnabled(): boolean {
  try {
    const db = getDatabase();
    const stmt = db.prepare('SELECT value FROM settings WHERE key = ?');
    try {
      stmt.bind(['trackItemUsage']);
      if (!stmt.step()) return USAGE_TRACKING_CONFIG.DEFAULT_ENABLED;
      const row = stmt.getAsObject() as { value?: unknown };
      return row.value !== 'false';
    } finally {
      stmt.free();
    }
  } catch {
    return false;
  }
}

function scheduleFlush(): void {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = setTimeout(() => {
    flushTimer = null;
    try {
      flushUsageUpdates();
    } catch (error) {
      logger.warn('Usage tracking flush failed', {
        cause: error instanceof Error ? error.message : String(error),
      });
    }
  }, USAGE_TRACKING_CONFIG.FLUSH_DEBOUNCE_MS);
  // Never keep the process alive just for a usage flush.
  if (typeof flushTimer === 'object' && flushTimer && 'unref' in flushTimer) {
    flushTimer.unref();
  }
}

/**
 * Records one usage of an item. Silent no-op when the vault is locked,
 * tracking is disabled, the id is empty, or within the dedup window.
 *
 * @returns true when the usage was buffered.
 */
export function recordItemUsage(itemId: string, _source: UsageSource): boolean {
  if (!itemId || typeof itemId !== 'string') return false;
  if (!isDatabaseOpen()) return false;
  if (!isTrackingEnabled()) return false;

  const now = Date.now();
  const last = lastRecordedByItem.get(itemId);
  if (last !== undefined && now - last < USAGE_TRACKING_CONFIG.DEDUP_WINDOW_MS) {
    return false;
  }
  lastRecordedByItem.set(itemId, now);

  const pending = pendingUpdates.get(itemId);
  if (pending) {
    pending.count += 1;
    pending.lastUsedAt = now;
  } else {
    pendingUpdates.set(itemId, { count: 1, lastUsedAt: now });
  }

  scheduleFlush();
  return true;
}

/**
 * Persists buffered usage in one SQLite transaction and one `saveDatabase()`.
 * Updates the in-memory search index without a full rebuild.
 *
 * @returns number of items flushed.
 */
export function flushUsageUpdates(): number {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (pendingUpdates.size === 0) return 0;
  if (!isDatabaseOpen()) {
    pendingUpdates.clear();
    return 0;
  }

  const entries = Array.from(pendingUpdates.entries()).map(([itemId, value]) => ({
    itemId,
    count: value.count,
    lastUsedAt: value.lastUsedAt,
  }));
  pendingUpdates.clear();

  const db = getDatabase();
  let inTransaction = false;
  try {
    db.run('BEGIN TRANSACTION');
    inTransaction = true;
    itemRepo.batchIncrementUsage(entries);
    db.run('COMMIT');
    inTransaction = false;
  } catch (error) {
    if (inTransaction) {
      try {
        db.run('ROLLBACK');
      } catch {
        // Ignore rollback errors; the original error is rethrown below.
      }
    }
    throw error;
  }

  saveDatabase();

  for (const entry of entries) {
    updateIndexedItemUsage(entry.itemId, entry.lastUsedAt, entry.count);
  }

  return entries.length;
}

/**
 * Resets all usage history (DB + RAM + search index) and persists the result.
 */
export function resetUsageHistory(): void {
  pendingUpdates.clear();
  lastRecordedByItem.clear();
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (!isDatabaseOpen()) return;
  itemRepo.resetAllUsage();
  saveDatabase();
  resetIndexedUsage();
}

/** Drops timers and buffers (called on lock after a final flush). */
export function clearUsageTrackingState(): void {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  pendingUpdates.clear();
  lastRecordedByItem.clear();
}

/** Flush pending usage, then clear all state. Safe to call at any time. */
export function flushAndClearUsageTracking(): void {
  try {
    flushUsageUpdates();
  } catch (error) {
    logger.warn('Usage tracking final flush failed', {
      cause: error instanceof Error ? error.message : String(error),
    });
  } finally {
    clearUsageTrackingState();
  }
}
