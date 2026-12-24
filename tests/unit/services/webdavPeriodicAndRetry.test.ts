import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  cancelPendingWebDavSync,
  configureWebDavSessionProvider,
  getWebDavConfig,
  getWebDavConfigPath,
  handleNetworkOnlineHint,
  isTransientNetworkError,
  saveWebDavConfig,
  scheduleAutoSyncAfterSave,
  setWebDavStatusListener,
  syncVaultNow,
  WebDavSyncError,
  type WebDavSyncManifest,
} from '../../../src/main/services/webdavSyncService';
import { WebDavError } from '../../../src/main/services/webdavClient';
import {
  closeDatabase,
  encryptDatabaseBlob,
  getDatabase,
  initializeSqlJs,
  openDatabaseForVault,
  openEphemeralDiskDatabase,
  saveDatabase,
} from '../../../src/main/database/connection';
import { migrateVaultDatabase } from '../../../src/main/database/migrations';
import { AuditLogRepository } from '../../../src/main/database/repositories/AuditLogRepository';
import { deriveDbSubkey } from '../../../src/main/crypto/envelopeCrypto';
import { encryptString } from '../../../src/main/crypto/encryption';
import { createVaultMetadata } from '../../../src/main/file-system/storageManager';
import { writeVaultAuthMetadata } from '../../../src/main/file-system/vaultAuthStorage';
import {
  invalidateRegistryCache,
  resolveVaultDatabasePath,
} from '../../../src/main/file-system/vaultRegistry';
import { resolveVaultAttachmentsDir } from '../../../src/main/file-system/vaultPathResolver';
import { clearPreUnlockAuditBuffer } from '../../../src/main/services/auditLogService';
import { WEBDAV_SYNC_CONFIG } from '../../../src/shared/constants';
import { secureClear } from '../../../src/shared/secureMemory';
import type { WebDavStatusEvent, WrappedKeySlot } from '../../../src/shared/types';

/**
 * Fase 3 / Sub-task 4.1.4 (v0.18.0) — periodic background WebDAV sync and
 * offline retry queue:
 * - periodic ticks (skip when inactive/locked/in-flight)
 * - retry backoff 15s -> 300s, max 5 retries, then error
 * - retry success resets state and audits `webdav_sync_retried`
 * - non-retry for 401/403, integrity failures, and conflicts
 * - `handleNetworkOnlineHint()` throttled to 3s
 * - `cancelPendingWebDavSync()` stops periodic + retry timers
 * - save-debounced auto-sync
 */

const testDataDir = join(process.cwd(), 'test-data', 'webdav-periodic-retry');
const safeStorageState = vi.hoisted(() => ({ available: false }));

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => {
      if (name !== 'userData') {
        throw new Error(`Unexpected Electron path request: ${name}`);
      }
      return testDataDir;
    },
    getAppPath: () => process.cwd(),
  },
  safeStorage: {
    isEncryptionAvailable: () => safeStorageState.available,
    encryptString: (plain: string) => Buffer.from(`SAFE:${plain}`, 'utf-8'),
    decryptString: (blob: Buffer) => {
      const raw = Buffer.from(blob).toString('utf-8');
      if (!raw.startsWith('SAFE:')) throw new Error('bad safe storage blob');
      return raw.slice(5);
    },
  },
}));

const DEK = Buffer.alloc(32, 0x42);
const SERVER_URL = 'https://dav.example.com/dav';
const WEBDAV_USER = 'alice';
const WEBDAV_PASS = 'SuperSecretWebDavPass!2026';
const REMOTE_ROOT = '/SecurePass';

const FIVE_MINUTES_MS = 5 * 60_000;
const ONE_HOUR_MS = 60 * 60_000;

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

interface StoredFile {
  bytes: Buffer;
  etag: string;
}

interface RequestRecord {
  method: string;
  path: string;
  headers: Record<string, string>;
}

class FakeWebDavServer {
  files = new Map<string, StoredFile>();
  dirs = new Set<string>();
  requests: RequestRecord[] = [];
  putPaths: string[] = [];
  mode: 'ok' | 'http' | 'network' = 'ok';
  httpStatus = 503;
  manifestDelay: Promise<void> | null = null;
  private etagCounter = 0;

  private normalize(url: string): string {
    const pathname = decodeURIComponent(new URL(url).pathname);
    const trimmed = pathname.replace(/\/+$/, '');
    return trimmed.length === 0 ? '/' : trimmed;
  }

  private isDir(path: string): boolean {
    if (this.dirs.has(path)) return true;
    const prefix = path === '/' ? '/' : `${path}/`;
    for (const filePath of this.files.keys()) {
      if (filePath.startsWith(prefix)) return true;
    }
    for (const dirPath of this.dirs) {
      if (dirPath !== path && dirPath.startsWith(prefix)) return true;
    }
    return false;
  }

