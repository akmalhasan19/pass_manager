import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Database as SqlJsDatabase } from 'sql.js';
import {
  clearWebDavConfig,
  getWebDavConfig,
  getWebDavConfigPath,
  saveWebDavConfig,
  syncVaultNow,
  WebDavSyncError,
  type WebDavSyncManifest,
} from '../../../src/main/services/webdavSyncService';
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
import { deriveDbSubkey } from '../../../src/main/crypto/envelopeCrypto';
import { decryptString, encryptString } from '../../../src/main/crypto/encryption';
import { createVaultMetadata } from '../../../src/main/file-system/storageManager';
import { writeVaultAuthMetadata } from '../../../src/main/file-system/vaultAuthStorage';
import { invalidateRegistryCache } from '../../../src/main/file-system/vaultRegistry';
import { resolveVaultAttachmentsDir } from '../../../src/main/file-system/vaultPathResolver';
import { listVaultSnapshots } from '../../../src/main/services/autoBackupService';
import { secureClear } from '../../../src/shared/secureMemory';
import { WEBDAV_SYNC_CONFIG } from '../../../src/shared/constants';
import type { WrappedKeySlot } from '../../../src/shared/types';

const testDataDir = join(process.cwd(), 'test-data', 'webdav-sync-service');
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
  manifestDelay: Promise<void> | null = null;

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

function resetTestData(): void {
  try {
    closeDatabase();
  } catch {
    // Ignore close errors.
  }
  invalidateRegistryCache();
  rmSync(testDataDir, { recursive: true, force: true });
  mkdirSync(testDataDir, { recursive: true });
  server = new FakeWebDavServer();
  safeStorageState.available = false;
  vi.stubGlobal('fetch', server.fetchImpl);
}

function seedVault(name = 'WebDAV Vault'): {
  vaultId: string;
  databasePath: string;
} {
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
  writeFileSync(join(attachmentsDir, 'ignored.txt'), Buffer.from('not-an-enc-file'));

  // Seed baseline schema rows in the encrypted database.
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
    remotePath: '/SecurePass',
    autoSyncOnUnlock: true,
    autoSyncOnSave: true,
    allowInsecureLocalhost: false,
    ...overrides,
  };
}

function vaultRemotePrefix(vaultId: string): string {
  return `/dav/SecurePass/${vaultId}`;
}

function serverPath(vaultId: string, relative: string): string {
  return `${vaultRemotePrefix(vaultId)}/${relative}`;
}

function readServerJson<T>(vaultId: string, relative: string): T {
  const file = server.files.get(serverPath(vaultId, relative));
  if (!file) throw new Error(`Missing remote file: ${relative}`);
  return JSON.parse(file.bytes.toString('utf-8')) as T;
}

function putServerFile(vaultId: string, relative: string, bytes: Buffer): void {
  server.etagCounter += 1;
  const etag = `"m${server.etagCounter}"`;
  server.files.set(serverPath(vaultId, relative), { bytes, etag });
}

function queryAll(db: SqlJsDatabase, sql: string): Record<string, unknown>[] {
  const stmt = db.prepare(sql);
  const rows: Record<string, unknown>[] = [];
  try {
    while (stmt.step()) rows.push(stmt.getAsObject());
  } finally {
    stmt.free();
  }
  return rows;
}

