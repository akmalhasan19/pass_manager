import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  cancelPendingWebDavSync,
  configureWebDavSessionProvider,
  getWebDavConfig,
  getWebDavConfigPath,
  handleNetworkOnlineHint,
  saveWebDavConfig,
  scheduleAutoSyncAfterSave,
  setWebDavStatusListener,
  syncVaultNow,
  type WebDavSyncManifest,
} from '../../src/main/services/webdavSyncService';
import {
  closeDatabase,
  getDatabase,
  initializeSqlJs,
  openDatabaseForVault,
  saveDatabase,
} from '../../src/main/database/connection';
import { migrateVaultDatabase } from '../../src/main/database/migrations';
import { AuditLogRepository } from '../../src/main/database/repositories/AuditLogRepository';
import { encryptString } from '../../src/main/crypto/encryption';
import { createVaultMetadata } from '../../src/main/file-system/storageManager';
import { writeVaultAuthMetadata } from '../../src/main/file-system/vaultAuthStorage';
import {
  invalidateRegistryCache,
  resolveVaultDatabasePath,
} from '../../src/main/file-system/vaultRegistry';
import { resolveVaultAttachmentsDir } from '../../src/main/file-system/vaultPathResolver';
import { clearPreUnlockAuditBuffer } from '../../src/main/services/auditLogService';
import { WEBDAV_SYNC_CONFIG } from '../../src/shared/constants';
import type { WebDavStatusEvent, WrappedKeySlot } from '../../src/shared/types';

/**
 * Fase 4 / Sub-task 4.2.2 (v0.18.0) — offline retry integration flow over a
 * real loopback HTTP WebDAV server:
 * saving a local change while the server returns 503 schedules a retry
 * (`pending_retry` + `pendingUpload: true`), then after the server recovers a
 * network-online hint auto-pushes the edit, clears `pendingUpload`, updates
 * the remote manifest, and audits `webdav_sync_retried`.
 */

const testDataDir = join(process.cwd(), 'test-data', 'webdav-offline-retry-flow');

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
    isEncryptionAvailable: () => false,
    encryptString: () => {
      throw new Error('safeStorage should not be used in this test');
    },
    decryptString: () => {
      throw new Error('safeStorage should not be used in this test');
    },
  },
}));

const DEK = Buffer.alloc(32, 0x66);
const WEBDAV_USER = 'alice';
const WEBDAV_PASS = 'WebDav!OfflineRetry2026#Secret';
const REMOTE_ROOT = '/SecurePass';

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

interface ServerFile {
  bytes: Buffer;
  etag: string;
}

/**
 * Minimal local WebDAV mock over loopback HTTP with a toggleable 503 outage.
 */
class LocalWebDavServer {
  files = new Map<string, ServerFile>();
  dirs = new Set<string>();
  mode: 'ok' | 'http503' = 'ok';
  private etagCounter = 0;
  private server: Server | null = null;
  baseUrl = '';

