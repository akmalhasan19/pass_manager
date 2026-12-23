import { ipcMain, dialog, BrowserWindow, shell } from 'electron';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { IPC_CHANNELS } from '../../shared/ipcChannels';
import type {
  AutoBackupSnapshotInfo,
  SnapshotRestoreRequest,
  SnapshotRestoreResult,
  VaultBackupFileV2,
} from '../../shared/types';
import { VAULT_BACKUP_FORMAT_VERSION_V2 } from '../../shared/types';
import {
  getActiveAuthVaultId,
  lockCurrentVault,
  notifyRendererVaultLocked,
  verifyActiveVaultMasterPassword,
} from './authHandlers';
import {
  atomicWriteFile,
  closeDatabaseWithoutSave,
  isDatabaseOpen,
  saveDatabase,
} from '../database/connection';
import {
  createVaultSnapshot,
  deleteVaultSnapshot,
  getAutoBackupSettingsFromDb,
  isValidBackupSnapshotPath,
  listVaultSnapshots,
  pruneOldSnapshots,
  verifyVaultSnapshot,
} from '../services/autoBackupService';
import { getVaultById } from '../file-system/vaultRegistry';
import { resolveVaultAttachmentsDir, resolveVaultAuthPath } from '../file-system/vaultPathResolver';
import { recordAuditEvent, recordPreUnlockAuditEvent } from '../services/auditLogService';
import { stopVaultSyncWatcher } from '../services/vaultSyncWatcher';
import { secureOverwriteAndUnlink } from './fileHandlers';
import { restoreBackupAsNewVault } from './vaultHandlers';
import { secureClearString } from '../../shared/secureMemory';
import { logger } from '../../shared/logger';

function resolveTargetVaultId(vaultId?: string): string | null {
  return vaultId ?? getActiveAuthVaultId();
}

function getCustomBackupDir(): string {
  return isDatabaseOpen() ? getAutoBackupSettingsFromDb().autoBackupDir : '';
}