  private xmlEscape(value: string): string {
    return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  private propfindXml(path: string, depth: string): string {
    const responses: string[] = [];
    const isSelfDir = this.isDir(path);
    const selfFile = this.files.get(path);
    if (selfFile) {
      responses.push(
        `<d:response><d:href>${this.xmlEscape(path)}</d:href><d:propstat><d:prop>` +
          `<d:resourcetype/><d:getetag>${this.xmlEscape(selfFile.etag)}</d:getetag>` +
          `<d:getcontentlength>${selfFile.bytes.length}</d:getcontentlength>` +
          `</d:prop></d:propstat></d:response>`,
      );
    } else if (isSelfDir) {
      responses.push(
        `<d:response><d:href>${this.xmlEscape(path)}/</d:href><d:propstat><d:prop>` +
          `<d:resourcetype><d:collection/></d:resourcetype>` +
          `</d:prop></d:propstat></d:response>`,
      );
      if (depth === '1') {
        const prefix = path === '/' ? '/' : `${path}/`;
        for (const [filePath, file] of this.files) {
          if (!filePath.startsWith(prefix)) continue;
          const rest = filePath.slice(prefix.length);
          if (rest.includes('/')) continue;
          responses.push(
            `<d:response><d:href>${this.xmlEscape(filePath)}</d:href><d:propstat><d:prop>` +
              `<d:resourcetype/><d:getetag>${this.xmlEscape(file.etag)}</d:getetag>` +
              `<d:getcontentlength>${file.bytes.length}</d:getcontentlength>` +
              `</d:prop></d:propstat></d:response>`,
          );
        }
        for (const dirPath of this.dirs) {
          if (dirPath === path || !dirPath.startsWith(prefix)) continue;
          const rest = dirPath.slice(prefix.length);
          if (rest.includes('/')) continue;
          responses.push(
            `<d:response><d:href>${this.xmlEscape(dirPath)}/</d:href><d:propstat><d:prop>` +
              `<d:resourcetype><d:collection/></d:resourcetype>` +
              `</d:prop></d:propstat></d:response>`,
          );
        }
      }
    }
    return (
      '<?xml version="1.0" encoding="utf-8"?>' +
      '<d:multistatus xmlns:d="DAV:">' +
      responses.join('') +
      '</d:multistatus>'
    );
  }

  fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const path = this.normalize(url);
    const method = init?.method ?? 'GET';
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    this.requests.push({ method, path, headers });

    if (this.mode === 'network') {
      throw new TypeError('fetch failed');
    }
    if (this.mode === 'http') {
      return new Response('', { status: this.httpStatus });
    }

    if (method === 'MKCOL') {
      if (this.files.has(path) || this.dirs.has(path)) {
        return new Response(null, { status: 405 });
      }
      this.dirs.add(path);
      return new Response(null, { status: 201 });
    }
    if (method === 'OPTIONS') {
      return new Response(null, { status: 200 });
    }
    if (method === 'PROPFIND') {
      if (path.endsWith('/sync-manifest.json') && this.manifestDelay) {
        const delay = this.manifestDelay;
        this.manifestDelay = null;
        await delay;
      }
      const depth = headers.depth === '1' ? '1' : '0';
      if (!this.isDir(path) && !this.files.has(path)) {
        return new Response('', { status: 404 });
      }
      return new Response(this.propfindXml(path, depth), {
        status: 207,
        headers: { 'content-type': 'application/xml; charset=utf-8' },
      });
    }
    if (method === 'GET') {
      if (path.endsWith('/sync-manifest.json') && this.manifestDelay) {
        const delay = this.manifestDelay;
        this.manifestDelay = null;
        await delay;
      }
      const file = this.files.get(path);
      if (!file) return new Response('', { status: 404 });
      return new Response(new Uint8Array(file.bytes), {
        status: 200,
        headers: { etag: file.etag },
      });
    }
    if (method === 'PUT') {
      const ifMatch = headers['if-match'];
      const existing = this.files.get(path);
      if (ifMatch !== undefined && (!existing || existing.etag !== ifMatch)) {
        return new Response('', { status: 412 });
      }
      const body = init?.body;
      let bytes: Buffer;
      if (body instanceof Uint8Array) {
        bytes = Buffer.from(body);
      } else if (typeof body === 'string') {
        bytes = Buffer.from(body, 'utf-8');
      } else {
        bytes = Buffer.alloc(0);
      }
      this.etagCounter += 1;
      const etag = `"e${this.etagCounter}"`;
      this.files.set(path, { bytes, etag });
      this.putPaths.push(path);
      return new Response(null, { status: existing ? 204 : 201, headers: { etag } });
    }
    return new Response('', { status: 405 });
  }) as unknown as typeof fetch;
}

let server = new FakeWebDavServer();

