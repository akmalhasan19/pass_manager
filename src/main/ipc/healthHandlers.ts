import { ipcMain } from 'electron';
import { IPC_CHANNELS } from '../../shared/ipcChannels';
import { ItemRepository } from '../database/repositories/ItemRepository';
import { isDatabaseOpen } from '../database/connection';
import { getMasterKey } from './authHandlers';
import { decryptString } from '../crypto/encryption';
import { analyzeHealth } from '../crypto/passwordHealth';
import { secureClearString } from '../../shared/secureMemory';
import { checkVaultBreaches, HIBP_NETWORK_UNAVAILABLE } from '../services/hibpService';

const itemRepo = new ItemRepository();

let breachCheckInProgress = false;

export function registerHealthHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.HEALTH_ANALYZE, (_event, { oldDays }: { oldDays?: number } = {}) => {
    try {
      if (!isDatabaseOpen()) {
        return { success: false, error: 'Database is not open.' };
      }

      const key = getMasterKey();
      if (!key) {
        return { success: false, error: 'No master key available. Unlock first.' };
      }

      const items = itemRepo.getAll();
      const passwords = new Map<string, string>();

      for (const item of items) {
        if (item.passwordEncrypted) {
          try {
            const passwordBuf = Buffer.from(item.passwordEncrypted);
            const decrypted = decryptString(passwordBuf, key);
            passwords.set(item.id, decrypted);
          } catch {
            // Skip items that can't be decrypted
          }
        }
      }

      const report = analyzeHealth(items, passwords, { oldDays });

      // SECURITY: Clear passwords map to release references to plaintext strings.
      // JavaScript strings are immutable, so we cannot guarantee complete memory wipe,
      // but clearing the map ensures no references are held longer than necessary.
      for (const [, value] of passwords) {
        secureClearString(value);
      }
      passwords.clear();

      return { success: true, data: report };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  });

  ipcMain.handle(IPC_CHANNELS.HEALTH_CHECK_BREACHES, async (event) => {
    if (breachCheckInProgress) {
      return { success: false, error: 'Breach check already in progress.' };
    }

    breachCheckInProgress = true;
    try {
      if (!isDatabaseOpen()) {
        return { success: false, error: 'Database is not open.' };
      }

      const key = getMasterKey();
      if (!key) {
        return { success: false, error: 'No master key available. Unlock first.' };
      }

      const items = itemRepo.getAll();

      const report = await checkVaultBreaches(items, key, (progress) => {
        try {
          if (!event.sender.isDestroyed()) {
            event.sender.send(IPC_CHANNELS.HEALTH_BREACH_PROGRESS, progress);
          }
        } catch {
          // Renderer window may have closed mid-check; the audit result is
          // still returned to the original caller via the invoke response.
        }
      });

      return { success: true, data: report };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      if (message === HIBP_NETWORK_UNAVAILABLE) {
        return { success: false, error: HIBP_NETWORK_UNAVAILABLE };
      }
      return { success: false, error: message };
    } finally {
      breachCheckInProgress = false;
    }
  });
}
