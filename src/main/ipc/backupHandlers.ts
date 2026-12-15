import { ipcMain, dialog, BrowserWindow } from 'electron';
import { IPC_CHANNELS } from '../../shared/ipcChannels';
import type { AutoBackupSnapshotInfo } from '../../shared/types';
import { getActiveAuthVaultId } from './authHandlers';
import { isDatabaseOpen, saveDatabase } from '../database/connection';
import {
  createVaultSnapshot,
  deleteVaultSnapshot,
  getAutoBackupSettingsFromDb,
  listVaultSnapshots,
  pruneOldSnapshots,
} from '../services/autoBackupService';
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
