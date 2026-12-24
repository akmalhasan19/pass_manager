/**
 * IPC handlers for Built-in Zero-Knowledge WebDAV Sync (v0.17.0 Fase 3).
 *
 * All inputs are strictly validated; responses follow the project-wide
 * `IpcResult` envelope. Status updates are pushed to every live renderer via
 * `WEBDAV_STATUS_CHANGED` with an `isDestroyed()` guard.
 */

import { BrowserWindow, ipcMain } from 'electron';
import { IPC_CHANNELS } from '../../shared/ipcChannels';
import type {
  SmartMergeCommitPayload,
  WebDavConflictResolution,
  WebDavStatusEvent,
  WebDavSyncConfigInput,
  WebDavSyncResult,
} from '../../shared/types';
import { logger } from '../../shared/logger';
import { getActiveAuthVaultId, getMasterKey } from './authHandlers';
import { recordAuditEvent } from '../services/auditLogService';
import {
  WebDavSyncError,
  clearWebDavConfig,
  configureWebDavSessionProvider,
  getWebDavConfig,
  resolveWebDavConflict,
  saveWebDavConfig,
  scheduleAutoSyncAfterSave,
  setWebDavStatusListener,
  syncVaultNow,
  testWebDavConnection,
} from '../services/webdavSyncService';
import { WebDavError, getWebDavRemoteHost } from '../services/webdavClient';
import { setPostSaveHook } from '../database/connection';

const SAFE_VAULT_ID = /^[A-Za-z0-9_-]{1,128}$/;

function resolveVaultId(input: unknown): string | null {
  if (input === undefined || input === null) {
    return getActiveAuthVaultId();
  }
  if (typeof input !== 'string' || !SAFE_VAULT_ID.test(input)) {
    return null;
  }
  return input;
}

function resolveActiveSession(): { vaultId: string; dek: Buffer } | null {
  const vaultId = getActiveAuthVaultId();
  const dek = getMasterKey();
  if (!vaultId || !SAFE_VAULT_ID.test(vaultId) || !dek || dek.length !== 32) {
    return null;
  }
  return { vaultId, dek };
}

function toSafeErrorMessage(error: unknown): string {
  if (error instanceof WebDavSyncError || error instanceof WebDavError) {
    return error.message;
  }
  return 'WebDAV operation failed.';
}

function broadcastStatus(event: WebDavStatusEvent): void {
  try {
    const windows = BrowserWindow?.getAllWindows?.() ?? [];
    for (const win of windows) {
      if (!win || win.isDestroyed?.()) continue;
      try {
        win.webContents?.send?.(IPC_CHANNELS.WEBDAV_STATUS_CHANGED, event);
      } catch {
        // A closing window must not break sync.
      }
    }
  } catch {
    // Status push is best-effort.
  }
}

function normalizeResolutionInput(raw: unknown): WebDavConflictResolution | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const strategy = record.strategy;
  if (strategy === 'keep_local' || strategy === 'keep_remote') {
    return { strategy };
  }
  if (strategy === 'smart_merge') {
    const mergeChoices = record.mergeChoices;
    if (mergeChoices === undefined) {
      return { strategy: 'smart_merge' };
    }
    if (!mergeChoices || typeof mergeChoices !== 'object' || Array.isArray(mergeChoices)) {
      return null;
    }
    return {
      strategy: 'smart_merge',
      mergeChoices: mergeChoices as SmartMergeCommitPayload,
    };
  }
  return null;
}

