/**
 * Live External Sync Watcher (v0.6.0)
 *
 * Watches the parent directory of an open portable vault's `vault.db` so
 * cloud-sync clients (OneDrive, Dropbox, Google Drive, Syncthing) that
 * replace the file via atomic rename are detected reliably on every OS.
 *
 * Anti-false-positive guards:
 *  - Only events for `basename(dbPath)` are considered.
 *  - Self-writes from `connection.ts` are ignored during the grace window
 *    and when the on-disk SHA-256 matches the last known hash.
 *  - Bursts are debounced (`SYNC_WATCHER.DEBOUNCE_MS`).
 *  - Files without a valid `SPDB` header (partial writes) are ignored.
 *
 * The watcher never reads or exports database contents to the renderer.
 * It only pushes metadata (`VaultExternalChangeInfo`) to the renderer.
 */

import { existsSync, readFileSync, statSync, watch, type FSWatcher } from 'node:fs';
import { basename, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { BrowserWindow } from 'electron';
import { DB_ENVELOPE, SYNC_WATCHER } from '../../shared/constants';
import { IPC_CHANNELS } from '../../shared/ipcChannels';
import type { VaultExternalChangeInfo } from '../../shared/types';
import { logger } from '../../shared/logger';
import { getVaultById } from '../file-system/vaultRegistry';
import {
  getLastKnownFileHash,
  getSelfWriteGraceUntil,
  isSelfWriteInProgress,
} from '../database/connection';

let watcher: FSWatcher | null = null;
let watchedVaultId: string | null = null;
let watchedDbPath: string | null = null;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let lastNotifiedHash: string | null = null;

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function hasValidSpdbHeader(buffer: Buffer): boolean {
  const magic = Buffer.from(DB_ENVELOPE.MAGIC, 'utf-8');
  return buffer.length >= magic.length && buffer.subarray(0, magic.length).equals(magic);
}

function clearDebounceTimer(): void {
  if (debounceTimer !== null) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
}

function notifyRenderer(info: VaultExternalChangeInfo): void {
  try {
    for (const win of BrowserWindow?.getAllWindows?.() ?? []) {
      win?.webContents?.send(IPC_CHANNELS.VAULT_EXTERNAL_CHANGE_DETECTED, info);
    }
  } catch {
    // Renderer notification is best-effort.
  }
}

function checkForExternalChange(): void {
  const vaultId = watchedVaultId;
  const dbPath = watchedDbPath;
  if (!vaultId || !dbPath) {
    return;
  }

  if (isSelfWriteInProgress() || Date.now() < getSelfWriteGraceUntil()) {
    return;
  }

  if (!existsSync(dbPath)) {
    return;
  }

  let fileBuffer: Buffer;
  let diskModifiedAt: number;
  try {
    fileBuffer = readFileSync(dbPath);
    diskModifiedAt = statSync(dbPath).mtimeMs;
  } catch {
    return;
  }

  // Reject partial writes: the file must start with the SPDB envelope magic.
  if (!hasValidSpdbHeader(fileBuffer)) {
    return;
  }

  const diskHash = sha256Hex(fileBuffer);
  if (diskHash === getLastKnownFileHash() || diskHash === lastNotifiedHash) {
    return;
  }

  lastNotifiedHash = diskHash;
  const info: VaultExternalChangeInfo = {
    vaultId,
    vaultName: getVaultById(vaultId)?.name ?? vaultId,
    databasePath: dbPath,
    detectedAt: Date.now(),
    diskModifiedAt,
  };
  notifyRenderer(info);
  logger.info('External vault change detected', { vaultId, databasePath: dbPath });
}

function scheduleCheck(): void {
  clearDebounceTimer();
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    checkForExternalChange();
  }, SYNC_WATCHER.DEBOUNCE_MS);
}

/**
 * Starts watching the directory that contains `dbPath` for external changes
 * to the database file. Any previous watcher is stopped first.
 */
export function startVaultSyncWatcher(vaultId: string, dbPath: string): void {
  stopVaultSyncWatcher();

  const directory = dirname(dbPath);
  const targetName = basename(dbPath);
  if (!existsSync(directory)) {
    return;
  }

  watchedVaultId = vaultId;
  watchedDbPath = dbPath;
  lastNotifiedHash = null;

  try {
    watcher = watch(directory, (_eventType, filename) => {
      if (filename !== null && filename !== undefined) {
        const changedName = filename.toString();
        if (changedName !== targetName) {
          return;
        }
      }
      scheduleCheck();
    });
    watcher.on('error', (error) => {
      logger.warn('Vault sync watcher error', {
        vaultId,
        cause: error instanceof Error ? error.message : String(error),
      });
      stopVaultSyncWatcher();
    });
  } catch (error) {
    watcher = null;
    watchedVaultId = null;
    watchedDbPath = null;
    logger.warn('Failed to start vault sync watcher', {
      vaultId,
      cause: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Stops the active watcher and releases its file handle. */
export function stopVaultSyncWatcher(): void {
  clearDebounceTimer();
  if (watcher) {
    try {
      watcher.close();
    } catch {
      // Best-effort close.
    }
    watcher = null;
  }
  watchedVaultId = null;
  watchedDbPath = null;
  lastNotifiedHash = null;
}

/** True when a watcher handle is currently open. */
export function isVaultSyncWatcherRunning(): boolean {
  return watcher !== null;
}

/** Vault ID currently watched, or null. */
export function getWatchedVaultId(): string | null {
  return watchedVaultId;
}