interface RawProfile {
  pendingUpload: boolean;
  consecutiveRetryFailures: number;
  nextRetryAt: number | null;
  lastError: string | null;
}

function readRawProfile(vaultId: string): RawProfile {
  const parsed = JSON.parse(readFileSync(getWebDavConfigPath(), 'utf-8')) as {
    profiles: Record<string, RawProfile>;
  };
  return parsed.profiles[vaultId]!;
}

function resetTestData(): void {
  try {
    closeDatabase();
  } catch {
    // Ignore close errors.
  }
  cancelPendingWebDavSync();
  clearPreUnlockAuditBuffer();
  invalidateRegistryCache();
  rmSync(testDataDir, { recursive: true, force: true });
  mkdirSync(testDataDir, { recursive: true });
  server = new FakeWebDavServer();
  safeStorageState.available = false;
  vi.stubGlobal('fetch', server.fetchImpl);
}

function seedVault(name = 'WebDAV Periodic Vault'): { vaultId: string; databasePath: string } {
  const vault = createVaultMetadata({ name });
  migrateVaultDatabase(vault.id, DEK);

  const masterKeySlot = {
    version: 1,
    wrappedDek: Buffer.alloc(48, 9).toString('base64'),
    salt: Buffer.alloc(32, 7).toString('base64'),
    iv: Buffer.alloc(12, 3).toString('base64'),
    authTag: Buffer.alloc(16, 5).toString('base64'),
    kdfAlgorithm: 'argon2id',
    kdfParams: { algorithm: 'argon2id', memoryCost: 47104, timeCost: 1, parallelism: 1 },
    createdAt: 1700000000000,
  } as unknown as WrappedKeySlot;

  writeVaultAuthMetadata(vault.id, {
    salt: Buffer.alloc(32, 1),
    kdfAlgorithm: 'argon2id',
    kdfIterations: 3,
    kdfMemory: 47104,
    kdfParallelism: 1,
    verificationHash: 'a'.repeat(64),
    createdAt: 1700000000000,
    masterKeySlot,
    recoveryKeySlot: null,
    vaultFormatVersion: 2,
  });

  const attachmentsDir = resolveVaultAttachmentsDir(vault.id);
  mkdirSync(attachmentsDir, { recursive: true });
  writeFileSync(join(attachmentsDir, 'note.enc'), Buffer.from('encrypted-attachment-one'));

  openDatabaseForVault(vault.id, DEK);
  const db = getDatabase();
  db.run(
    `INSERT INTO folders (id, parent_id, name, emoji, cover_image, created_at, updated_at, sort_order)
     VALUES (?, NULL, ?, NULL, NULL, ?, ?, 0)`,
    ['f-base', 'Base', 1000, 1000],
  );
  db.run(
    `INSERT INTO items
      (id, folder_id, title, username, password_encrypted, password_updated_at, url,
       notes_encrypted, emoji, cover_image, created_at, updated_at, is_favorite, sort_order,
       otp_secret, otp_period, otp_digits, otp_algorithm)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, 0, 0, NULL, 30, 6, 'SHA1')`,
    [
      'item-base',
      'f-base',
      'Base Account',
      'base-user',
      encryptString('BasePassword!1', DEK),
      1000,
      '',
      encryptString('base note', DEK),
      1000,
      1000,
    ],
  );
  saveDatabase({ forceOverwrite: true });
  closeDatabase();
  return { vaultId: vault.id, databasePath: vault.databasePath };
}

function configInput(overrides: Record<string, unknown> = {}) {
  return {
    enabled: true,
    serverUrl: SERVER_URL,
    username: WEBDAV_USER,
    password: WEBDAV_PASS,
    remotePath: REMOTE_ROOT,
    autoSyncOnUnlock: true,
    autoSyncOnSave: false,
    allowInsecureLocalhost: false,
    periodicSyncIntervalMinutes: 0,
    ...overrides,
  };
}

function remotePath(vaultId: string, relative: string): string {
  return `/dav${REMOTE_ROOT}/${vaultId}/${relative}`;
}

function readRemoteManifest(vaultId: string): WebDavSyncManifest {
  const file = server.files.get(remotePath(vaultId, WEBDAV_SYNC_CONFIG.MANIFEST_FILENAME));
  if (!file) throw new Error('Missing remote manifest');
  return JSON.parse(file.bytes.toString('utf-8')) as WebDavSyncManifest;
}

function putRemoteManifest(vaultId: string, manifest: WebDavSyncManifest): void {
  server.etagCounter += 1;
  server.files.set(remotePath(vaultId, WEBDAV_SYNC_CONFIG.MANIFEST_FILENAME), {
    bytes: Buffer.from(JSON.stringify(manifest, null, 2), 'utf-8'),
    etag: `"m${server.etagCounter}"`,
  });
}

