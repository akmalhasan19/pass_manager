import { ipcMain } from 'electron';
import { IPC_CHANNELS } from '../../shared/ipcChannels';
import { ItemRepository } from '../database/repositories/ItemRepository';
import { CustomFieldRepository } from '../database/repositories/CustomFieldRepository';
import { isDatabaseOpen } from '../database/connection';
import { getMasterKey } from './authHandlers';
import { decryptString } from '../crypto/encryption';
import {
  analyzeHealth,
  isExpiryFieldCandidate,
  type DecryptedExpiryFieldInput,
} from '../crypto/passwordHealth';
import { secureClear, secureClearString } from '../../shared/secureMemory';
import { checkVaultBreaches, HIBP_NETWORK_UNAVAILABLE } from '../services/hibpService';

const itemRepo = new ItemRepository();
const customFieldRepo = new CustomFieldRepository();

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
      const customDateFields: DecryptedExpiryFieldInput[] = [];
      const expiryFieldBuffers: Buffer[] = [];

      try {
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

        // v0.9.0 Fase 1: expiry scan terarah — hanya field 'date'/'text' yang
        // dibaca dari DB; baris 'hidden' TIDAK PERNAH disentuh. Di antara
        // kandidat tersebut, hanya yang labelnya kandidat expiry yang didekripsi.
        const candidateFields = customFieldRepo.getAllByFieldTypes(['date', 'text']);
        for (const field of candidateFields) {
          if (!isExpiryFieldCandidate(field.fieldType, field.label)) continue;
          try {
            const valueBuf = Buffer.from(field.valueEncrypted);
            expiryFieldBuffers.push(valueBuf);
            const value = decryptString(valueBuf, key);
            customDateFields.push({ itemId: field.itemId, fieldLabel: field.label, value });
          } catch {
            // Skip fields that can't be decrypted
          }
        }

        const report = analyzeHealth(items, passwords, { oldDays, customDateFields });

        return { success: true, data: report };
      } finally {
        // SECURITY: Wipe sensitive material before leaving scope.
        // JavaScript strings are immutable, so complete memory wipe cannot be
        // guaranteed, but clearing references (and ciphertext buffers) ensures
        // no plaintext is held longer than necessary.
        for (const [, value] of passwords) {
          secureClearString(value);
        }
        passwords.clear();
        for (const field of customDateFields) {
          secureClearString(field.value);
        }
        for (const buf of expiryFieldBuffers) {
          secureClear(buf);
        }
      }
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
