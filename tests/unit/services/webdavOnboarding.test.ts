import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  cancelPendingWebDavSync,
  connectWebDavVault,
  discoverRemoteWebDavVaults,
  getWebDavConfig,
  getWebDavConfigPath,
  saveWebDavConfig,
  syncVaultNow,
  WebDavSyncError,
  type WebDavSyncManifest,
} from '../../../src/main/services/webdavSyncService';
import {
  closeDatabase,
  getDatabase,
  initializeSqlJs,
  openDatabaseForVault,
  saveDatabase,
} from '../../../src/main/database/connection';
import { migrateVaultDatabase } from '../../../src/main/database/migrations';
import { AuditLogRepository } from '../../../src/main/database/repositories/AuditLogRepository';
import { encryptString } from '../../../src/main/crypto/encryption';
import { createVaultMetadata } from '../../../src/main/file-system/storageManager';
import { writeVaultAuthMetadata } from '../../../src/main/file-system/vaultAuthStorage';
import {
  getVaultById,
  invalidateRegistryCache,
  resolveVaultDatabasePath,
} from '../../../src/main/file-system/vaultRegistry';
import {
  resolveVaultAttachmentsDir,
  resolveVaultAuthPath,
} from '../../../src/main/file-system/vaultPathResolver';
import {
  clearPreUnlockAuditBuffer,
  flushPreUnlockAuditEvents,
  getPendingPreUnlockAuditEventCount,
} from '../../../src/main/services/auditLogService';
import { WEBDAV_SYNC_CONFIG } from '../../../src/shared/constants';
import type {
  WebDavConnectVaultInput,
  WebDavConnectionInput,
  WrappedKeySlot,
} from '../../../src/shared/types';

/**
 * Fase 2 / Sub-task 4.1.3 (v0.18.0) — WebDAV onboarding discovery & connect:
 * metadata-only discovery, input validation, all-or-nothing rollback,
 * credential storage fallback, and pre-unlock audit buffering.
 */

const testDataDir = join(process.cwd(), 'test-data', 'webdav-onboarding');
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

function resetAll(): void {
  wipeLocalDevice();
  server = new FakeWebDavServer();
  safeStorageState.available = false;
  vi.stubGlobal('fetch', server.fetchImpl);
}

interface SeedOptions {
  name?: string;
  keyfileRequired?: boolean;
}

function seedVault(options: SeedOptions = {}): { vaultId: string; databasePath: string } {
  const vault = createVaultMetadata({ name: options.name ?? 'WebDAV Vault' });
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
    ...(options.keyfileRequired ? { keyfileRequired: true, keyfileFingerprint: 'a1b2c3d4' } : {}),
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
  writeFileSync(join(attachmentsDir, 'ignored.txt'), Buffer.from('not-an-enc-file'));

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
    ...overrides,
  };
}

function connectionInput(overrides: Partial<WebDavConnectionInput> = {}): WebDavConnectionInput {
  return {
    serverUrl: SERVER_URL,
    username: WEBDAV_USER,
    password: WEBDAV_PASS,
    remotePath: REMOTE_ROOT,
    allowInsecureLocalhost: false,
    ...overrides,
  };
}

function connectInput(
  remoteVaultId: string,
  overrides: Partial<WebDavConnectVaultInput> = {},
): WebDavConnectVaultInput {
  return {
    ...connectionInput(),
    remoteVaultId,
    localVaultName: 'Restored Vault',
    autoSyncOnSave: false,
    ...overrides,
  };
}

function remotePrefix(vaultId: string): string {
  return `/dav${REMOTE_ROOT}/${vaultId}`;
}

function remotePath(vaultId: string, relative: string): string {
  return `${remotePrefix(vaultId)}/${relative}`;
}

function putRemoteFile(vaultId: string, relative: string, bytes: Buffer): void {
  server.etagCounter += 1;
  const etag = `"m${server.etagCounter}"`;
  server.files.set(remotePath(vaultId, relative), { bytes, etag });
}

function readRemoteJson<T>(vaultId: string, relative: string): T {
  const file = server.files.get(remotePath(vaultId, relative));
  if (!file) throw new Error(`Missing remote file: ${relative}`);
  return JSON.parse(file.bytes.toString('utf-8')) as T;
}