  private normalize(rawUrl: string): string {
    const pathname = decodeURIComponent(new URL(rawUrl, 'http://127.0.0.1').pathname);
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
    const selfFile = this.files.get(path);
    if (selfFile) {
      responses.push(
        `<d:response><d:href>${this.xmlEscape(path)}</d:href><d:propstat><d:prop>` +
          `<d:resourcetype/><d:getetag>${this.xmlEscape(selfFile.etag)}</d:getetag>` +
          `<d:getcontentlength>${selfFile.bytes.length}</d:getcontentlength>` +
          `</d:prop></d:propstat></d:response>`,
      );
    } else if (this.isDir(path)) {
      responses.push(
        `<d:response><d:href>${this.xmlEscape(path)}/</d:href><d:propstat><d:prop>` +
          `<d:resourcetype><d:collection/></d:resourcetype>` +
          `</d:prop></d:propstat></d:response>`,
      );
      if (depth === '1') {
        const prefix = path === '/' ? '/' : `${path}/`;
        for (const [filePath, file] of this.files) {
          if (!filePath.startsWith(prefix)) continue;
          if (filePath.slice(prefix.length).includes('/')) continue;
          responses.push(
            `<d:response><d:href>${this.xmlEscape(filePath)}</d:href><d:propstat><d:prop>` +
              `<d:resourcetype/><d:getetag>${this.xmlEscape(file.etag)}</d:getetag>` +
              `<d:getcontentlength>${file.bytes.length}</d:getcontentlength>` +
              `</d:prop></d:propstat></d:response>`,
          );
        }
        for (const dirPath of this.dirs) {
          if (dirPath === path || !dirPath.startsWith(prefix)) continue;
          if (dirPath.slice(prefix.length).includes('/')) continue;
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

  private handler = (
    req: import('node:http').IncomingMessage,
    res: import('node:http').ServerResponse,
  ) => {
    const method = req.method ?? 'GET';
    const path = this.normalize(req.url ?? '/');

    if (this.mode === 'http503') {
      req.resume();
      res.writeHead(503).end();
      return;
    }

    const expectedAuth = `Basic ${Buffer.from(`${WEBDAV_USER}:${WEBDAV_PASS}`).toString('base64')}`;
    if (req.headers.authorization !== expectedAuth) {
      req.resume();
      res.writeHead(401).end();
      return;
    }

    if (method === 'MKCOL') {
      req.resume();
      if (this.files.has(path) || this.dirs.has(path)) {
        res.writeHead(405).end();
        return;
      }
      this.dirs.add(path);
      res.writeHead(201).end();
      return;
    }

    if (method === 'OPTIONS') {
      req.resume();
      res.writeHead(200).end();
      return;
    }

    if (method === 'PROPFIND') {
      req.resume();
      const depth = req.headers.depth === '1' ? '1' : '0';
      if (!this.isDir(path) && !this.files.has(path)) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
      res.end(this.propfindXml(path, depth));
      return;
    }

    if (method === 'GET') {
      req.resume();
      const file = this.files.get(path);
      if (!file) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { ETag: file.etag, 'Content-Length': file.bytes.length });
      res.end(file.bytes);
      return;
    }

    if (method === 'PUT') {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        const existing = this.files.get(path);
        const ifMatch = req.headers['if-match'];
        if (typeof ifMatch === 'string' && (!existing || existing.etag !== ifMatch)) {
          res.writeHead(412).end();
          return;
        }
        this.etagCounter += 1;
        const etag = `"v${this.etagCounter}"`;
        this.files.set(path, { bytes: Buffer.concat(chunks), etag });
        res.writeHead(existing ? 204 : 201, { ETag: etag }).end();
      });
      return;
    }

    req.resume();
    res.writeHead(405).end();
  };

  async start(): Promise<void> {
    this.server = createServer(this.handler);
    await new Promise<void>((resolve) => {
      this.server!.listen(0, '127.0.0.1', () => resolve());
    });
    const address = this.server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${address.port}/dav`;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const server = new LocalWebDavServer();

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

function wipeLocalDevice(): void {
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
}

function seedVault(): { vaultId: string; databasePath: string } {
  const vault = createVaultMetadata({ name: 'Offline Retry Vault' });
  migrateVaultDatabase(vault.id, DEK);

  const masterKeySlot = {
    wrappedDek: Buffer.alloc(48, 9).toString('base64'),
    salt: Buffer.alloc(32, 7).toString('base64'),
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

function remotePath(vaultId: string, relative: string): string {
  return `/dav${REMOTE_ROOT}/${vaultId}/${relative}`;
}

function readRemoteManifest(vaultId: string): WebDavSyncManifest {
  const file = server.files.get(remotePath(vaultId, WEBDAV_SYNC_CONFIG.MANIFEST_FILENAME));
  if (!file) throw new Error('Missing remote manifest');
  return JSON.parse(file.bytes.toString('utf-8')) as WebDavSyncManifest;
}

function localDbSha(vaultId: string): string {
  return sha256Hex(readFileSync(resolveVaultDatabasePath(vaultId)));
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

async function waitFor(condition: () => boolean, timeoutMs = 12_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('waitFor timed out');
}

let statusEvents: WebDavStatusEvent[] = [];
let sessionState: { vaultId: string | null; dek: Buffer | null } = { vaultId: null, dek: DEK };

describe('WebDAV offline retry integration flow', () => {
  beforeAll(async () => {
    await initializeSqlJs();
    await server.start();
  });

  beforeEach(() => {
    wipeLocalDevice();
    server.mode = 'ok';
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
    server.mode = 'ok';
  });

  afterAll(async () => {
    try {
      closeDatabase();
    } catch {
      // Ignore cleanup errors.
    }
    cancelPendingWebDavSync();
    await server.stop();
    rmSync(testDataDir, { recursive: true, force: true });
  });

  it('queues a save while the server is unavailable, then auto-pushes on network-online recovery', async () => {
    const { vaultId } = seedVault();
    sessionState.vaultId = vaultId;
    saveWebDavConfig(
      vaultId,
      {
        enabled: true,
        serverUrl: server.baseUrl,
        username: WEBDAV_USER,
        password: WEBDAV_PASS,
        remotePath: REMOTE_ROOT,
        autoSyncOnUnlock: true,
        autoSyncOnSave: true,
        allowInsecureLocalhost: true,
        periodicSyncIntervalMinutes: 0,
      },
      DEK,
    );

    const baseline = await syncVaultNow(vaultId, DEK);
    expect(baseline.outcome).toBe('pushed');
    cancelPendingWebDavSync();
    const baselineSha = readRemoteManifest(vaultId).dbSha256;
    expect(baselineSha).toBe(localDbSha(vaultId));

    // Local edit + save while server is down (503 on every request).
    openDatabaseForVault(vaultId, DEK);
    addItemToActiveDb('item-offline', 'Created While Offline');
    saveDatabase({ forceOverwrite: true });
    statusEvents = [];
    server.mode = 'http503';
    scheduleAutoSyncAfterSave(vaultId);

    await waitFor(() => readRawProfile(vaultId).pendingUpload === true);

    let raw = readRawProfile(vaultId);
    expect(raw.pendingUpload).toBe(true);
    expect(raw.consecutiveRetryFailures).toBe(1);
    expect(raw.nextRetryAt).not.toBeNull();
    expect(raw.lastError).toBeTruthy();
    expect(statusEvents.at(-1)).toMatchObject({
      status: 'pending_retry',
      pendingUpload: true,
    });
    expect(statusEvents.some((e) => e.status === 'synced')).toBe(false);

    const pendingProfile = getWebDavConfig(vaultId)!;
    expect(pendingProfile.pendingUpload).toBe(true);
    expect(pendingProfile.nextRetryAt).not.toBeNull();
    expect(getWebDavConfig(vaultId)!.lastSyncedDbSha256).toBe(baselineSha);
    expect(readRemoteManifest(vaultId).dbSha256).toBe(baselineSha);
    expect(localDbSha(vaultId)).not.toBe(baselineSha);

    // Server recovers; `notifyOnline` triggers an immediate pending push.
    server.mode = 'ok';
    expect(handleNetworkOnlineHint(vaultId)).toBe(true);
    await waitFor(() => readRawProfile(vaultId).pendingUpload === false);

    raw = readRawProfile(vaultId);
    expect(raw.pendingUpload).toBe(false);
    expect(raw.consecutiveRetryFailures).toBe(0);
    expect(raw.nextRetryAt).toBeNull();
    expect(raw.lastError).toBeNull();

    const recoveredProfile = getWebDavConfig(vaultId)!;
    const localSha = localDbSha(vaultId);
    expect(recoveredProfile.pendingUpload).toBe(false);
    expect(recoveredProfile.nextRetryAt).toBeNull();
    expect(recoveredProfile.lastSyncedDbSha256).toBe(localSha);
    expect(readRemoteManifest(vaultId).dbSha256).toBe(localSha);
    expect(readRemoteManifest(vaultId).dbSha256).not.toBe(baselineSha);
    expect(statusEvents.at(-1)!.status).toBe('synced');

    const completed = new AuditLogRepository().query({ eventType: 'webdav_sync_completed' });
    expect(completed.events.length).toBeGreaterThanOrEqual(1);
    expect(completed.events[0]!.metadata).toMatchObject({
      syncOutcome: 'pushed',
      remoteHost: new URL(server.baseUrl).host,
    });
    expect(JSON.stringify(completed.events)).not.toContain(WEBDAV_PASS);
    expect(JSON.stringify(completed.events)).not.toContain(WEBDAV_USER);

    const failed = new AuditLogRepository().query({ eventType: 'webdav_sync_failed' });
    expect(failed.events.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(failed.events)).not.toContain(WEBDAV_PASS);
    expect(JSON.stringify(failed.events)).not.toContain(WEBDAV_USER);

    // The stale retry timer scheduled at +15s must not fire another sync.
    cancelPendingWebDavSync();
    expect(existsSync(resolveVaultDatabasePath(vaultId))).toBe(true);
  });
});