function putRemoteDb(vaultId: string, bytes: Buffer): void {
  server.etagCounter += 1;
  server.files.set(remotePath(vaultId, WEBDAV_SYNC_CONFIG.DB_FILENAME), {
    bytes,
    etag: `"m${server.etagCounter}"`,
  });
}

function addItemToActiveDb(id: string, title: string): void {
  getDatabase().run(
    `INSERT INTO items
      (id, folder_id, title, username, password_encrypted, password_updated_at, url,
       notes_encrypted, emoji, cover_image, created_at, updated_at, is_favorite, sort_order,
       otp_secret, otp_period, otp_digits, otp_algorithm)
     VALUES (?, 'f-base', ?, ?, ?, ?, '', ?, NULL, NULL, ?, ?, 0, 0, NULL, 30, 6, 'SHA1')`,
    [
      id,
      title,
      'user',
      encryptString('LocalPass!1', DEK),
      5000,
      encryptString('local note', DEK),
      5000,
      5000,
    ],
  );
}

function editLocalDb(vaultId: string, mutate: (db: ReturnType<typeof getDatabase>) => void): void {
  openDatabaseForVault(vaultId, DEK);
  try {
    mutate(getDatabase());
    saveDatabase({ forceOverwrite: true });
  } finally {
    closeDatabase();
  }
}

function localDbSha(vaultId: string): string {
  return sha256Hex(readFileSync(resolveVaultDatabasePath(vaultId)));
}