function patchManifest(
  vaultId: string,
  mutate: (manifest: WebDavSyncManifest) => WebDavSyncManifest,
): WebDavSyncManifest {
  const current = readRemoteJson<WebDavSyncManifest>(vaultId, WEBDAV_SYNC_CONFIG.MANIFEST_FILENAME);
  const next = mutate(current);
  putRemoteFile(
    vaultId,
    WEBDAV_SYNC_CONFIG.MANIFEST_FILENAME,
    Buffer.from(JSON.stringify(next, null, 2), 'utf-8'),
  );
  return next;
}

interface RemoteSeed {
  vaultId: string;
  databasePath: string;
  dbBytes: Buffer;
  authBytes: Buffer;
  attachmentBytes: Buffer;
  manifest: WebDavSyncManifest;
}

async function seedRemoteVault(options: SeedOptions = {}): Promise<RemoteSeed> {
  const seeded = seedVault(options);
  saveWebDavConfig(seeded.vaultId, configInput(), DEK);
  const pushResult = await syncVaultNow(seeded.vaultId, DEK);
  expect(pushResult.outcome).toBe('pushed');
  cancelPendingWebDavSync();

  const manifest = readRemoteJson<WebDavSyncManifest>(
    seeded.vaultId,
    WEBDAV_SYNC_CONFIG.MANIFEST_FILENAME,
  );
  return {
    vaultId: seeded.vaultId,
    databasePath: seeded.databasePath,
    dbBytes: readFileSync(seeded.databasePath),
    authBytes: Buffer.from(
      server.files.get(remotePath(seeded.vaultId, WEBDAV_SYNC_CONFIG.AUTH_FILENAME))!.bytes,
    ),
    attachmentBytes: Buffer.from(
      server.files.get(
        remotePath(seeded.vaultId, `${WEBDAV_SYNC_CONFIG.ATTACHMENTS_DIR}/note.enc`),
      )!.bytes,
    ),
    manifest,
  };
}

function expectNoLocalState(vaultId: string): void {
  expect(getVaultById(vaultId)).toBeNull();
  expect(getWebDavConfig(vaultId)).toBeNull();
  expect(existsSync(resolveVaultDatabasePath(vaultId))).toBe(false);
  expect(existsSync(resolveVaultAuthPath(vaultId))).toBe(false);
  expect(existsSync(resolveVaultAttachmentsDir(vaultId))).toBe(false);
  expect(getPendingPreUnlockAuditEventCount(vaultId)).toBe(0);
}

