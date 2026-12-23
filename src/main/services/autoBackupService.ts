/**
 * Scheduled Local Auto-Backup Service (.spmv v2 + Attachments)
 *
 * Creates encrypted vault snapshots by bundling the raw encrypted bytes
 * on disk — the `.db` file (already SPDB-encrypted at rest), the per-vault
 * `auth.json` (v3 envelope metadata), and every raw `attachments/{vaultId}/*.enc`
 * file — into a single `.spmv` v2 JSON file. Nothing is ever decrypted here:
 * the service has no access to the DEK, master password, or any key material,
 * and it never logs backup contents (only vault id, trigger, and counts).
 *
 * Snapshot location: `{backupDir}/{vaultId}/backup-{YYYYMMDD-HHmmss}-{trigger}.spmv`
 * where `backupDir` is the user-configured `autoBackupDir` setting, or the
 * managed `{userData}/backups` directory when unset.
 */

import { app } from 'electron';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createHash, timingSafeEqual } from 'node:crypto';
import { AUTO_BACKUP_DEFAULTS, SNAPSHOT_VERIFY_CONFIG } from '../../shared/constants';
import { containsPathTraversal, isPathWithinDirectory } from '../../shared/fileSecurity';
import {
  VAULT_BACKUP_MAGIC,
  VAULT_BACKUP_FORMAT_VERSION,
  VAULT_BACKUP_FORMAT_VERSION_V2,
  VAULT_BACKUP_FILE_EXTENSION,
  type AutoBackupSnapshotInfo,
  type SnapshotVerificationResult,
  type VaultBackupAttachmentEntry,
  type VaultBackupFileV2,
} from '../../shared/types';
import { logger } from '../../shared/logger';
import { atomicWriteFile, getDatabase, isDatabaseOpen } from '../database/connection';
import { getVaultById } from '../file-system/vaultRegistry';
import { readVaultAuthMetadata, validateAuthMetadata } from '../file-system/vaultAuthStorage';
import { resolveVaultAttachmentsDir } from '../file-system/vaultPathResolver';

export type AutoBackupTrigger =
  | 'manual'
  | 'scheduled'
  | 'pre_import'
  | 'pre_conflict'
  | 'pre_migration'
  | 'pre_restore';

/** Subset of AppSettings that drives scheduled backups. */
export interface AutoBackupSettingsInput {
  autoBackupEnabled: boolean;
  /** 'on_lock' | 'daily' | 'weekly' */
  autoBackupFrequency: string;
  autoBackupMaxSnapshots: number;
  /** Custom backup directory. Empty string means the managed default. */
  autoBackupDir: string;
}