async function settle(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function waitFor(condition: () => boolean, maxTurns = 300): Promise<void> {
  for (let i = 0; i < maxTurns; i += 1) {
    if (condition()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error('waitFor timed out');
}

let statusEvents: WebDavStatusEvent[] = [];
let sessionState: { vaultId: string | null; dek: Buffer | null } = { vaultId: null, dek: DEK };
let fakeNow = 1_800_000_000_000;

async function setupSynced(options: { interval?: number; autoSyncOnSave?: boolean } = {}): Promise<{
  vaultId: string;
  databasePath: string;
}> {
  const seeded = seedVault();
  sessionState.vaultId = seeded.vaultId;
  saveWebDavConfig(
    seeded.vaultId,
    configInput({
      periodicSyncIntervalMinutes: options.interval ?? 0,
      autoSyncOnSave: options.autoSyncOnSave ?? false,
    }),
    DEK,
  );
  const result = await syncVaultNow(seeded.vaultId, DEK);
  expect(result.outcome).toBe('pushed');
  return seeded;
}

describe('webdavSyncService periodic sync and offline retry', () => {
  beforeAll(async () => {
    await initializeSqlJs();
  });

  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });
    fakeNow += 24 * ONE_HOUR_MS;
    vi.setSystemTime(fakeNow);
    resetTestData();
    statusEvents = [];
    sessionState = { vaultId: null, dek: DEK };
    configureWebDavSessionProvider({
      getActiveVaultId: () => sessionState.vaultId,
      getMasterKey: () => sessionState.dek,
    });
    setWebDavStatusListener((event) => statusEvents.push(event));
  });

  afterEach(() => {
    setWebDavStatusListener(null);
    configureWebDavSessionProvider(null);
    cancelPendingWebDavSync();
    try {
      closeDatabase();
    } catch {
      // Ignore cleanup errors.
    }
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    try {
      closeDatabase();
    } catch {
      // Ignore cleanup errors.
    }
    vi.unstubAllGlobals();
  });

  describe('isTransientNetworkError classification', () => {
    it('retries only network/timeout and 429/502/503/504 HTTP errors', () => {
      expect(isTransientNetworkError(new WebDavError('x', 'NETWORK_ERROR'))).toBe(true);
      expect(isTransientNetworkError(new WebDavError('x', 'TIMEOUT'))).toBe(true);
      for (const status of [429, 502, 503, 504]) {
        expect(isTransientNetworkError(new WebDavError('x', 'HTTP_ERROR', { status }))).toBe(true);
      }
      for (const status of [400, 401, 403, 404, 405, 500]) {
        expect(isTransientNetworkError(new WebDavError('x', 'HTTP_ERROR', { status }))).toBe(false);
      }
      expect(
        isTransientNetworkError(new WebDavError('x', 'PRECONDITION_FAILED', { status: 412 })),
      ).toBe(false);
      expect(isTransientNetworkError(new WebDavError('x', 'INVALID_CONFIG'))).toBe(false);
      expect(
        isTransientNetworkError(new WebDavError('x', 'REDIRECT_BLOCKED', { status: 302 })),
      ).toBe(false);

      for (const code of [
        'INVALID_CONFIG',
        'INTEGRITY_CHECK_FAILED',
        'DECRYPT_CHECK_FAILED',
        'SYNC_FAILED',
        'PRECONDITION_FAILED',
      ] as const) {
        expect(isTransientNetworkError(new WebDavSyncError('x', code))).toBe(false);
      }
      expect(isTransientNetworkError(new Error('network'))).toBe(false);
      expect(isTransientNetworkError(null)).toBe(false);
      expect(isTransientNetworkError('503')).toBe(false);
    });
  });

  describe('periodic background sync', () => {
    it('pushes local changes on each periodic tick and emits synced status', async () => {
      const { vaultId } = await setupSynced({ interval: 5 });
      expect(statusEvents.map((e) => e.status)).toEqual(['syncing', 'synced']);

      editLocalDb(vaultId, (db) => addItemToActiveDb('item-tick', 'Periodic Tick Entry'));
      const newSha = localDbSha(vaultId);
      expect(newSha).not.toBe(getWebDavConfig(vaultId)!.lastSyncedDbSha256);
      statusEvents = [];

      await vi.advanceTimersByTimeAsync(FIVE_MINUTES_MS);
      await waitFor(() => getWebDavConfig(vaultId)!.lastSyncedDbSha256 === newSha);

      expect(statusEvents.some((e) => e.status === 'synced')).toBe(true);
      expect(readRemoteManifest(vaultId).dbSha256).toBe(newSha);
      expect(getWebDavConfig(vaultId)!.pendingUpload).toBe(false);
    });

    it('skips ticks when the vault is not active, locked, or no session provider exists', async () => {
      const { vaultId } = await setupSynced({ interval: 5 });
      editLocalDb(vaultId, (db) => addItemToActiveDb('item-skip', 'Skipped Entry'));
      const newSha = localDbSha(vaultId);
      statusEvents = [];
      server.requests = [];

      // Not the active vault.
      sessionState.vaultId = 'some-other-vault';
      await vi.advanceTimersByTimeAsync(FIVE_MINUTES_MS);
      await settle();
      expect(server.requests).toHaveLength(0);
      expect(statusEvents).toHaveLength(0);

      // Active vault id but locked (no master key).
      sessionState.vaultId = vaultId;
      sessionState.dek = null;
      await vi.advanceTimersByTimeAsync(FIVE_MINUTES_MS);
      await settle();
      expect(server.requests).toHaveLength(0);
      expect(statusEvents).toHaveLength(0);

      // No session provider at all.
      sessionState.dek = DEK;
      configureWebDavSessionProvider(null);
      await vi.advanceTimersByTimeAsync(FIVE_MINUTES_MS);
      await settle();
      expect(server.requests).toHaveLength(0);
      expect(statusEvents).toHaveLength(0);

      // Restoring the session lets the next tick proceed.
      configureWebDavSessionProvider({
        getActiveVaultId: () => sessionState.vaultId,
        getMasterKey: () => sessionState.dek,
      });
      await vi.advanceTimersByTimeAsync(FIVE_MINUTES_MS);
      await waitFor(() => getWebDavConfig(vaultId)!.lastSyncedDbSha256 === newSha);
      expect(readRemoteManifest(vaultId).dbSha256).toBe(newSha);
    });

    it('skips periodic ticks while a sync is already in flight', async () => {
      const { vaultId } = await setupSynced({ interval: 5 });
      editLocalDb(vaultId, (db) => addItemToActiveDb('item-inflight', 'In Flight Entry'));
      statusEvents = [];
      server.requests = [];

      let release!: () => void;
      server.manifestDelay = new Promise<void>((resolve) => {
        release = resolve;
      });

      const pending = syncVaultNow(vaultId, DEK);
      await settle(3);
      const manifestGets = () =>
        server.requests.filter(
          (r) => r.method === 'GET' && r.path.endsWith(WEBDAV_SYNC_CONFIG.MANIFEST_FILENAME),
        ).length;
      expect(manifestGets()).toBe(1);

      await vi.advanceTimersByTimeAsync(FIVE_MINUTES_MS);
      await settle(3);
      // The periodic tick observed the in-flight sync and skipped.
      expect(manifestGets()).toBe(1);

      release();
      const result = await pending;
      expect(result.outcome).toBe('pushed');
    });

    it('stops periodic and retry timers when cancelPendingWebDavSync() is called', async () => {
      const { vaultId } = await setupSynced({ interval: 5 });
      editLocalDb(vaultId, (db) => addItemToActiveDb('item-cancel', 'Cancelled Entry'));

      cancelPendingWebDavSync();
      server.requests = [];
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      await settle();
      expect(server.requests).toHaveLength(0);
      expect(getWebDavConfig(vaultId)!.lastSyncedDbSha256).not.toBe(localDbSha(vaultId));
    });

    it('debounces save-triggered auto-sync by 5 seconds', async () => {
      const { vaultId } = await setupSynced({ interval: 0, autoSyncOnSave: true });
      editLocalDb(vaultId, (db) => addItemToActiveDb('item-debounce', 'Debounced Entry'));
      const newSha = localDbSha(vaultId);
      statusEvents = [];
      server.requests = [];

      scheduleAutoSyncAfterSave(vaultId);
      // Repeated saves inside the debounce window restart the timer.
      await vi.advanceTimersByTimeAsync(3000);
      scheduleAutoSyncAfterSave(vaultId);
      await vi.advanceTimersByTimeAsync(3000);
      await settle();
      expect(server.requests).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(WEBDAV_SYNC_CONFIG.AUTO_SYNC_DEBOUNCE_MS);
      await waitFor(() => getWebDavConfig(vaultId)!.lastSyncedDbSha256 === newSha);
      expect(statusEvents.some((e) => e.status === 'synced')).toBe(true);
    });
  });

  describe('offline retry queue', () => {
    it('backs off 15s -> 300s, caps after 5 retries, then emits error with pendingUpload true', async () => {
      const { vaultId } = await setupSynced();
      editLocalDb(vaultId, (db) => addItemToActiveDb('item-offline', 'Offline Entry'));
      statusEvents = [];

      server.mode = 'network';
      await expect(syncVaultNow(vaultId, DEK)).rejects.toBeInstanceOf(WebDavError);

      const schedule = WEBDAV_SYNC_CONFIG.RETRY_BACKOFF_SCHEDULE_MS;
      expect(WEBDAV_SYNC_CONFIG.MAX_AUTO_RETRIES).toBe(5);
      expect([...schedule]).toEqual([15_000, 30_000, 60_000, 120_000, 300_000]);

      let raw = readRawProfile(vaultId);
      expect(raw.consecutiveRetryFailures).toBe(1);
      expect(raw.pendingUpload).toBe(true);
      expect(raw.nextRetryAt).toBe(Date.now() + schedule[0]!);
      expect(raw.lastError).toBeTruthy();
      expect(statusEvents.at(-1)).toMatchObject({
        status: 'pending_retry',
        pendingUpload: true,
        nextRetryAt: Date.now() + schedule[0]!,
      });

      for (let attempt = 1; attempt <= 5; attempt += 1) {
        await vi.advanceTimersByTimeAsync(schedule[attempt - 1]!);
        await settle();

        raw = readRawProfile(vaultId);
        if (attempt < 5) {
          expect(raw.consecutiveRetryFailures).toBe(attempt + 1);
          expect(raw.pendingUpload).toBe(true);
          expect(raw.nextRetryAt).toBe(Date.now() + schedule[attempt]!);
          expect(statusEvents.at(-1)!.status).toBe('pending_retry');
        } else {
          expect(raw.consecutiveRetryFailures).toBe(6);
          expect(raw.pendingUpload).toBe(true);
          expect(raw.nextRetryAt).toBeNull();
          expect(statusEvents.at(-1)).toMatchObject({
            status: 'error',
            pendingUpload: true,
            nextRetryAt: null,
          });
        }
      }

      expect(statusEvents.filter((e) => e.status === 'pending_retry')).toHaveLength(5);
      expect(statusEvents.filter((e) => e.status === 'error')).toHaveLength(1);

      // Cap reached: no further automatic attempts are scheduled.
      const requestsAfterCap = server.requests.length;
      await vi.advanceTimersByTimeAsync(ONE_HOUR_MS);
      await settle();
      expect(server.requests.length).toBe(requestsAfterCap);
      expect(readRawProfile(vaultId).consecutiveRetryFailures).toBe(6);
    });

    it('resets pending state and audits webdav_sync_retried when a retry succeeds', async () => {
      const { vaultId } = await setupSynced();
      const beforeSha = localDbSha(vaultId);
      openDatabaseForVault(vaultId, DEK);
      addItemToActiveDb('item-recover', 'Recovered Entry');
      saveDatabase({ forceOverwrite: true });
      // Keep the DB open so audit events can be inserted on recovery.

      server.mode = 'network';
      await expect(syncVaultNow(vaultId, DEK)).rejects.toBeInstanceOf(WebDavError);
      expect(readRawProfile(vaultId).consecutiveRetryFailures).toBe(1);
      expect(readRawProfile(vaultId).pendingUpload).toBe(true);
      const firstRetryAt = readRawProfile(vaultId).nextRetryAt!;
      statusEvents = [];

      server.mode = 'ok';
      await vi.advanceTimersByTimeAsync(firstRetryAt - Date.now());
      await waitFor(() => readRawProfile(vaultId).pendingUpload === false);
      await settle();

      const profile = getWebDavConfig(vaultId)!;
      expect(profile.pendingUpload).toBe(false);
      expect(profile.nextRetryAt).toBeNull();
      expect(profile.lastError).toBeNull();
      expect(profile.lastSyncedDbSha256).toBeTruthy();
      expect(profile.lastSyncedDbSha256).not.toBe(beforeSha);
      expect(profile.lastSyncedDbSha256).toBe(localDbSha(vaultId));
      expect(readRawProfile(vaultId).consecutiveRetryFailures).toBe(0);
      expect(statusEvents.at(-1)!.status).toBe('synced');
      expect(readRemoteManifest(vaultId).dbSha256).toBe(profile.lastSyncedDbSha256);

      const audit = new AuditLogRepository().query({ eventType: 'webdav_sync_retried' });
      expect(audit.events).toHaveLength(1);
      expect(audit.events[0]!.metadata).toEqual({
        remoteHost: 'dav.example.com',
        retryAttempt: 1,
      });

      // No stale retry timer fired after the delay window passed.
      const requestsAfterSuccess = server.requests.length;
      await vi.advanceTimersByTimeAsync(ONE_HOUR_MS);
      await settle();
      expect(server.requests.length).toBe(requestsAfterSuccess);
    });

    it('never retries 401/403 auth failures and records lastError', async () => {
      const { vaultId } = await setupSynced();
      editLocalDb(vaultId, (db) => addItemToActiveDb('item-auth', 'Auth Failure Entry'));

      for (const status of [401, 403]) {
        statusEvents = [];
        server.mode = 'http';
        server.httpStatus = status;

        await expect(syncVaultNow(vaultId, DEK)).rejects.toMatchObject({
          code: 'HTTP_ERROR',
          status,
        });

        const raw = readRawProfile(vaultId);
        expect(raw.pendingUpload).toBe(false);
        expect(raw.consecutiveRetryFailures).toBe(0);
        expect(raw.nextRetryAt).toBeNull();
        expect(raw.lastError).toContain(`HTTP ${status}`);
        expect(statusEvents.at(-1)!.status).toBe('error');

        const requestsAfterFailure = server.requests.length;
        await vi.advanceTimersByTimeAsync(FIVE_MINUTES_MS);
        await settle();
        expect(server.requests.length).toBe(requestsAfterFailure);
      }
    });

    it('never retries integrity failures during remote pull', async () => {
      const { vaultId } = await setupSynced();
      statusEvents = [];

      const manifest = readRemoteManifest(vaultId);
      putRemoteManifest(vaultId, { ...manifest, dbSha256: '0'.repeat(64) });

      await expect(syncVaultNow(vaultId, DEK)).rejects.toMatchObject({
        code: 'INTEGRITY_CHECK_FAILED',
      });

      const raw = readRawProfile(vaultId);
      expect(raw.pendingUpload).toBe(false);
      expect(raw.consecutiveRetryFailures).toBe(0);
      expect(raw.nextRetryAt).toBeNull();
      expect(raw.lastError).toBeTruthy();
      expect(statusEvents.at(-1)!.status).toBe('error');

      const requestsAfterFailure = server.requests.length;
      await vi.advanceTimersByTimeAsync(FIVE_MINUTES_MS);
      await settle();
      expect(server.requests.length).toBe(requestsAfterFailure);
    });

    it('never schedules retry for a conflict outcome', async () => {
      const { vaultId, databasePath } = await setupSynced();
      statusEvents = [];

      // Local change: new item.
      openDatabaseForVault(vaultId, DEK);
      addItemToActiveDb('item-conflict-local', 'Conflict Local Entry');
      saveDatabase({ forceOverwrite: true });

      // Remote change: mutate the same base item into a different DB envelope.
      const remoteDb = (() => {
        const scratchPath = join(testDataDir, 'scratch-remote.db');
        writeFileSync(scratchPath, readFileSync(databasePath));
        const ephemeral = openEphemeralDiskDatabase(scratchPath, DEK, vaultId);
        let rawSqlite: Buffer | null = null;
        let subkey: Buffer | null = null;
        try {
          ephemeral.database.run(`UPDATE items SET title = ? WHERE id = ?`, [
            'Remote Renamed Account',
            'item-base',
          ]);
          rawSqlite = Buffer.from(ephemeral.database.export());
          subkey = deriveDbSubkey(DEK);
          return encryptDatabaseBlob(rawSqlite, subkey, vaultId);
        } finally {
          if (rawSqlite) secureClear(rawSqlite);
          if (subkey) secureClear(subkey);
          ephemeral.close();
        }
      })();
      putRemoteDb(vaultId, remoteDb);
      const manifest = readRemoteManifest(vaultId);
      putRemoteManifest(vaultId, {
        ...manifest,
        dbSha256: sha256Hex(remoteDb),
        updatedAt: Date.now() + 1000,
      });

      const result = await syncVaultNow(vaultId, DEK);
      expect(result.outcome).toBe('conflict');

      const raw = readRawProfile(vaultId);
      expect(raw.pendingUpload).toBe(false);
      expect(raw.consecutiveRetryFailures).toBe(0);
      expect(raw.nextRetryAt).toBeNull();
      expect(statusEvents.at(-1)!.status).toBe('conflict');

      const requestsAfterConflict = server.requests.length;
      await vi.advanceTimersByTimeAsync(FIVE_MINUTES_MS);
      await settle();
      expect(server.requests.length).toBe(requestsAfterConflict);
      closeDatabase();
    });

    it('clears the scheduled retry timer when cancelPendingWebDavSync() is called', async () => {
      const { vaultId } = await setupSynced();
      editLocalDb(vaultId, (db) => addItemToActiveDb('item-cancel-retry', 'Cancel Retry Entry'));

      server.mode = 'network';
      await expect(syncVaultNow(vaultId, DEK)).rejects.toBeInstanceOf(WebDavError);
      expect(readRawProfile(vaultId).nextRetryAt).not.toBeNull();

      cancelPendingWebDavSync(vaultId);
      server.mode = 'ok';
      server.requests = [];
      await vi.advanceTimersByTimeAsync(ONE_HOUR_MS);
      await settle();
      expect(server.requests).toHaveLength(0);
      expect(readRawProfile(vaultId).consecutiveRetryFailures).toBe(1);
    });
  });

  describe('handleNetworkOnlineHint', () => {
    it('triggers an immediate pending sync once, clears nextRetryAt, and is throttled to 3s', async () => {
      const { vaultId } = await setupSynced();
      editLocalDb(vaultId, (db) => addItemToActiveDb('item-online', 'Online Hint Entry'));
      const newSha = localDbSha(vaultId);
      statusEvents = [];

      // Create a pending transient failure (schedules retry in 15s).
      server.mode = 'network';
      await expect(syncVaultNow(vaultId, DEK)).rejects.toBeInstanceOf(WebDavError);
      expect(readRawProfile(vaultId).pendingUpload).toBe(true);
      expect(readRawProfile(vaultId).nextRetryAt).not.toBeNull();

      // First hint while still offline triggers a sync that fails again
      // (failure #2), scheduling the next backoff and consuming the throttle.
      const requestsBeforeHint = server.requests.length;
      expect(handleNetworkOnlineHint(vaultId)).toBe(true);
      await waitFor(() => readRawProfile(vaultId).consecutiveRetryFailures === 2);
      await settle();
      expect(server.requests.length).toBeGreaterThan(requestsBeforeHint);

      // Immediate second hint is throttled.
      expect(handleNetworkOnlineHint(vaultId)).toBe(false);

      // After 3 seconds the throttle expires; server is back and sync succeeds.
      server.mode = 'ok';
      await vi.advanceTimersByTimeAsync(3_000);
      expect(handleNetworkOnlineHint(vaultId)).toBe(true);
      await waitFor(() => getWebDavConfig(vaultId)!.pendingUpload === false);
      await settle();

      const profile = getWebDavConfig(vaultId)!;
      expect(profile.pendingUpload).toBe(false);
      expect(profile.nextRetryAt).toBeNull();
      expect(profile.lastError).toBeNull();
      expect(profile.lastSyncedDbSha256).toBe(newSha);
      expect(readRawProfile(vaultId).consecutiveRetryFailures).toBe(0);
      expect(readRemoteManifest(vaultId).dbSha256).toBe(newSha);

      // Retry timer originally scheduled at +15s must not fire extra syncs.
      const requestsAfterRecovery = server.requests.length;
      await vi.advanceTimersByTimeAsync(ONE_HOUR_MS);
      await settle();
      expect(server.requests.length).toBe(requestsAfterRecovery);
    });

    it('returns false when there is no pending upload, wrong vault, or no session key', async () => {
      const { vaultId } = await setupSynced();

      // No pending upload.
      expect(handleNetworkOnlineHint(vaultId)).toBe(false);

      editLocalDb(vaultId, (db) => addItemToActiveDb('item-hint-off', 'Hint Off Entry'));
      server.mode = 'network';
      await expect(syncVaultNow(vaultId, DEK)).rejects.toBeInstanceOf(WebDavError);
      expect(readRawProfile(vaultId).pendingUpload).toBe(true);

      // Wrong/unknown vault id.
      expect(handleNetworkOnlineHint('not-a-uuid')).toBe(false);
      expect(handleNetworkOnlineHint('other-vault')).toBe(false);

      // Not the active vault.
      sessionState.vaultId = 'someone-else';
      expect(handleNetworkOnlineHint(vaultId)).toBe(false);

      // Active vault but locked (missing DEK).
      sessionState.vaultId = vaultId;
      sessionState.dek = null;
      expect(handleNetworkOnlineHint(vaultId)).toBe(false);

      // No session provider.
      sessionState.dek = DEK;
      configureWebDavSessionProvider(null);
      expect(handleNetworkOnlineHint(vaultId)).toBe(false);

      // Still pending, nothing was triggered.
      expect(readRawProfile(vaultId).pendingUpload).toBe(true);
      expect(readRawProfile(vaultId).consecutiveRetryFailures).toBe(1);
    });
  });
});
