import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  cancelPendingWebDavSync,
  connectWebDavVault,
  discoverRemoteWebDavVaults,
  getWebDavConfig,
  saveWebDavConfig,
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
  getVaultById,
  invalidateRegistryCache,
  resolveVaultDatabasePath,
} from '../../src/main/file-system/vaultRegistry';
import {
  resolveVaultAttachmentsDir,
  resolveVaultAuthPath,
} from '../../src/main/file-system/vaultPathResolver';
import {
  clearPreUnlockAuditBuffer,
  flushPreUnlockAuditEvents,
} from '../../src/main/services/auditLogService';
import { WEBDAV_SYNC_CONFIG } from '../../src/shared/constants';
import type {
  RecoveryKeySlot,
  WebDavConnectionInput,
  WrappedKeySlot,
} from '../../src/shared/types';

/**
 * Fase 4 / Sub-task 4.2.1 (v0.18.0) — WebDAV onboarding integration flow over
 * a real loopback HTTP WebDAV server (real `fetch` transport):
 * Device A creates + pushes a vault (with a recovery key slot), Device B
 * discovers and connects it, unlocks with the same master key material,
 * verifies `recoveryKeySlot` is preserved byte-for-byte, pulls as `up_to_date`,
 * pushes a local edit back, and Device C sees the pushed item.
 */

const testDataDir = join(process.cwd(), 'test-data', 'webdav-onboarding-flow');
const safeStorageState = vi.hoisted(() => ({ available: true }));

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

const DEK = Buffer.alloc(32, 0x55);
const WEBDAV_USER = 'alice';
const WEBDAV_PASS = 'WebDav!OnboardingFlow2026#Secret';
const REMOTE_ROOT = '/SecurePass';
const RECOVERY_HINT = 'A7K9-...-3M2Q';

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

interface ServerFile {
  bytes: Buffer;
  etag: string;
}

interface RequestRecord {
  method: string;
  path: string;
}

/**
 * Minimal local WebDAV mock (MKCOL / OPTIONS / PROPFIND / GET / PUT with
 * If-Match + ETag + Basic auth) served over loopback HTTP. Used to exercise
 * the real `fetch` transport with `allowInsecureLocalhost: true`.
 */
