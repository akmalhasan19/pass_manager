import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import type { Database as SqlJsDatabase } from 'sql.js';
import { createTestDatabase, destroyTestDatabase } from '../../helpers/testDatabase';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import { HIBP_CACHE_KEY } from '@shared/constants';
import type { BreachCheckReport } from '@shared/types';

const hoisted = vi.hoisted(() => ({
  handlers: new Map<string, (_event: unknown, ...args: unknown[]) => unknown>(),
  db: null as SqlJsDatabase | null,
  dbOpen: true,
  saveCount: 0,
  checkBreachResult: null as BreachCheckReport | null,
  key: Buffer.alloc(32, 9),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (_event: unknown, ...args: unknown[]) => unknown) => {
      hoisted.handlers.set(channel, handler);
    },
  },
}));

vi.mock('@main/ipc/authHandlers', () => ({
  getMasterKey: () => hoisted.key,
}));

vi.mock('@main/database/connection', () => ({
  getDatabase: () => hoisted.db,
  isDatabaseOpen: () => hoisted.dbOpen,
  getActiveVaultId: () => 'vault-test',
  saveDatabase: () => {
    hoisted.saveCount += 1;
  },
}));

vi.mock('@main/services/hibpService', () => ({
  HIBP_NETWORK_UNAVAILABLE: 'NETWORK_UNAVAILABLE',
  checkVaultBreaches: vi.fn(async () => {
    if (!hoisted.checkBreachResult) throw new Error('not configured');
    return hoisted.checkBreachResult;
  }),
}));

import {
  registerHealthHandlers,
  readAndValidateBreachCache,
  writeBreachCache,
} from '@main/ipc/healthHandlers';
import { ItemRepository } from '@main/database/repositories/ItemRepository';

interface IpcResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
}

async function invokeIpc<T>(channel: string, ...args: unknown[]): Promise<T> {
  const handler = hoisted.handlers.get(channel);
  if (!handler) throw new Error(`No IPC handler registered for channel: ${channel}`);
  return handler(
    { sender: { isDestroyed: () => true, send: () => undefined } },
    ...args,
  ) as Promise<T>;
}

const itemRepo = new ItemRepository();

function clearState(db: SqlJsDatabase): void {
  db.run('DELETE FROM items');
  db.run('DELETE FROM folders');
  db.run('DELETE FROM security_audit_log');
  db.run('DELETE FROM settings WHERE key = ?', [HIBP_CACHE_KEY]);
}

function insertItem(
  db: SqlJsDatabase,
  id: string,
  title: string,
  updatedAt: number,
  passwordUpdatedAt: number | null = null,
): void {
  db.run(
    `INSERT INTO items (id, folder_id, title, username, password_encrypted, password_updated_at, url, created_at, updated_at)
     VALUES (?, NULL, ?, '', NULL, ?, '', ?, ?)`,
    [id, title, passwordUpdatedAt, updatedAt - 1000, updatedAt],
  );
}

function readCacheRaw(db: SqlJsDatabase): string | null {
  const stmt = db.prepare('SELECT value FROM settings WHERE key = ?');
  try {
    stmt.bind([HIBP_CACHE_KEY]);
    if (!stmt.step()) return null;
    const row = stmt.getAsObject() as { value?: string };
    return typeof row.value === 'string' ? row.value : null;
  } finally {
    stmt.free();
  }
}

function auditEvents(db: SqlJsDatabase): Array<{
  event_type: string;
  severity: string;
  source: string;
  metadata_json: string | null;
}> {
  const stmt = db.prepare(
    'SELECT event_type, severity, source, metadata_json FROM security_audit_log ORDER BY created_at ASC',
  );
  const rows: Array<{
    event_type: string;
    severity: string;
    source: string;
    metadata_json: string | null;
  }> = [];
  try {
    while (stmt.step()) {
      rows.push(stmt.getAsObject() as (typeof rows)[number]);
    }
  } finally {
    stmt.free();
  }
  return rows;
}

