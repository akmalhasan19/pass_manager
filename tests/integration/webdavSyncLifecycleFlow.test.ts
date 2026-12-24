import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Database as SqlJsDatabase } from 'sql.js';
import {
  clearWebDavConfig,
  resolveWebDavConflict,
  saveWebDavConfig,
  syncVaultNow,
} from '../../src/main/services/webdavSyncService';
import { WebDavClient, type WebDavClientConfig } from '../../src/main/services/webdavClient';
import {
  closeDatabase,
  encryptDatabaseBlob,
  getDatabase,
  initializeSqlJs,
  openDatabaseForVault,
  openEphemeralDiskDatabase,
  saveDatabase,
} from '../../src/main/database/connection';
import { migrateVaultDatabase } from '../../src/main/database/migrations';
import { deriveDbSubkey } from '../../src/main/crypto/envelopeCrypto';
import { decryptString, encryptString } from '../../src/main/crypto/encryption';
import { createVaultMetadata } from '../../src/main/file-system/storageManager';
import { writeVaultAuthMetadata } from '../../src/main/file-system/vaultAuthStorage';
import { invalidateRegistryCache } from '../../src/main/file-system/vaultRegistry';
import { resolveVaultAttachmentsDir } from '../../src/main/file-system/vaultPathResolver';
import { listVaultSnapshots } from '../../src/main/services/autoBackupService';
import { clearSearchIndex } from '../../src/main/services/searchIndexService';
import { secureClear } from '../../src/shared/secureMemory';
import { WEBDAV_SYNC_CONFIG } from '../../src/shared/constants';
import type { WrappedKeySlot } from '../../src/shared/types';

const testDataDir = join(process.cwd(), 'test-data', 'webdav-integration');
const DEK = Buffer.alloc(32, 0x33);
const WEBDAV_USER = 'alice';
const WEBDAV_PASS = 'WebDav!Integrasi2026#Secret';
const REMOTE_ROOT = '/SecurePass';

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

interface ServerFile {
  bytes: Buffer;
  etag: string;
}

/**
 * Minimal local WebDAV mock (MKCOL / OPTIONS / PROPFIND / GET / PUT with
 * If-Match + ETag) served over loopback HTTP. Used to exercise the real
 * `fetch` transport with `allowInsecureLocalhost: true`.
 */
class LocalWebDavServer {
  files = new Map<string, ServerFile>();
  dirs = new Set<string>();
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

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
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

function insertFolder(db: SqlJsDatabase, id: string, name: string, ts = 1000): void {
  db.run(
    `INSERT INTO folders (id, parent_id, name, emoji, cover_image, created_at, updated_at, sort_order)
     VALUES (?, NULL, ?, NULL, NULL, ?, ?, 0)`,
    [id, name, ts, ts],
  );
}

interface ItemInput {
  id: string;
  folderId: string;
  title: string;
  username: string;
  password: string;
  notes: string;
  updatedAt: number;
}

function insertItem(db: SqlJsDatabase, item: ItemInput): void {
  db.run(
    `INSERT INTO items
      (id, folder_id, title, username, password_encrypted, password_updated_at, url,
       notes_encrypted, emoji, cover_image, created_at, updated_at, is_favorite, sort_order,
       otp_secret, otp_period, otp_digits, otp_algorithm)
     VALUES (?, ?, ?, ?, ?, ?, '', ?, NULL, NULL, ?, ?, 0, 0, NULL, 30, 6, 'SHA1')`,
    [
      item.id,
      item.folderId,
      item.title,
      item.username,
      encryptString(item.password, DEK),
      item.updatedAt,
      encryptString(item.notes, DEK),
      item.updatedAt,
      item.updatedAt,
    ],
  );
}

function updateItem(
  db: SqlJsDatabase,
  item: { id: string; username: string; password: string; notes: string; updatedAt: number },
): void {
  db.run(
    `UPDATE items
        SET username = ?, password_encrypted = ?, password_updated_at = ?,
            notes_encrypted = ?, updated_at = ?
      WHERE id = ?`,
    [
      item.username,
      encryptString(item.password, DEK),
      item.updatedAt,
      encryptString(item.notes, DEK),
      item.updatedAt,
      item.id,
    ],
  );
}

function readDecryptedItems(source: SqlJsDatabase): Array<Record<string, unknown>> {
  return queryAll(
    source,
    `SELECT id, folder_id, title, username, password_encrypted, notes_encrypted, updated_at
       FROM items ORDER BY title`,
  ).map((row) => ({
    ...row,
    password: row.password_encrypted
      ? decryptString(Buffer.from(row.password_encrypted as Uint8Array), DEK)
      : null,
    notes: row.notes_encrypted
      ? decryptString(Buffer.from(row.notes_encrypted as Uint8Array), DEK)
      : null,
  }));
}

/**
 * Simulates an independent device mutating a downloaded SPDB database and
 * returning the newly encrypted envelope without touching local vault state.
 */
function transformEncryptedDb(
  sourceSpdb: Buffer,
  vaultId: string,
  mutate: (db: SqlJsDatabase) => void,
): Buffer {
  const scratchPath = join(testDataDir, `scratch-${Date.now()}-${Math.random()}.db`);
  writeFileSync(scratchPath, sourceSpdb);
  const ephemeral = openEphemeralDiskDatabase(scratchPath, DEK, vaultId);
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
    rmSync(scratchPath, { force: true });
  }
}