class LocalWebDavServer {
  files = new Map<string, ServerFile>();
  dirs = new Set<string>();
  requests: RequestRecord[] = [];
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
    this.requests.push({ method, path });
    const expectedAuth = `Basic ${Buffer.from(`${WEBDAV_USER}:${WEBDAV_PASS}`).toString('base64')}`;
    if (req.headers.authorization !== expectedAuth) {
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

function connectionInput(): WebDavConnectionInput {
  return {
    serverUrl: server.baseUrl,
    username: WEBDAV_USER,
    password: WEBDAV_PASS,
    remotePath: REMOTE_ROOT,
    allowInsecureLocalhost: true,
  };
}

function remotePath(vaultId: string, relative: string): string {
  return `/dav${REMOTE_ROOT}/${vaultId}/${relative}`;
}

function readRemoteJson<T>(vaultId: string, relative: string): T {
  const file = server.files.get(remotePath(vaultId, relative));
  if (!file) throw new Error(`Missing remote file: ${relative}`);
  return JSON.parse(file.bytes.toString('utf-8')) as T;
}

function seedVaultWithRecovery(name: string): { vaultId: string; databasePath: string } {
  const vault = createVaultMetadata({ name });
  migrateVaultDatabase(vault.id, DEK);

  const masterKeySlot = {
    wrappedDek: Buffer.alloc(48, 9).toString('base64'),
    salt: Buffer.alloc(32, 7).toString('base64'),
    kdfAlgorithm: 'argon2id',
    kdfParams: { algorithm: 'argon2id', memoryCost: 47104, timeCost: 1, parallelism: 1 },
    createdAt: 1700000000000,
  } as unknown as WrappedKeySlot;

  const recoveryKeySlot = {
    wrappedDek: Buffer.alloc(48, 11).toString('base64'),
    salt: Buffer.alloc(32, 12).toString('base64'),
    kdfAlgorithm: 'argon2id',
    kdfParams: { algorithm: 'argon2id', memoryCost: 47104, timeCost: 1, parallelism: 1 },
    createdAt: 1700000001000,
    keyHint: RECOVERY_HINT,
  } as unknown as RecoveryKeySlot;

  writeVaultAuthMetadata(vault.id, {
    salt: Buffer.alloc(32, 1),
    kdfAlgorithm: 'argon2id',
    kdfIterations: 3,
    kdfMemory: 47104,
    kdfParallelism: 1,
    verificationHash: 'a'.repeat(64),
    createdAt: 1700000000000,
    masterKeySlot,
    recoveryKeySlot,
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

describe('WebDAV onboarding integration flow', () => {
  beforeAll(async () => {
    await initializeSqlJs();
    await server.start();
  });

  beforeEach(() => {
    safeStorageState.available = true;
    wipeLocalDevice();
    server.requests = [];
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

  it('completes Device A push -> Device B discover/connect -> unlock -> recoveryKeySlot intact -> sync back -> Device C sees edits', async () => {
    // --- Device A: create vault with recovery slot, push to WebDAV ---
    const a = seedVaultWithRecovery('Device A Vault');
    saveWebDavConfig(
      a.vaultId,
      {
        enabled: true,
        serverUrl: server.baseUrl,
        username: WEBDAV_USER,
        password: WEBDAV_PASS,
        remotePath: REMOTE_ROOT,
        autoSyncOnUnlock: true,
        autoSyncOnSave: false,
        allowInsecureLocalhost: true,
        periodicSyncIntervalMinutes: 0,
      },
      DEK,
    );
    const pushResult = await syncVaultNow(a.vaultId, DEK);
    expect(pushResult.outcome).toBe('pushed');
    cancelPendingWebDavSync();

    const remoteManifest = readRemoteJson<WebDavSyncManifest>(
      a.vaultId,
      WEBDAV_SYNC_CONFIG.MANIFEST_FILENAME,
    );
    expect(remoteManifest.vaultId).toBe(a.vaultId);
    expect(remoteManifest.attachments['note.enc']).toBeTruthy();
    expect(remoteManifest.attachments['ignored.txt']).toBeUndefined();

    const remoteDbBytes = Buffer.from(
      server.files.get(remotePath(a.vaultId, WEBDAV_SYNC_CONFIG.DB_FILENAME))!.bytes,
    );
    const remoteAuth = readRemoteJson<{
      recoveryKeySlot?: RecoveryKeySlot | null;
    }>(a.vaultId, WEBDAV_SYNC_CONFIG.AUTH_FILENAME);
    const remoteAttachment = Buffer.from(
      server.files.get(remotePath(a.vaultId, `${WEBDAV_SYNC_CONFIG.ATTACHMENTS_DIR}/note.enc`))!
        .bytes,
    );
    expect(remoteAuth.recoveryKeySlot?.keyHint).toBe(RECOVERY_HINT);
    expect(sha256Hex(remoteDbBytes)).toBe(remoteManifest.dbSha256);

    // --- Device B: fresh local state ---
    wipeLocalDevice();

    const discovered = await discoverRemoteWebDavVaults(connectionInput());
    expect(discovered).toHaveLength(1);
    expect(discovered[0]).toMatchObject({
      vaultId: a.vaultId,
      dbSha256: remoteManifest.dbSha256,
      updatedAt: remoteManifest.updatedAt,
      attachmentCount: 1,
      alreadyExistsLocally: false,
      keyfileRequired: false,
    });

    const connected = await connectWebDavVault({
      ...connectionInput(),
      remoteVaultId: a.vaultId,
      localVaultName: 'Restored Vault',
      autoSyncOnSave: false,
      periodicSyncIntervalMinutes: 0,
    });
    cancelPendingWebDavSync();

    expect(connected.vault.id).toBe(a.vaultId);
    expect(connected.vault.name).toBe('Restored Vault');
    expect(connected.downloadedAttachments).toBe(1);
    expect(connected.keyfileRequired).toBe(false);
    expect(connected.credentialsSaved).toBe(true);

    // Local files match the remote bytes and the recovery slot survived intact.
    const localDbBytes = readFileSync(resolveVaultDatabasePath(a.vaultId));
    expect(sha256Hex(localDbBytes)).toBe(remoteManifest.dbSha256);
    expect(localDbBytes.equals(remoteDbBytes)).toBe(true);

    const localAuth = JSON.parse(readFileSync(resolveVaultAuthPath(a.vaultId), 'utf-8')) as {
      recoveryKeySlot?: RecoveryKeySlot | null;
    };
    expect(localAuth.recoveryKeySlot).toEqual(remoteAuth.recoveryKeySlot);
    expect(localAuth.recoveryKeySlot?.keyHint).toBe(RECOVERY_HINT);

    const localAttachment = readFileSync(join(resolveVaultAttachmentsDir(a.vaultId), 'note.enc'));
    expect(localAttachment.equals(remoteAttachment)).toBe(true);
    expect(existsSync(join(resolveVaultAttachmentsDir(a.vaultId), 'ignored.txt'))).toBe(false);

    const profile = getWebDavConfig(a.vaultId);
    expect(profile).toMatchObject({
      enabled: true,
      serverUrl: server.baseUrl,
      remotePath: REMOTE_ROOT,
      allowInsecureLocalhost: true,
      hasPassword: true,
    });

    // No remote writes are needed right after connect.
    server.requests = [];
    const upToDate = await syncVaultNow(a.vaultId, DEK);
    expect(upToDate.outcome).toBe('up_to_date');
    expect(server.requests.filter((r) => r.method === 'PUT')).toHaveLength(0);

    // Unlock with the same master key: DB opens, buffered audit flushes, DB is
    // editable (same DEK still decrypts the vault DB).
    openDatabaseForVault(a.vaultId, DEK);
    try {
      const flushed = flushPreUnlockAuditEvents(a.vaultId);
      expect(flushed).toBeGreaterThanOrEqual(1);
      const audit = new AuditLogRepository().query({ eventType: 'webdav_vault_connected' });
      expect(audit.events.length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(audit.events)).not.toContain(WEBDAV_PASS);
      expect(JSON.stringify(audit.events)).not.toContain(WEBDAV_USER);

      getDatabase().run(
        `INSERT INTO items
          (id, folder_id, title, username, password_encrypted, password_updated_at, url,
           notes_encrypted, emoji, cover_image, created_at, updated_at, is_favorite, sort_order,
           otp_secret, otp_period, otp_digits, otp_algorithm)
         VALUES (?, 'f-base', ?, ?, ?, ?, '', ?, NULL, NULL, ?, ?, 0, 0, NULL, 30, 6, 'SHA1')`,
        [
          'item-after-connect',
          'After Connect Entry',
          'after-user',
          encryptString('AfterConnectPass!1', DEK),
          2000,
          encryptString('after connect note', DEK),
          2000,
          2000,
        ],
      );
      saveDatabase({ forceOverwrite: true });
    } finally {
      closeDatabase();
    }

    // Push the Device B edit back to the same WebDAV server.
    const pushedBack = await syncVaultNow(a.vaultId, DEK);
    expect(pushedBack.outcome).toBe('pushed');

    const updatedManifest = readRemoteJson<WebDavSyncManifest>(
      a.vaultId,
      WEBDAV_SYNC_CONFIG.MANIFEST_FILENAME,
    );
    const localShaAfterEdit = sha256Hex(readFileSync(resolveVaultDatabasePath(a.vaultId)));
    expect(updatedManifest.dbSha256).toBe(localShaAfterEdit);
    expect(updatedManifest.updatedAt).toBeGreaterThan(remoteManifest.updatedAt);
    const updatedRemoteDb = server.files.get(
      remotePath(a.vaultId, WEBDAV_SYNC_CONFIG.DB_FILENAME),
    )!.bytes;
    expect(sha256Hex(updatedRemoteDb)).toBe(localShaAfterEdit);

    // --- Device C: fresh device connects and reads the pushed item ---
    wipeLocalDevice();
    const connectedC = await connectWebDavVault({
      ...connectionInput(),
      remoteVaultId: a.vaultId,
      localVaultName: 'Device C Vault',
      autoSyncOnSave: false,
      periodicSyncIntervalMinutes: 0,
    });
    cancelPendingWebDavSync();
    expect(connectedC.vault.id).toBe(a.vaultId);
    expect(connectedC.downloadedAttachments).toBe(1);
    expect(getVaultById(a.vaultId)?.name).toBe('Device C Vault');

    openDatabaseForVault(a.vaultId, DEK);
    try {
      const stmt = getDatabase().prepare('SELECT title FROM items ORDER BY title');
      const titles: string[] = [];
      try {
        while (stmt.step()) {
          titles.push(String((stmt.getAsObject() as { title: string }).title));
        }
      } finally {
        stmt.free();
      }
      expect(titles).toContain('Base Account');
      expect(titles).toContain('After Connect Entry');
    } finally {
      closeDatabase();
    }

    const finalAuth = JSON.parse(readFileSync(resolveVaultAuthPath(a.vaultId), 'utf-8')) as {
      recoveryKeySlot?: RecoveryKeySlot | null;
    };
    expect(finalAuth.recoveryKeySlot).toEqual(remoteAuth.recoveryKeySlot);
  });
});