async function expectSyncErrorCode(
  promiseFactory: () => Promise<unknown>,
  code: string,
): Promise<WebDavSyncError> {
  let caught: unknown = null;
  try {
    await promiseFactory();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(WebDavSyncError);
  const syncError = caught as WebDavSyncError;
  expect(syncError.code).toBe(code);
  return syncError;
}

describe('webdavSyncService onboarding', () => {
  beforeAll(async () => {
    await initializeSqlJs();
  });

  beforeEach(() => {
    resetAll();
  });

  afterEach(() => {
    cancelPendingWebDavSync();
    try {
      closeDatabase();
    } catch {
      // Ignore cleanup errors.
    }
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    resetAll();
    try {
      closeDatabase();
    } catch {
      // Ignore cleanup errors.
    }
  });

  describe('discoverRemoteWebDavVaults', () => {
    it('discovers only valid UUID vault directories, metadata-only, sorted by updatedAt', async () => {
      const vaultA = await seedRemoteVault({ name: 'Vault A' });
      wipeLocalDevice();
      const vaultB = await seedVault({ name: 'Vault B' });
      saveWebDavConfig(vaultB.vaultId, configInput(), DEK);
      await syncVaultNow(vaultB.vaultId, DEK);
      cancelPendingWebDavSync();
      wipeLocalDevice();

      // Junk directory + valid-UUID directory without manifest + stray file.
      server.dirs.add(`/dav${REMOTE_ROOT}/not-a-uuid`);
      server.dirs.add(`/dav${REMOTE_ROOT}/123e4567-e89b-42d3-a456-426614174000`);
      server.etagCounter += 1;
      server.files.set(`/dav${REMOTE_ROOT}/README.txt`, {
        bytes: Buffer.from('stray file'),
        etag: `"m${server.etagCounter}"`,
      });

      // Deterministic ordering regardless of wall-clock resolution.
      patchManifest(vaultA.vaultId, (m) => ({ ...m, updatedAt: 2000 }));
      patchManifest(vaultB.vaultId, (m) => ({ ...m, updatedAt: 3000 }));

      server.requests = [];
      const input = connectionInput();
      const summaries = await discoverRemoteWebDavVaults(input);

      expect(input.password).toBe('');

      expect(summaries).toHaveLength(2);
      const summaryA = summaries.find((s) => s.vaultId === vaultA.vaultId)!;
      const summaryB = summaries.find((s) => s.vaultId === vaultB.vaultId)!;
      expect(summaryA).toBeDefined();
      expect(summaryB).toBeDefined();
      expect(summaries.map((s) => s.vaultId)).toEqual([vaultB.vaultId, vaultA.vaultId]);

      expect(summaryA).toMatchObject({
        vaultId: vaultA.vaultId,
        dbSha256: vaultA.manifest.dbSha256,
        updatedAt: 2000,
        attachmentCount: 1,
        appVersion: vaultA.manifest.appVersion,
        alreadyExistsLocally: false,
        keyfileRequired: false,
      });
      expect(summaryA).not.toHaveProperty('serverUrl');
      expect(summaryA).not.toHaveProperty('username');
      expect(summaryA).not.toHaveProperty('password');

      // Metadata-only: never downloads DB or attachments during discovery.
      const getRequests = server.requests.filter((r) => r.method === 'GET');
      expect(getRequests.length).toBeGreaterThanOrEqual(4);
      for (const request of getRequests) {
        const allowed =
          request.path.endsWith(WEBDAV_SYNC_CONFIG.MANIFEST_FILENAME) ||
          request.path.endsWith(WEBDAV_SYNC_CONFIG.AUTH_FILENAME);
        expect(allowed).toBe(true);
      }
      expect(server.requests.some((r) => r.path.endsWith(WEBDAV_SYNC_CONFIG.DB_FILENAME))).toBe(
        false,
      );
      expect(server.requests.some((r) => r.path.includes('/attachments/'))).toBe(false);
    });

    it('flags alreadyExistsLocally once the vault has been connected', async () => {
      const remote = await seedRemoteVault();
      wipeLocalDevice();

      const before = await discoverRemoteWebDavVaults(connectionInput());
      expect(before).toHaveLength(1);
      expect(before[0]!.alreadyExistsLocally).toBe(false);

      await connectWebDavVault(connectInput(remote.vaultId));

      const after = await discoverRemoteWebDavVaults(connectionInput());
      expect(after).toHaveLength(1);
      expect(after[0]!.alreadyExistsLocally).toBe(true);
    });

    it('reports keyfileRequired from the remote auth metadata without exposing key material', async () => {
      const remote = await seedRemoteVault({ keyfileRequired: true });
      wipeLocalDevice();

      const summaries = await discoverRemoteWebDavVaults(connectionInput());
      expect(summaries).toHaveLength(1);
      expect(summaries[0]!.keyfileRequired).toBe(true);
      expect(Object.keys(summaries[0]!)).not.toContain('keyfileFingerprint');
      expect(Object.keys(summaries[0]!)).not.toContain('masterKeySlot');
    });

    it('validates connection input and rejects insecure or traversal configuration', async () => {
      await seedRemoteVault();
      wipeLocalDevice();

      await expectSyncErrorCode(() => discoverRemoteWebDavVaults(null as never), 'INVALID_CONFIG');
      await expectSyncErrorCode(
        () => discoverRemoteWebDavVaults(connectionInput({ serverUrl: '' })),
        'INVALID_CONFIG',
      );
      await expectSyncErrorCode(
        () =>
          discoverRemoteWebDavVaults(connectionInput({ serverUrl: 'http://dav.example.com/dav' })),
        'INVALID_CONFIG',
      );
      await expectSyncErrorCode(
        () =>
          discoverRemoteWebDavVaults(
            connectionInput({ serverUrl: 'https://user:pass@dav.example.com/dav' }),
          ),
        'INVALID_CONFIG',
      );
      await expectSyncErrorCode(
        () => discoverRemoteWebDavVaults(connectionInput({ remotePath: '/a/../b' })),
        'INVALID_CONFIG',
      );
      await expectSyncErrorCode(
        () => discoverRemoteWebDavVaults(connectionInput({ username: 'bad\u0000user' })),
        'INVALID_CONFIG',
      );
      await expectSyncErrorCode(
        () => discoverRemoteWebDavVaults(connectionInput({ password: 'x'.repeat(4097) })),
        'INVALID_CONFIG',
      );

      // Insecure localhost is only allowed when explicitly opted in.
      await expectSyncErrorCode(
        () =>
          discoverRemoteWebDavVaults(connectionInput({ serverUrl: 'http://127.0.0.1:8080/dav' })),
        'INVALID_CONFIG',
      );
      const localOk = connectionInput({
        serverUrl: 'http://127.0.0.1:8080/dav',
        allowInsecureLocalhost: true,
      });
      await expect(discoverRemoteWebDavVaults(localOk)).resolves.toBeInstanceOf(Array);
      expect(localOk.password).toBe('');
    });
  });

  describe('connectWebDavVault validation', () => {
    it('rejects invalid remote vault id, local name, and already-linked vaults', async () => {
      const remote = await seedRemoteVault();
      wipeLocalDevice();

      await expectSyncErrorCode(
        () => connectWebDavVault(connectInput('../escape')),
        'INVALID_VAULT_ID',
      );
      await expectSyncErrorCode(
        () => connectWebDavVault(connectInput('not-a-uuid')),
        'INVALID_VAULT_ID',
      );
      await expectSyncErrorCode(
        () => connectWebDavVault(connectInput(remote.vaultId, { localVaultName: '' })),
        'INVALID_CONFIG',
      );
      await expectSyncErrorCode(
        () => connectWebDavVault(connectInput(remote.vaultId, { localVaultName: 'Bad\u0007Name' })),
        'INVALID_CONFIG',
      );
      await expectSyncErrorCode(
        () => connectWebDavVault(connectInput(remote.vaultId, { localVaultName: 'x'.repeat(300) })),
        'INVALID_CONFIG',
      );
      expectNoLocalState(remote.vaultId);

      await connectWebDavVault(connectInput(remote.vaultId));
      const expectAlreadyLinked = await expectSyncErrorCode(
        () => connectWebDavVault(connectInput(remote.vaultId, { localVaultName: 'Another Name' })),
        'VAULT_ALREADY_LINKED',
      );
      expect(expectAlreadyLinked.message).toBe('This vault is already linked on this device.');
      expect(getVaultById(remote.vaultId)).not.toBeNull();
    });

    it('rolls back files and registry when the local vault name is already taken', async () => {
      const remote = await seedRemoteVault();
      wipeLocalDevice();
      seedVault({ name: 'Restored Vault' });

      await expectSyncErrorCode(
        () =>
          connectWebDavVault(connectInput(remote.vaultId, { localVaultName: 'Restored Vault' })),
        'SYNC_FAILED',
      );
      expect(getVaultById(remote.vaultId)).toBeNull();
      expect(getWebDavConfig(remote.vaultId)).toBeNull();
      expect(existsSync(resolveVaultDatabasePath(remote.vaultId))).toBe(false);
      expect(existsSync(resolveVaultAuthPath(remote.vaultId))).toBe(false);
      expect(existsSync(resolveVaultAttachmentsDir(remote.vaultId))).toBe(false);
    });
  });

  describe('connectWebDavVault rollback on remote integrity failures', () => {
    it('rejects a missing manifest', async () => {
      const remote = await seedRemoteVault();
      wipeLocalDevice();
      server.files.delete(remotePath(remote.vaultId, WEBDAV_SYNC_CONFIG.MANIFEST_FILENAME));

      await expectSyncErrorCode(
        () => connectWebDavVault(connectInput(remote.vaultId)),
        'INVALID_MANIFEST',
      );
      expectNoLocalState(remote.vaultId);
    });

    it('rolls back when the remote DB has an invalid SPDB header', async () => {
      const remote = await seedRemoteVault();
      wipeLocalDevice();
      const badDb = Buffer.from('definitely-not-an-spdb-database');
      putRemoteFile(remote.vaultId, WEBDAV_SYNC_CONFIG.DB_FILENAME, badDb);
      patchManifest(remote.vaultId, (m) => ({ ...m, dbSha256: sha256Hex(badDb) }));

      const error = await expectSyncErrorCode(
        () => connectWebDavVault(connectInput(remote.vaultId)),
        'INTEGRITY_CHECK_FAILED',
      );
      expect(error.message).toContain('SPDB header');
      expectNoLocalState(remote.vaultId);
    });

    it('rolls back when the remote DB SHA-256 does not match the manifest', async () => {
      const remote = await seedRemoteVault();
      wipeLocalDevice();
      patchManifest(remote.vaultId, (m) => ({ ...m, dbSha256: '0'.repeat(64) }));

      const error = await expectSyncErrorCode(
        () => connectWebDavVault(connectInput(remote.vaultId)),
        'INTEGRITY_CHECK_FAILED',
      );
      expect(error.message).toContain('SHA-256');
      expectNoLocalState(remote.vaultId);
    });

    it('rolls back when the remote auth metadata SHA-256 does not match the manifest', async () => {
      const remote = await seedRemoteVault();
      wipeLocalDevice();
      patchManifest(remote.vaultId, (m) => ({ ...m, authSha256: 'f'.repeat(64) }));

      await expectSyncErrorCode(
        () => connectWebDavVault(connectInput(remote.vaultId)),
        'INTEGRITY_CHECK_FAILED',
      );
      expectNoLocalState(remote.vaultId);
    });

    it('rolls back when the manifest lists an unsafe attachment filename', async () => {
      const remote = await seedRemoteVault();
      wipeLocalDevice();
      patchManifest(remote.vaultId, (m) => ({
        ...m,
        attachments: { ...m.attachments, '../evil.enc': 'a'.repeat(64) },
      }));

      await expectSyncErrorCode(
        () => connectWebDavVault(connectInput(remote.vaultId)),
        'INVALID_MANIFEST',
      );
      expectNoLocalState(remote.vaultId);
    });

    it('rolls back when a referenced remote attachment is missing', async () => {
      const remote = await seedRemoteVault();
      wipeLocalDevice();
      server.files.delete(
        remotePath(remote.vaultId, `${WEBDAV_SYNC_CONFIG.ATTACHMENTS_DIR}/note.enc`),
      );

      await expectSyncErrorCode(
        () => connectWebDavVault(connectInput(remote.vaultId)),
        'REMOTE_ATTACHMENT_MISSING',
      );
      expectNoLocalState(remote.vaultId);
    });

    it('rolls back when a remote attachment fails SHA-256 verification', async () => {
      const remote = await seedRemoteVault();
      wipeLocalDevice();
      putRemoteFile(
        remote.vaultId,
        `${WEBDAV_SYNC_CONFIG.ATTACHMENTS_DIR}/note.enc`,
        Buffer.from('tampered-attachment-bytes'),
      );

      const error = await expectSyncErrorCode(
        () => connectWebDavVault(connectInput(remote.vaultId)),
        'INTEGRITY_CHECK_FAILED',
      );
      expect(error.message).toContain('attachment');
      expectNoLocalState(remote.vaultId);
    });
  });

  describe('connectWebDavVault success paths', () => {
    it('stores no credentials when safeStorage is unavailable, yet links the vault fully', async () => {
      const remote = await seedRemoteVault();
      wipeLocalDevice();
      safeStorageState.available = false;

      const input = connectInput(remote.vaultId, { localVaultName: 'Restored Vault' });
      const result = await connectWebDavVault(input);

      expect(input.password).toBe('');
      expect(result.credentialsSaved).toBe(false);
      expect(result.keyfileRequired).toBe(false);
      expect(result.downloadedAttachments).toBe(1);
      expect(result.vault.id).toBe(remote.vaultId);
      expect(result.vault.name).toBe('Restored Vault');

      expect(getVaultById(remote.vaultId)?.name).toBe('Restored Vault');
      expect(existsSync(resolveVaultDatabasePath(remote.vaultId))).toBe(true);
      expect(readFileSync(resolveVaultDatabasePath(remote.vaultId)).equals(remote.dbBytes)).toBe(
        true,
      );
      expect(readFileSync(resolveVaultAuthPath(remote.vaultId)).equals(remote.authBytes)).toBe(
        true,
      );
      expect(
        readFileSync(join(resolveVaultAttachmentsDir(remote.vaultId), 'note.enc')).equals(
          remote.attachmentBytes,
        ),
      ).toBe(true);
      expect(existsSync(join(resolveVaultAttachmentsDir(remote.vaultId), 'ignored.txt'))).toBe(
        false,
      );

      const view = getWebDavConfig(remote.vaultId)!;
      expect(view).toMatchObject({
        enabled: true,
        serverUrl: SERVER_URL,
        username: WEBDAV_USER,
        hasPassword: false,
        remotePath: REMOTE_ROOT,
        autoSyncOnUnlock: true,
        autoSyncOnSave: false,
        allowInsecureLocalhost: false,
        lastSyncedDbSha256: remote.manifest.dbSha256,
        lastError: null,
        periodicSyncIntervalMinutes: WEBDAV_SYNC_CONFIG.DEFAULT_PERIODIC_INTERVAL_MINUTES,
        pendingUpload: false,
        nextRetryAt: null,
      });

      const rawConfig = readFileSync(getWebDavConfigPath(), 'utf-8');
      expect(rawConfig).not.toContain(WEBDAV_PASS);
      const parsed = JSON.parse(rawConfig) as {
        profiles: Record<
          string,
          {
            credentialStorage: string;
            encryptedPassword: string | null;
            periodicSyncIntervalMinutes: number;
          }
        >;
      };
      expect(parsed.profiles[remote.vaultId]!.credentialStorage).toBe('safe_storage');
      expect(parsed.profiles[remote.vaultId]!.encryptedPassword).toBeNull();
      expect(parsed.profiles[remote.vaultId]!.periodicSyncIntervalMinutes).toBe(
        WEBDAV_SYNC_CONFIG.DEFAULT_PERIODIC_INTERVAL_MINUTES,
      );
    });

    it('persists an encrypted WebDAV password via safeStorage and can sync immediately', async () => {
      const remote = await seedRemoteVault();
      wipeLocalDevice();
      safeStorageState.available = true;

      const result = await connectWebDavVault(connectInput(remote.vaultId));
      expect(result.credentialsSaved).toBe(true);

      const rawConfig = readFileSync(getWebDavConfigPath(), 'utf-8');
      expect(rawConfig).not.toContain(WEBDAV_PASS);
      const parsed = JSON.parse(rawConfig) as {
        profiles: Record<string, { credentialStorage: string; encryptedPassword: string | null }>;
      };
      expect(parsed.profiles[remote.vaultId]!.credentialStorage).toBe('safe_storage');
      expect(parsed.profiles[remote.vaultId]!.encryptedPassword).toBe(
        Buffer.from(`SAFE:${WEBDAV_PASS}`, 'utf-8').toString('base64'),
      );
      expect(getWebDavConfig(remote.vaultId)!.hasPassword).toBe(true);

      const putsBefore = server.putPaths.length;
      const syncResult = await syncVaultNow(remote.vaultId, DEK);
      expect(syncResult.outcome).toBe('up_to_date');
      expect(server.putPaths.length).toBe(putsBefore);
    });

    it('buffers the connect audit event until unlock and flushes metadata safely', async () => {
      const remote = await seedRemoteVault();
      wipeLocalDevice();
      safeStorageState.available = false;

      await connectWebDavVault(connectInput(remote.vaultId));
      expect(getPendingPreUnlockAuditEventCount(remote.vaultId)).toBe(1);

      // Nothing is written to the vault DB while locked.
      openDatabaseForVault(remote.vaultId, DEK);
      try {
        const beforeFlush = new AuditLogRepository().query({
          eventType: 'webdav_vault_connected',
        });
        expect(beforeFlush.events).toHaveLength(0);

        const flushed = flushPreUnlockAuditEvents(remote.vaultId);
        expect(flushed).toBeGreaterThanOrEqual(1);
        expect(getPendingPreUnlockAuditEventCount(remote.vaultId)).toBe(0);

        const audit = new AuditLogRepository().query({ eventType: 'webdav_vault_connected' });
        expect(audit.events).toHaveLength(1);
        expect(audit.events[0]!.metadata).toEqual({
          remoteHost: 'dav.example.com',
          attachmentCount: 1,
        });
        expect(JSON.stringify(audit.events[0])).not.toContain(WEBDAV_PASS);
      } finally {
        closeDatabase();
      }
    });
  });
});
