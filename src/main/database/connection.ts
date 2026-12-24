import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import {
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  unlinkSync,
  openSync,
  closeSync,
  fsyncSync,
  renameSync,
  copyFileSync,
  statSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { app, BrowserWindow } from 'electron';
import {
  DatabaseError,
  DatabaseNotOpenError,
  DatabaseNoActiveVaultError,
  DatabaseCorruptedError,
  DatabaseConflictError,
  DatabaseIOError,
  DatabaseNotInitializedError,
  type VaultConflictInfo,
} from '../../shared/types';
import { IPC_CHANNELS } from '../../shared/ipcChannels';
import { resolveVaultDatabasePath } from '../file-system/storageManager';
import { getVaultById } from '../file-system/vaultRegistry';
import { DB_ENVELOPE, SYNC_WATCHER } from '../../shared/constants';
import { secureClear } from '../../shared/secureMemory';
import { deriveDbSubkey } from '../crypto/envelopeCrypto';
import { startVaultSyncWatcher, stopVaultSyncWatcher } from '../services/vaultSyncWatcher';

const SQL_INIT_ERRORS = {
  WASM_NOT_FOUND: 'SQL.js WASM binary not found',
  INIT_FAILED: 'SQL.js initialization failed',
} as const;

const DB_FILE_ERRORS = {
  PERMISSION_DENIED: 'Permission denied accessing database file',
  DISK_FULL: 'No disk space available for database',
  FILE_NOT_FOUND: 'Database file not found',
  LOCKED: 'Database file is locked by another process',
} as const;

let db: SqlJsDatabase | null = null;
let dbPath: string | null = null;
let activeVaultId: string | null = null;
let SQL: Awaited<ReturnType<typeof initSqlJs>> | null = null;
const LEGACY_SINGLE_VAULT_ID = 'legacy-single-vault';

/** Derived DB subkey (from DEK) for the open vault. Null for legacy plaintext vaults. */
let activeDbKey: Buffer | null = null;
/** True when the on-disk file is legacy plaintext SQLite and must be upgraded to SPDB on next save. */
let needsFullDbEncryptionUpgrade = false;

/**
 * Cloud-drive sync conflict tracking. After a successful open/save these
 * describe the `.db` file as last seen by this process. `saveDatabase()`
 * compares the on-disk file against them before writing and refuses to
 * overwrite external changes (see `assertNoExternalConflict`).
 */
let lastKnownFileHash: string | null = null;
let lastKnownMtimeMs: number | null = null;
let lastKnownSavedAt: number | null = null;

/** Self-write guard for the live external sync watcher. */
let selfWriteInProgress = false;
let selfWriteGraceUntil = 0;

const SPDB_IV_BYTES = 12;
const SPDB_TAG_BYTES = 16;
const SPDB_FLAGS = 0;

/**
 * True while the open vault's on-disk file is legacy plaintext SQLite that
 * has not yet been re-saved as SPDB. Set in `openDatabaseForVault()` and
 * cleared by the first successful `saveDatabase()` (state only; the actual
 * upgrade happens because `activeDbKey` is set whenever a DEK is supplied).
 */
export function needsFullDbEncryptionUpgradeNow(): boolean {
  return needsFullDbEncryptionUpgrade;
}

function spdbAad(vaultId: string): Buffer {
  return Buffer.from(`SPDB:v1:${vaultId}`, 'utf-8');
}

function isSpdbBuffer(buffer: Buffer): boolean {
  return buffer.length >= 4 && buffer.subarray(0, 4).toString('utf-8') === DB_ENVELOPE.MAGIC;
}

function isLegacySqliteBuffer(buffer: Buffer): boolean {
  const magic = Buffer.from(DB_ENVELOPE.SQLITE_MAGIC, 'utf-8');
  return buffer.length >= magic.length && buffer.subarray(0, magic.length).equals(magic);
}

function assertDbKey(dbKey: Buffer): void {
  if (!Buffer.isBuffer(dbKey) || dbKey.length !== 32) {
    throw new DatabaseError('Database key must be 32 bytes.', 'DB_INVALID_KEY', {});
  }
}

/**
 * Encrypts a raw SQLite blob into the SPDB v1 envelope:
 * `[4B "SPDB"][1B version=1][1B flags=0][12B IV][16B AuthTag][NB Ciphertext]` with AAD `SPDB:v1:{vaultId}`.
 */
export function encryptDatabaseBlob(rawSqlite: Buffer, dbKey: Buffer, vaultId: string): Buffer {
  assertDbKey(dbKey);
  const iv = randomBytes(SPDB_IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', dbKey, iv);
  cipher.setAAD(spdbAad(vaultId));
  const ciphertext = Buffer.concat([cipher.update(rawSqlite), cipher.final()]);
  const tag = cipher.getAuthTag();
  if (tag.length !== SPDB_TAG_BYTES) {
    throw new DatabaseError('Unexpected AES-GCM auth tag length.', 'DB_INVALID_TAG', { vaultId });
  }
  const header = Buffer.alloc(DB_ENVELOPE.HEADER_BYTES);
  header.write(DB_ENVELOPE.MAGIC, 0, 'utf-8');
  header.writeUInt8(DB_ENVELOPE.VERSION, 4);
  header.writeUInt8(SPDB_FLAGS, 5);
  iv.copy(header, 6);
  tag.copy(header, 6 + SPDB_IV_BYTES);
  return Buffer.concat([header, ciphertext]);
}

/**
 * Decrypts an SPDB v1 envelope back into the raw SQLite blob.
 * Throws when the magic/version is wrong or authentication fails (wrong key or vaultId).
 */
export function decryptDatabaseBlob(spdbBuffer: Buffer, dbKey: Buffer, vaultId: string): Buffer {
  assertDbKey(dbKey);
  if (!isSpdbBuffer(spdbBuffer) || spdbBuffer.length < DB_ENVELOPE.HEADER_BYTES) {
    throw new DatabaseError('Invalid SPDB database header.', 'DB_INVALID_HEADER', { vaultId });
  }
  const version = spdbBuffer.readUInt8(4);
  if (version !== DB_ENVELOPE.VERSION) {
    throw new DatabaseError(
      `Unsupported SPDB database version: ${version}.`,
      'DB_UNSUPPORTED_VERSION',
      { vaultId },
    );
  }
  const iv = spdbBuffer.subarray(6, 6 + SPDB_IV_BYTES);
  const tag = spdbBuffer.subarray(6 + SPDB_IV_BYTES, DB_ENVELOPE.HEADER_BYTES);
  const ciphertext = spdbBuffer.subarray(DB_ENVELOPE.HEADER_BYTES);
  try {
    const decipher = createDecipheriv('aes-256-gcm', dbKey, iv);
    decipher.setAAD(spdbAad(vaultId));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch (cause) {
    throw new DatabaseError(
      'Failed to decrypt database: authentication failed.',
      'DB_DECRYPT_ERROR',
      {
        vaultId,
        cause: cause instanceof Error ? cause.message : String(cause),
      },
    );
  }
}

/**
 * Writes a file atomically: temp file in the same directory -> fsync -> rename,
 * with a copy+unlink fallback for cross-device mounts and temp cleanup in `finally`.
 */
export function atomicWriteFile(targetPath: string, data: Buffer): void {
  const dir = dirname(targetPath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const tempPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  let fd: number | null = null;
  try {
    fd = openSync(tempPath, 'w');
    writeFileSync(fd, data);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    try {
      renameSync(tempPath, targetPath);
    } catch {
      copyFileSync(tempPath, targetPath);
      unlinkSync(tempPath);
    }
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
      fd = null;
    }
    try {
      if (existsSync(tempPath)) {
        unlinkSync(tempPath);
      }
    } catch {}
  }
}

function wipeActiveDbKey(): void {
  secureClear(activeDbKey);
  activeDbKey = null;
  needsFullDbEncryptionUpgrade = false;
  resetKnownFileState();
  stopVaultSyncWatcher();
}

/** Marks the start of a self-write so the watcher ignores its own events. */
export function notifySelfWriteStarted(): void {
  selfWriteInProgress = true;
  selfWriteGraceUntil = Date.now() + SYNC_WATCHER.SELF_WRITE_GRACE_MS;
}

/** Marks the end of a self-write and records the new on-disk identity. */
export function notifySelfWriteFinished(hash: string, mtimeMs: number): void {
  selfWriteInProgress = false;
  selfWriteGraceUntil = 0;
  lastKnownFileHash = hash;
  lastKnownMtimeMs = mtimeMs;
  lastKnownSavedAt = Date.now();
}

/** Clears the self-write guard after a failed write. */
export function notifySelfWriteCancelled(): void {
  selfWriteInProgress = false;
  selfWriteGraceUntil = 0;
}

export function isSelfWriteInProgress(): boolean {
  return selfWriteInProgress;
}

export function getSelfWriteGraceUntil(): number {
  return selfWriteGraceUntil;
}

export function getLastKnownFileHash(): string | null {
  return lastKnownFileHash;
}

type PostSaveHook = (vaultId: string) => void;
let postSaveHook: PostSaveHook | null = null;

/**
 * Registers a best-effort listener invoked after a successful `saveDatabase()`.
 * Used by WebDAV auto-sync so `connection.ts` does not import higher-level
 * services (avoids circular imports). Exceptions are swallowed so the hook can
 * never break persistence.
 */
export function setPostSaveHook(hook: PostSaveHook | null): void {
  postSaveHook = hook;
}

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function resetKnownFileState(): void {
  lastKnownFileHash = null;
  lastKnownMtimeMs = null;
  lastKnownSavedAt = null;
}

/**
 * Records the SHA-256 + mtime of the database file as just written/read,
 * so the next save can detect external (e.g. cloud-sync) modifications.
 */
function recordKnownFileState(data: Buffer, path: string): void {
  lastKnownFileHash = sha256Hex(data);
  try {
    lastKnownMtimeMs = statSync(path).mtimeMs;
  } catch {
    lastKnownMtimeMs = null;
  }
  lastKnownSavedAt = Date.now();
}

function getVaultNameSafe(vaultId: string): string {
  try {
    return getVaultById(vaultId)?.name ?? vaultId;
  } catch {
    return vaultId;
  }
}

function notifyConflictDetected(info: VaultConflictInfo): void {
  try {
    for (const win of BrowserWindow?.getAllWindows?.() ?? []) {
      win?.webContents?.send(IPC_CHANNELS.VAULT_CONFLICT_DETECTED, info);
    }
  } catch {
    // Renderer notification is best-effort; the thrown error governs flow.
  }
}

/**
 * Pre-write conflict guard for `saveDatabase()`.
 *
 * If the database file's mtime changed since this process last saw it and
 * its SHA-256 no longer matches `lastKnownFileHash`, another process (for
 * example a cloud-drive sync client) modified the file. The write is
 * refused: a `VAULT_CONFLICT_DETECTED` event is pushed to the renderer
 * and a `DatabaseConflictError` is thrown so no silent overwrite occurs.
 */
function assertNoExternalConflict(path: string, vaultId: string): void {
  if (lastKnownFileHash === null) {
    return;
  }
  if (!existsSync(path)) {
    return;
  }
  let diskMtimeMs: number;
  try {
    diskMtimeMs = statSync(path).mtimeMs;
  } catch {
    return;
  }
  if (lastKnownMtimeMs !== null && diskMtimeMs === lastKnownMtimeMs) {
    return;
  }
  let diskHash: string;
  try {
    diskHash = sha256Hex(readFileSync(path));
  } catch {
    return;
  }
  if (diskHash === lastKnownFileHash) {
    return;
  }

  const conflictInfo: VaultConflictInfo = {
    vaultId,
    vaultName: getVaultNameSafe(vaultId),
    databasePath: path,
    localLastSavedAt: lastKnownSavedAt ?? 0,
    diskModifiedAt: diskMtimeMs,
  };
  notifyConflictDetected(conflictInfo);
  throw new DatabaseConflictError(conflictInfo);
}

/**
 * Initializes the sql.js WASM module. Must be called before any database operations.
 * Safe to call multiple times — subsequent calls are no-ops.
 * @throws {DatabaseError} If the WASM binary cannot be loaded or sql.js fails to initialize
 */
export async function initializeSqlJs(): Promise<void> {
  if (SQL) return;

  try {
    const wasmPath = join(app.getAppPath(), 'public', 'sql-wasm.wasm');
    const wasmBinary = readFileSync(wasmPath);
    SQL = await initSqlJs({ wasmBinary });
  } catch (cause) {
    const isWasm = cause instanceof Error && cause.message?.includes('WASM');
    throw new DatabaseError(
      isWasm ? SQL_INIT_ERRORS.WASM_NOT_FOUND : SQL_INIT_ERRORS.INIT_FAILED,
      'SQL_INIT_ERROR',
      { cause: cause instanceof Error ? cause.message : String(cause) },
    );
  }
}

/**
 * Returns the path to the database file in the app's user data directory.
 * Creates the directory if it doesn't exist.
 * @returns Absolute path to securepass.db
 * @throws {DatabaseIOError} If the user data directory cannot be created
 */
export function getDbPath(): string {
  if (dbPath) return dbPath;
  const userDataPath = app?.getPath?.('userData') ?? join(process.cwd(), 'data');
  if (!existsSync(userDataPath)) {
    try {
      mkdirSync(userDataPath, { recursive: true });
    } catch (cause) {
      throw new DatabaseIOError(
        'mkdir',
        userDataPath,
        cause instanceof Error ? cause.message : String(cause),
      );
    }
  }
  dbPath = join(userDataPath, 'securepass.db');
  return dbPath;
}

export function createDatabase(): SqlJsDatabase {
  if (!SQL) {
    throw new DatabaseNotInitializedError();
  }
  return new SQL.Database();
}

/** A RAM-only SQLite handle opened from an encrypted SPDB file. */
export interface EphemeralDiskDatabase {
  database: SqlJsDatabase;
  /** Closes the handle and zeroes the decrypted SQLite bytes and DB subkey. */
  close: () => void;
}

/**
 * Opens an encrypted SPDB vault database from disk in a temporary, RAM-only
 * `sql.js` instance for diff/merge purposes. No plaintext SQLite file is ever
 * written to disk.
 *
 * SECURITY: the decrypted SQLite bytes, the derived DB subkey, and the read
 * file buffer are all wiped by `close()` (and on failure) in `finally`.
 */
export function openEphemeralDiskDatabase(
  diskPath: string,
  dek: Buffer,
  vaultId: string,
): EphemeralDiskDatabase {
  if (!SQL) {
    throw new DatabaseNotInitializedError();
  }

  let fileBuffer: Buffer | null = null;
  let rawSqlite: Buffer | null = null;
  let dbSubkey: Buffer | null = null;
  let sqliteCopy: Uint8Array | null = null;
  let diskDb: SqlJsDatabase | null = null;

  try {
    fileBuffer = readFileSync(diskPath);
    if (!isSpdbBuffer(fileBuffer)) {
      throw new DatabaseError(
        'Disk database is not a valid encrypted SPDB file.',
        'DB_INVALID_HEADER',
        { vaultId },
      );
    }
    dbSubkey = deriveDbSubkey(dek);
    rawSqlite = decryptDatabaseBlob(fileBuffer, dbSubkey, vaultId);
    // sql.js retains the typed array it receives; hand it a dedicated copy
    // and keep the reference so `close()` can zero it after closing.
    sqliteCopy = new Uint8Array(rawSqlite);
    diskDb = new SQL.Database(sqliteCopy);

    const openedDb = diskDb;
    let closed = false;
    const close = (): void => {
      if (closed) return;
      closed = true;
      try {
        openedDb.close();
      } catch {
        // Closing is best-effort; buffers are still wiped below.
      } finally {
        secureClear(sqliteCopy);
        secureClear(rawSqlite);
        secureClear(dbSubkey);
        secureClear(fileBuffer);
        sqliteCopy = null;
        rawSqlite = null;
        dbSubkey = null;
        fileBuffer = null;
      }
    };

    return { database: openedDb, close };
  } catch (error) {
    try {
      diskDb?.close();
    } catch {
      // Ignore close errors while cleaning up a failed open.
    }
    secureClear(sqliteCopy);
    secureClear(rawSqlite);
    secureClear(dbSubkey);
    secureClear(fileBuffer);
    throw error instanceof DatabaseError ? error : new DatabaseCorruptedError(diskPath, error);
  }
}

/**
 * Opens or creates the SQLite database at the given path.
 * If the file exists and is valid, loads it. If empty/corrupted, creates a new in-memory database.
 * If no path is provided, uses the default app data path.
 *
 * @param filePath - Optional explicit path to the database file
 * @returns The opened sql.js Database instance
 * @throws {DatabaseNotInitializedError} If sql.js is not initialized
 * @throws {DatabaseIOError} If the file cannot be read (permission, not found)
 * @throws {DatabaseCorruptedError} If the file exists but cannot be parsed as SQLite
 */
function openDatabaseAtPath(path: string, vaultId: string, dek?: Buffer): SqlJsDatabase {
  if (!SQL) {
    throw new DatabaseNotInitializedError();
  }

  if (db) {
    if (activeVaultId === vaultId && dbPath === path) {
      if (dek) {
        secureClear(activeDbKey);
        activeDbKey = deriveDbSubkey(dek);
      }
      return db;
    }

    try {
      closeDatabase();
    } catch {
      // Ignore close errors when reopening
      db = null;
      dbPath = null;
      activeVaultId = null;
      wipeActiveDbKey();
    }
  }

  wipeActiveDbKey();

  let openedFileHash: string | null = null;
  let openedFileMtimeMs: number | null = null;

  if (existsSync(path)) {
    let fileBuffer: Buffer;
    try {
      fileBuffer = readFileSync(path);
    } catch (cause) {
      if (cause instanceof Error) {
        if ((cause as NodeJS.ErrnoException).code === 'EACCES') {
          throw new DatabaseIOError('read', path, DB_FILE_ERRORS.PERMISSION_DENIED);
        }
        if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new DatabaseIOError('read', path, DB_FILE_ERRORS.FILE_NOT_FOUND);
        }
      }
      throw new DatabaseIOError('read', path, cause);
    }

    // Capture the on-disk identity before the buffer is decrypted/cleared,
    // so later saves can detect external (cloud-sync) modifications.
    openedFileHash = sha256Hex(fileBuffer);
    try {
      openedFileMtimeMs = statSync(path).mtimeMs;
    } catch {
      openedFileMtimeMs = null;
    }

    if (fileBuffer.length === 0) {
      db = new SQL.Database();
    } else if (isSpdbBuffer(fileBuffer)) {
      if (!dek) {
        secureClear(fileBuffer);
        throw new DatabaseError(
          'Database is encrypted (SPDB) and requires the vault DEK to open.',
          'DB_DEK_REQUIRED',
          { vaultId },
        );
      }
      const dbKey = deriveDbSubkey(dek);
      try {
        const rawSqlite = decryptDatabaseBlob(fileBuffer, dbKey, vaultId);
        try {
          // sql.js retains the passed buffer, so hand it a copy and wipe
          // the decrypted plaintext immediately.
          db = new SQL.Database(new Uint8Array(rawSqlite));
        } catch (cause) {
          secureClear(rawSqlite);
          throw new DatabaseCorruptedError(path, cause);
        }
        secureClear(rawSqlite);
      } finally {
        secureClear(dbKey);
        secureClear(fileBuffer);
      }
      activeDbKey = deriveDbSubkey(dek);
    } else if (isLegacySqliteBuffer(fileBuffer)) {
      needsFullDbEncryptionUpgrade = true;
      if (dek) {
        activeDbKey = deriveDbSubkey(dek);
      }
      try {
        // sql.js retains a reference to the passed buffer, so hand it a copy
        // and wipe the original on-disk buffer immediately.
        db = new SQL.Database(new Uint8Array(fileBuffer));
      } catch (cause) {
        secureClear(fileBuffer);
        wipeActiveDbKey();
        throw new DatabaseCorruptedError(path, cause);
      }
      secureClear(fileBuffer);
    } else {
      secureClear(fileBuffer);
      throw new DatabaseCorruptedError(path, new Error('Unrecognized database header'));
    }
  } else {
    db = new SQL.Database();
    if (dek) {
      activeDbKey = deriveDbSubkey(dek);
    }
  }

  dbPath = path;
  activeVaultId = vaultId;
  if (openedFileHash !== null) {
    lastKnownFileHash = openedFileHash;
    lastKnownMtimeMs = openedFileMtimeMs;
    lastKnownSavedAt = openedFileMtimeMs ?? Date.now();
  }

  // Start the live external sync watcher only for portable vaults.
  if (vaultId !== LEGACY_SINGLE_VAULT_ID) {
    try {
      if (getVaultById(vaultId)?.storageMode === 'portable') {
        startVaultSyncWatcher(vaultId, path);
      }
    } catch {
      // Watcher startup is best-effort and must never block opening.
    }
  }

  return db;
}

export function openDatabase(filePath?: string): SqlJsDatabase {
  return openDatabaseAtPath(filePath ?? getDbPath(), LEGACY_SINGLE_VAULT_ID);
}

export function openDatabaseForVault(vaultId: string, dek?: Buffer): SqlJsDatabase {
  const path = resolveVaultDatabasePath(vaultId);
  return openDatabaseAtPath(path, vaultId, dek);
}

function assertActiveDatabaseOpen(): asserts db is SqlJsDatabase {
  if (!activeVaultId) {
    throw new DatabaseNoActiveVaultError({ dbPath });
  }

  if (!db || !dbPath) {
    throw new DatabaseNotOpenError({ activeVaultId });
  }
}

/**
 * Saves the in-memory database to disk by exporting the SQLite binary and writing it.
 * Must be called periodically to persist changes, and before closing the database.
 *
 * Unless `forceOverwrite` is set, a pre-write conflict guard refuses to
 * overwrite a database file that another process (e.g. a cloud-drive sync
 * client) changed on disk since this process last saw it: a
 * `VAULT_CONFLICT_DETECTED` event is pushed to the renderer and a
 * `DatabaseConflictError` is thrown instead of writing.
 *
 * @param options - `{ forceOverwrite: true }` skips the conflict guard (used
 *   by explicit conflict resolution).
 * @throws {DatabaseNotOpenError} If no database is open or dbPath is not set
 * @throws {DatabaseConflictError} If the on-disk file changed externally
 * @throws {DatabaseError} If the database cannot be exported
 * @throws {DatabaseIOError} If the file cannot be written (permission, disk full, locked)
 */
export function saveDatabase(options?: { forceOverwrite?: boolean }): void {
  assertActiveDatabaseOpen();

  const path = dbPath;
  const vaultId = activeVaultId;

  if (options?.forceOverwrite !== true) {
    assertNoExternalConflict(path, vaultId);
  }

  let rawSqlite: Buffer;
  try {
    const exported = db.export();
    rawSqlite = Buffer.from(exported);
  } catch (cause) {
    throw new DatabaseError('Failed to export database', 'DB_EXPORT_ERROR', {
      cause: cause instanceof Error ? cause.message : String(cause),
    });
  }

  let spdbBuffer: Buffer | null = null;
  try {
    const data = activeDbKey ? encryptDatabaseBlob(rawSqlite, activeDbKey, vaultId) : rawSqlite;
    spdbBuffer = activeDbKey ? data : null;
    const dir = dirname(path);
    notifySelfWriteStarted();
    try {
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
      atomicWriteFile(path, data);
    } catch (cause) {
      notifySelfWriteCancelled();
      if (cause instanceof Error) {
        if ((cause as NodeJS.ErrnoException).code === 'EACCES') {
          throw new DatabaseIOError('write', path, DB_FILE_ERRORS.PERMISSION_DENIED);
        }
        if ((cause as NodeJS.ErrnoException).code === 'ENOSPC') {
          throw new DatabaseIOError('write', path, DB_FILE_ERRORS.DISK_FULL);
        }
        if ((cause as NodeJS.ErrnoException).code === 'EBUSY') {
          throw new DatabaseIOError('write', path, DB_FILE_ERRORS.LOCKED);
        }
      }
      throw new DatabaseIOError('write', path, cause);
    }
    // Record the just-written file identity (hash computed from `data`
    // before the finally block wipes the plaintext/ciphertext buffers).
    recordKnownFileState(data, path);
    notifySelfWriteFinished(lastKnownFileHash ?? sha256Hex(data), lastKnownMtimeMs ?? Date.now());
    needsFullDbEncryptionUpgrade = false;
    if (postSaveHook) {
      try {
        postSaveHook(vaultId);
      } catch {
        // Best-effort hook: never break persistence or leak details.
      }
    }
  } finally {
    secureClear(rawSqlite);
    secureClear(spdbBuffer);
  }
}

/**
 * Saves and closes the database, releasing the sql.js handle.
 * Safe to call when no database is open.
 *
 * @throws {DatabaseIOError} If the database cannot be saved before closing
 * @throws {DatabaseError} If the database handle cannot be closed
 */
export function closeDatabase(): void {
  if (!db) {
    wipeActiveDbKey();
    return;
  }
  try {
    saveDatabase();
  } catch (cause) {
    try {
      db.close();
    } catch {}
    db = null;
    dbPath = null;
    activeVaultId = null;
    wipeActiveDbKey();
    throw cause;
  }
  try {
    db.close();
  } catch (cause) {
    db = null;
    dbPath = null;
    activeVaultId = null;
    wipeActiveDbKey();
    throw new DatabaseError('Failed to close database', 'DB_CLOSE_ERROR', {
      cause: cause instanceof Error ? cause.message : String(cause),
    });
  }
  db = null;
  dbPath = null;
  activeVaultId = null;
  wipeActiveDbKey();
}

/**
 * Exports the in-memory database as encrypted bytes (SPDB when a DB key is
 * active, raw SQLite for legacy plaintext vaults) WITHOUT writing to the
 * vault's database path. Used by sync-conflict resolution to preserve the
 * local in-memory state (as a snapshot or a `.conflict-*.db` copy) before
 * reloading the on-disk version. The plaintext export is wiped internally;
 * the returned bytes are the at-rest representation.
 */
export function exportEncryptedDatabaseBytes(): Buffer {
  assertActiveDatabaseOpen();
  let rawSqlite: Buffer;
  try {
    rawSqlite = Buffer.from(db.export());
  } catch (cause) {
    throw new DatabaseError('Failed to export database', 'DB_EXPORT_ERROR', {
      cause: cause instanceof Error ? cause.message : String(cause),
    });
  }
  try {
    return activeDbKey ? encryptDatabaseBlob(rawSqlite, activeDbKey, activeVaultId) : rawSqlite;
  } finally {
    if (activeDbKey) {
      secureClear(rawSqlite);
    }
  }
}

/**
 * Closes the database handle WITHOUT saving first, discarding in-memory
 * state. Used by sync-conflict resolution (`reload_disk` / `save_as_copy`)
 * to reload the on-disk file instead of overwriting it. Key material and
 * conflict tracking state are wiped/reset exactly like `closeDatabase()`.
 */
export function closeDatabaseWithoutSave(): void {
  if (!db) {
    wipeActiveDbKey();
    return;
  }
  try {
    db.close();
  } catch {
    // Best-effort: handle state is reset below regardless.
  }
  db = null;
  dbPath = null;
  activeVaultId = null;
  wipeActiveDbKey();
}

/**
 * Returns the current active vault database instance.
 */
export function getDatabase(): SqlJsDatabase {
  assertActiveDatabaseOpen();
  return db;
}

/**
 * Returns true if a database is currently open and has an associated file path.
 */
export function isDatabaseOpen(): boolean {
  return db !== null && dbPath !== null && activeVaultId !== null;
}

export function getActiveVaultId(): string | null {
  return activeVaultId;
}

export function getActiveDatabasePath(): string | null {
  return dbPath;
}

/**
 * Re-points the open database to a new on-disk path after a managed ->
 * portable migration. The in-memory database stays open; the known file
 * identity is refreshed from the verified copy at `newPath`, and the live
 * sync watcher is restarted for the new location.
 */
export function repointActiveDatabasePath(newPath: string): void {
  assertActiveDatabaseOpen();
  dbPath = newPath;
  const data = readFileSync(newPath);
  recordKnownFileState(data, newPath);
  secureClear(data);
  if (activeVaultId && activeVaultId !== LEGACY_SINGLE_VAULT_ID) {
    try {
      if (getVaultById(activeVaultId)?.storageMode === 'portable') {
        startVaultSyncWatcher(activeVaultId, newPath);
      }
    } catch {
      // Watcher startup is best-effort.
    }
  }
}

export function runQuery(sql: string, params: unknown[] = []): void {
  assertActiveDatabaseOpen();
  try {
    db.run(sql, params);
  } catch (cause) {
    throw new DatabaseError(`Query execution failed: ${sql.slice(0, 120)}`, 'DB_QUERY_ERROR', {
      sql: sql.slice(0, 120),
      params,
      cause: cause instanceof Error ? cause.message : String(cause),
    });
  }
}

export function runMany(queries: string[]): void {
  assertActiveDatabaseOpen();
  for (let i = 0; i < queries.length; i++) {
    try {
      db.run(queries[i]);
    } catch (cause) {
      throw new DatabaseError(`Batch query failed at index ${i}`, 'DB_BATCH_QUERY_ERROR', {
        index: i,
        sql: queries[i].slice(0, 120),
        cause: cause instanceof Error ? cause.message : String(cause),
      });
    }
  }
}

export function prepare(sql: string) {
  assertActiveDatabaseOpen();
  try {
    return db.prepare(sql);
  } catch (cause) {
    throw new DatabaseError(
      `Failed to prepare statement: ${sql.slice(0, 120)}`,
      'DB_PREPARE_ERROR',
      {
        sql: sql.slice(0, 120),
        cause: cause instanceof Error ? cause.message : String(cause),
      },
    );
  }
}

export function tryRepairDatabase(path: string): boolean {
  try {
    if (existsSync(path)) {
      const backupPath = `${path}.corrupted.${Date.now()}`;
      const fileBuffer = readFileSync(path);
      writeFileSync(backupPath, fileBuffer);
    }
    if (db) {
      try {
        db.close();
      } catch {}
      db = null;
      dbPath = null;
      activeVaultId = null;
      wipeActiveDbKey();
    }
    openDatabase(path);
    runMany([
      `PRAGMA schema_version;`,
      `CREATE TABLE IF NOT EXISTS _repair_ok (id INTEGER PRIMARY KEY);`,
      `DROP TABLE IF EXISTS _repair_ok;`,
    ]);
    return true;
  } catch {
    if (db) {
      try {
        db.close();
      } catch {}
      db = null;
      dbPath = null;
      activeVaultId = null;
      wipeActiveDbKey();
    }
    try {
      unlinkSync(path);
    } catch {}
    return false;
  }
}

export async function destroyDatabase(path?: string): Promise<void> {
  if (db) {
    try {
      db.close();
    } catch {}
    db = null;
  }
  const targetPath = path ?? dbPath;
  if (targetPath && existsSync(targetPath)) {
    try {
      unlinkSync(targetPath);
    } catch (cause) {
      throw new DatabaseIOError('unlink', targetPath, cause);
    }
  }
  dbPath = null;
  activeVaultId = null;
  wipeActiveDbKey();
}