export function registerBackupHandlers(): void {
  /**
   * Lists `.spmv` v2 snapshots for a vault (defaults to the active vault),
   * newest first.
   */
  ipcMain.handle(IPC_CHANNELS.BACKUP_LIST_SNAPSHOTS, (_event, params?: { vaultId?: string }) => {
    try {
      const targetVaultId = resolveTargetVaultId(params?.vaultId);
      if (!targetVaultId) {
        return { success: false, error: 'No active vault.' };
      }
      const snapshots = listVaultSnapshots(targetVaultId, getCustomBackupDir());
      return { success: true, data: snapshots };
    } catch (error) {
      logger.error('Failed to list vault snapshots', {
        cause: error instanceof Error ? error.message : String(error),
      });
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error listing snapshots',
      };
    }
  });

  /**
   * Creates a manual `.spmv` v2 snapshot right now (database + auth +
   * attachments, raw encrypted bytes). Retention pruning still applies
   * to older non-manual snapshots afterwards.
   */
  ipcMain.handle(IPC_CHANNELS.BACKUP_CREATE_NOW, (_event, params?: { vaultId?: string }) => {
    try {
      const targetVaultId = resolveTargetVaultId(params?.vaultId);
      if (!targetVaultId) {
        return { success: false, error: 'No active vault.' };
      }

      const settings = isDatabaseOpen()
        ? getAutoBackupSettingsFromDb()
        : {
            autoBackupEnabled: true,
            autoBackupFrequency: 'daily',
            autoBackupMaxSnapshots: 7,
            autoBackupDir: '',
          };

      // Flush the in-memory database so the snapshot includes the
      // latest state before bundling the on-disk encrypted bytes.
      if (targetVaultId === getActiveAuthVaultId() && isDatabaseOpen()) {
        saveDatabase();
      }

      const snapshot: AutoBackupSnapshotInfo = createVaultSnapshot(targetVaultId, 'manual', {
        backupDir: settings.autoBackupDir,
      });
      pruneOldSnapshots(targetVaultId, settings.autoBackupMaxSnapshots, settings.autoBackupDir);

      return { success: true, data: snapshot };
    } catch (error) {
      logger.error('Failed to create vault snapshot', {
        cause: error instanceof Error ? error.message : String(error),
      });
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error creating snapshot',
      };
    }
  });

  /**
   * Deletes one snapshot file. The path must be a `.spmv` file inside the
   * managed backup root or the configured custom backup directory.
   */
  ipcMain.handle(
    IPC_CHANNELS.BACKUP_DELETE_SNAPSHOT,
    (_event, { filePath }: { filePath: string }) => {
      try {
        if (!filePath || typeof filePath !== 'string') {
          return { success: false, error: 'Snapshot file path is required.' };
        }
        const deleted = deleteVaultSnapshot(filePath, getCustomBackupDir());
        if (!deleted) {
          return {
            success: false,
            error: 'Snapshot not found or outside the backup directory.',
          };
        }
        return { success: true };
      } catch (error) {
        logger.error('Failed to delete vault snapshot', {
          cause: error instanceof Error ? error.message : String(error),
        });
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error deleting snapshot',
        };
      }
    },
  );

  /**
   * Verifies the integrity of one `.spmv` snapshot (read-only, no decryption).
   * Records `snapshot_verify_failed` when verification fails.
   */
  ipcMain.handle(
    IPC_CHANNELS.BACKUP_VERIFY_SNAPSHOT,
    (_event, { filePath }: { filePath: string }) => {
      try {
        if (!filePath || typeof filePath !== 'string') {
          return { success: false, error: 'Snapshot file path is required.' };
        }
        const result = verifyVaultSnapshot(filePath, getCustomBackupDir());
        if (!result.valid) {
          const auditInput = {
            eventType: 'snapshot_verify_failed' as const,
            severity: 'warning' as const,
            source: 'desktop' as const,
            metadata: { reason: result.errors[0] ?? 'Snapshot verification failed.' },
          };
          if (isDatabaseOpen()) {
            recordAuditEvent(auditInput);
          } else {
            const activeVaultId = getActiveAuthVaultId();
            if (activeVaultId) {
              recordPreUnlockAuditEvent(activeVaultId, auditInput);
            }
          }
        }
        return { success: true, data: result };
      } catch (error) {
        logger.error('Failed to verify vault snapshot', {
          cause: error instanceof Error ? error.message : String(error),
        });
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error verifying snapshot',
        };
      }
    },
  );

  /**
   * Reveals a snapshot file inside the OS file manager. The path must be a
   * `.spmv` file inside the managed backup root or custom backup directory.
   */
  ipcMain.handle(
    IPC_CHANNELS.BACKUP_REVEAL_SNAPSHOT,
    (_event, { filePath }: { filePath: string }) => {
      try {
        if (!filePath || typeof filePath !== 'string') {
          return { success: false, error: 'Snapshot file path is required.' };
        }
        if (!isValidBackupSnapshotPath(filePath, getCustomBackupDir())) {
          return {
            success: false,
            error: 'Snapshot path is invalid or outside the backup directory.',
          };
        }
        if (!existsSync(filePath)) {
          return { success: false, error: 'Snapshot file not found.' };
        }
        shell.showItemInFolder(filePath);
        return { success: true };
      } catch (error) {
        logger.error('Failed to reveal vault snapshot', {
          cause: error instanceof Error ? error.message : String(error),
        });
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error revealing snapshot',
        };
      }
    },
  );

  /**
   * One-click snapshot restore.
   *
   * - `new_vault`: imports the snapshot as a new vault via
   *   `restoreBackupAsNewVault()`.
   * - `overwrite_active`: re-authenticates the active Master Password,
   *   creates a `pre_restore` safety snapshot, atomically replaces the
   *   active vault database/auth/attachments with best-effort rollback,
   *   buffers `snapshot_restored` for the next unlock, and locks the vault.
   */
  ipcMain.handle(
    IPC_CHANNELS.BACKUP_RESTORE_SNAPSHOT,
    async (
      _event,
      request: SnapshotRestoreRequest,
    ): Promise<{ success: boolean; data?: SnapshotRestoreResult; error?: string }> => {
      try {
        if (!request || typeof request !== 'object') {
          return { success: false, error: 'Restore request is required.' };
        }
        const { filePath, mode } = request;
        if (!filePath || typeof filePath !== 'string') {
          return { success: false, error: 'Snapshot file path is required.' };
        }
        if (mode !== 'new_vault' && mode !== 'overwrite_active') {
          return { success: false, error: 'Invalid restore mode.' };
        }

        const customBackupDir = getCustomBackupDir();
        if (!isValidBackupSnapshotPath(filePath, customBackupDir)) {
          return {
            success: false,
            error: 'Snapshot path is invalid or outside the backup directory.',
          };
        }

        const verification = verifyVaultSnapshot(filePath, customBackupDir);
        if (!verification.valid) {
          return {
            success: false,
            error: verification.errors[0] ?? 'Snapshot verification failed.',
          };
        }

        if (mode === 'new_vault') {
          const newVaultName =
            typeof request.newVaultName === 'string' ? request.newVaultName.trim() : '';
          if (newVaultName.length === 0 || newVaultName.length > 100) {
            return {
              success: false,
              error: 'Vault name must be between 1 and 100 characters.',
            };
          }
          const restored = await restoreBackupAsNewVault(filePath, newVaultName);
          if (!restored.success || !restored.data) {
            return { success: false, error: restored.error ?? 'Failed to restore snapshot.' };
          }
          recordPreUnlockAuditEvent(restored.data.vaultId, {
            eventType: 'snapshot_restored',
            severity: 'warning',
            source: 'desktop',
            metadata: { restoreMode: 'new_vault' },
          });
          return {
            success: true,
            data: {
              mode: 'new_vault',
              vaultId: restored.data.vaultId,
              vaultName: restored.data.vaultName,
              requiresUnlock: false,
            },
          };
        }

        // --- Mode: overwrite_active ---
        const activeVaultId = getActiveAuthVaultId();
        if (!activeVaultId || !isDatabaseOpen()) {
          return { success: false, error: 'No active vault is currently unlocked.' };
        }
        const activeVault = getVaultById(activeVaultId);
        if (!activeVault) {
          return { success: false, error: 'Active vault not found.' };
        }

        let masterPassword =
          typeof request.masterPassword === 'string' ? request.masterPassword : '';
        let passwordCheck: { valid: boolean; error?: string; retryAfterMs?: number };
        try {
          passwordCheck = await verifyActiveVaultMasterPassword(masterPassword);
        } finally {
          masterPassword = secureClearString(masterPassword);
        }
        if (!passwordCheck.valid) {
          return {
            success: false,
            error: passwordCheck.error ?? 'Master password verification failed.',
          };
        }

        let backupFile: VaultBackupFileV2;
        try {
          backupFile = JSON.parse(readFileSync(filePath, 'utf-8')) as VaultBackupFileV2;
        } catch {
          return { success: false, error: 'Invalid backup file: not valid JSON.' };
        }

        const backupSettings = getAutoBackupSettingsFromDb();
        let preRestoreSnapshot: AutoBackupSnapshotInfo;
        try {
          saveDatabase();
          preRestoreSnapshot = createVaultSnapshot(activeVaultId, 'pre_restore', {
            backupDir: backupSettings.autoBackupDir,
          });
        } catch (snapshotError) {
          logger.error('Failed to create pre_restore safety snapshot; aborting restore', {
            vaultId: activeVaultId,
            cause: snapshotError instanceof Error ? snapshotError.message : String(snapshotError),
          });
          return {
            success: false,
            error: 'Failed to create a pre-restore safety snapshot. Restore aborted.',
          };
        }

        stopVaultSyncWatcher();
        try {
          closeDatabaseWithoutSave();
        } catch (closeError) {
          return {
            success: false,
            error: closeError instanceof Error ? closeError.message : 'Failed to close vault.',
          };
        }

        const dbPath = activeVault.databasePath;
        const authPath = resolveVaultAuthPath(activeVaultId);
        let tempDir: string | null = null;
        let rollbackDbPath: string | null = null;
        let rollbackAuthPath: string | null = null;

        try {
          tempDir = mkdtempSync(join(tmpdir(), 'spm-restore-'));
          if (existsSync(dbPath)) {
            rollbackDbPath = join(tempDir, 'rollback.db');
            copyFileSync(dbPath, rollbackDbPath);
          }
          if (existsSync(authPath)) {
            rollbackAuthPath = join(tempDir, 'rollback.auth.json');
            copyFileSync(authPath, rollbackAuthPath);
          }

          const dbBuffer = Buffer.from(backupFile.databaseBase64, 'base64');
          const authMeta = backupFile.authMetadata;
          const restoredFromVaultId = backupFile.sourceVaultId ?? authMeta.restoredFromVaultId;
          const authObject: Record<string, unknown> = {
            salt: authMeta.salt,
            kdfAlgorithm: authMeta.kdfAlgorithm,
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
            restoredFromVaultId:
              restoredFromVaultId && restoredFromVaultId !== activeVaultId
                ? restoredFromVaultId
                : undefined,
          };
          if (authObject.masterKeySlot === undefined) delete authObject.masterKeySlot;
          if (authObject.recoveryKeySlot === undefined) delete authObject.recoveryKeySlot;
          if (authObject.vaultFormatVersion === undefined) delete authObject.vaultFormatVersion;
          if (authObject.restoredFromVaultId === undefined) delete authObject.restoredFromVaultId;

          atomicWriteFile(dbPath, dbBuffer);
          mkdirSync(dirname(authPath), { recursive: true });
          atomicWriteFile(authPath, Buffer.from(JSON.stringify(authObject, null, 2), 'utf-8'));

          // Sync attachments for .spmv v2 snapshots (v1 has no attachment bundle).
          if (backupFile.formatVersion === VAULT_BACKUP_FORMAT_VERSION_V2) {
            const attachmentsDir = resolveVaultAttachmentsDir(activeVaultId);
            mkdirSync(attachmentsDir, { recursive: true });
            const snapshotAttachments = new Map<string, Buffer>();
            for (const entry of backupFile.attachments ?? []) {
              const safeName = basename(entry.storageFileName);
              if (
                !safeName ||
                safeName === '.' ||
                safeName === '..' ||
                safeName !== entry.storageFileName
              ) {
                throw new Error('Invalid attachment file name in snapshot.');
              }
              snapshotAttachments.set(safeName, Buffer.from(entry.encryptedDataBase64, 'base64'));
            }
            const existingAttachments = existsSync(attachmentsDir)
              ? readdirSync(attachmentsDir).filter((name) => name.toLowerCase().endsWith('.enc'))
              : [];
            const createdAttachments: string[] = [];
            try {
              for (const [name, data] of snapshotAttachments) {
                const targetPath = join(attachmentsDir, name);
                const existed = existsSync(targetPath);
                atomicWriteFile(targetPath, data);
                if (!existed) {
                  createdAttachments.push(targetPath);
                }
              }
              for (const oldName of existingAttachments) {
                if (!snapshotAttachments.has(oldName)) {
                  secureOverwriteAndUnlink(join(attachmentsDir, oldName));
                }
              }
            } catch (attachmentError) {
              for (const createdPath of createdAttachments) {
                try {
                  secureOverwriteAndUnlink(createdPath);
                } catch {
                  // Best-effort cleanup
                }
              }
              throw attachmentError;
            }
          }

          recordPreUnlockAuditEvent(activeVaultId, {
            eventType: 'snapshot_restored',
            severity: 'warning',
            source: 'desktop',
            metadata: { restoreMode: 'overwrite_active' },
          });

          lockCurrentVault('snapshot_restored');
          notifyRendererVaultLocked(activeVaultId, 'snapshot_restored');

          logger.info('Active vault overwritten from snapshot', {
            vaultId: activeVaultId,
            preRestoreSnapshot: basename(preRestoreSnapshot.filePath),
          });

          return {
            success: true,
            data: {
              mode: 'overwrite_active',
              vaultId: activeVaultId,
              vaultName: activeVault.name,
              preRestoreSnapshotPath: preRestoreSnapshot.filePath,
              requiresUnlock: true,
            },
          };
        } catch (restoreError) {
          // Best-effort rollback of database and auth files.
          try {
            if (rollbackDbPath && existsSync(rollbackDbPath)) {
              atomicWriteFile(dbPath, readFileSync(rollbackDbPath));
            }
            if (rollbackAuthPath && existsSync(rollbackAuthPath)) {
              mkdirSync(dirname(authPath), { recursive: true });
              atomicWriteFile(authPath, readFileSync(rollbackAuthPath));
            }
          } catch (rollbackError) {
            logger.error('Failed to roll back vault files after restore error', {
              vaultId: activeVaultId,
              cause: rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
            });
          }
          logger.error('Failed to overwrite active vault from snapshot', {
            vaultId: activeVaultId,
            cause: restoreError instanceof Error ? restoreError.message : String(restoreError),
          });
          // The database was already closed for the swap; reset the session
          // to a clean locked state so the user can unlock again.
          try {
            lockCurrentVault('manual');
            notifyRendererVaultLocked(activeVaultId, 'manual');
          } catch {
            // Best-effort session reset
          }
          return {
            success: false,
            error:
              restoreError instanceof Error
                ? `Restore failed; previous vault files were rolled back: ${restoreError.message}`
                : 'Restore failed; previous vault files were rolled back.',
          };
        } finally {
          if (tempDir) {
            try {
              rmSync(tempDir, { recursive: true, force: true });
            } catch {
              // Best-effort temp cleanup
            }
          }
        }
      } catch (error) {
        logger.error('Failed to restore vault snapshot', {
          cause: error instanceof Error ? error.message : String(error),
        });
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error restoring snapshot',
        };
      }
    },
  );

  /**
   * Opens a directory picker for the custom auto-backup folder.
   * Returns `{ directoryPath }`, or `null` data when cancelled.
   */
  ipcMain.handle(IPC_CHANNELS.BACKUP_SELECT_DIRECTORY, async () => {
    try {
      const win = BrowserWindow.getFocusedWindow();
      if (!win) {
        return { success: false, error: 'No active window.' };
      }

      const result = await dialog.showOpenDialog(win, {
        properties: ['openDirectory', 'createDirectory'],
        title: 'Select Auto-Backup Folder',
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
}
