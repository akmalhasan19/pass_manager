import { ipcMain } from 'electron';
import { IPC_CHANNELS } from '../../shared/ipcChannels';
import { OTP_BATCH_MAX_ITEMS, OTP_DEFAULTS } from '../../shared/constants';
import { assertValidId } from '../../shared/sqlSafety';
import { generateTOTP, getRemainingSeconds, detectClockDrift } from '../services/totpService';
import { secureClear, secureClearString } from '../../shared/secureMemory';
import type { AuthenticatorItemSummary, BatchOtpCodeEntry, TotpConfig } from '../../shared/types';
import { ItemRepository } from '../database/repositories/ItemRepository';
import { isDatabaseOpen, getDatabase } from '../database/connection';
import { getMasterKey } from './authHandlers';
import { decryptString } from '../crypto/encryption';

const itemRepo = new ItemRepository();

/**
 * Register OTP-related IPC handlers.
 *
 * SECURITY: OTP secrets are decrypted ONLY within this handler scope.
 * The plaintext secret is never sent to the renderer process.
 * All decrypted buffers are wiped immediately after use.
 */
export function registerOtpHandlers(): void {
  /**
   * OTP_GENERATE: Generate a TOTP code for a given item.
   *
   * The secret is decrypted, used to generate the code, then wiped.
   * Only the code string and remaining seconds are returned to the renderer.
   */
  ipcMain.handle(IPC_CHANNELS.OTP_GENERATE, (_event, { itemId }: { itemId: string }) => {
    try {
      if (!isDatabaseOpen()) {
        return { success: false, error: 'Database is not open.' };
      }

      const key = getMasterKey();
      if (!key) {
        return { success: false, error: 'No master key available. Unlock first.' };
      }

      const item = itemRepo.getById(itemId);
      if (!item) {
        return { success: false, error: 'Item not found.' };
      }

      if (!item.otpSecretEncrypted) {
        return { success: false, error: 'Item does not have OTP configured.' };
      }

      // SECURITY: Decrypt secret into a temporary Buffer
      const secretBuf = Buffer.from(item.otpSecretEncrypted);
      let secret: string;
      try {
        secret = decryptString(secretBuf, key);
      } catch {
        secureClear(secretBuf);
        return { success: false, error: 'Failed to decrypt OTP secret.' };
      } finally {
        // SECURITY: Wipe the encrypted buffer copy
        secureClear(secretBuf);
      }

      // Build the config from DB columns (not from any cached plaintext)
      const config: TotpConfig = {
        secret,
        period: item.otpPeriod,
        digits: item.otpDigits,
        algorithm: item.otpAlgorithm,
      };

      const code = generateTOTP(secret, config);
      const remaining = getRemainingSeconds(config);

      // SECURITY: Wipe the plaintext secret from memory.
      // V8 strings are immutable, but we drop the reference to allow GC.
      secureClearString(secret);

      return { success: true, data: { code, remaining } };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  });

  /**
   * OTP_GET_CONFIG: Retrieve the OTP configuration for an item.
   *
   * Used by OtpSection in edit mode to populate the form fields.
   * The secret is included only transiently — the renderer must not
   * persist it in any state management store.
   */
  ipcMain.handle(IPC_CHANNELS.OTP_GET_CONFIG, (_event, { itemId }: { itemId: string }) => {
    try {
      if (!isDatabaseOpen()) {
        return { success: false, error: 'Database is not open.' };
      }

      const key = getMasterKey();
      if (!key) {
        return { success: false, error: 'No master key available. Unlock first.' };
      }

      const item = itemRepo.getById(itemId);
      if (!item) {
        return { success: false, error: 'Item not found.' };
      }

      if (!item.otpSecretEncrypted) {
        return { success: true, data: null };
      }

      // SECURITY: Decrypt secret into a temporary Buffer
      const secretBuf = Buffer.from(item.otpSecretEncrypted);
      let secret: string;
      try {
        secret = decryptString(secretBuf, key);
      } catch {
        secureClear(secretBuf);
        return { success: false, error: 'Failed to decrypt OTP secret.' };
      } finally {
        // SECURITY: Wipe the encrypted buffer copy
        secureClear(secretBuf);
      }

      const config: TotpConfig = {
        secret,
        period: item.otpPeriod,
        digits: item.otpDigits,
        algorithm: item.otpAlgorithm,
      };

      // SECURITY: The secret string is returned to the renderer for edit mode.
      // The renderer MUST NOT store it in Zustand or any persistent state.
      // It should be held only in React component state and cleared on unmount.
      return { success: true, data: config };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  });

  /**
   * OTP_CHECK_TIME_SYNC: Check for system clock drift.
   *
   * TOTP codes rely on accurate system time. This handler checks whether
   * the system clock has shifted significantly since the last check.
   *
   * No network request is made — the check is purely heuristic using
   * Date.now() comparisons within the process lifetime.
   *
   * Returns a warning object if drift is detected, or null if the clock
   * appears stable.
   */
  ipcMain.handle(IPC_CHANNELS.OTP_CHECK_TIME_SYNC, () => {
    try {
      // Use default period of 30 seconds for drift severity check.
      // The period is not critical here since we're just checking
      // for general clock instability.
      const result = detectClockDrift(30);
      return { success: true, data: result };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  });

  /**
   * OTP_LIST_CONFIGURED: List every item that has a TOTP secret configured.
   *
   * SECURITY: Only display metadata and non-sensitive TOTP configuration
   * (period/digits/algorithm) are returned. The `otp_secret` column is never
   * selected or decrypted in this handler, so it can never leak to the
   * renderer.
   */
  ipcMain.handle(IPC_CHANNELS.OTP_LIST_CONFIGURED, () => {
    try {
      if (!isDatabaseOpen()) {
        return { success: false, error: 'Database is not open.' };
      }
      const db = getDatabase();
      if (!db) {
        return { success: false, error: 'Database is not open.' };
      }

      const stmt = db.prepare(
        `SELECT items.id AS item_id,
                items.folder_id AS folder_id,
                COALESCE(folders.name, '') AS folder_name,
                items.title AS title,
                items.username AS username,
                items.url AS url,
                items.emoji AS emoji,
                items.is_favorite AS is_favorite,
                items.updated_at AS updated_at,
                items.otp_period AS otp_period,
                items.otp_digits AS otp_digits,
                items.otp_algorithm AS otp_algorithm
         FROM items
         LEFT JOIN folders ON folders.id = items.folder_id
         WHERE items.otp_secret IS NOT NULL
         ORDER BY items.title COLLATE NOCASE ASC`,
      );

      const data: AuthenticatorItemSummary[] = [];
      try {
        while (stmt.step()) {
          const row = stmt.getAsObject() as Record<string, unknown>;
          data.push({
            itemId: String(row.item_id),
            folderId: (row.folder_id as string) ?? '',
            folderName: (row.folder_name as string) ?? '',
            title: (row.title as string) ?? '',
            username: (row.username as string) ?? '',
            url: (row.url as string) ?? '',
            emoji: (row.emoji as string) ?? null,
            isFavorite: Number(row.is_favorite) === 1,
            updatedAt: Number(row.updated_at) || 0,
            otpPeriod: Number(row.otp_period) || OTP_DEFAULTS.PERIOD,
            otpDigits: Number(row.otp_digits) || OTP_DEFAULTS.DIGITS,
            otpAlgorithm: (row.otp_algorithm as string) || OTP_DEFAULTS.ALGORITHM,
          });
        }
      } finally {
        stmt.free();
      }

      return { success: true, data };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  });

  /**
   * OTP_GENERATE_BATCH: Generate TOTP codes for many items in one IPC call.
   *
   * SECURITY:
   * - Rejects batches larger than OTP_BATCH_MAX_ITEMS (100) and validates
   *   every item ID before touching the database.
   * - Each secret is decrypted inside the per-item iteration and both the
   *   encrypted buffer copy and the plaintext string are wiped in `finally`.
   * - Items without OTP configured (or missing items) are silently skipped.
   */
  ipcMain.handle(IPC_CHANNELS.OTP_GENERATE_BATCH, (_event, payload: unknown) => {
    try {
      if (!isDatabaseOpen()) {
        return { success: false, error: 'Database is not open.' };
      }

      const key = getMasterKey();
      if (!key) {
        return { success: false, error: 'No master key available. Unlock first.' };
      }

      const itemIds =
        payload && typeof payload === 'object' && 'itemIds' in payload
          ? (payload as { itemIds: unknown }).itemIds
          : null;

      if (!Array.isArray(itemIds)) {
        return { success: false, error: 'Item IDs must be an array.' };
      }
      if (itemIds.length > OTP_BATCH_MAX_ITEMS) {
        return {
          success: false,
          error: `At most ${OTP_BATCH_MAX_ITEMS} item IDs can be requested at once.`,
        };
      }

      const ids: string[] = [];
      const seen = new Set<string>();
      for (const raw of itemIds) {
        if (typeof raw !== 'string') {
          return { success: false, error: 'Item IDs must be strings.' };
        }
        try {
          assertValidId(raw, 'item');
        } catch (error) {
          return {
            success: false,
            error: error instanceof Error ? error.message : 'Invalid item ID.',
          };
        }
        if (!seen.has(raw)) {
          seen.add(raw);
          ids.push(raw);
        }
      }

      const data: BatchOtpCodeEntry[] = [];
      for (const itemId of ids) {
        const item = itemRepo.getById(itemId);
        if (!item || !item.otpSecretEncrypted) {
          continue;
        }

        // SECURITY: Decrypt secret into a temporary Buffer, use it, then wipe
        // both the buffer copy and the plaintext string in `finally`.
        const secretBuf = Buffer.from(item.otpSecretEncrypted as unknown as ArrayBuffer);
        let secret: string = '';
        try {
          secret = decryptString(secretBuf, key);
          const config: TotpConfig = {
            secret,
            period: item.otpPeriod || OTP_DEFAULTS.PERIOD,
            digits: item.otpDigits || OTP_DEFAULTS.DIGITS,
            algorithm: item.otpAlgorithm || OTP_DEFAULTS.ALGORITHM,
          };
          const code = generateTOTP(secret, config);
          const remaining = getRemainingSeconds(config);
          data.push({ itemId, code, remaining, period: config.period });
        } catch {
          // Skip items whose secret cannot be decrypted; never fail the batch.
        } finally {
          secureClear(secretBuf);
          secret = secureClearString(secret);
        }
      }

      return { success: true, data };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  });
}