function addItemToActiveDb(id: string, title: string): void {
  const db = getDatabase();
  db.run(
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

function editLocalDb(vaultId: string, mutate: (db: SqlJsDatabase) => void): void {
  openDatabaseForVault(vaultId, DEK);
  try {
    mutate(getDatabase());
    saveDatabase({ forceOverwrite: true });
  } finally {
    closeDatabase();
  }
}

function createRemoteChangedDb(
  sourceDatabasePath: string,
  vaultId: string,
  mutate: (db: SqlJsDatabase) => void,
): Buffer {
  const ephemeral = openEphemeralDiskDatabase(sourceDatabasePath, DEK, vaultId);
  let raw: Buffer | null = null;
  let subkey: Buffer | null = null;
  try {
    mutate(ephemeral.database);
    raw = Buffer.from(ephemeral.database.export());
    subkey = deriveDbSubkey(DEK);
    return encryptDatabaseBlob(raw, subkey, vaultId);
  } finally {
    if (raw) secureClear(raw);
    if (subkey) secureClear(subkey);
    ephemeral.close();
  }
}

async function setupSyncedVault(): Promise<{
  vaultId: string;
  databasePath: string;
  manifest: WebDavSyncManifest;
}> {
  const { vaultId, databasePath } = seedVault();
  saveWebDavConfig(vaultId, configInput(), DEK);
  const result = await syncVaultNow(vaultId, DEK);
  expect(result.outcome).toBe('pushed');
  const manifest = readServerJson<WebDavSyncManifest>(
    vaultId,
    WEBDAV_SYNC_CONFIG.MANIFEST_FILENAME,
  );
  return { vaultId, databasePath, manifest };
}

describe('webdavSyncService', () => {
  beforeAll(async () => {
    await initializeSqlJs();
  });

  beforeEach(() => {
    resetTestData();
  });

  afterEach(() => {
    try {
      closeDatabase();
    } catch {
      // Ignore cleanup errors.
    }
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    resetTestData();
    try {
      closeDatabase();
    } catch {
      // Ignore cleanup errors.
    }
  });

  describe('profile storage and protection', () => {
    it('validates input and rejects insecure or traversal config', () => {
      const vaultId = seedVault().vaultId;
      expect(() =>
        saveWebDavConfig(vaultId, configInput({ serverUrl: 'http://dav.example.com/dav' }), DEK),
      ).toThrow(WebDavSyncError);
      expect(() =>
        saveWebDavConfig(
          vaultId,
          configInput({ serverUrl: 'https://user:pass@dav.example.com/dav' }),
          DEK,
        ),
      ).toThrow(WebDavSyncError);
      expect(() => saveWebDavConfig(vaultId, configInput({ remotePath: '/a/../b' }), DEK)).toThrow(
        WebDavSyncError,
      );
      expect(() =>
        saveWebDavConfig(
          vaultId,
          configInput({ allowInsecureLocalhost: true, enabled: 'yes' }),
          DEK,
        ),
      ).toThrow(WebDavSyncError);
      expect(getWebDavConfig(vaultId)).toBeNull();
    });

    it('stores encrypted credentials in webdav-sync.json without plaintext leaks', () => {
      const vaultId = seedVault().vaultId;
      const view = saveWebDavConfig(vaultId, configInput(), DEK);
      expect(view.hasPassword).toBe(true);
      expect(view.serverUrl).toBe(SERVER_URL);
      expect(view.enabled).toBe(true);
      expect(view).not.toHaveProperty('password');
      expect(JSON.stringify(view)).not.toContain(WEBDAV_PASS);

      const raw = readFileSync(getWebDavConfigPath(), 'utf-8');
      expect(raw).not.toContain(WEBDAV_PASS);
      const parsed = JSON.parse(raw) as {
        version: number;
        profiles: Record<string, { credentialStorage: string; encryptedPassword: string }>;
      };
      expect(parsed.version).toBe(1);
      expect(parsed.profiles[vaultId].credentialStorage).toBe('dek_wrapped');
      expect(parsed.profiles[vaultId].encryptedPassword.length).toBeGreaterThan(10);
      if (process.platform !== 'win32') {
        const mode = statSync(getWebDavConfigPath()).mode & 0o777;
        expect(mode).toBe(0o600);
      }

      // Saving without a password keeps the existing encrypted credential.
      const before = parsed.profiles[vaultId].encryptedPassword;
      const updated = saveWebDavConfig(
        vaultId,
        configInput({ password: undefined, autoSyncOnSave: false }),
        DEK,
      );
      expect(updated.hasPassword).toBe(true);
      expect(updated.autoSyncOnSave).toBe(false);
      const parsedAfter = JSON.parse(readFileSync(getWebDavConfigPath(), 'utf-8')) as {
        profiles: Record<string, { encryptedPassword: string }>;
      };
      expect(parsedAfter.profiles[vaultId].encryptedPassword).toBe(before);

      expect(clearWebDavConfig(vaultId)).toBe(true);
      expect(getWebDavConfig(vaultId)).toBeNull();
      expect(clearWebDavConfig(vaultId)).toBe(false);
    });

    it('uses Electron safeStorage when available and can still sync with the credential', async () => {
      const vaultId = seedVault().vaultId;
      safeStorageState.available = true;
      saveWebDavConfig(vaultId, configInput(), DEK);
      const parsed = JSON.parse(readFileSync(getWebDavConfigPath(), 'utf-8')) as {
        profiles: Record<string, { credentialStorage: string; encryptedPassword: string }>;
      };
      expect(parsed.profiles[vaultId].credentialStorage).toBe('safe_storage');
      const raw = readFileSync(getWebDavConfigPath(), 'utf-8');
      expect(raw).not.toContain(WEBDAV_PASS);

      const result = await syncVaultNow(vaultId, DEK);
      expect(result.outcome).toBe('pushed');
      const manifestRequest = server.requests.find((req) => req.method === 'GET');
      expect(manifestRequest?.headers.authorization).toBe(
        `Basic ${Buffer.from(`${WEBDAV_USER}:${WEBDAV_PASS}`).toString('base64')}`,
      );
    });
  });

  describe('sync state machine', () => {
    it('performs a first push of manifest, auth, DB and encrypted attachments only', async () => {
      const { vaultId, databasePath } = seedVault();
      saveWebDavConfig(vaultId, configInput(), DEK);

      const result = await syncVaultNow(vaultId, DEK);
      expect(result).toMatchObject({
        outcome: 'pushed',
        uploadedAttachments: 1,
        downloadedAttachments: 0,
      });

      expect(server.files.has(serverPath(vaultId, WEBDAV_SYNC_CONFIG.DB_FILENAME))).toBe(true);
      expect(server.files.has(serverPath(vaultId, WEBDAV_SYNC_CONFIG.AUTH_FILENAME))).toBe(true);
      expect(
        server.files.has(serverPath(vaultId, `${WEBDAV_SYNC_CONFIG.ATTACHMENTS_DIR}/note.enc`)),
      ).toBe(true);
      expect(
        server.files.has(serverPath(vaultId, `${WEBDAV_SYNC_CONFIG.ATTACHMENTS_DIR}/ignored.txt`)),
      ).toBe(false);

      const manifest = readServerJson<WebDavSyncManifest>(
        vaultId,
        WEBDAV_SYNC_CONFIG.MANIFEST_FILENAME,
      );
      expect(manifest.manifestVersion).toBe(1);
      expect(manifest.vaultId).toBe(vaultId);
      expect(manifest.dbSha256).toBe(sha256Hex(readFileSync(databasePath)));
      expect(Object.keys(manifest.attachments)).toEqual(['note.enc']);
      expect(manifest.attachments['note.enc']).toBe(
        sha256Hex(Buffer.from('encrypted-attachment-one')),
      );

      const config = getWebDavConfig(vaultId);
      expect(config?.lastSyncedDbSha256).toBe(manifest.dbSha256);
      expect(config?.lastSyncedAt).not.toBeNull();
      expect(config?.lastError).toBeNull();

      const manifestText = server.files
        .get(serverPath(vaultId, WEBDAV_SYNC_CONFIG.MANIFEST_FILENAME))!
        .bytes.toString('utf-8');
      expect(manifestText).not.toContain(WEBDAV_PASS);
      expect(manifestText).not.toContain('BasePassword!1');
    });

    it('reports up-to-date without uploading again', async () => {
      const { vaultId } = await setupSyncedVault();
      const putCountAfterPush = server.putPaths.length;

      const result = await syncVaultNow(vaultId, DEK);
      expect(result).toMatchObject({
        outcome: 'up_to_date',
        uploadedAttachments: 0,
        downloadedAttachments: 0,
      });
      expect(server.putPaths.length).toBe(putCountAfterPush);
    });

    it('fast-forward pushes only changed DB, auth and differential attachments with If-Match', async () => {
      const { vaultId, databasePath } = await setupSyncedVault();
      server.putPaths.length = 0;
      server.requests.length = 0;

      editLocalDb(vaultId, () => {
        addItemToActiveDb('item-local', 'Local Entry');
      });
      const attachmentsDir = resolveVaultAttachmentsDir(vaultId);
      writeFileSync(join(attachmentsDir, 'extra.enc'), Buffer.from('encrypted-attachment-two'));
      writeFileSync(join(attachmentsDir, 'note.enc'), Buffer.from('encrypted-attachment-one'));

      const result = await syncVaultNow(vaultId, DEK);
      expect(result).toMatchObject({
        outcome: 'pushed',
        uploadedAttachments: 1,
        downloadedAttachments: 0,
      });

      const uploadedRelative = server.putPaths.map((p) => p.slice(serverPath(vaultId, '').length));
      expect(uploadedRelative).toContain(WEBDAV_SYNC_CONFIG.DB_FILENAME);
      expect(uploadedRelative).toContain(WEBDAV_SYNC_CONFIG.MANIFEST_FILENAME);
      expect(uploadedRelative).toContain(`${WEBDAV_SYNC_CONFIG.ATTACHMENTS_DIR}/extra.enc`);
      expect(uploadedRelative).not.toContain(`${WEBDAV_SYNC_CONFIG.ATTACHMENTS_DIR}/note.enc`);

      const dbPut = server.requests.find(
        (req) =>
          req.method === 'PUT' && req.path === serverPath(vaultId, WEBDAV_SYNC_CONFIG.DB_FILENAME),
      );
      expect(dbPut?.headers['if-match']).toBe(`"e3"`);

      const manifest = readServerJson<WebDavSyncManifest>(
        vaultId,
        WEBDAV_SYNC_CONFIG.MANIFEST_FILENAME,
      );
      expect(manifest.dbSha256).toBe(sha256Hex(readFileSync(databasePath)));
      expect(Object.keys(manifest.attachments).sort()).toEqual(['extra.enc', 'note.enc']);
      expect(
        server.files
          .get(serverPath(vaultId, WEBDAV_SYNC_CONFIG.DB_FILENAME))!
          .bytes.equals(readFileSync(databasePath)),
      ).toBe(true);
    });

    it('fast-forward pulls verified remote DB and only missing attachments', async () => {
      const { vaultId, databasePath, manifest } = await setupSyncedVault();
      const remoteDbBytes = createRemoteChangedDb(databasePath, vaultId, (db) => {
        db.run(
          `INSERT INTO items
            (id, folder_id, title, username, password_encrypted, password_updated_at, url,
             notes_encrypted, emoji, cover_image, created_at, updated_at, is_favorite, sort_order,
             otp_secret, otp_period, otp_digits, otp_algorithm)
           VALUES (?, 'f-base', ?, ?, ?, ?, '', ?, NULL, NULL, ?, ?, 0, 0, NULL, 30, 6, 'SHA1')`,
          [
            'item-remote',
            'Remote Entry',
            'remote-user',
            encryptString('RemotePass!2', DEK),
            6000,
            encryptString('remote note', DEK),
            6000,
            6000,
          ],
        );
      });
      const remoteAttachment = Buffer.from('encrypted-remote-attachment');
      const remoteDbSha = sha256Hex(remoteDbBytes);
      putServerFile(vaultId, WEBDAV_SYNC_CONFIG.DB_FILENAME, remoteDbBytes);
      putServerFile(vaultId, `${WEBDAV_SYNC_CONFIG.ATTACHMENTS_DIR}/remote.enc`, remoteAttachment);
      const nextManifest: WebDavSyncManifest = {
        ...manifest,
        dbSha256: remoteDbSha,
        updatedAt: Date.now(),
        attachments: {
          ...manifest.attachments,
          'remote.enc': sha256Hex(remoteAttachment),
        },
      };
      putServerFile(
        vaultId,
        WEBDAV_SYNC_CONFIG.MANIFEST_FILENAME,
        Buffer.from(JSON.stringify(nextManifest, null, 2), 'utf-8'),
      );

      const result = await syncVaultNow(vaultId, DEK);
      expect(result).toMatchObject({
        outcome: 'pulled',
        uploadedAttachments: 0,
        downloadedAttachments: 1,
      });

      expect(readFileSync(databasePath).equals(remoteDbBytes)).toBe(true);
      const pulledAttachment = join(resolveVaultAttachmentsDir(vaultId), 'remote.enc');
      expect(existsSync(pulledAttachment)).toBe(true);
      expect(readFileSync(pulledAttachment).equals(remoteAttachment)).toBe(true);

      openDatabaseForVault(vaultId, DEK);
      try {
        const rows = queryAll(
          getDatabase(),
          "SELECT id, title FROM items WHERE id = 'item-remote'",
        );
        expect(rows).toHaveLength(1);
        expect(rows[0].title).toBe('Remote Entry');
        const decrypted = decryptString(
          Buffer.from(
            queryAll(
              getDatabase(),
              "SELECT password_encrypted FROM items WHERE id = 'item-remote'",
            )[0].password_encrypted as Uint8Array,
          ),
          DEK,
        );
        expect(decrypted).toBe('RemotePass!2');
      } finally {
        closeDatabase();
      }

      const config = getWebDavConfig(vaultId);
      expect(config?.lastSyncedDbSha256).toBe(remoteDbSha);
      expect(config?.lastError).toBeNull();
    });

    it('maps HTTP 412 during fast-forward push to a conflict and snapshots pre_conflict', async () => {
      const { vaultId, databasePath } = await setupSyncedVault();
      const syncedSha = getWebDavConfig(vaultId)?.lastSyncedDbSha256;
      expect(syncedSha).toBeTruthy();
      openDatabaseForVault(vaultId, DEK);
      addItemToActiveDb('item-local-race', 'Local Race Entry');
      saveDatabase({ forceOverwrite: true });

      // Simulate a stale cached ETag (another client touched the remote file).
      const configPath = getWebDavConfigPath();
      const store = JSON.parse(readFileSync(configPath, 'utf-8')) as {
        version: number;
        profiles: Record<string, { lastRemoteEtag: string }>;
      };
      store.profiles[vaultId].lastRemoteEtag = '"stale-etag"';
      writeFileSync(configPath, JSON.stringify(store, null, 2), 'utf-8');

      const result = await syncVaultNow(vaultId, DEK);
      expect(result.outcome).toBe('conflict');
      expect(result.mergePreview).toBeDefined();
      expect(result.mergePreview?.vaultId).toBe(vaultId);
      expect(result.mergePreview?.autoMergeable.itemsAddedLocally).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(result.mergePreview)).not.toContain('LocalPass!1');

      const snapshots = listVaultSnapshots(vaultId);
      expect(snapshots.some((s) => s.trigger === 'pre_conflict')).toBe(true);

      // Local DB untouched by conflict detection and last-synced pointer unchanged.
      expect(existsSync(databasePath)).toBe(true);
      expect(getWebDavConfig(vaultId)?.lastSyncedDbSha256).toBe(syncedSha);
      expect(getWebDavConfig(vaultId)?.lastSyncedDbSha256).not.toBe(
        sha256Hex(readFileSync(databasePath)),
      );
    });

    it('rejects tampered remote DB (bad hash, bad SPDB header, wrong key) without touching local data', async () => {
      const { vaultId, databasePath, manifest } = await setupSyncedVault();
      const baselineBytes = readFileSync(databasePath);
      const baselineSha = sha256Hex(baselineBytes);

      const cases: Array<{ label: string; dbBytes: Buffer; manifestSha: string; code: string }> =
        [];
      // 1) SHA-256 mismatch.
      const validRemote = createRemoteChangedDb(databasePath, vaultId, () => undefined);
      const tamperedHashBytes = Buffer.from(validRemote);
      tamperedHashBytes[tamperedHashBytes.length - 1] ^= 0xff;
      cases.push({
        label: 'hash mismatch',
        dbBytes: tamperedHashBytes,
        manifestSha: sha256Hex(validRemote),
        code: 'INTEGRITY_CHECK_FAILED',
      });
      // 2) Valid hash but missing SPDB magic.
      const badMagicBytes = Buffer.from('XXXXnot-a-valid-spdb-envelope');
      cases.push({
        label: 'bad header',
        dbBytes: badMagicBytes,
        manifestSha: sha256Hex(badMagicBytes),
        code: 'INTEGRITY_CHECK_FAILED',
      });
      // 3) Valid SPDB + matching hash but encrypted with a different key.
      const otherKeyDb = createRemoteChangedDbWithKey(databasePath, vaultId);
      cases.push({
        label: 'wrong key',
        dbBytes: otherKeyDb,
        manifestSha: sha256Hex(otherKeyDb),
        code: 'DECRYPT_CHECK_FAILED',
      });

      for (const testCase of cases) {
        putServerFile(vaultId, WEBDAV_SYNC_CONFIG.DB_FILENAME, testCase.dbBytes);
        putServerFile(
          vaultId,
          WEBDAV_SYNC_CONFIG.MANIFEST_FILENAME,
          Buffer.from(
            JSON.stringify({ ...manifest, dbSha256: testCase.manifestSha, updatedAt: Date.now() }),
            'utf-8',
          ),
        );

        await expect(syncVaultNow(vaultId, DEK)).rejects.toMatchObject({
          code: testCase.code,
        });
        expect(readFileSync(databasePath).equals(baselineBytes)).toBe(true);
        expect(sha256Hex(readFileSync(databasePath))).toBe(baselineSha);
        expect(getWebDavConfig(vaultId)?.lastError).toBeTruthy();
      }
    });

    it('rejects tampered or unsafe remote attachments without corrupting local attachment', async () => {
      const { vaultId, databasePath, manifest } = await setupSyncedVault();
      const attachmentsDir = resolveVaultAttachmentsDir(vaultId);

      const remoteDbBytes = createRemoteChangedDb(databasePath, vaultId, () => undefined);
      putServerFile(vaultId, WEBDAV_SYNC_CONFIG.DB_FILENAME, remoteDbBytes);
      const goodHash = sha256Hex(Buffer.from('expected-attachment-bytes'));
      putServerFile(
        vaultId,
        `${WEBDAV_SYNC_CONFIG.ATTACHMENTS_DIR}/tampered.enc`,
        Buffer.from('tampered-attachment-bytes'),
      );
      putServerFile(
        vaultId,
        WEBDAV_SYNC_CONFIG.MANIFEST_FILENAME,
        Buffer.from(
          JSON.stringify({
            ...manifest,
            dbSha256: sha256Hex(remoteDbBytes),
            updatedAt: Date.now(),
            attachments: { ...manifest.attachments, 'tampered.enc': goodHash },
          }),
          'utf-8',
        ),
      );
      await expect(syncVaultNow(vaultId, DEK)).rejects.toMatchObject({
        code: 'INTEGRITY_CHECK_FAILED',
      });
      expect(existsSync(join(attachmentsDir, 'tampered.enc'))).toBe(false);

      // Unsafe manifest filename (path traversal / non-.enc) is rejected.
      putServerFile(
        vaultId,
        WEBDAV_SYNC_CONFIG.MANIFEST_FILENAME,
        Buffer.from(
          JSON.stringify({
            ...manifest,
            dbSha256: sha256Hex(remoteDbBytes),
            updatedAt: Date.now(),
            attachments: { '../evil.enc': goodHash },
          }),
          'utf-8',
        ),
      );
      await expect(syncVaultNow(vaultId, DEK)).rejects.toMatchObject({
        code: 'INVALID_MANIFEST',
      });
      expect(existsSync(join(attachmentsDir, '..', 'evil.enc'))).toBe(false);
    });

    it('blocks concurrent syncs for the same vault with a per-vault mutex', async () => {
      const { vaultId } = await setupSyncedVault();
      let release: (() => void) | null = null;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      server.manifestDelay = gate;

      const first = syncVaultNow(vaultId, DEK);
      await new Promise((resolve) => setTimeout(resolve, 10));
      await expect(syncVaultNow(vaultId, DEK)).rejects.toMatchObject({
        code: 'SYNC_IN_PROGRESS',
      });
      release!();
      const result = await first;
      expect(result.outcome).toBe('up_to_date');
    });
  });
});

function createRemoteChangedDbWithKey(databasePath: string, vaultId: string): Buffer {
  const rawDb = openEphemeralDiskDatabase(databasePath, DEK, vaultId);
  let raw: Buffer | null = null;
  let wrongKey: Buffer | null = null;
  let dbKey: Buffer | null = null;
  try {
    raw = Buffer.from(rawDb.database.export());
    wrongKey = Buffer.alloc(32, 0x99);
    dbKey = deriveDbSubkey(wrongKey);
    return encryptDatabaseBlob(raw, dbKey, vaultId);
  } finally {
    if (raw) secureClear(raw);
    if (wrongKey) secureClear(wrongKey);
    if (dbKey) secureClear(dbKey);
    rawDb.close();
  }
}