function decryptRemoteItems(spdbBytes: Buffer, vaultId: string): Array<Record<string, unknown>> {
  const scratchPath = join(testDataDir, `verify-${Date.now()}-${Math.random()}.db`);
  writeFileSync(scratchPath, spdbBytes);
  const ephemeral = openEphemeralDiskDatabase(scratchPath, DEK, vaultId);
  try {
    return readDecryptedItems(ephemeral.database);
  } finally {
    ephemeral.close();
    rmSync(scratchPath, { force: true });
  }
}

function cleanupTestData(): void {
  try {
    closeDatabase();
  } catch {
    // Ignore close errors during cleanup.
  }
  clearSearchIndex();
  invalidateRegistryCache();
  rmSync(testDataDir, { recursive: true, force: true });
  mkdirSync(testDataDir, { recursive: true });
}

function seedVault(): { vaultId: string; databasePath: string } {
  const vault = createVaultMetadata({ name: 'WebDAV Integration Vault' });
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
    verificationHash: 'b'.repeat(64),
    createdAt: 1700000000000,
    masterKeySlot,
    recoveryKeySlot: null,
    vaultFormatVersion: 2,
  });

  const attachmentsDir = resolveVaultAttachmentsDir(vault.id);
  mkdirSync(attachmentsDir, { recursive: true });
  writeFileSync(join(attachmentsDir, 'shared.enc'), Buffer.from('shared-attachment-v1'));

  openDatabaseForVault(vault.id, DEK);
  const db = getDatabase();
  insertFolder(db, 'f-base', 'Base');
  insertItem(db, {
    id: 'item-shared',
    folderId: 'f-base',
    title: 'Shared Account',
    username: 'shared-user',
    password: 'SharedPass!0',
    notes: 'shared base note',
    updatedAt: 3000,
  });
  saveDatabase({ forceOverwrite: true });
  closeDatabase();

  return { vaultId: vault.id, databasePath: vault.databasePath };
}

