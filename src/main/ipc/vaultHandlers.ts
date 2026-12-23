import { ipcMain, dialog, BrowserWindow, shell } from 'electron';
import {
  accessSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  statSync,
  mkdirSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import { basename, extname, isAbsolute, join } from 'node:path';
import { createHash } from 'node:crypto';
import { IPC_CHANNELS } from '../../shared/ipcChannels';
import type {
  VaultRegistryEntry,
  VaultBackupFile,
  VaultBackupFileV2,
  VaultBackupAttachmentEntry,
  VaultRestoreResult,
  VaultConflictResolution,
  PortableVaultManifest,
  ConvertToPortableInput,
  ConvertToPortableResult,
  VaultMergePreview,
  SmartMergeCommitPayload,
} from '../../shared/types';
import {
  VaultRegistryError,
  VAULT_BACKUP_MAGIC,
  VAULT_BACKUP_FORMAT_VERSION,
  VAULT_BACKUP_FORMAT_VERSION_V2,
  VAULT_BACKUP_FILE_EXTENSION,
} from '../../shared/types';
import { containsPathTraversal } from '../../shared/fileSecurity';
import {
  getVaultById,
  updateVault,
  recoverRegistryFromDisk,
  checkAllVaultFiles,
  removeMissingVaults,
} from '../file-system/vaultRegistry';
import {
  createVaultMetadata,
  listVaultMetadata,
  renameVaultMetadata,
  deleteVaultMetadata,
} from '../file-system/storageManager';
import {
  readVaultAuthMetadata,
  writeVaultAuthMetadata,
  vaultAuthFileExists,
  validateAuthMetadata,
} from '../file-system/vaultAuthStorage';
import {
  readPortableManifest,
  writePortableManifest,
  resolveVaultAttachmentsDir,
  resolveVaultAuthPath,
  resolveVaultCoversDir,
  resolvePortableDirectory,
} from '../file-system/vaultPathResolver';
import { hashKeyForVerification } from '../crypto/keyDerivation';
import { generateVaultDek } from '../crypto/envelopeCrypto';
import { secureClear } from '../../shared/secureMemory';
import { migrateVaultDatabase } from '../database/migrations';
import {
  initializeSqlJs,
  isDatabaseOpen,
  getDatabase,
  openDatabaseForVault,
  closeDatabase,
  saveDatabase,
  exportEncryptedDatabaseBytes,
  closeDatabaseWithoutSave,
  atomicWriteFile,
  repointActiveDatabasePath,
} from '../database/connection';
import { createVaultSnapshot } from '../services/autoBackupService';
import { startVaultSyncWatcher } from '../services/vaultSyncWatcher';
import { buildSearchIndex } from '../services/searchIndexService';
import { inspectVaultMerge, executeSmartMerge } from '../services/vaultSyncMergeService';
import {
  inspectTransferTarget,
  executeCrossVaultTransfer,
  CrossVaultTransferError,
} from '../services/crossVaultTransferService';
import {
  lockCurrentVault,
  unlockVault,
  getActiveAuthVaultId,
  getMasterKey,
  createMasterKeySlot,
} from './authHandlers';
import { recordVaultOpened } from '../file-system/vaultRegistry';
import { recordAuditEvent, recordPreUnlockAuditEvent } from '../services/auditLogService';
import { KDF_VERSION, APP_VERSION, DB_ENVELOPE, PORTABLE_VAULT } from '../../shared/constants';
import { logger } from '../../shared/logger';

function requireVaultId(vaultId: unknown): string {
  if (typeof vaultId !== 'string' || vaultId.trim().length === 0) {
    throw new VaultRegistryError('Vault ID is required', 'INVALID_VAULT_ID');
  }
  return vaultId;
}

function serializeVaultEntry(entry: VaultRegistryEntry): VaultRegistryEntry {
  return { ...entry };
}

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function getVaultAttachmentsDir(vaultId: string): string {
  return resolveVaultAttachmentsDir(vaultId);
}

interface PortableVaultInspectResult {
  valid: boolean;
  reason?: string;
  manifest?: PortableVaultManifest;
  directoryPath?: string;
  alreadyLinked?: boolean;
}

/**
 * Validates the structure of a portable vault directory and returns
 * preview metadata for the UI (no files are modified).
 */
function inspectPortableDirectory(directoryPath: string): PortableVaultInspectResult {
  let dir: string;
  try {
    dir = resolvePortableDirectory(directoryPath);
  } catch (error) {
    return { valid: false, reason: error instanceof Error ? error.message : 'Invalid path.' };
  }

  if (!existsSync(dir)) {
    return { valid: false, reason: 'Directory does not exist.' };
  }
  try {
    if (!statSync(dir).isDirectory()) {
      return { valid: false, reason: 'Path is not a directory.' };
    }
  } catch {
    return { valid: false, reason: 'Directory is not accessible.' };
  }

  const authPath = join(dir, PORTABLE_VAULT.AUTH_FILENAME);
  const dbPath = join(dir, PORTABLE_VAULT.DB_FILENAME);

  let manifest: PortableVaultManifest;
  try {
    manifest = readPortableManifest(dir);
  } catch (error) {
    return { valid: false, reason: error instanceof Error ? error.message : 'Invalid manifest.' };
  }

  if (!existsSync(authPath)) {
    return { valid: false, reason: `${PORTABLE_VAULT.AUTH_FILENAME} is missing.` };
  }
  try {
    const parsedAuth = JSON.parse(readFileSync(authPath, 'utf-8')) as Record<string, unknown>;
    const authError = validateAuthMetadata(parsedAuth);
    if (authError) {
      return { valid: false, reason: authError };
    }
  } catch {
    return { valid: false, reason: `${PORTABLE_VAULT.AUTH_FILENAME} is invalid JSON.` };
  }

  if (!existsSync(dbPath)) {
    return { valid: false, reason: `${PORTABLE_VAULT.DB_FILENAME} is missing.` };
  }
  try {
    const header = readFileSync(dbPath).subarray(0, 16);
    const spdbMagic = Buffer.from(DB_ENVELOPE.MAGIC, 'utf-8');
    if (
      header.length < spdbMagic.length ||
      !header.subarray(0, spdbMagic.length).equals(spdbMagic)
    ) {
      return {
        valid: false,
        reason: `${PORTABLE_VAULT.DB_FILENAME} is not a valid SPDB vault database.`,
      };
    }
  } catch {
    return { valid: false, reason: `Failed to read ${PORTABLE_VAULT.DB_FILENAME}.` };
  }

  return {
    valid: true,
    manifest,
    directoryPath: dir,
    alreadyLinked: getVaultById(manifest.vaultId) !== null,
  };
}

/** Removes the registry entry and files created by a failed vault creation. */
function cleanupFailedVaultCreation(vault: VaultRegistryEntry): void {
  try {
    deleteVaultMetadata(vault.id, { deleteDatabaseFile: true, deleteAttachments: true });
  } catch {
    // Best-effort cleanup
  }
}

/**
 * Collects the vault's encrypted attachment files (raw `.enc` bytes, never
 * decrypted) for inclusion in a `.spmv` v2 backup.
 */
function hasValidSpdbHeader(buffer: Buffer): boolean {
  const magic = Buffer.from(DB_ENVELOPE.MAGIC, 'utf-8');
  return buffer.length >= magic.length && buffer.subarray(0, magic.length).equals(magic);
}

/** Copies one file and verifies the destination SHA-256 (and SPDB header when required). */
function copyAndVerifyFile(sourcePath: string, destPath: string, requireSpdb: boolean): void {
  if (!existsSync(sourcePath)) {
    throw new VaultRegistryError(
      `Missing source file: ${basename(sourcePath)}`,
      'MIGRATION_SOURCE_MISSING',
      {
        sourcePath,
      },
    );
  }
  const sourceBuffer = readFileSync(sourcePath);
  if (requireSpdb && !hasValidSpdbHeader(sourceBuffer)) {
    throw new VaultRegistryError(
      'Vault database is not a valid SPDB encrypted database.',
      'MIGRATION_INVALID_DATABASE',
    );
  }
  const sourceHash = sha256Hex(sourceBuffer);
  copyFileSync(sourcePath, destPath);
  const destBuffer = readFileSync(destPath);
  if (requireSpdb && !hasValidSpdbHeader(destBuffer)) {
    throw new VaultRegistryError(
      'Copied vault database failed SPDB header verification.',
      'MIGRATION_VERIFY_FAILED',
    );
  }
  if (sha256Hex(destBuffer) !== sourceHash) {
    throw new VaultRegistryError(
      `SHA-256 verification failed for copied file: ${basename(sourcePath)}`,
      'MIGRATION_VERIFY_FAILED',
    );
  }
}

function removeFileBestEffort(filePath: string): void {
  try {
    if (existsSync(filePath)) {
      unlinkSync(filePath);
    }
  } catch {
    // Best-effort cleanup.
  }
}

/**
 * Converts an existing managed vault into a portable vault folder atomically:
 * validates the target, snapshots an active vault, copies + verifies every
 * file, writes the manifest, updates the registry last, and only then
 * removes the old managed files when requested.
 */
function convertVaultToPortable(input: ConvertToPortableInput): ConvertToPortableResult {
  const vaultId = requireVaultId(input?.vaultId);
  const vault = getVaultById(vaultId);
  if (!vault) {
    throw new VaultRegistryError(`Vault not found: ${vaultId}`, 'VAULT_NOT_FOUND', { vaultId });
  }
  if (vault.storageMode === 'portable') {
    throw new VaultRegistryError('Vault is already a portable vault.', 'VAULT_ALREADY_PORTABLE', {
      vaultId,
    });
  }

  const targetDirectory = resolvePortableDirectory(input.targetDirectory);
  const targetExisted = existsSync(targetDirectory);
  if (targetExisted) {
    if (!statSync(targetDirectory).isDirectory()) {
      throw new VaultRegistryError('Target path is not a directory.', 'INVALID_VAULT_DIRECTORY', {
        targetDirectory,
      });
    }
    if (
      existsSync(join(targetDirectory, PORTABLE_VAULT.META_FILENAME)) ||
      existsSync(join(targetDirectory, PORTABLE_VAULT.DB_FILENAME))
    ) {
      throw new VaultRegistryError(
        'Selected folder already contains a portable vault.',
        'TARGET_ALREADY_CONTAINS_VAULT',
        { targetDirectory },
      );
    }
  } else {
    mkdirSync(targetDirectory, { recursive: true });
  }
  try {
    accessSync(targetDirectory, fsConstants.W_OK);
  } catch {
    throw new VaultRegistryError('Target folder is not writable.', 'TARGET_NOT_WRITABLE', {
      targetDirectory,
    });
  }

  // Capture old managed locations before the registry changes.
  const oldDatabasePath = vault.databasePath;
  const oldAuthPath = resolveVaultAuthPath(vaultId);
  const oldAttachmentsDir = resolveVaultAttachmentsDir(vaultId);
  const oldCoversDir = resolveVaultCoversDir(vaultId);

  const isActive = getActiveAuthVaultId() === vaultId && isDatabaseOpen();
  let backupSnapshotPath: string | null = null;
  if (isActive) {
    saveDatabase();
    const snapshot = createVaultSnapshot(vaultId, 'pre_migration');
    backupSnapshotPath = snapshot.filePath;
  }

  const targetDbPath = join(targetDirectory, PORTABLE_VAULT.DB_FILENAME);
  const targetAuthPath = join(targetDirectory, PORTABLE_VAULT.AUTH_FILENAME);
  const targetAttachmentsDir = join(targetDirectory, PORTABLE_VAULT.ATTACHMENTS_DIRNAME);
  const targetCoversDir = join(targetDirectory, PORTABLE_VAULT.COVERS_DIRNAME);
  const targetManifestPath = join(targetDirectory, PORTABLE_VAULT.META_FILENAME);
  const createdFiles: string[] = [];
  let createdAttachmentsDir = false;
  let createdCoversDir = false;
  let registryUpdated = false;

  const cleanupPartial = (): void => {
    if (registryUpdated) return;
    for (const filePath of createdFiles) {
      removeFileBestEffort(filePath);
    }
    if (targetExisted) {
      if (createdAttachmentsDir) {
        try {
          rmSync(targetAttachmentsDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup.
        }
      }
      if (createdCoversDir) {
        try {
          rmSync(targetCoversDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup.
        }
      }
    } else {
      try {
        rmSync(targetDirectory, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup.
      }
    }
  };

  try {
    // 1. Database (must be SPDB).
    copyAndVerifyFile(oldDatabasePath, targetDbPath, true);
    createdFiles.push(targetDbPath);

    // 2. Auth metadata.
    copyAndVerifyFile(oldAuthPath, targetAuthPath, false);
    createdFiles.push(targetAuthPath);

    // 3. Attachments (raw encrypted .enc files).
    let attachmentsCount = 0;
    if (existsSync(oldAttachmentsDir) && statSync(oldAttachmentsDir).isDirectory()) {
      mkdirSync(targetAttachmentsDir, { recursive: true });
      createdAttachmentsDir = true;
      for (const fileName of readdirSync(oldAttachmentsDir)) {
        if (!fileName.toLowerCase().endsWith('.enc')) continue;
        const sourcePath = join(oldAttachmentsDir, fileName);
        if (!statSync(sourcePath).isFile()) continue;
        const destPath = join(targetAttachmentsDir, basename(fileName));
        copyAndVerifyFile(sourcePath, destPath, false);
        createdFiles.push(destPath);
        attachmentsCount++;
      }
    }

    // 4. Cover images.
    let coversCount = 0;
    if (existsSync(oldCoversDir) && statSync(oldCoversDir).isDirectory()) {
      mkdirSync(targetCoversDir, { recursive: true });
      createdCoversDir = true;
      for (const fileName of readdirSync(oldCoversDir)) {
        const sourcePath = join(oldCoversDir, fileName);
        if (!statSync(sourcePath).isFile()) continue;
        const destPath = join(targetCoversDir, basename(fileName));
        copyAndVerifyFile(sourcePath, destPath, false);
        createdFiles.push(destPath);
        coversCount++;
      }
    }

    // 5. Manifest.
    writePortableManifest(targetDirectory, {
      magic: PORTABLE_VAULT.META_MAGIC,
      formatVersion: PORTABLE_VAULT.META_FORMAT_VERSION,
      vaultId,
      name: vault.name,
      createdAt: vault.createdAt,
    });
    createdFiles.push(targetManifestPath);

    // 6. Registry update is the commit point.
    const updatedVault = updateVault(vaultId, {
      storageMode: 'portable',
      vaultDirectory: targetDirectory,
      databasePath: targetDbPath,
      isCustomLocation: true,
    });
    registryUpdated = true;

    // 7. Re-point the open database and start the live watcher when active.
    if (isActive) {
      repointActiveDatabasePath(targetDbPath);
      startVaultSyncWatcher(vaultId, targetDbPath);
    }

    // 8. Optionally remove the old managed copy only after everything succeeded.
    if (input.removeOldManagedFiles === true) {
      removeFileBestEffort(oldDatabasePath);
      removeFileBestEffort(oldAuthPath);
      try {
        if (existsSync(oldAttachmentsDir)) {
          rmSync(oldAttachmentsDir, { recursive: true, force: true });
        }
      } catch {
        logger.warn('Failed to remove old managed attachments after migration', { vaultId });
      }
      try {
        if (existsSync(oldCoversDir)) {
          rmSync(oldCoversDir, { recursive: true, force: true });
        }
      } catch {
        logger.warn('Failed to remove old managed covers after migration', { vaultId });
      }
    }

    logger.info('Vault converted to portable', {
      vaultId,
      attachmentsCount,
      coversCount,
      removeOldManagedFiles: input.removeOldManagedFiles === true,
    });

    return {
      vault: serializeVaultEntry(updatedVault),
      migratedFiles: {
        database: true,
        auth: true,
        attachmentsCount,
        coversCount,
      },
      backupSnapshotPath,
    };
  } catch (error) {
    cleanupPartial();
    throw error;
  }
}

function collectBackupAttachments(vaultId: string): VaultBackupAttachmentEntry[] {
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
    } catch {
      continue;
    }
    const data = readFileSync(filePath);
    entries.push({
      storageFileName: basename(fileName),
      encryptedDataBase64: data.toString('base64'),
      sha256: sha256Hex(data),
    });
  }
  entries.sort((a, b) => a.storageFileName.localeCompare(b.storageFileName));
  return entries;
}

/**
 * Restores a `.spmv` backup file as a brand-new vault entry.
 *
 * Shared by `IPC_CHANNELS.VAULT_RESTORE` (manual import from the vault
 * screen) and `IPC_CHANNELS.BACKUP_RESTORE_SNAPSHOT` (one-click restore
 * from Settings Auto-Backup, `new_vault` mode) so both paths validate and
 * import identically.
 *
 * The restored vault is NOT automatically unlocked — the user must
 * provide the correct master password to unlock it.
 */
export async function restoreBackupAsNewVault(
  filePath: string,
  name: string,
): Promise<{ success: boolean; data?: VaultRestoreResult; error?: string }> {
  try {
    if (!filePath || typeof filePath !== 'string') {
      return { success: false, error: 'File path is required.' };
    }

    if (!name || typeof name !== 'string') {
      return { success: false, error: 'Vault name is required.' };
    }

    const sanitizedName = name.trim();
    if (sanitizedName.length === 0 || sanitizedName.length > 100) {
      return { success: false, error: 'Vault name must be between 1 and 100 characters.' };
    }

    // Read and parse the backup file
    if (!existsSync(filePath)) {
      return { success: false, error: 'Backup file not found.' };
    }

    const fileContent = readFileSync(filePath, 'utf-8');
    let backupFile: VaultBackupFileV2;
    try {
      backupFile = JSON.parse(fileContent);
    } catch {
      return { success: false, error: 'Invalid backup file: not valid JSON.' };
    }

    // Validate magic and version (v1 legacy and v2 with attachments)
    if (backupFile.magic !== VAULT_BACKUP_MAGIC) {
      return {
        success: false,
        error: `Invalid backup file: expected magic "${VAULT_BACKUP_MAGIC}", got "${backupFile.magic ?? 'undefined'}".`,
      };
    }

    if (
      backupFile.formatVersion !== VAULT_BACKUP_FORMAT_VERSION &&
      backupFile.formatVersion !== VAULT_BACKUP_FORMAT_VERSION_V2
    ) {
      return {
        success: false,
        error: `Unsupported backup format version: ${backupFile.formatVersion}. Expected ${VAULT_BACKUP_FORMAT_VERSION} or ${VAULT_BACKUP_FORMAT_VERSION_V2}.`,
      };
    }

    // Validate required fields
    if (!backupFile.databaseBase64 || typeof backupFile.databaseBase64 !== 'string') {
      return { success: false, error: 'Invalid backup file: missing database data.' };
    }

    if (!backupFile.authMetadata) {
      return { success: false, error: 'Invalid backup file: missing auth metadata.' };
    }

    const authMeta = backupFile.authMetadata;
    if (!authMeta.salt || !authMeta.verificationHash || !authMeta.kdfAlgorithm) {
      return {
        success: false,
        error:
          'Invalid backup file: auth metadata is incomplete (missing salt, verification hash, or KDF algorithm).',
      };
    }

    // Decode and validate the database
    let dbBuffer: Buffer;
    try {
      dbBuffer = Buffer.from(backupFile.databaseBase64, 'base64');
    } catch {
      return { success: false, error: 'Invalid backup file: database data is corrupted.' };
    }

    if (dbBuffer.length === 0) {
      return { success: false, error: 'Invalid backup file: database is empty.' };
    }

    // Validate the database header: legacy SQLite ("SQLite format 3\0")
    // or SPDB v1. SPDB verification is deferred until unlock.
    const sqliteMagic = Buffer.from(DB_ENVELOPE.SQLITE_MAGIC, 'utf-8');
    const spdbMagic = Buffer.from(DB_ENVELOPE.MAGIC, 'utf-8');
    const isSqlite =
      dbBuffer.length >= sqliteMagic.length &&
      dbBuffer.subarray(0, sqliteMagic.length).equals(sqliteMagic);
    const isSpdb =
      dbBuffer.length >= spdbMagic.length &&
      dbBuffer.subarray(0, spdbMagic.length).equals(spdbMagic);
    if (!isSqlite && !isSpdb) {
      return {
        success: false,
        error:
          'Invalid backup file: the database is not a valid SQLite or SPDB file. It may be corrupted.',
      };
    }

    // .spmv v2 integrity: verify the database SHA-256 and every
    // attachment checksum before writing anything to disk.
    const isV2 = backupFile.formatVersion === VAULT_BACKUP_FORMAT_VERSION_V2;
    if (isV2) {
      if (!backupFile.databaseSha256 || typeof backupFile.databaseSha256 !== 'string') {
        return { success: false, error: 'Invalid backup file: missing database checksum.' };
      }
      if (sha256Hex(dbBuffer) !== backupFile.databaseSha256.toLowerCase()) {
        return {
          success: false,
          error: 'Invalid backup file: database checksum mismatch. The backup may be corrupted.',
        };
      }
      if (!Array.isArray(backupFile.attachments)) {
        return { success: false, error: 'Invalid backup file: missing attachment data.' };
      }
      for (const entry of backupFile.attachments) {
        if (
          !entry ||
          typeof entry.storageFileName !== 'string' ||
          typeof entry.encryptedDataBase64 !== 'string' ||
          typeof entry.sha256 !== 'string'
        ) {
          return { success: false, error: 'Invalid backup file: malformed attachment entry.' };
        }
        if (
          sha256Hex(Buffer.from(entry.encryptedDataBase64, 'base64')) !== entry.sha256.toLowerCase()
        ) {
          return {
            success: false,
            error: `Invalid backup file: attachment "${entry.storageFileName}" checksum mismatch. The backup may be corrupted.`,
          };
        }
      }
    }

    // Create a new vault entry in the registry
    const vault = createVaultMetadata({
      name: sanitizedName,
      customDatabasePath: undefined,
    });

    try {
      // Write the database file from the backup
      writeFileSync(vault.databasePath, dbBuffer);

      // Validate the restored database by opening it. SPDB files are
      // verified at unlock time once the master password yields the DEK.
      try {
        await initializeSqlJs();
        if (isSqlite) {
          openDatabaseForVault(vault.id);
          // If we get here, the database opened successfully
          closeDatabase();
        }
      } catch (dbError) {
        // Database failed to open — clean up
        try {
          deleteVaultMetadata(vault.id, {
            deleteDatabaseFile: true,
            deleteAttachments: true,
          });
        } catch {
          // Best-effort cleanup
        }
        return {
          success: false,
          error: `Restored database is corrupted or incompatible: ${dbError instanceof Error ? dbError.message : String(dbError)}`,
        };
      }

      // Write auth metadata (v3 envelope fields carried through when present)
      const restoredFromVaultId = backupFile.sourceVaultId ?? authMeta.restoredFromVaultId;
      const authMetadata = {
        salt: Buffer.from(authMeta.salt, 'base64'),
        kdfAlgorithm: authMeta.kdfAlgorithm as 'pbkdf2' | 'argon2id',
        kdfIterations: authMeta.kdfIterations,
        kdfMemory: authMeta.kdfMemory ?? null,
        kdfParallelism: authMeta.kdfParallelism ?? null,
        verificationHash: authMeta.verificationHash,
        createdAt: authMeta.createdAt ?? Date.now(),
        kdfParams: authMeta.kdfParams,
        kdfVersion: authMeta.kdfVersion,
        migratedAt: authMeta.migratedAt,
        masterKeySlot: authMeta.masterKeySlot,
        recoveryKeySlot: authMeta.recoveryKeySlot ?? null,
        vaultFormatVersion: authMeta.vaultFormatVersion,
        // The restored DB/slots are AAD-bound to the source vaultId.
        // Record it so the first unlock can re-bind this vault to its
        // new vaultId (see rebindRestoredVaultAad in authHandlers).
        restoredFromVaultId:
          restoredFromVaultId && restoredFromVaultId !== vault.id ? restoredFromVaultId : undefined,
      };
      writeVaultAuthMetadata(vault.id, authMetadata);

      // .spmv v2: extract raw encrypted attachments into
      // attachments/{newVaultId}/ (checksums already verified above).
      // Filenames are reduced to their basename to prevent traversal.
      if (isV2 && backupFile.attachments.length > 0) {
        const targetDir = getVaultAttachmentsDir(vault.id);
        mkdirSync(targetDir, { recursive: true });
        for (const entry of backupFile.attachments) {
          const safeName = basename(entry.storageFileName);
          if (!safeName || safeName === '.' || safeName === '..') {
            continue;
          }
          writeFileSync(
            join(targetDir, safeName),
            Buffer.from(entry.encryptedDataBase64, 'base64'),
          );
        }
      }

      // The restored vault is not open yet, so buffer the audit event in
      // RAM; it is flushed into the restored vault on its first unlock.
      recordPreUnlockAuditEvent(vault.id, {
        eventType: 'vault_restored',
        severity: 'warning',
        source: 'desktop',
      });

      logger.info('Vault restored from backup', {
        vaultId: vault.id,
        name: sanitizedName,
        backupVaultName: backupFile.vaultName,
      });

      return {
        success: true,
        data: { vaultId: vault.id, vaultName: sanitizedName },
      };
    } catch (innerError) {
      // Clean up vault entry on failure
      try {
        deleteVaultMetadata(vault.id, {
          deleteDatabaseFile: true,
          deleteAttachments: true,
        });
      } catch {
        // Best-effort cleanup
      }
      throw innerError;
    }
  } catch (error) {
    const msg =
      error instanceof VaultRegistryError
        ? error.message
        : error instanceof Error
          ? error.message
          : 'Unknown error restoring vault from backup';
    return { success: false, error: msg };
  }
}

export function registerVaultHandlers(): void {
  /**
   * Lists all known vaults from the registry.
   * Does not require an unlocked vault.
   */
  ipcMain.handle(IPC_CHANNELS.VAULT_LIST, () => {
    try {
      const vaults = listVaultMetadata();
      return { success: true, data: vaults.map(serializeVaultEntry) };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error listing vaults',
      };
    }
  });

  /**
   * Creates a new vault in the registry.
   * The new vault is NOT automatically unlocked — the caller must
   * call selectVault or unlock with a password to set up auth.
   *
   * Returns the created vault entry.
   */
  ipcMain.handle(
    IPC_CHANNELS.VAULT_CREATE,
    async (
      _event,
      {
        name,
        masterPassword,
        description,
        color,
        icon,
        isDefault,
        customDatabasePath,
        storageMode,
        portableDirectory,
        keyfilePath,
      }: {
        name: string;
        masterPassword: string;
        description?: string | null;
        color?: string | null;
        icon?: string | null;
        isDefault?: boolean;
        customDatabasePath?: string;
        storageMode?: 'managed' | 'portable';
        portableDirectory?: string;
        keyfilePath?: string;
      },
    ) => {
      try {
        if (!name || typeof name !== 'string') {
          return { success: false, error: 'Vault name is required.' };
        }

        if (!masterPassword || typeof masterPassword !== 'string') {
          return { success: false, error: 'Master password is required for new vault.' };
        }

        if (storageMode !== undefined && storageMode !== 'managed' && storageMode !== 'portable') {
          return { success: false, error: 'Invalid storage mode.' };
        }

        // Portable vault: validate/prepare the target directory before
        // registering the vault entry.
        let resolvedPortableDir: string | null = null;
        if (storageMode === 'portable') {
          resolvedPortableDir = resolvePortableDirectory(portableDirectory);
          if (existsSync(resolvedPortableDir)) {
            if (!statSync(resolvedPortableDir).isDirectory()) {
              return { success: false, error: 'Portable vault path is not a directory.' };
            }
            if (
              existsSync(join(resolvedPortableDir, PORTABLE_VAULT.META_FILENAME)) ||
              existsSync(join(resolvedPortableDir, PORTABLE_VAULT.DB_FILENAME))
            ) {
              return {
                success: false,
                error:
                  'Selected folder already contains a portable vault. Use Link Vault Folder instead.',
              };
            }
          } else {
            mkdirSync(resolvedPortableDir, { recursive: true });
          }
        }

        // Create vault entry in registry
        const vault = createVaultMetadata({
          name,
          description: description ?? null,
          color: color ?? null,
          icon: icon ?? null,
          isDefault: isDefault ?? false,
          customDatabasePath,
          storageMode: storageMode === 'portable' ? 'portable' : 'managed',
          vaultDirectory: resolvedPortableDir,
        });

        try {
          if (vault.storageMode === 'portable' && vault.vaultDirectory) {
            writePortableManifest(vault.vaultDirectory, {
              magic: PORTABLE_VAULT.META_MAGIC,
              formatVersion: PORTABLE_VAULT.META_FORMAT_VERSION,
              vaultId: vault.id,
              name: vault.name,
              createdAt: vault.createdAt,
            });
            mkdirSync(join(vault.vaultDirectory, PORTABLE_VAULT.ATTACHMENTS_DIRNAME), {
              recursive: true,
            });
          }

          // Initialize SQL.js and run schema/migrations on the new vault DB.
          // The DEK is generated first so migrateVaultDatabase can persist
          // the brand-new database directly in SPDB format.
          await initializeSqlJs();

          // Envelope Encryption: random DEK wrapped by an Argon2id KEK
          // derived from the provided master password.
          const dek = generateVaultDek();
          try {
            migrateVaultDatabase(vault.id, dek);
          } catch (migrationError) {
            secureClear(dek);
            throw migrationError;
          }
          let authMetadata;
          try {
            const masterKeySlot = await createMasterKeySlot(
              dek,
              masterPassword,
              vault.id,
              keyfilePath,
            );
            const flat =
              masterKeySlot.kdfParams.algorithm === 'argon2id'
                ? {
                    kdfAlgorithm: 'argon2id' as const,
                    kdfIterations: masterKeySlot.kdfParams.timeCost,
                    kdfMemory: masterKeySlot.kdfParams.memoryCost,
                    kdfParallelism: masterKeySlot.kdfParams.parallelism,
                  }
                : {
                    kdfAlgorithm: 'pbkdf2' as const,
                    kdfIterations: masterKeySlot.kdfParams.iterations,
                    kdfMemory: null,
                    kdfParallelism: null,
                  };
            authMetadata = {
              salt: Buffer.from(masterKeySlot.salt, 'base64'),
              ...flat,
              verificationHash: hashKeyForVerification(dek),
              createdAt: Date.now(),
              kdfParams: masterKeySlot.kdfParams,
              kdfVersion: KDF_VERSION,
              masterKeySlot,
              recoveryKeySlot: null,
              vaultFormatVersion: 2 as const,
            };
          } finally {
            secureClear(dek);
          }

          writeVaultAuthMetadata(vault.id, authMetadata);

          const unlockResult = await unlockVault(vault.id, masterPassword, keyfilePath);
          if (!unlockResult.success) {
            // Clean up the vault entry if auth setup fails
            cleanupFailedVaultCreation(vault);
            return {
              success: false,
              error: `Vault created but auth setup failed: ${unlockResult.error}`,
            };
          }

          logger.info('Vault created and unlocked', { vaultId: vault.id, name: vault.name });

          return { success: true, data: serializeVaultEntry(vault) };
        } catch (innerError) {
          // Clean up vault entry on failure
          cleanupFailedVaultCreation(vault);
          throw innerError;
        }
      } catch (error) {
        const msg =
          error instanceof VaultRegistryError
            ? error.message
            : error instanceof Error
              ? error.message
              : 'Unknown error creating vault';
        return { success: false, error: msg };
      }
    },
  );

  /**
   * Opens a directory picker for choosing a portable vault folder.
   */
  ipcMain.handle(IPC_CHANNELS.VAULT_SELECT_PORTABLE_DIR_DIALOG, async () => {
    try {
      const result = await dialog.showOpenDialog({
        properties: ['openDirectory', 'createDirectory'],
        title: 'Select Portable Vault Folder',
      });
      if (result.canceled || result.filePaths.length === 0) {
        return { success: true, data: null };
      }
      return { success: true, data: { directoryPath: result.filePaths[0] } };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error opening directory dialog',
      };
    }
  });

  /**
   * Validates a portable vault directory and returns preview metadata.
   */
  ipcMain.handle(
    IPC_CHANNELS.VAULT_INSPECT_PORTABLE_DIR,
    (_event, { directoryPath }: { directoryPath: string }) => {
      try {
        const result = inspectPortableDirectory(directoryPath);
        return { success: true, data: result };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error inspecting directory',
        };
      }
    },
  );

  /**
   * Links an existing portable vault folder into the local registry without
   * copying or modifying any files.
   */
  ipcMain.handle(
    IPC_CHANNELS.VAULT_CONVERT_TO_PORTABLE,
    (_event, input: ConvertToPortableInput) => {
      try {
        const result = convertVaultToPortable(input);
        if (isDatabaseOpen() && getActiveAuthVaultId() === input?.vaultId) {
          recordAuditEvent({
            eventType: 'vault_converted_portable',
            severity: 'warning',
            source: 'desktop',
          });
        } else if (typeof input?.vaultId === 'string' && input.vaultId.length > 0) {
          recordPreUnlockAuditEvent(input.vaultId, {
            eventType: 'vault_converted_portable',
            severity: 'warning',
            source: 'desktop',
          });
        }
        return { success: true, data: result };
      } catch (error) {
        const msg =
          error instanceof VaultRegistryError
            ? error.message
            : error instanceof Error
              ? error.message
              : 'Unknown error converting vault to portable';
        return { success: false, error: msg };
      }
    },
  );

  ipcMain.handle(IPC_CHANNELS.VAULT_RELOAD_FROM_DISK, () => {
    try {
      const activeVaultId = getActiveAuthVaultId();
      const dek = getMasterKey();
      if (!activeVaultId || !isDatabaseOpen() || !dek) {
        return { success: false, error: 'No vault is currently unlocked.' };
      }
      closeDatabaseWithoutSave();
      openDatabaseForVault(activeVaultId, dek);
      void buildSearchIndex(dek).catch(() => undefined);
      logger.info('Vault reloaded from disk', { vaultId: activeVaultId });
      return { success: true };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error reloading vault from disk',
      };
    }
  });

  ipcMain.handle(
    IPC_CHANNELS.VAULT_LINK_PORTABLE,
    (
      _event,
      { directoryPath, displayName }: { directoryPath: string; displayName?: string },
    ): { success: boolean; data?: VaultRegistryEntry; error?: string } => {
      try {
        const dir = resolvePortableDirectory(directoryPath);
        const inspection = inspectPortableDirectory(dir);
        if (!inspection.valid || !inspection.manifest) {
          return {
            success: false,
            error: inspection.reason || 'Invalid portable vault folder.',
          };
        }

        const manifest = inspection.manifest;
        if (getVaultById(manifest.vaultId)) {
          return {
            success: false,
            error: 'This portable vault is already linked to this PC.',
          };
        }

        const name = displayName?.trim() || manifest.name;
        const vault = createVaultMetadata({
          id: manifest.vaultId,
          name,
          storageMode: 'portable',
          vaultDirectory: dir,
        });

        logger.info('Portable vault linked', { vaultId: vault.id, name: vault.name });
        return { success: true, data: serializeVaultEntry(vault) };
      } catch (error) {
        const msg =
          error instanceof VaultRegistryError
            ? error.message
            : error instanceof Error
              ? error.message
              : 'Unknown error linking portable vault';
        return { success: false, error: msg };
      }
    },
  );

  /**
   * Switches to a different vault.
   *
   * Flow:
   * 1. If there is a currently active vault, lock it first (save DB, wipe keys).
   * 2. Unlock the target vault with the provided password.
   * 3. Return success/failure.
   *
   * The target vault must have been created (auth metadata must exist).
   */
  ipcMain.handle(
    IPC_CHANNELS.VAULT_SELECT,
    async (
      _event,
      {
        vaultId,
        masterPassword,
        keyfilePath,
      }: { vaultId: string; masterPassword: string; keyfilePath?: string },
    ) => {
      try {
        const targetVaultId = requireVaultId(vaultId);

        if (!masterPassword || typeof masterPassword !== 'string') {
          return { success: false, error: 'Master password is required to unlock the vault.' };
        }

        // Verify the target vault exists in the registry
        const targetVault = getVaultById(targetVaultId);
        if (!targetVault) {
          return {
            success: false,
            error: `Vault not found: ${targetVaultId}`,
          };
        }

        // If the target vault is already active, no-op
        const currentActiveId = getActiveAuthVaultId();
        if (currentActiveId === targetVaultId && isDatabaseOpen()) {
          return { success: true, vaultId: targetVaultId };
        }

        // Lock the currently active vault (if any)
        if (currentActiveId) {
          lockCurrentVault();
        }

        // Unlock the target vault
        const unlockResult = await unlockVault(targetVaultId, masterPassword, keyfilePath);
        if (!unlockResult.success) {
          return unlockResult;
        }

        // Record that this vault was just opened
        try {
          recordVaultOpened(targetVaultId, APP_VERSION);
        } catch {
          // Non-fatal: recording open time is best-effort
        }

        logger.info('Vault selected', { vaultId: targetVaultId });

        return { success: true, vaultId: targetVaultId };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error selecting vault',
        };
      }
    },
  );

  /**
   * Renames a vault in the registry.
   * Does not affect the database file or auth metadata.
   */
  ipcMain.handle(
    IPC_CHANNELS.VAULT_RENAME,
    (_event, { vaultId, name }: { vaultId: string; name: string }) => {
      try {
        const targetVaultId = requireVaultId(vaultId);

        if (!name || typeof name !== 'string') {
          return { success: false, error: 'Vault name is required.' };
        }

        const updated = renameVaultMetadata(targetVaultId, name);
        logger.info('Vault renamed', { vaultId: targetVaultId, newName: name });

        return { success: true, data: serializeVaultEntry(updated) };
      } catch (error) {
        const msg =
          error instanceof VaultRegistryError
            ? error.message
            : error instanceof Error
              ? error.message
              : 'Unknown error renaming vault';
        return { success: false, error: msg };
      }
    },
  );

  /**
   * Deletes a vault from the registry and optionally removes its
   * database file and attachments.
   *
   * SECURITY: If the vault being deleted is currently active, it is
   * locked first (wiping key material from memory).
   */
  ipcMain.handle(
    IPC_CHANNELS.VAULT_DELETE,
    (
      _event,
      {
        vaultId,
        deleteDatabaseFile,
        deleteAttachments,
      }: {
        vaultId: string;
        deleteDatabaseFile?: boolean;
        deleteAttachments?: boolean;
      },
    ) => {
      try {
        const targetVaultId = requireVaultId(vaultId);

        // Safe default: unlinking a portable vault must never delete the
        // files inside the synced folder. Managed vaults keep the legacy
        // delete-files default.
        const existingEntry = getVaultById(targetVaultId);
        const isPortable = existingEntry?.storageMode === 'portable';
        const effectiveDeleteDatabaseFile = deleteDatabaseFile ?? !isPortable;
        const effectiveDeleteAttachments = deleteAttachments ?? !isPortable;

        // If the vault being deleted is currently active, lock it first
        const currentActiveId = getActiveAuthVaultId();
        if (currentActiveId === targetVaultId) {
          lockCurrentVault();
        }

        const removed = deleteVaultMetadata(targetVaultId, {
          deleteDatabaseFile: effectiveDeleteDatabaseFile,
          deleteAttachments: effectiveDeleteAttachments,
        });

        const deleteDatabaseFileFinal = effectiveDeleteDatabaseFile;
        const deleteAttachmentsFinal = effectiveDeleteAttachments;

        logger.info('Vault deleted', {
          vaultId: targetVaultId,
          name: removed.name,
          deleteDatabaseFile: deleteDatabaseFileFinal,
          deleteAttachments: deleteAttachmentsFinal,
        });

        return { success: true, data: serializeVaultEntry(removed) };
      } catch (error) {
        const msg =
          error instanceof VaultRegistryError
            ? error.message
            : error instanceof Error
              ? error.message
              : 'Unknown error deleting vault';
        return { success: false, error: msg };
      }
    },
  );

  /**
   * Sets a vault as the default vault in the registry.
   */
  ipcMain.handle(IPC_CHANNELS.VAULT_SET_DEFAULT, (_event, { vaultId }: { vaultId: string }) => {
    try {
      const targetVaultId = requireVaultId(vaultId);

      const vault = getVaultById(targetVaultId);
      if (!vault) {
        return { success: false, error: `Vault not found: ${targetVaultId}` };
      }

      const updated = updateVault(targetVaultId, { isDefault: true });
      logger.info('Vault set as default', { vaultId: targetVaultId });

      return { success: true, data: serializeVaultEntry(updated) };
    } catch (error) {
      const msg =
        error instanceof VaultRegistryError
          ? error.message
          : error instanceof Error
            ? error.message
            : 'Unknown error setting default vault';
      return { success: false, error: msg };
    }
  });

  /**
   * Reveals the vault database file location in the system file manager.
   */
  ipcMain.handle(IPC_CHANNELS.VAULT_REVEAL_LOCATION, (_event, { vaultId }: { vaultId: string }) => {
    try {
      const targetVaultId = requireVaultId(vaultId);

      const vault = getVaultById(targetVaultId);
      if (!vault) {
        return { success: false, error: `Vault not found: ${targetVaultId}` };
      }

      // Show the file in the system file manager
      shell.showItemInFolder(vault.databasePath);

      logger.info('Vault location revealed', { vaultId: targetVaultId });

      return { success: true };
    } catch (error) {
      const msg =
        error instanceof VaultRegistryError
          ? error.message
          : error instanceof Error
            ? error.message
            : 'Unknown error revealing vault location';
      return { success: false, error: msg };
    }
  });

  /**
   * Returns information about the currently active (unlocked) vault.
   * Returns null vaultId if no vault is currently unlocked.
   */
  ipcMain.handle(IPC_CHANNELS.VAULT_GET_ACTIVE, () => {
    try {
      const activeId = getActiveAuthVaultId();

      if (!activeId) {
        return { success: true, data: { vaultId: null, vault: null } };
      }

      const vault = getVaultById(activeId);
      return {
        success: true,
        data: {
          vaultId: activeId,
          vault: vault ? serializeVaultEntry(vault) : null,
        },
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error getting active vault',
      };
    }
  });

  /**
   * Opens a file dialog for the user to select an existing vault database file (.db).
   * Returns the selected file path or null if cancelled.
   */
  ipcMain.handle(
    IPC_CHANNELS.VAULT_IMPORT_FILE_DIALOG,
    async (): Promise<{
      success: boolean;
      data?: { filePath: string; fileName: string };
      error?: string;
    }> => {
      try {
        const win = BrowserWindow.getFocusedWindow();
        if (!win) {
          return { success: false, error: 'No active window.' };
        }

        const result = await dialog.showOpenDialog(win, {
          properties: ['openFile'],
          filters: [
            { name: 'Vault Database', extensions: ['db', 'sqlite', 'sqlite3'] },
            { name: 'All Files', extensions: ['*'] },
          ],
        });

        if (result.canceled || result.filePaths.length === 0) {
          return { success: false, error: 'Dialog cancelled.' };
        }

        const filePath = result.filePaths[0];
        const fileName = basename(filePath);

        return {
          success: true,
          data: { filePath, fileName },
        };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error opening file dialog',
        };
      }
    },
  );

  /**
   * Imports an existing vault database file by copying it into the managed
   * vaults directory and registering it in the vault registry.
   *
   * SECURITY: The file is copied (not moved) to the managed directory.
   * The original file is not modified. The copied file must be a valid
   * SQLite database that was previously created by SecurePass Manager.
   *
   * The vault is NOT unlocked after import — the user must provide the
   * correct master password to unlock it.
   */
  ipcMain.handle(
    IPC_CHANNELS.VAULT_IMPORT,
    async (
      _event,
      { filePath, name }: { filePath: string; name: string },
    ): Promise<{ success: boolean; data?: VaultRegistryEntry; error?: string }> => {
      try {
        if (!filePath || typeof filePath !== 'string') {
          return { success: false, error: 'File path is required.' };
        }

        if (!name || typeof name !== 'string') {
          return { success: false, error: 'Vault name is required.' };
        }

        // SECURITY: Reject non-absolute or traversal-containing paths first. This
        // prevents an attacker from using relative paths or '..' sequences to import
        // arbitrary files from outside the user's chosen import location.
        if (!isAbsolute(filePath)) {
          return { success: false, error: 'File path must be absolute.' };
        }
        if (containsPathTraversal(filePath)) {
          return { success: false, error: 'File path contains invalid traversal sequences.' };
        }

        // SECURITY: Validate that the file exists and has a valid extension
        if (!existsSync(filePath)) {
          return { success: false, error: 'Selected file does not exist.' };
        }

        const lowerExt = extname(filePath).toLowerCase();
        if (!['.db', '.sqlite', '.sqlite3'].includes(lowerExt)) {
          return {
            success: false,
            error: 'Invalid file type. Expected a database file (.db, .sqlite, .sqlite3).',
          };
        }

        // SECURITY: Validate the vault name
        const sanitizedName = name.trim();
        if (sanitizedName.length === 0 || sanitizedName.length > 100) {
          return { success: false, error: 'Vault name must be between 1 and 100 characters.' };
        }

        // SECURITY: Validate the database header. Both legacy plaintext
        // SQLite ("SQLite format 3\0") and SPDB v1 envelopes are accepted.
        // SPDB verification is deferred until unlock with the master password.
        {
          let header: Buffer;
          try {
            header = readFileSync(filePath).subarray(0, 16);
          } catch {
            return { success: false, error: 'Failed to read selected database file.' };
          }
          const sqliteMagic = Buffer.from(DB_ENVELOPE.SQLITE_MAGIC, 'utf-8');
          const spdbMagic = Buffer.from(DB_ENVELOPE.MAGIC, 'utf-8');
          const isSqlite =
            header.length >= sqliteMagic.length &&
            header.subarray(0, sqliteMagic.length).equals(sqliteMagic);
          const isSpdb =
            header.length >= spdbMagic.length &&
            header.subarray(0, spdbMagic.length).equals(spdbMagic);
          if (!isSqlite && !isSpdb) {
            return {
              success: false,
              error:
                'Invalid database file: expected a SQLite or SPDB vault database. It may be corrupted.',
            };
          }
        }

        // SECURITY: Resolve the target path within the managed vaults directory
        // to prevent path traversal attacks.
        const vault = createVaultMetadata({
          name: sanitizedName,
          customDatabasePath: undefined,
        });

        // Copy the database file to the resolved vault path
        try {
          copyFileSync(filePath, vault.databasePath);
        } catch (copyError) {
          // Clean up the registry entry if copy fails
          try {
            deleteVaultMetadata(vault.id, {
              deleteDatabaseFile: true,
              deleteAttachments: false,
            });
          } catch {
            // Best-effort cleanup
          }
          return {
            success: false,
            error: `Failed to copy database file: ${copyError instanceof Error ? copyError.message : String(copyError)}`,
          };
        }

        logger.info('Vault imported', { vaultId: vault.id, name: sanitizedName });

        return { success: true, data: serializeVaultEntry(vault) };
      } catch (error) {
        const msg =
          error instanceof VaultRegistryError
            ? error.message
            : error instanceof Error
              ? error.message
              : 'Unknown error importing vault';
        return { success: false, error: msg };
      }
    },
  );

  /**
   * Opens a save dialog for the user to choose where to save a vault backup file.
   * Returns the selected file path or null if cancelled.
   */
  ipcMain.handle(
    IPC_CHANNELS.VAULT_BACKUP_FILE_DIALOG,
    async (
      _event,
      { vaultId }: { vaultId: string },
    ): Promise<{ success: boolean; data?: { filePath: string }; error?: string }> => {
      try {
        const targetVaultId = requireVaultId(vaultId);
        const vault = getVaultById(targetVaultId);
        if (!vault) {
          return { success: false, error: `Vault not found: ${targetVaultId}` };
        }

        const win = BrowserWindow.getFocusedWindow();
        if (!win) {
          return { success: false, error: 'No active window.' };
        }

        const safeName = vault.name.replace(/[^a-zA-Z0-9_-]/g, '_').substring(0, 50);
        const defaultFileName = `securepass-vault-backup-${safeName}-${new Date().toISOString().slice(0, 10)}${VAULT_BACKUP_FILE_EXTENSION}`;

        const result = await dialog.showSaveDialog(win, {
          defaultPath: defaultFileName,
          filters: [
            { name: 'SecurePass Vault Backup', extensions: ['spmv'] },
            { name: 'All Files', extensions: ['*'] },
          ],
          title: 'Save Vault Backup',
        });

        if (result.canceled || !result.filePath) {
          return { success: false, error: 'Dialog cancelled.' };
        }

        return { success: true, data: { filePath: result.filePath } };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error opening save dialog',
        };
      }
    },
  );

  /**
   * Creates an encrypted backup of a vault file without decrypting its contents.
   *
   * The backup bundles:
   * - The raw database file (encrypted at rest, copied as-is)
   * - The per-vault auth metadata (salt, KDF params, verification hash)
   *
   * The resulting .spmv file is a JSON file that can be restored later.
   * The database contents are NOT decrypted during this process.
   */
  ipcMain.handle(
    IPC_CHANNELS.VAULT_BACKUP,
    async (
      _event,
      { vaultId, filePath }: { vaultId: string; filePath: string },
    ): Promise<{ success: boolean; error?: string }> => {
      try {
        const targetVaultId = requireVaultId(vaultId);

        if (!filePath || typeof filePath !== 'string') {
          return { success: false, error: 'File path is required.' };
        }

        const vault = getVaultById(targetVaultId);
        if (!vault) {
          return { success: false, error: `Vault not found: ${targetVaultId}` };
        }

        // If the vault being backed up is currently active, save the database first
        const currentActiveId = getActiveAuthVaultId();
        if (currentActiveId === targetVaultId && isDatabaseOpen()) {
          // The database is in memory — save it to disk before backing up
          const { saveDatabase } = await import('../database/connection');
          saveDatabase();
        }

        // Read the database file (encrypted at rest)
        if (!existsSync(vault.databasePath)) {
          return { success: false, error: 'Vault database file not found on disk.' };
        }

        const dbBuffer = readFileSync(vault.databasePath);
        const databaseBase64 = dbBuffer.toString('base64');

        // Read auth metadata
        if (!vaultAuthFileExists(targetVaultId)) {
          return {
            success: false,
            error: 'Vault auth metadata not found. Cannot create a complete backup.',
          };
        }

        const authMetadata = readVaultAuthMetadata(targetVaultId);

        // Build the backup file (.spmv v2: database + SHA-256 + full v3
        // auth metadata + raw encrypted attachments, never decrypted).
        const backupFile: VaultBackupFileV2 = {
          magic: VAULT_BACKUP_MAGIC,
          formatVersion: VAULT_BACKUP_FORMAT_VERSION_V2,
          vaultName: vault.name,
          sourceVaultId: targetVaultId,
          databaseBase64,
          databaseSha256: sha256Hex(dbBuffer),
          attachments: collectBackupAttachments(targetVaultId),
          trigger: 'manual',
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
          backupCreatedAt: Date.now(),
        };

        // Write the backup file
        writeFileSync(filePath, JSON.stringify(backupFile, null, 2), 'utf-8');

        logger.info('Vault backup created', {
          vaultId: targetVaultId,
          name: vault.name,
          filePath,
        });

        return { success: true };
      } catch (error) {
        const msg =
          error instanceof VaultRegistryError
            ? error.message
            : error instanceof Error
              ? error.message
              : 'Unknown error creating vault backup';
        return { success: false, error: msg };
      }
    },
  );

  /**
   * Opens a file dialog for the user to select a vault backup file (.spmv).
   * Returns the file path and parsed content, or null if cancelled.
   */
  ipcMain.handle(
    IPC_CHANNELS.VAULT_RESTORE_FILE_DIALOG,
    async (): Promise<{
      success: boolean;
      data?: { filePath: string; vaultName: string };
      error?: string;
    }> => {
      try {
        const win = BrowserWindow.getFocusedWindow();
        if (!win) {
          return { success: false, error: 'No active window.' };
        }

        const result = await dialog.showOpenDialog(win, {
          properties: ['openFile'],
          filters: [
            { name: 'SecurePass Vault Backup', extensions: ['spmv'] },
            { name: 'All Files', extensions: ['*'] },
          ],
          title: 'Select Vault Backup File',
        });

        if (result.canceled || result.filePaths.length === 0) {
          return { success: false, error: 'Dialog cancelled.' };
        }

        const filePath = result.filePaths[0];

        // Read and validate the backup file
        const fileContent = readFileSync(filePath, 'utf-8');
        let backupFile: VaultBackupFile;
        try {
          backupFile = JSON.parse(fileContent);
        } catch {
          return { success: false, error: 'Invalid backup file: not valid JSON.' };
        }

        if (backupFile.magic !== VAULT_BACKUP_MAGIC) {
          return {
            success: false,
            error: `Invalid backup file: expected magic "${VAULT_BACKUP_MAGIC}", got "${backupFile.magic ?? 'undefined'}".`,
          };
        }

        if (
          backupFile.formatVersion !== VAULT_BACKUP_FORMAT_VERSION &&
          backupFile.formatVersion !== VAULT_BACKUP_FORMAT_VERSION_V2
        ) {
          return {
            success: false,
            error: `Unsupported backup format version: ${backupFile.formatVersion}. Expected ${VAULT_BACKUP_FORMAT_VERSION} or ${VAULT_BACKUP_FORMAT_VERSION_V2}.`,
          };
        }

        if (!backupFile.vaultName || typeof backupFile.vaultName !== 'string') {
          return { success: false, error: 'Invalid backup file: missing vault name.' };
        }

        if (!backupFile.databaseBase64 || typeof backupFile.databaseBase64 !== 'string') {
          return { success: false, error: 'Invalid backup file: missing database data.' };
        }

        if (!backupFile.authMetadata) {
          return { success: false, error: 'Invalid backup file: missing auth metadata.' };
        }

        return {
          success: true,
          data: { filePath, vaultName: backupFile.vaultName },
        };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error opening file dialog',
        };
      }
    },
  );

  /**
   * Restores a vault from a backup file.
   *
   * Validation:
   * - Validates the backup file format (magic, version, required fields)
   * - Validates the database file is a valid SQLite database
   * - Validates auth metadata has required fields
   *
   * Name conflict handling:
   * - If a vault with the same name exists, the caller can provide a new name
   * - The caller is responsible for checking name conflicts before calling this
   *
   * The restored vault is NOT automatically unlocked — the user must
   * provide the correct master password to unlock it.
   */
  ipcMain.handle(
    IPC_CHANNELS.VAULT_RESTORE,
    async (
      _event,
      { filePath, name }: { filePath: string; name: string },
    ): Promise<{ success: boolean; data?: VaultRestoreResult; error?: string }> =>
      restoreBackupAsNewVault(filePath, name),
  );

  /**
   * Inspects an external portable-vault change and returns a metadata-only
   * item-level merge preview (no plaintext secrets ever leave the main process).
   */
  ipcMain.handle(
    IPC_CHANNELS.VAULT_INSPECT_MERGE,
    async (
      _event,
      { vaultId }: { vaultId: string },
    ): Promise<{ success: boolean; data?: VaultMergePreview; error?: string }> => {
      try {
        const targetVaultId = requireVaultId(vaultId);
        const vault = getVaultById(targetVaultId);
        if (!vault) {
          return { success: false, error: `Vault not found: ${targetVaultId}` };
        }
        if (getActiveAuthVaultId() !== targetVaultId || !isDatabaseOpen()) {
          return { success: false, error: 'Vault is not currently open.' };
        }
        const dek = getMasterKey();
        if (!dek) {
          return { success: false, error: 'No vault is currently unlocked.' };
        }
        const preview = inspectVaultMerge(getDatabase(), vault.databasePath, dek, targetVaultId);
        return { success: true, data: preview };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Failed to inspect merge changes.',
        };
      }
    },
  );

  /**
   * Resolves a cloud-drive sync conflict detected by `saveDatabase()`.
   *
   * - `reload_disk`: snapshot the in-memory state as `pre_conflict`, then
   *   reload the `.db` file from disk (discarding unsaved local changes).
   * - `save_as_copy`: write the in-memory state to
   *   `{vaultPath}.conflict-{timestamp}.db`, then reload the disk version.
   * - `overwrite_disk`: snapshot the external on-disk file as
   *   `pre_conflict`, then force-save the in-memory state over it.
   * - `smart_merge`: snapshot the disk state as `pre_conflict`, merge items
   *   from both sides in one transaction, force-save, and rebuild the index.
   */
  ipcMain.handle(
    IPC_CHANNELS.VAULT_RESOLVE_CONFLICT,
    async (
      _event,
      {
        vaultId,
        resolution,
        mergeChoices,
      }: {
        vaultId: string;
        resolution: VaultConflictResolution;
        mergeChoices?: SmartMergeCommitPayload;
      },
    ): Promise<{
      success: boolean;
      data?: { copyPath?: string; mergedSummary?: VaultMergePreview };
      error?: string;
    }> => {
      try {
        const targetVaultId = requireVaultId(vaultId);

        if (
          resolution !== 'reload_disk' &&
          resolution !== 'save_as_copy' &&
          resolution !== 'overwrite_disk' &&
          resolution !== 'smart_merge'
        ) {
          return { success: false, error: 'Invalid conflict resolution.' };
        }

        const vault = getVaultById(targetVaultId);
        if (!vault) {
          return { success: false, error: `Vault not found: ${targetVaultId}` };
        }

        if (getActiveAuthVaultId() !== targetVaultId || !isDatabaseOpen()) {
          return { success: false, error: 'Vault is not currently open.' };
        }

        const dek = getMasterKey();
        if (!dek) {
          return { success: false, error: 'No vault is currently unlocked.' };
        }

        if (resolution === 'reload_disk') {
          const memoryBytes = exportEncryptedDatabaseBytes();
          createVaultSnapshot(targetVaultId, 'pre_conflict', { databaseBytes: memoryBytes });
          closeDatabaseWithoutSave();
          openDatabaseForVault(targetVaultId, dek);
          void buildSearchIndex(dek).catch(() => undefined);
          recordAuditEvent({
            eventType: 'sync_conflict_resolved',
            severity: 'warning',
            source: 'desktop',
            metadata: { strategy: resolution },
          });
          logger.info('Vault conflict resolved by reloading disk version', {
            vaultId: targetVaultId,
          });
          return { success: true };
        }

        if (resolution === 'save_as_copy') {
          const memoryBytes = exportEncryptedDatabaseBytes();
          const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
          const copyPath = `${vault.databasePath}.conflict-${timestamp}.db`;
          atomicWriteFile(copyPath, memoryBytes);
          closeDatabaseWithoutSave();
          openDatabaseForVault(targetVaultId, dek);
          void buildSearchIndex(dek).catch(() => undefined);
          recordAuditEvent({
            eventType: 'sync_conflict_resolved',
            severity: 'warning',
            source: 'desktop',
            metadata: { strategy: resolution },
          });
          logger.info('Vault conflict resolved by saving local copy', {
            vaultId: targetVaultId,
            copyPath,
          });
          return { success: true, data: { copyPath } };
        }

        if (resolution === 'smart_merge') {
          // Pre-mutation safety: snapshot the external disk state first.
          createVaultSnapshot(targetVaultId, 'pre_conflict');
          const mergedSummary = executeSmartMerge(
            getDatabase(),
            vault.databasePath,
            dek,
            targetVaultId,
            mergeChoices,
          );
          saveDatabase({ forceOverwrite: true });
          await buildSearchIndex(dek);
          recordAuditEvent({
            eventType: 'sync_conflict_resolved',
            severity: 'warning',
            source: 'desktop',
            metadata: { strategy: resolution },
          });
          logger.info('Vault conflict resolved by smart item-level merge', {
            vaultId: targetVaultId,
            conflictsResolved: mergedSummary.conflicts.length,
          });
          return { success: true, data: { mergedSummary } };
        }

        // overwrite_disk: preserve the external disk version first.
        createVaultSnapshot(targetVaultId, 'pre_conflict');
        saveDatabase({ forceOverwrite: true });
        recordAuditEvent({
          eventType: 'sync_conflict_resolved',
          severity: 'warning',
          source: 'desktop',
          metadata: { strategy: resolution },
        });
        logger.info('Vault conflict resolved by overwriting disk version', {
          vaultId: targetVaultId,
        });
        return { success: true };
      } catch (error) {
        const msg =
          error instanceof VaultRegistryError
            ? error.message
            : error instanceof Error
              ? error.message
              : 'Unknown error resolving vault conflict';
        return { success: false, error: msg };
      }
    },
  );

  /**
   * Recovers the vault registry from disk by scanning the managed vaults
   * directory and vault-auth directory. This is used when the registry
   * file is corrupted or lost, but vault database files still exist.
   *
   * Returns the recovered vault entries for the caller to review before
   * committing (via vault:recover).
   */
  ipcMain.handle(IPC_CHANNELS.VAULT_RECOVER, () => {
    try {
      const recovered = recoverRegistryFromDisk();
      return { success: true, data: recovered };
    } catch (error) {
      logger.error('Registry recovery scan failed', {
        cause: error instanceof Error ? error.message : String(error),
      });
      return {
        success: false,
        error: 'Failed to scan for recoverable vaults. The vaults directory may be inaccessible.',
      };
    }
  });

  /**
   * Checks the file status of all vaults in the registry.
   * Returns each vault with a status: 'ok', 'missing', 'corrupted', or 'auth_missing'.
   *
   * This is used by the UI to display warning indicators next to vaults
   * whose database files are no longer accessible.
   */
  ipcMain.handle(IPC_CHANNELS.VAULT_CHECK_FILES, () => {
    try {
      const vaultStatuses = checkAllVaultFiles();
      return { success: true, data: vaultStatuses };
    } catch (error) {
      logger.error('Vault file check failed', {
        cause: error instanceof Error ? error.message : String(error),
      });
      return {
        success: false,
        error: 'Failed to check vault file statuses.',
      };
    }
  });

  /**
   * Removes all vaults with missing database files from the registry.
   * This is a bulk cleanup operation for when vault files have been
   * lost (e.g., disk failure, manual deletion).
   *
   * Returns the list of removed vault entries.
   * Creates a registry backup before making changes for safety.
   */
  ipcMain.handle(IPC_CHANNELS.VAULT_REMOVE_MISSING, () => {
    try {
      const removed = removeMissingVaults();
      return { success: true, data: removed };
    } catch (error) {
      logger.error('Failed to remove missing vaults', {
        cause: error instanceof Error ? error.message : String(error),
      });
      return {
        success: false,
        error: 'Failed to remove missing vaults from the registry.',
      };
    }
  });

  /**
   * Cross-vault transfer (v0.16.0 Fase 3): verifies target-vault credentials
   * (throttled, Keyfile-aware) and returns metadata-only folder list.
   * Structured errors carry `retryAfterMs`/`throttled` or `code: 'KEYFILE_REQUIRED'`
   * and never leak secrets.
   */
  ipcMain.handle(IPC_CHANNELS.VAULT_INSPECT_TRANSFER_TARGET, async (_event, req) => {
    try {
      const activeVaultId = getActiveAuthVaultId();
      if (!activeVaultId) {
        return { success: false, error: 'No vault is currently unlocked.' };
      }
      const dek = getMasterKey();
      if (!dek) {
        return { success: false, error: 'No master key available. Unlock first.' };
      }
      const data = await inspectTransferTarget(req, activeVaultId);
      return { success: true, data };
    } catch (error) {
      if (error instanceof CrossVaultTransferError) {
        return {
          success: false,
          error: error.message,
          code: error.code,
          ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
          ...(error.throttled !== undefined ? { throttled: error.throttled } : {}),
          ...(error.failedAttempts !== undefined ? { failedAttempts: error.failedAttempts } : {}),
        };
      }
      logger.error('Failed to inspect transfer target vault', {
        cause: error instanceof Error ? error.message : String(error),
      });
      return { success: false, error: 'Failed to inspect target vault.' };
    }
  });

  ipcMain.handle(IPC_CHANNELS.VAULT_TRANSFER_ITEMS, async (_event, req) => {
    try {
      const activeVaultId = getActiveAuthVaultId();
      if (!activeVaultId) {
        return { success: false, error: 'No vault is currently unlocked.' };
      }
      const dek = getMasterKey();
      if (!dek) {
        return { success: false, error: 'No master key available. Unlock first.' };
      }
      const data = await executeCrossVaultTransfer(req, activeVaultId, dek);
      return { success: true, data };
    } catch (error) {
      if (error instanceof CrossVaultTransferError) {
        return {
          success: false,
          error: error.message,
          code: error.code,
          ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
          ...(error.throttled !== undefined ? { throttled: error.throttled } : {}),
          ...(error.failedAttempts !== undefined ? { failedAttempts: error.failedAttempts } : {}),
        };
      }
      logger.error('Failed to transfer items across vaults', {
        cause: error instanceof Error ? error.message : String(error),
      });
      return { success: false, error: 'Failed to transfer items.' };
    }
  });
}