export function registerWebDavHandlers(): void {
  // Wire lazy session lookups + debounced auto-sync after successful saves.
  configureWebDavSessionProvider({
    getActiveVaultId: getActiveAuthVaultId,
    getMasterKey,
  });
  setPostSaveHook((vaultId) => {
    scheduleAutoSyncAfterSave(vaultId);
  });
  setWebDavStatusListener(broadcastStatus);

  ipcMain.handle(IPC_CHANNELS.WEBDAV_GET_CONFIG, (_event, params?: { vaultId?: string }) => {
    try {
      const targetVaultId = resolveVaultId(params?.vaultId);
      if (!targetVaultId) {
        return { success: false, error: 'Invalid vault identifier.' };
      }
      const config = getWebDavConfig(targetVaultId);
      return { success: true, data: config };
    } catch (error) {
      return { success: false, error: toSafeErrorMessage(error) };
    }
  });

  ipcMain.handle(
    IPC_CHANNELS.WEBDAV_SAVE_CONFIG,
    (_event, params?: { vaultId?: string; config?: WebDavSyncConfigInput }) => {
      try {
        const targetVaultId = resolveVaultId(params?.vaultId);
        if (!targetVaultId) {
          return { success: false, error: 'Invalid vault identifier.' };
        }
        if (!params?.config || typeof params.config !== 'object') {
          return { success: false, error: 'WebDAV configuration is required.' };
        }
        const activeDek = getMasterKey();
        const saved = saveWebDavConfig(targetVaultId, params.config, activeDek);
        recordAuditEvent({
          eventType: 'webdav_config_updated',
          severity: 'info',
          source: 'desktop',
          metadata: {
            remoteHost: getWebDavRemoteHost(saved.serverUrl),
            syncOutcome: saved.enabled ? 'enabled' : 'disabled',
            attachmentCount: 0,
          },
        });
        return { success: true, data: saved };
      } catch (error) {
        return { success: false, error: toSafeErrorMessage(error) };
      }
    },
  );

  ipcMain.handle(IPC_CHANNELS.WEBDAV_CLEAR_CONFIG, (_event, params?: { vaultId?: string }) => {
    try {
      const targetVaultId = resolveVaultId(params?.vaultId);
      if (!targetVaultId) {
        return { success: false, error: 'Invalid vault identifier.' };
      }
      const cleared = clearWebDavConfig(targetVaultId);
      return { success: true, data: { cleared } };
    } catch (error) {
      return { success: false, error: toSafeErrorMessage(error) };
    }
  });

  ipcMain.handle(
    IPC_CHANNELS.WEBDAV_TEST_CONNECTION,
    async (_event, params?: { vaultId?: string; config?: WebDavSyncConfigInput }) => {
      try {
        const targetVaultId = resolveVaultId(params?.vaultId);
        if (!targetVaultId) {
          return { success: false, error: 'Invalid vault identifier.' };
        }
        if (!params?.config || typeof params.config !== 'object') {
          return { success: false, error: 'WebDAV configuration is required.' };
        }
        const activeDek = getMasterKey();
        const result = await testWebDavConnection(targetVaultId, params.config, activeDek);
        return { success: true, data: result };
      } catch (error) {
        return { success: false, error: toSafeErrorMessage(error) };
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.WEBDAV_SYNC_NOW,
    async (
      _event,
      params?: { vaultId?: string },
    ): Promise<{
      success: boolean;
      data?: WebDavSyncResult;
      error?: string;
    }> => {
      const session = resolveActiveSession();
      if (!session) {
        return { success: false, error: 'Unlock a vault before syncing.' };
      }
      const requested = resolveVaultId(params?.vaultId);
      if (!requested) {
        return { success: false, error: 'Invalid vault identifier.' };
      }
      if (requested !== session.vaultId) {
        return { success: false, error: 'Only the active unlocked vault can be synced.' };
      }
      try {
        const result = await syncVaultNow(session.vaultId, session.dek);
        return { success: true, data: result };
      } catch (error) {
        const message = toSafeErrorMessage(error);
        logger.warn('WebDAV sync request failed', {
          vaultId: session.vaultId,
          code:
            error instanceof WebDavSyncError || error instanceof WebDavError
              ? error.code
              : 'SYNC_ERROR',
        });
        return { success: false, error: message };
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.WEBDAV_RESOLVE_CONFLICT,
    async (_event, params?: { resolution?: unknown }) => {
      const session = resolveActiveSession();
      if (!session) {
        return { success: false, error: 'Unlock a vault before resolving conflicts.' };
      }
      const resolution = normalizeResolutionInput(params?.resolution);
      if (!resolution) {
        return { success: false, error: 'Invalid conflict resolution request.' };
      }
      try {
        const result = await resolveWebDavConflict(session.vaultId, session.dek, resolution);
        return { success: true, data: result };
      } catch (error) {
        const message = toSafeErrorMessage(error);
        logger.warn('WebDAV conflict resolution request failed', {
          vaultId: session.vaultId,
          code:
            error instanceof WebDavSyncError || error instanceof WebDavError
              ? error.code
              : 'SYNC_ERROR',
        });
        return { success: false, error: message };
      }
    },
  );
}
