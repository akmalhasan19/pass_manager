/**
 * IPC Handlers for Browser Extension Integration
 *
 * Provides the main-process side of the extension wizard/setup flow:
 * - Query native-messaging host installation status per browser
 * - Install / uninstall host manifests
 * - Open store download pages for Chrome / Firefox / Edge
 *
 * @module ipc/extensionHandlers
 */

import { ipcMain, shell } from 'electron';
import { IPC_CHANNELS } from '../../shared/ipcChannels';
import {
  getNativeHostStatus,
  installNativeHost,
  uninstallNativeHost,
} from '../native-host/installer';
import {
  approvePendingPairing,
  listTrustedClients,
  rejectPendingPairing,
  revokeTrustedClient,
} from '../services/extensionTrustService';
import {
  recordAuditEvent,
  recordPreUnlockAuditEvent,
  type RecordAuditEventInput,
} from '../services/auditLogService';
import { getActiveAuthVaultId } from './authHandlers';
import { logger } from '../../shared/logger';

/**
 * Catat event audit trust/pairing extension. Bila vault sedang terbuka,
 * event langsung tersimpan di database; bila terkunci, event di-buffer ke
 * antrean pre-unlock agar di-flush saat vault dibuka.
 */
function recordExtensionTrustAudit(input: RecordAuditEventInput): void {
  try {
    const recorded = recordAuditEvent(input);
    if (recorded) return;
    const vaultId = getActiveAuthVaultId();
    if (vaultId) {
      recordPreUnlockAuditEvent(vaultId, input);
    }
  } catch {
    // Audit bersifat best-effort dan tidak boleh menggagalkan operasi utama.
  }
}

/** Placeholder extension IDs for each browser store.
 *  Replace with real store IDs once published. */
const EXTENSION_ID_CHROME = 'your-chrome-extension-id';
const EXTENSION_ID_FIREFOX = 'securepass-manager@securepass-manager.org';

const CHROME_STORE_URL = `https://chrome.google.com/webstore/detail/${EXTENSION_ID_CHROME}`;
const FIREFOX_STORE_URL = `https://addons.mozilla.org/en-US/firefox/addon/securepass-manager/`;
const EDGE_STORE_URL = `https://microsoftedge.microsoft.com/addons/detail/securepass-manager`;

export function registerExtensionHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.EXTENSION_GET_STATUS, async () => {
    try {
      const status = getNativeHostStatus({ browsers: ['chrome', 'firefox', 'edge'] });
      return { success: true, data: status };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('Extension get status failed', { error: message });
      return { success: false, error: message };
    }
  });

  ipcMain.handle(
    IPC_CHANNELS.EXTENSION_INSTALL_HOST,
    async (_event, { allowedExtensionIds }: { allowedExtensionIds?: string[] } = {}) => {
      try {
        const result = installNativeHost({
          allowedExtensionIds: allowedExtensionIds ?? [EXTENSION_ID_CHROME, EXTENSION_ID_FIREFOX],
        });
        return { success: result.allSucceeded, data: result };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.error('Extension install host failed', { error: message });
        return { success: false, error: message };
      }
    },
  );

  ipcMain.handle(IPC_CHANNELS.EXTENSION_UNINSTALL_HOST, async () => {
    try {
      const result = uninstallNativeHost();
      return { success: result.allSucceeded, data: result };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('Extension uninstall host failed', { error: message });
      return { success: false, error: message };
    }
  });

  ipcMain.handle(
    IPC_CHANNELS.EXTENSION_OPEN_STORE,
    async (_event, { browser }: { browser: 'chrome' | 'firefox' | 'edge' }) => {
      try {
        const url =
          browser === 'chrome'
            ? CHROME_STORE_URL
            : browser === 'firefox'
              ? FIREFOX_STORE_URL
              : EDGE_STORE_URL;
        await shell.openExternal(url);
        return { success: true };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.error('Extension open store failed', { error: message });
        return { success: false, error: message };
      }
    },
  );

  ipcMain.handle(IPC_CHANNELS.EXTENSION_LIST_TRUSTED, async () => {
    try {
      return { success: true, data: listTrustedClients() };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('Extension list trusted failed', { error: message });
      return { success: false, error: message };
    }
  });

  ipcMain.handle(
    IPC_CHANNELS.EXTENSION_REVOKE_TRUSTED,
    async (_event, payload: { clientId?: unknown } = {}) => {
      try {
        const clientId = typeof payload?.clientId === 'string' ? payload.clientId.trim() : '';
        if (!clientId) {
          return { success: false, error: 'Invalid client ID' };
        }
        const removed = revokeTrustedClient(clientId);
        if (!removed) {
          return { success: false, error: 'Trusted client not found' };
        }
        recordExtensionTrustAudit({
          eventType: 'extension_revoked',
          severity: 'warning',
          source: 'extension',
          metadata: {
            clientLabel: removed.label,
            browser: removed.browser,
            keyFingerprint: removed.keyFingerprint,
          },
        });
        return { success: true, data: removed };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.error('Extension revoke trusted failed', { error: message });
        return { success: false, error: message };
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.EXTENSION_APPROVE_PAIRING,
    async (_event, payload: { pairingId?: unknown; label?: unknown } = {}) => {
      try {
        const pairingId = typeof payload?.pairingId === 'string' ? payload.pairingId.trim() : '';
        if (!pairingId) {
          return { success: false, error: 'Invalid pairing ID' };
        }
        const label = typeof payload?.label === 'string' ? payload.label : '';
        const result = approvePendingPairing(pairingId, label);
        if (!result.ok) {
          return { success: false, error: result.error };
        }
        recordExtensionTrustAudit({
          eventType: 'extension_paired',
          severity: 'info',
          source: 'extension',
          metadata: {
            clientLabel: result.client.label,
            browser: result.client.browser,
            keyFingerprint: result.client.keyFingerprint,
          },
        });
        return { success: true, data: result.client };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.error('Extension approve pairing failed', { error: message });
        return { success: false, error: message };
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.EXTENSION_REJECT_PAIRING,
    async (_event, payload: { pairingId?: unknown } = {}) => {
      try {
        const pairingId = typeof payload?.pairingId === 'string' ? payload.pairingId.trim() : '';
        if (!pairingId) {
          return { success: false, error: 'Invalid pairing ID' };
        }
        const result = rejectPendingPairing(pairingId, 'rejected');
        if (!result.ok) {
          return { success: false, error: result.error };
        }
        recordExtensionTrustAudit({
          eventType: 'extension_pairing_rejected',
          severity: 'warning',
          source: 'extension',
          metadata: {
            clientLabel: result.request.suggestedLabel,
            browser: result.request.browser,
            keyFingerprint: result.request.keyFingerprint,
          },
        });
        return { success: true };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.error('Extension reject pairing failed', { error: message });
        return { success: false, error: message };
      }
    },
  );
}