describe('WebDAV zero-knowledge sync lifecycle flow', () => {
  beforeAll(async () => {
    await initializeSqlJs();
  });

  beforeEach(() => {
    cleanupTestData();
  });

  afterAll(() => {
    cleanupTestData();
  });

  it('syncs two simulated clients through push, pull, conflict, pre_conflict snapshot, smart merge, and convergence', async () => {
    const server = new LocalWebDavServer();
    await server.start();

    try {
      const { vaultId, databasePath } = seedVault();
      const remotePrefix = `/dav${REMOTE_ROOT}/${vaultId}`;
      const remotePath = (relative: string) => `${remotePrefix}/${relative}`;

      saveWebDavConfig(
        vaultId,
        {
          enabled: true,
          serverUrl: server.baseUrl,
          username: WEBDAV_USER,
          password: WEBDAV_PASS,
          remotePath: REMOTE_ROOT,
          autoSyncOnUnlock: true,
          autoSyncOnSave: false,
          allowInsecureLocalhost: true,
        },
        DEK,
      );

      const clientConfig: WebDavClientConfig = {
        serverUrl: server.baseUrl,
        username: WEBDAV_USER,
        password: WEBDAV_PASS,
        remotePath: `${REMOTE_ROOT}/${vaultId}`,
        allowInsecureLocalhost: true,
      };
      const clientB = new WebDavClient(clientConfig);

      // --- Client A: first push ---
      const firstPush = await syncVaultNow(vaultId, DEK);
      expect(firstPush).toMatchObject({
        outcome: 'pushed',
        uploadedAttachments: 1,
        downloadedAttachments: 0,
      });
      expect(server.files.has(remotePath(WEBDAV_SYNC_CONFIG.DB_FILENAME))).toBe(true);
      expect(server.files.has(remotePath(WEBDAV_SYNC_CONFIG.AUTH_FILENAME))).toBe(true);
      expect(server.files.has(remotePath(`${WEBDAV_SYNC_CONFIG.ATTACHMENTS_DIR}/shared.enc`))).toBe(
        true,
      );

      const manifestAfterPush = await clientB.getJson<{
        manifestVersion: number;
        vaultId: string;
        dbSha256: string;
        authSha256: string;
        attachments: Record<string, string>;
      }>(WEBDAV_SYNC_CONFIG.MANIFEST_FILENAME);
      expect(manifestAfterPush?.data.vaultId).toBe(vaultId);
      expect(Object.keys(manifestAfterPush!.data.attachments)).toEqual(['shared.enc']);

      // --- Client B: pull initial state from the server ---
      const baselineDbRes = await clientB.getBytes(WEBDAV_SYNC_CONFIG.DB_FILENAME);
      expect(baselineDbRes).not.toBeNull();
      const baselineDbBytes = baselineDbRes!.bytes;
      expect(sha256Hex(baselineDbBytes)).toBe(manifestAfterPush!.data.dbSha256);
      const baselineItems = decryptRemoteItems(baselineDbBytes, vaultId);
      expect(baselineItems).toHaveLength(1);
      expect(baselineItems[0]).toMatchObject({
        id: 'item-shared',
        username: 'shared-user',
        password: 'SharedPass!0',
      });
      const bSharedAttachment = await clientB.getBytes(
        `${WEBDAV_SYNC_CONFIG.ATTACHMENTS_DIR}/shared.enc`,
      );
      expect(bSharedAttachment?.bytes.toString('utf-8')).toBe('shared-attachment-v1');

      // --- Parallel edits: Client A (local active DB + new attachment) ---
      agentAEditsAttachmentsAndDb(vaultId);

      // --- Parallel edits: Client B (separate device mutates its own copy) ---
      const bDbBytes = transformEncryptedDb(baselineDbBytes, vaultId, (db) => {
        insertFolder(db, 'f-remote', 'Remote Projects', 5000);
        insertItem(db, {
          id: 'item-remote',
          folderId: 'f-remote',
          title: 'Remote Only Entry',
          username: 'remote-user',
          password: 'RemoteSecret!2',
          notes: 'remote only note',
          updatedAt: 5000,
        });
        updateItem(db, {
          id: 'item-shared',
          username: 'alice-remote',
          password: 'RemoteSecret!Shared',
          notes: 'remote note b',
          updatedAt: 6000,
        });
      });
      const bAttachmentBytes = Buffer.from('b-only-attachment-bytes');
      const bAttachmentSha = sha256Hex(bAttachmentBytes);
      await clientB.putBytes(`${WEBDAV_SYNC_CONFIG.ATTACHMENTS_DIR}/b-only.enc`, bAttachmentBytes, {
        contentType: 'application/octet-stream',
      });
      const dbPut = await clientB.putBytes(WEBDAV_SYNC_CONFIG.DB_FILENAME, bDbBytes, {
        contentType: 'application/octet-stream',
      });
      const bManifest = {
        ...manifestAfterPush!.data,
        dbSha256: sha256Hex(bDbBytes),
        updatedAt: Date.now(),
        attachments: {
          ...manifestAfterPush!.data.attachments,
          'b-only.enc': bAttachmentSha,
        },
      };
      await clientB.putBytes(
        WEBDAV_SYNC_CONFIG.MANIFEST_FILENAME,
        Buffer.from(JSON.stringify(bManifest, null, 2), 'utf-8'),
        { contentType: 'application/json' },
      );
      expect(dbPut.etag).toBeTruthy();

      // --- Client A syncs again: true conflict detected ---
      const conflictResult = await syncVaultNow(vaultId, DEK);
      expect(conflictResult.outcome).toBe('conflict');
      const preview = conflictResult.mergePreview;
      expect(preview).toBeDefined();
      expect(preview!.vaultId).toBe(vaultId);
      expect(preview!.autoMergeable.itemsAddedLocally).toBeGreaterThanOrEqual(1);
      expect(preview!.autoMergeable.itemsAddedFromDisk).toBeGreaterThanOrEqual(1);
      const sharedConflict = preview!.conflicts.find((c) => c.itemId === 'item-shared');
      expect(sharedConflict).toBeDefined();
      expect(sharedConflict!.differingFields).toEqual(
        expect.arrayContaining(['username', 'password', 'notes']),
      );

      // Merge preview must never include plaintext secrets.
      const previewJson = JSON.stringify(preview);
      for (const secret of [
        'LocalSecret!Shared',
        'RemoteSecret!Shared',
        'LocalOnlyPass!1',
        'RemoteOnlyPass!2',
        'local note a',
        'remote note b',
      ]) {
        expect(previewJson).not.toContain(secret);
      }

      // pre_conflict snapshot exists.
      expect(listVaultSnapshots(vaultId).some((s) => s.trigger === 'pre_conflict')).toBe(true);

      // Local state preserved before merge resolution.
      const preMergeItems = readDecryptedItems(getDatabase());
      const preMergeTitles = preMergeItems.map((row) => String(row.title));
      expect(preMergeTitles).toContain('Local Only Entry');
      expect(preMergeTitles).not.toContain('Remote Only Entry');

      // --- Resolve conflict with Smart Merge (keep both versions of shared item) ---
      const resolveResult = await resolveWebDavConflict(vaultId, DEK, {
        strategy: 'smart_merge',
        mergeChoices: { itemChoices: { 'item-shared': 'both' } },
      });
      expect(resolveResult.outcome).toBe('pushed');

      // --- Verify Client A merged local state ---
      const mergedItems = readDecryptedItems(getDatabase());
      const byTitle = new Map(mergedItems.map((row) => [String(row.title), row]));
      expect(byTitle.get('Local Only Entry')).toMatchObject({
        id: 'item-local',
        folder_id: 'f-local',
        username: 'local-user',
        password: 'LocalOnlyPass!1',
        notes: 'local note a',
      });
      expect(byTitle.get('Remote Only Entry')).toMatchObject({
        id: 'item-remote',
        folder_id: 'f-remote',
        username: 'remote-user',
        password: 'RemoteSecret!2',
        notes: 'remote only note',
      });
      expect(byTitle.get('Shared Account')).toMatchObject({
        id: 'item-shared',
        username: 'alice-local',
        password: 'LocalSecret!Shared',
        notes: 'local note a',
      });
      const conflictCopy = byTitle.get('Shared Account (Conflict Copy)');
      expect(conflictCopy).toBeDefined();
      expect(conflictCopy).toMatchObject({
        username: 'alice-remote',
        password: 'RemoteSecret!Shared',
        notes: 'remote note b',
      });
      const mergedFolderIds = queryAll(getDatabase(), 'SELECT id FROM folders ORDER BY id').map(
        (row) => row.id,
      );
      expect(mergedFolderIds).toEqual(['f-base', 'f-local', 'f-remote']);

      // Local attachments contain all three .enc files intact.
      const attachmentsDir = resolveVaultAttachmentsDir(vaultId);
      expect(readFileSync(join(attachmentsDir, 'shared.enc')).toString('utf-8')).toBe(
        'shared-attachment-v1',
      );
      expect(readFileSync(join(attachmentsDir, 'a-only.enc')).toString('utf-8')).toBe(
        'a-only-attachment-bytes',
      );
      expect(readFileSync(join(attachmentsDir, 'b-only.enc')).equals(bAttachmentBytes)).toBe(true);

      // --- Verify remote converged state (Client B pulls merged state) ---
      const mergedManifest = await clientB.getJson<{
        dbSha256: string;
        attachments: Record<string, string>;
      }>(WEBDAV_SYNC_CONFIG.MANIFEST_FILENAME);
      expect(mergedManifest).not.toBeNull();
      const localDbSha = sha256Hex(readFileSync(databasePath));
      expect(mergedManifest!.data.dbSha256).toBe(localDbSha);
      expect(Object.keys(mergedManifest!.data.attachments).sort()).toEqual([
        'a-only.enc',
        'b-only.enc',
        'shared.enc',
      ]);
      expect(mergedManifest!.data.attachments['b-only.enc']).toBe(bAttachmentSha);
      expect(mergedManifest!.data.attachments['a-only.enc']).toBe(
        sha256Hex(Buffer.from('a-only-attachment-bytes')),
      );
      expect(mergedManifest!.data.attachments['shared.enc']).toBe(
        sha256Hex(Buffer.from('shared-attachment-v1')),
      );

      const mergedRemoteDb = await clientB.getBytes(WEBDAV_SYNC_CONFIG.DB_FILENAME);
      expect(mergedRemoteDb).not.toBeNull();
      expect(sha256Hex(mergedRemoteDb!.bytes)).toBe(localDbSha);
      const remoteItems = decryptRemoteItems(mergedRemoteDb!.bytes, vaultId);
      expect(remoteItems).toHaveLength(4);
      const remoteTitles = remoteItems.map((row) => String(row.title));
      expect(remoteTitles).toEqual(
        expect.arrayContaining([
          'Local Only Entry',
          'Remote Only Entry',
          'Shared Account',
          'Shared Account (Conflict Copy)',
        ]),
      );
      const remoteShared = remoteItems.find((row) => row.id === 'item-shared');
      expect(remoteShared).toMatchObject({
        username: 'alice-local',
        password: 'LocalSecret!Shared',
      });

      // Client B downloads every attachment listed in the manifest and verifies hashes.
      for (const [name, expectedSha] of Object.entries(mergedManifest!.data.attachments)) {
        const downloaded = await clientB.getBytes(`${WEBDAV_SYNC_CONFIG.ATTACHMENTS_DIR}/${name}`);
        expect(downloaded).not.toBeNull();
        expect(sha256Hex(downloaded!.bytes)).toBe(expectedSha);
      }

      // Lock/close the vault (persists post-sync audit rows), sync once to
      // publish that final state, then confirm the no-change steady state.
      closeDatabase();
      const postCloseSync = await syncVaultNow(vaultId, DEK);
      expect(postCloseSync.outcome).toBe('pushed');
      const steadyStateSync = await syncVaultNow(vaultId, DEK);
      expect(steadyStateSync.outcome).toBe('up_to_date');

      const finalManifest = await clientB.getJson<{ dbSha256: string }>(
        WEBDAV_SYNC_CONFIG.MANIFEST_FILENAME,
      );
      expect(finalManifest?.data.dbSha256).toBe(sha256Hex(readFileSync(databasePath)));

      clearWebDavConfig(vaultId);
    } finally {
      closeDatabaseSafe();
      await server.stop();
    }
  });
});

function agentAEditsAttachmentsAndDb(vaultId: string): void {
  openDatabaseForVault(vaultId, DEK);
  const db = getDatabase();
  insertFolder(db, 'f-local', 'Local Projects', 5000);
  insertItem(db, {
    id: 'item-local',
    folderId: 'f-local',
    title: 'Local Only Entry',
    username: 'local-user',
    password: 'LocalOnlyPass!1',
    notes: 'local note a',
    updatedAt: 5000,
  });
  updateItem(db, {
    id: 'item-shared',
    username: 'alice-local',
    password: 'LocalSecret!Shared',
    notes: 'local note a',
    updatedAt: 5000,
  });

  const attachmentsDir = resolveVaultAttachmentsDir(vaultId);
  expect(existsSync(attachmentsDir)).toBe(true);
  writeFileSync(join(attachmentsDir, 'a-only.enc'), Buffer.from('a-only-attachment-bytes'));
}

function closeDatabaseSafe(): void {
  try {
    closeDatabase();
  } catch {
    // Ignore close errors.
  }
}