const REPORT: BreachCheckReport = {
  checkedAt: 1_700_000_000_000,
  totalChecked: 3,
  breachedCount: 2,
  failedCount: 0,
  breachedItems: [
    { itemId: 'item-1', title: 'Bank', breachCount: 42 },
    { itemId: 'item-2', title: 'Mail', breachCount: 7 },
  ],
};

describe('HIBP breach cache persistence (v0.13.0 Fase 2)', () => {
  let db: SqlJsDatabase;

  beforeAll(async () => {
    db = await createTestDatabase();
    hoisted.db = db;
    registerHealthHandlers();
  });

  afterAll(() => {
    destroyTestDatabase();
  });

  beforeEach(() => {
    hoisted.dbOpen = true;
    hoisted.saveCount = 0;
    hoisted.checkBreachResult = null;
    clearState(db);
  });

  it('persists only metadata (itemId, breachCount, passwordUpdatedAt snapshot) to settings', () => {
    insertItem(db, 'item-1', 'Bank', 2000, 1000);
    insertItem(db, 'item-2', 'Mail', 3000, null);
    const items = itemRepo.getAll();

    writeBreachCache(REPORT, items);

    const raw = readCacheRaw(db);
    expect(raw).not.toBeNull();
    const parsed = JSON.parse(raw as string);
    expect(parsed.version).toBe(1);
    expect(parsed.checkedAt).toBe(REPORT.checkedAt);
    expect(parsed.totalChecked).toBe(3);
    expect(parsed.failedCount).toBe(0);
    expect(parsed.breachedItems).toEqual({
      'item-1': { breachCount: 42, passwordUpdatedAt: 1000 },
      'item-2': { breachCount: 7, passwordUpdatedAt: 3000 },
    });
    // Zero plaintext password / SHA-1 hash material in the cache payload:
    // each entry only carries breachCount + passwordUpdatedAt snapshot.
    for (const entry of Object.values(parsed.breachedItems)) {
      expect(Object.keys(entry).sort()).toEqual(['breachCount', 'passwordUpdatedAt']);
    }
    expect(raw).not.toMatch(/[0-9a-f]{40}/i);
    expect(raw).not.toContain('Secret');
    expect(raw).not.toMatch(/"(password|passwordHash|passwordEncrypted|hash)"/i);
    expect(hoisted.saveCount).toBeGreaterThan(0);
  });

  it('validates cached entries against current items and lazily prunes changed passwords', () => {
    insertItem(db, 'item-1', 'Bank', 2000, 1000);
    insertItem(db, 'item-2', 'Mail', 3000, null);
    writeBreachCache(REPORT, itemRepo.getAll());

    const initial = readAndValidateBreachCache(itemRepo.getAll());
    expect(initial).not.toBeNull();
    expect(initial?.breachedCount).toBe(2);
    expect(initial?.breachedItems.map((e) => e.itemId).sort()).toEqual(['item-1', 'item-2']);

    // Password changed on item-1 → snapshot no longer matches.
    db.run('UPDATE items SET password_updated_at = ? WHERE id = ?', [1500, 'item-1']);
    hoisted.saveCount = 0;
    const afterChange = readAndValidateBreachCache(itemRepo.getAll());
    expect(afterChange?.breachedCount).toBe(1);
    expect(afterChange?.breachedItems).toEqual([
      { itemId: 'item-2', title: 'Mail', breachCount: 7 },
    ]);
    // Lazy prune persisted the reduced cache.
    const pruned = JSON.parse(readCacheRaw(db) as string);
    expect(Object.keys(pruned.breachedItems)).toEqual(['item-2']);
    expect(hoisted.saveCount).toBeGreaterThan(0);
  });

  it('drops entries for deleted/trashed items and prunes them from the DB', () => {
    insertItem(db, 'item-1', 'Bank', 2000, 1000);
    insertItem(db, 'item-2', 'Mail', 3000, null);
    writeBreachCache(REPORT, itemRepo.getAll());

    db.run('DELETE FROM items WHERE id = ?', ['item-2']);
    const report = readAndValidateBreachCache(itemRepo.getAll());
    expect(report?.breachedCount).toBe(1);
    expect(report?.breachedItems.map((e) => e.itemId)).toEqual(['item-1']);
    const pruned = JSON.parse(readCacheRaw(db) as string);
    expect(Object.keys(pruned.breachedItems)).toEqual(['item-1']);

    db.run('DELETE FROM items WHERE id = ?', ['item-1']);
    const empty = readAndValidateBreachCache(itemRepo.getAll());
    expect(empty?.breachedCount).toBe(0);
    expect(empty?.breachedItems).toEqual([]);
    expect(JSON.parse(readCacheRaw(db) as string).breachedItems).toEqual({});
  });

  it('returns null for missing or malformed cache payloads', () => {
    expect(readAndValidateBreachCache([])).toBeNull();

    db.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', [
      HIBP_CACHE_KEY,
      '{not-json',
    ]);
    expect(readAndValidateBreachCache([])).toBeNull();

    db.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', [
      HIBP_CACHE_KEY,
      JSON.stringify({
        version: 2,
        checkedAt: 1,
        totalChecked: 0,
        failedCount: 0,
        breachedItems: {},
      }),
    ]);
    expect(readAndValidateBreachCache([])).toBeNull();
  });

  it('exposes HEALTH_GET_CACHED_BREACHES and HEALTH_CLEAR_CACHED_BREACHES handlers', async () => {
    insertItem(db, 'item-1', 'Bank', 2000, 1000);
    insertItem(db, 'item-2', 'Mail', 3000, null);
    writeBreachCache(REPORT, itemRepo.getAll());

    const got = await invokeIpc<IpcResult<BreachCheckReport | null>>(
      IPC_CHANNELS.HEALTH_GET_CACHED_BREACHES,
    );
    expect(got.success).toBe(true);
    expect(got.data?.breachedCount).toBe(2);

    const cleared = await invokeIpc<IpcResult>(IPC_CHANNELS.HEALTH_CLEAR_CACHED_BREACHES);
    expect(cleared.success).toBe(true);
    expect(readCacheRaw(db)).toBeNull();

    const afterClear = await invokeIpc<IpcResult<BreachCheckReport | null>>(
      IPC_CHANNELS.HEALTH_GET_CACHED_BREACHES,
    );
    expect(afterClear.success).toBe(true);
    expect(afterClear.data).toBeNull();
  });

  it('stores the cache and records audit metadata after a completed breach check', async () => {
    insertItem(db, 'item-1', 'Bank', 2000, 1000);
    insertItem(db, 'item-2', 'Mail', 3000, null);
    hoisted.checkBreachResult = REPORT;

    const result = await invokeIpc<IpcResult<BreachCheckReport>>(
      IPC_CHANNELS.HEALTH_CHECK_BREACHES,
    );
    expect(result.success).toBe(true);
    expect(result.data?.breachedCount).toBe(2);

    const cached = readAndValidateBreachCache(itemRepo.getAll());
    expect(cached?.breachedCount).toBe(2);

    const events = auditEvents(db);
    expect(events).toHaveLength(1);
    expect(events[0].event_type).toBe('hibp_breach_check_completed');
    expect(events[0].severity).toBe('info');
    expect(events[0].source).toBe('desktop');
    const metadata = JSON.parse(events[0].metadata_json as string);
    expect(metadata).toEqual({ itemCount: 3, breachedCount: 2 });
  });

  it('does not persist cache when every prefix failed', async () => {
    insertItem(db, 'item-1', 'Bank', 2000, 1000);
    hoisted.checkBreachResult = { ...REPORT, totalChecked: 2, failedCount: 2 };

    const result = await invokeIpc<IpcResult<BreachCheckReport>>(
      IPC_CHANNELS.HEALTH_CHECK_BREACHES,
    );
    expect(result.success).toBe(true);
    expect(readCacheRaw(db)).toBeNull();
  });
});