export interface CreateVaultSnapshotOptions {
  /**
   * Raw encrypted database bytes to bundle instead of reading the `.db`
   * file from disk. Used by sync-conflict resolution to snapshot the
   * in-memory state without overwriting the on-disk file.
   */
  databaseBytes?: Buffer;
  /** Custom backup root directory. Empty/undefined means managed default. */
  backupDir?: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
const SNAPSHOT_FILENAME_PATTERN =
  /^backup-(\d{8})-(\d{6})-(manual|scheduled|pre_import|pre_conflict|pre_migration|pre_restore)\.spmv$/;

function getUserDataPath(): string {
  return app?.getPath?.('userData') ?? join(process.cwd(), 'data');
}

/** Managed default backup root: `{userData}/backups`. */
export function getDefaultBackupRoot(): string {
  return join(getUserDataPath(), 'backups');
}

/**
 * Resolves the directory that holds snapshots for one vault:
 * `{backupDir}/{vaultId}` (created on demand by callers that write).
 */
export function resolveVaultBackupDir(vaultId: string, customDir?: string): string {
  const baseDir = customDir && customDir.trim().length > 0 ? customDir : getDefaultBackupRoot();
  return join(baseDir, vaultId);
}

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function getVaultAttachmentsDir(vaultId: string): string {
  return resolveVaultAttachmentsDir(vaultId);
}

/**
 * Collects the vault's raw encrypted attachment files for bundling.
 * Files are read as-is (already encrypted with the DEK) and never decrypted.
 */
function collectSnapshotAttachments(vaultId: string): VaultBackupAttachmentEntry[] {
  const attachmentsDir = getVaultAttachmentsDir(vaultId);
  if (!existsSync(attachmentsDir)) {
    return [];
  }
  const entries: VaultBackupAttachmentEntry[] = [];
  for (const fileName of readdirSync(attachmentsDir)) {
    if (!fileName.toLowerCase().endsWith('.enc')) {
      continue;
    }
    const filePath = join(attachmentsDir, fileName);
    try {
      if (!statSync(filePath).isFile()) {
        continue;
      }
      const data = readFileSync(filePath);
      entries.push({
        storageFileName: basename(fileName),
        encryptedDataBase64: data.toString('base64'),
        sha256: sha256Hex(data),
      });
    } catch {
      // Skip unreadable attachment files; the rest of the snapshot is intact.
      continue;
    }
  }
  entries.sort((a, b) => a.storageFileName.localeCompare(b.storageFileName));
  return entries;
}

function formatSnapshotTimestamp(date: Date): string {
  const pad = (value: number, length = 2): string => String(value).padStart(length, '0');
  const datePart = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
  const timePart = `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  return `${datePart}-${timePart}`;
}

function parseSnapshotFileName(
  fileName: string,
): { createdAt: number; trigger: AutoBackupTrigger } | null {
  const match = SNAPSHOT_FILENAME_PATTERN.exec(fileName);
  if (!match) {
    return null;
  }
  const [, datePart, timePart, trigger] = match;
  const year = Number.parseInt(datePart.slice(0, 4), 10);
  const month = Number.parseInt(datePart.slice(4, 6), 10);
  const day = Number.parseInt(datePart.slice(6, 8), 10);
  const hour = Number.parseInt(timePart.slice(0, 2), 10);
  const minute = Number.parseInt(timePart.slice(2, 4), 10);
  const second = Number.parseInt(timePart.slice(4, 6), 10);
  const createdAt = new Date(year, month - 1, day, hour, minute, second).getTime();
  if (!Number.isFinite(createdAt)) {
    return null;
  }
  return { createdAt, trigger: trigger as AutoBackupTrigger };
}

function clampMaxSnapshots(value: number): number {
  if (!Number.isFinite(value)) {
    return AUTO_BACKUP_DEFAULTS.MAX_SNAPSHOTS;
  }
  return Math.min(
    AUTO_BACKUP_DEFAULTS.MAX_SNAPSHOTS_LIMIT,
    Math.max(AUTO_BACKUP_DEFAULTS.MIN_SNAPSHOTS, Math.trunc(value)),
  );
}

/**
 * Reads the auto-backup settings from the open vault's settings table.
 * Falls back to schema defaults when the database is not open or a value
 * is missing/invalid, mirroring the renderer settings store defaults.
 */
export function getAutoBackupSettingsFromDb(): AutoBackupSettingsInput {
  const defaults: AutoBackupSettingsInput = {
    autoBackupEnabled: AUTO_BACKUP_DEFAULTS.ENABLED,
    autoBackupFrequency: AUTO_BACKUP_DEFAULTS.FREQUENCY,
    autoBackupMaxSnapshots: AUTO_BACKUP_DEFAULTS.MAX_SNAPSHOTS,
    autoBackupDir: '',
  };
  if (!isDatabaseOpen()) {
    return defaults;
  }
  try {
    const db = getDatabase();
    const readSetting = (key: string): string | null => {
      const stmt = db.prepare('SELECT value FROM settings WHERE key = ?');
      try {
        stmt.bind([key]);
        if (!stmt.step()) {
          return null;
        }
        return (stmt.getAsObject() as { value: string }).value;
      } finally {
        stmt.free();
      }
    };

    const enabledRaw = readSetting('autoBackupEnabled');
    const frequencyRaw = readSetting('autoBackupFrequency');
    const maxRaw = readSetting('autoBackupMaxSnapshots');
    const dirRaw = readSetting('autoBackupDir');

    return {
      autoBackupEnabled: enabledRaw === null ? defaults.autoBackupEnabled : enabledRaw === 'true',
      autoBackupFrequency:
        frequencyRaw !== null &&
        (AUTO_BACKUP_DEFAULTS.VALID_FREQUENCIES as readonly string[]).includes(frequencyRaw)
          ? frequencyRaw
          : defaults.autoBackupFrequency,
      autoBackupMaxSnapshots:
        maxRaw === null
          ? defaults.autoBackupMaxSnapshots
          : clampMaxSnapshots(Number.parseInt(maxRaw, 10)),
      autoBackupDir: dirRaw ?? defaults.autoBackupDir,
    };
  } catch {
    return defaults;
  }
}

/**
 * Creates a `.spmv` v2 snapshot for a vault by bundling the raw encrypted
 * `.db` bytes, the full v3 `auth.json`, and every raw `.enc` attachment.
 * The file is written atomically (temp file + fsync + rename).
 *
 * @throws Error when the vault, its database file, or its auth metadata is missing.
 */
export function createVaultSnapshot(
  vaultId: string,
  trigger: AutoBackupTrigger,
  options: CreateVaultSnapshotOptions = {},
): AutoBackupSnapshotInfo {
  const vault = getVaultById(vaultId);
  if (!vault) {
    throw new Error(`Vault not found: ${vaultId}`);
  }

  let databaseBytes: Buffer;
  if (options.databaseBytes) {
    databaseBytes = options.databaseBytes;
  } else {
    if (!existsSync(vault.databasePath)) {
      throw new Error(`Vault database file not found for vault ${vaultId}.`);
    }
    databaseBytes = readFileSync(vault.databasePath);
  }

  const authMetadata = readVaultAuthMetadata(vaultId);
  const attachments = collectSnapshotAttachments(vaultId);
  const now = new Date();

  const backupFile: VaultBackupFileV2 = {
    magic: VAULT_BACKUP_MAGIC,
    formatVersion: VAULT_BACKUP_FORMAT_VERSION_V2,
    vaultName: vault.name,
    sourceVaultId: vaultId,
    databaseBase64: databaseBytes.toString('base64'),
    databaseSha256: sha256Hex(databaseBytes),
    attachments,
    trigger,
    authMetadata: {
      salt: authMetadata.salt.toString('base64'),
      kdfAlgorithm: authMetadata.kdfAlgorithm,
      kdfIterations: authMetadata.kdfIterations,
      kdfMemory: authMetadata.kdfMemory,
      kdfParallelism: authMetadata.kdfParallelism,
      verificationHash: authMetadata.verificationHash,
      createdAt: authMetadata.createdAt,
      kdfParams: authMetadata.kdfParams,
      kdfVersion: authMetadata.kdfVersion,
      migratedAt: authMetadata.migratedAt,
      masterKeySlot: authMetadata.masterKeySlot,
      recoveryKeySlot: authMetadata.recoveryKeySlot ?? null,
      vaultFormatVersion: authMetadata.vaultFormatVersion,
      restoredFromVaultId: authMetadata.restoredFromVaultId,
    },
    backupCreatedAt: now.getTime(),
  };

  const backupDir = resolveVaultBackupDir(vaultId, options.backupDir);
  mkdirSync(backupDir, { recursive: true });
  const fileName = `backup-${formatSnapshotTimestamp(now)}-${trigger}${VAULT_BACKUP_FILE_EXTENSION}`;
  const filePath = join(backupDir, fileName);
  atomicWriteFile(filePath, Buffer.from(JSON.stringify(backupFile, null, 2), 'utf-8'));

  const info: AutoBackupSnapshotInfo = {
    filePath,
    fileName,
    vaultId,
    createdAt: backupFile.backupCreatedAt,
    sizeBytes: statSync(filePath).size,
    attachmentCount: attachments.length,
    trigger,
  };

  logger.info('Vault snapshot created', {
    vaultId,
    trigger,
    attachmentCount: attachments.length,
    sizeBytes: info.sizeBytes,
  });

  return info;
}

/**
 * Lists the vault's snapshots, newest first. Files that do not match the
 * snapshot naming scheme are ignored.
 */
export function listVaultSnapshots(vaultId: string, customDir?: string): AutoBackupSnapshotInfo[] {
  const backupDir = resolveVaultBackupDir(vaultId, customDir);
  if (!existsSync(backupDir)) {
    return [];
  }

  const snapshots: AutoBackupSnapshotInfo[] = [];
  for (const fileName of readdirSync(backupDir)) {
    if (!fileName.toLowerCase().endsWith(VAULT_BACKUP_FILE_EXTENSION)) {
      continue;
    }
    const parsed = parseSnapshotFileName(fileName);
    if (!parsed) {
      continue;
    }
    const filePath = join(backupDir, fileName);
    let sizeBytes = 0;
    let attachmentCount = 0;
    try {
      sizeBytes = statSync(filePath).size;
      const parsedFile = JSON.parse(readFileSync(filePath, 'utf-8')) as VaultBackupFileV2;
      attachmentCount = Array.isArray(parsedFile.attachments) ? parsedFile.attachments.length : 0;
    } catch {
      // Unreadable snapshot: still list it with whatever metadata we have.
    }
    snapshots.push({
      filePath,
      fileName,
      vaultId,
      createdAt: parsed.createdAt,
      sizeBytes,
      attachmentCount,
      trigger: parsed.trigger,
    });
  }

  snapshots.sort((a, b) => b.createdAt - a.createdAt);
  return snapshots;
}

/**
 * Enforces the retention policy: keeps the newest snapshots up to
 * `maxSnapshots` total. Snapshots with the `manual` trigger are never
 * deleted; the oldest non-manual snapshots are removed first.
 *
 * @returns The number of snapshots deleted.
 */
export function pruneOldSnapshots(
  vaultId: string,
  maxSnapshots: number,
  customDir?: string,
): number {
  const limit = clampMaxSnapshots(maxSnapshots);
  const snapshots = listVaultSnapshots(vaultId, customDir);
  let deleted = 0;

  for (let index = snapshots.length - 1; index >= 0; index--) {
    if (snapshots.length - deleted <= limit) {
      break;
    }
    const snapshot = snapshots[index];
    if (snapshot.trigger === 'manual') {
      continue;
    }
    try {
      unlinkSync(snapshot.filePath);
      deleted++;
    } catch {
      // Best-effort: a failed unlink must not block locking or imports.
      logger.warn('Failed to prune old vault snapshot', { fileName: snapshot.fileName });
    }
  }

  return deleted;
}

/**
 * Runs the scheduled-backup policy for a vault.
 *
 * - `scheduled` (default): honors `autoBackupEnabled` and the configured
 *   frequency — `on_lock` always snapshots, `daily` snapshots when the
 *   newest snapshot is at least 24h old (or none exists), `weekly` at 7d.
 * - `pre_import` / `pre_conflict`: always snapshots (data-safety points),
 *   regardless of the enabled flag, then prunes.
 *
 * After a snapshot is written the retention policy is enforced.
 *
 * @returns The created snapshot info, or `null` when no snapshot was due.
 */
export function maybeRunScheduledBackup(
  vaultId: string,
  settings: AutoBackupSettingsInput,
  trigger: AutoBackupTrigger = 'scheduled',
): AutoBackupSnapshotInfo | null {
  if (trigger === 'scheduled') {
    if (!settings.autoBackupEnabled) {
      return null;
    }
    const frequency = settings.autoBackupFrequency;
    if (frequency !== 'on_lock') {
      const intervalMs = frequency === 'weekly' ? WEEK_MS : DAY_MS;
      const snapshots = listVaultSnapshots(vaultId, settings.autoBackupDir);
      const newest = snapshots[0];
      if (newest && Date.now() - newest.createdAt < intervalMs) {
        return null;
      }
    }
  }

  const snapshot = createVaultSnapshot(vaultId, trigger, {
    backupDir: settings.autoBackupDir,
  });
  pruneOldSnapshots(vaultId, settings.autoBackupMaxSnapshots, settings.autoBackupDir);
  return snapshot;
}

/**
 * Deletes a single snapshot file. The path must be a `.spmv` file inside
 * the managed backup root or the configured custom backup directory.
 *
 * @returns True when the file was deleted.
 */
export function deleteVaultSnapshot(filePath: string, customDir?: string): boolean {
  if (!isValidBackupSnapshotPath(filePath, customDir)) {
    return false;
  }
  if (!existsSync(filePath)) {
    return false;
  }
  unlinkSync(filePath);
  logger.info('Vault snapshot deleted', { fileName: basename(filePath) });
  return true;
}

/**
 * Memvalidasi bahwa sebuah path snapshot berekstensi `.spmv`, bebas path
 * traversal, dan berada di dalam backup root terkelola atau custom backup dir.
 */
export function isValidBackupSnapshotPath(filePath: string, customBackupDir?: string): boolean {
  if (typeof filePath !== 'string' || filePath.trim().length === 0) {
    return false;
  }
  if (containsPathTraversal(filePath)) {
    return false;
  }
  if (!filePath.toLowerCase().endsWith(VAULT_BACKUP_FILE_EXTENSION)) {
    return false;
  }
  const roots = [getDefaultBackupRoot()];
  if (customBackupDir && customBackupDir.trim().length > 0) {
    roots.push(customBackupDir);
  }
  return roots.some((root) => isPathWithinDirectory(root, filePath));
}

function sha256Matches(data: Buffer, expectedHex: string): boolean {
  if (!/^[a-f0-9]{64}$/i.test(expectedHex)) {
    return false;
  }
  const actual = createHash('sha256').update(data).digest();
  const expected = Buffer.from(expectedHex, 'hex');
  if (actual.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(actual, expected);
}

function isAttachmentFileNameSafe(storageFileName: string): boolean {
  if (typeof storageFileName !== 'string' || storageFileName.length === 0) {
    return false;
  }
  if (containsPathTraversal(storageFileName)) {
    return false;
  }
  if (storageFileName.includes('/') || storageFileName.includes('\\')) {
    return false;
  }
  if (basename(storageFileName) !== storageFileName) {
    return false;
  }
  return storageFileName !== '.' && storageFileName !== '..';
}

/**
 * Verifikasi integritas file snapshot `.spmv` secara read-only tanpa dekripsi.
 * Tidak pernah meminta DEK/master password dan tidak pernah membuka SQLite.
 */
export function verifyVaultSnapshot(
  filePath: string,
  customBackupDir?: string,
): SnapshotVerificationResult {
  const fileName = typeof filePath === 'string' && filePath.length > 0 ? basename(filePath) : '';
  const result: SnapshotVerificationResult = {
    valid: false,
    filePath: typeof filePath === 'string' ? filePath : '',
    fileName,
    formatVersion: null,
    vaultName: null,
    exportedAt: null,
    databaseBytes: 0,
    databaseChecksumValid: false,
    attachmentCount: 0,
    corruptedAttachments: [],
    errors: [],
  };

  if (!isValidBackupSnapshotPath(filePath, customBackupDir)) {
    result.errors.push('Snapshot path is invalid or outside the backup directory.');
    return result;
  }

  try {
    if (!existsSync(filePath)) {
      result.errors.push('Snapshot file not found.');
      return result;
    }
    const fileStats = statSync(filePath);
    if (!fileStats.isFile()) {
      result.errors.push('Snapshot path is not a file.');
      return result;
    }
    if (fileStats.size > SNAPSHOT_VERIFY_CONFIG.MAX_SNAPSHOT_FILE_BYTES) {
      result.errors.push('Snapshot file exceeds the maximum allowed size.');
      return result;
    }

    let parsed: Record<string, unknown>;
    try {
      const raw = JSON.parse(readFileSync(filePath, 'utf-8')) as unknown;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        result.errors.push('Invalid backup file: not a JSON object.');
        return result;
      }
      parsed = raw as Record<string, unknown>;
    } catch {
      result.errors.push('Invalid backup file: not valid JSON.');
      return result;
    }

    if (typeof parsed.formatVersion === 'number') {
      result.formatVersion = parsed.formatVersion;
    }
    if (typeof parsed.vaultName === 'string') {
      result.vaultName = parsed.vaultName;
    }
    if (typeof parsed.backupCreatedAt === 'number' && Number.isFinite(parsed.backupCreatedAt)) {
      result.exportedAt = parsed.backupCreatedAt;
    }

    if (parsed.magic !== VAULT_BACKUP_MAGIC) {
      result.errors.push('Invalid backup file: invalid magic header.');
      return result;
    }

    const formatVersion = parsed.formatVersion;
    const isV1 = formatVersion === VAULT_BACKUP_FORMAT_VERSION;
    const isV2 = formatVersion === VAULT_BACKUP_FORMAT_VERSION_V2;
    if (!isV1 && !isV2) {
      result.errors.push(
        `Unsupported backup format version. Expected ${VAULT_BACKUP_FORMAT_VERSION} or ${VAULT_BACKUP_FORMAT_VERSION_V2}.`,
      );
      return result;
    }

    if (typeof parsed.databaseBase64 !== 'string' || parsed.databaseBase64.length === 0) {
      result.errors.push('Invalid backup file: missing database data.');
    }
    if (!parsed.authMetadata || typeof parsed.authMetadata !== 'object') {
      result.errors.push('Invalid backup file: missing auth metadata.');
    } else {
      const authError = validateAuthMetadata(parsed.authMetadata as Record<string, unknown>);
      if (authError) {
        result.errors.push(authError);
      }
    }

    let dbBuffer: Buffer | null = null;
    if (typeof parsed.databaseBase64 === 'string' && parsed.databaseBase64.length > 0) {
      dbBuffer = Buffer.from(parsed.databaseBase64, 'base64');
      result.databaseBytes = dbBuffer.length;
      if (dbBuffer.length === 0) {
        result.errors.push('Invalid backup file: database is empty.');
      } else {
        const sqliteMagic = Buffer.from('SQLite format 3\0', 'utf-8');
        const spdbMagic = Buffer.from('SPDB', 'utf-8');
        const isSqlite =
          dbBuffer.length >= sqliteMagic.length &&
          dbBuffer.subarray(0, sqliteMagic.length).equals(sqliteMagic);
        const isSpdb =
          dbBuffer.length >= spdbMagic.length &&
          dbBuffer.subarray(0, spdbMagic.length).equals(spdbMagic);
        if (!isSqlite && !isSpdb) {
          result.errors.push(
            'Invalid backup file: the database is not a valid SQLite or SPDB file.',
          );
        }
      }
    }

    if (isV2 && dbBuffer) {
      const expectedChecksum =
        typeof parsed.databaseSha256 === 'string' ? parsed.databaseSha256.toLowerCase() : '';
      if (!expectedChecksum) {
        result.databaseChecksumValid = false;
        result.errors.push('Invalid backup file: missing database checksum.');
      } else if (!sha256Matches(dbBuffer, expectedChecksum)) {
        result.databaseChecksumValid = false;
        result.errors.push('Database checksum mismatch. The backup may be corrupted.');
      } else {
        result.databaseChecksumValid = true;
      }
    } else if (isV1) {
      // Format v1 tidak memiliki field databaseSha256.
      result.databaseChecksumValid = true;
    }

    if (isV2) {
      const attachments = parsed.attachments;
      if (!Array.isArray(attachments)) {
        result.errors.push('Invalid backup file: missing attachment data.');
      } else {
        result.attachmentCount = attachments.length;
        attachments.forEach((entry, index) => {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            result.corruptedAttachments.push(`attachment-${index + 1}`);
            result.errors.push(`Malformed attachment entry at index ${index}.`);
            return;
          }
          const record = entry as Record<string, unknown>;
          const rawName = typeof record.storageFileName === 'string' ? record.storageFileName : '';
          const label = rawName || `attachment-${index + 1}`;
          if (!isAttachmentFileNameSafe(rawName)) {
            result.corruptedAttachments.push(label);
            result.errors.push(`Unsafe attachment file name at index ${index}.`);
            return;
          }
          if (typeof record.encryptedDataBase64 !== 'string' || typeof record.sha256 !== 'string') {
            result.corruptedAttachments.push(label);
            result.errors.push(`Incomplete attachment entry: ${label}.`);
            return;
          }
          const data = Buffer.from(record.encryptedDataBase64, 'base64');
          if (!sha256Matches(data, record.sha256)) {
            result.corruptedAttachments.push(label);
            result.errors.push(`Attachment checksum mismatch: ${label}.`);
          }
        });
      }
    }

    result.valid =
      result.errors.length === 0 &&
      result.corruptedAttachments.length === 0 &&
      (isV1 || result.databaseChecksumValid);
    return result;
  } catch (error) {
    result.valid = false;
    result.errors.push(
      error instanceof Error
        ? `Snapshot verification error: ${error.message}`
        : 'Snapshot verification error.',
    );
    return result;
  }
}
