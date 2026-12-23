import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import type { Database as SqlJsDatabase } from 'sql.js';
import { createTestDatabase, destroyTestDatabase } from '../../helpers/testDatabase';

const connState = vi.hoisted(() => ({
  db: null as SqlJsDatabase | null,
  open: true,
  saveDatabase: vi.fn(),
}));

vi.mock('@main/database/connection', () => ({
  getDatabase: () => connState.db,
  isDatabaseOpen: () => connState.open,
  saveDatabase: () => connState.saveDatabase(),
  getActiveVaultId: () => 'usage-test-vault',
  initializeSqlJs: vi.fn().mockResolvedValue(undefined),
  closeDatabase: vi.fn(),
  openDatabase: vi.fn(),
}));

const searchMocks = vi.hoisted(() => ({
  updateIndexedItemUsage: vi.fn(),
  resetIndexedUsage: vi.fn(),
}));

vi.mock('@main/services/searchIndexService', () => ({
  updateIndexedItemUsage: searchMocks.updateIndexedItemUsage,
  resetIndexedUsage: searchMocks.resetIndexedUsage,
}));

import {
  recordItemUsage,
  flushUsageUpdates,
  resetUsageHistory,
  clearUsageTrackingState,
  flushAndClearUsageTracking,
} from '@main/services/usageTrackingService';
import { ItemRepository } from '@main/database/repositories/ItemRepository';
import { FolderRepository } from '@main/database/repositories/FolderRepository';
import { USAGE_TRACKING_CONFIG } from '@shared/constants';

const itemRepo = new ItemRepository();
const folderRepo = new FolderRepository();

describe('usageTrackingService (v0.16.0)', () => {
  let db: SqlJsDatabase;
  let folderId: string;

  beforeAll(async () => {
    db = await createTestDatabase();
  });

  afterAll(() => {
    destroyTestDatabase();
  });

  beforeEach(() => {
    connState.db = db;
    connState.open = true;
    connState.saveDatabase.mockClear();
    searchMocks.updateIndexedItemUsage.mockClear();
    searchMocks.resetIndexedUsage.mockClear();
    clearUsageTrackingState();

    db.run('DELETE FROM items');
    db.run('DELETE FROM folders');
    db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('trackItemUsage', 'true')");
    folderId = folderRepo.create(null, 'Main').id;

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T12:00:00.000Z'));
  });

  afterEach(() => {
    clearUsageTrackingState();
    vi.useRealTimers();
  });

  function createItem(title: string): string {
    return itemRepo.create(folderId, { title }).id;
  }

  it('dedups repeated usage within the 10s window and counts again after it', () => {
    const itemId = createItem('Dedup Item');

    expect(recordItemUsage(itemId, 'desktop')).toBe(true);
    vi.advanceTimersByTime(1000);
    // Copying username then password within one login is a single use.
    expect(recordItemUsage(itemId, 'desktop')).toBe(false);
    vi.advanceTimersByTime(USAGE_TRACKING_CONFIG.FLUSH_DEBOUNCE_MS - 1000);
    expect(itemRepo.getById(itemId)?.useCount).toBe(1);

    // Still inside the 10s window (t = 4s): no new use.
    expect(recordItemUsage(itemId, 'desktop')).toBe(false);
    vi.advanceTimersByTime(USAGE_TRACKING_CONFIG.DEDUP_WINDOW_MS);
    // Now outside the dedup window (t > 10s).
    expect(recordItemUsage(itemId, 'quick_picker')).toBe(true);
    vi.advanceTimersByTime(USAGE_TRACKING_CONFIG.FLUSH_DEBOUNCE_MS);

    const item = itemRepo.getById(itemId)!;
    expect(item.useCount).toBe(2);
    expect(item.lastUsedAt).toBe(Date.now() - USAGE_TRACKING_CONFIG.FLUSH_DEBOUNCE_MS);
  });

  it('debounces flushes for 2s and persists in one transaction with a single saveDatabase', () => {
    const first = createItem('First');
    const second = createItem('Second');

    recordItemUsage(first, 'desktop');
    recordItemUsage(second, 'extension');
    vi.advanceTimersByTime(1500);
    expect(connState.saveDatabase).not.toHaveBeenCalled();

    vi.advanceTimersByTime(500);
    expect(connState.saveDatabase).toHaveBeenCalledTimes(1);
    expect(itemRepo.getById(first)?.useCount).toBe(1);
    expect(itemRepo.getById(second)?.useCount).toBe(1);
    expect(itemRepo.getById(first)?.lastUsedAt).toBe(Date.now() - 2000);
    expect(searchMocks.updateIndexedItemUsage).toHaveBeenCalledTimes(2);
  });

  it('respects the trackItemUsage privacy toggle (off = no buffering, no write)', () => {
    const itemId = createItem('Private');
    db.run("UPDATE settings SET value = 'false' WHERE key = 'trackItemUsage'");

    expect(recordItemUsage(itemId, 'desktop')).toBe(false);
    vi.advanceTimersByTime(5000);

    expect(flushUsageUpdates()).toBe(0);
    expect(connState.saveDatabase).not.toHaveBeenCalled();
    expect(itemRepo.getById(itemId)?.useCount).toBe(0);
    expect(itemRepo.getById(itemId)?.lastUsedAt).toBeNull();
  });

  it('is a silent no-op when the vault database is closed', () => {
    const itemId = createItem('Locked');
    connState.open = false;

    expect(recordItemUsage(itemId, 'desktop')).toBe(false);
    expect(flushUsageUpdates()).toBe(0);
    expect(connState.saveDatabase).not.toHaveBeenCalled();
  });

  it('resets all usage history (DB + search index) and persists', () => {
    const itemId = createItem('Reset Me');
    recordItemUsage(itemId, 'desktop');
    vi.advanceTimersByTime(USAGE_TRACKING_CONFIG.FLUSH_DEBOUNCE_MS);
    expect(itemRepo.getById(itemId)?.useCount).toBe(1);

    connState.saveDatabase.mockClear();
    resetUsageHistory();

    const item = itemRepo.getById(itemId)!;
    expect(item.useCount).toBe(0);
    expect(item.lastUsedAt).toBeNull();
    expect(connState.saveDatabase).toHaveBeenCalledTimes(1);
    expect(searchMocks.resetIndexedUsage).toHaveBeenCalledTimes(1);
  });

  it('flushes pending usage before clearing state (lock/quit path)', () => {
    const itemId = createItem('Before Lock');
    recordItemUsage(itemId, 'desktop');

    // Lock calls flushAndClearUsageTracking before the DB is torn down.
    flushAndClearUsageTracking();

    expect(itemRepo.getById(itemId)?.useCount).toBe(1);
    expect(connState.saveDatabase).toHaveBeenCalledTimes(1);
    // State was cleared, so a subsequent flush has nothing left to write.
    connState.saveDatabase.mockClear();
    expect(flushUsageUpdates()).toBe(0);
    expect(connState.saveDatabase).not.toHaveBeenCalled();
    // Maps were cleared too: recording again in the same instant succeeds.
    expect(recordItemUsage(itemId, 'desktop')).toBe(true);
  });

  it('drops pending updates and cancels the timer when state is cleared without flushing', () => {
    const itemId = createItem('Dropped');
    recordItemUsage(itemId, 'desktop');
    clearUsageTrackingState();

    vi.advanceTimersByTime(USAGE_TRACKING_CONFIG.FLUSH_DEBOUNCE_MS + 1000);
    expect(connState.saveDatabase).not.toHaveBeenCalled();
    expect(itemRepo.getById(itemId)?.useCount).toBe(0);
  });
});
