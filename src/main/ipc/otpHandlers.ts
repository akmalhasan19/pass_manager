import { ipcMain } from 'electron';
import { IPC_CHANNELS } from '../../shared/ipcChannels';
import {
  BULK_OTP_EXPORT_CONFIG,
  BULK_OTP_IMPORT_CONFIG,
  MAX_FIELD_LENGTHS,
  OTP_BATCH_MAX_ITEMS,
  OTP_DEFAULTS,
} from '../../shared/constants';
import { assertValidId } from '../../shared/sqlSafety';
import { generateTOTP, getRemainingSeconds, detectClockDrift } from '../services/totpService';
import { secureClear, secureClearString } from '../../shared/secureMemory';
import type {
  AuthenticatorItemSummary,
  BatchOtpCodeEntry,
  BulkOtpExportRequest,
  BulkOtpExportResult,
  BulkOtpExportSkippedEntry,
  BulkOtpImportEntry,
  BulkOtpImportRequest,
  BulkOtpImportResult,
  TotpConfig,
} from '../../shared/types';
import {
  encodeOtpauthMigrationBatches,
  type OtpMigrationExportInput,
} from '../../shared/parseOtpauthMigration';
import { ItemRepository } from '../database/repositories/ItemRepository';
import { FolderRepository } from '../database/repositories/FolderRepository';
import { isDatabaseOpen, getDatabase, saveDatabase } from '../database/connection';
import { getMasterKey, verifyActiveVaultMasterPassword } from './authHandlers';
import { decryptString, encryptString } from '../crypto/encryption';
import { sanitizeField, sanitizeTotpConfig } from '../../shared/validation';
import { upsertIndexedItem } from '../services/searchIndexService';
import { recordAuditEvent } from '../services/auditLogService';

const itemRepo = new ItemRepository();
const folderRepo = new FolderRepository();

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

  /**
   * OTP_BULK_IMPORT: Persist a batch of decoded TOTP accounts transactionally.
   *
   * SECURITY:
   * - Secrets arrive over IPC as Base32 strings and are encrypted under the
   *   active DEK inside this handler scope only.
   * - All mutations run in ONE SQLite transaction; any failure rolls back
   *   the whole batch (no partial imports persisted to disk).
   * - Every entry secret and temporary encryption buffer is wiped in
   *   `finally` (see below), whether the commit succeeded or not.
   * - Nothing sensitive is ever logged — only counts leave this handler.
   */
  ipcMain.handle(IPC_CHANNELS.OTP_BULK_IMPORT, (_event, payload: unknown) => {
    const request = (payload ?? {}) as BulkOtpImportRequest;
    const entries = Array.isArray(request.entries) ? request.entries : [];
    // Collect every buffer that must be wiped before this scope exits.
    const tempBuffers: Buffer[] = [];

    try {
      if (!isDatabaseOpen()) {
        return { success: false, error: 'Database is not open.' };
      }

      const activeDek = getMasterKey();
      if (!activeDek) {
        return { success: false, error: 'No master key available. Unlock first.' };
      }

      if (entries.length < 1 || entries.length > BULK_OTP_IMPORT_CONFIG.MAX_ENTRIES_PER_IMPORT) {
        return {
          success: false,
          error: `Entries must contain between 1 and ${BULK_OTP_IMPORT_CONFIG.MAX_ENTRIES_PER_IMPORT} accounts.`,
        };
      }

      // Resolve the create-mode folder up front (explicit target, else first
      // folder in the tree, else the vault's default root folder).
      let createFolderId: string | null = null;
      if (request.targetFolderId) {
        try {
          assertValidId(request.targetFolderId, 'folder');
        } catch (error) {
          return {
            success: false,
            error: error instanceof Error ? error.message : 'Invalid target folder ID.',
          };
        }
        createFolderId = folderRepo.getById(request.targetFolderId) ? request.targetFolderId : null;
      }
      if (!createFolderId) {
        const tree = folderRepo.getTree();
        createFolderId = tree[0]?.id ?? folderRepo.getFlatList()[0]?.id ?? null;
      }
      if (!createFolderId) {
        return { success: false, error: 'No folder available to create items in.' };
      }

      const result: BulkOtpImportResult = {
        createdCount: 0,
        attachedCount: 0,
        skippedCount: 0,
        errors: [],
      };
      const affectedItemIds: string[] = [];

      const db = getDatabase();
      if (!db) {
        return { success: false, error: 'Database is not open.' };
      }

      db.run('BEGIN TRANSACTION');
      try {
        for (let index = 0; index < entries.length; index++) {
          const entry: BulkOtpImportEntry = entries[index];

          // Sanitize + validate the TOTP config (secret/digits/algorithm).
          const { sanitized: totpConfig, error: totpError } = sanitizeTotpConfig({
            secret: typeof entry.secret === 'string' ? entry.secret : '',
            period: entry.period,
            digits: entry.digits,
            algorithm: entry.algorithm,
          });
          if (totpError) {
            result.skippedCount++;
            result.errors.push({
              index,
              title: typeof entry.title === 'string' ? entry.title : '',
              reason: totpError,
            });
            continue;
          }

          // SECURITY: Encrypt the secret under the active DEK; the resulting
          // buffer is wiped again after the transaction commits.
          const encryptedSecret = encryptString(totpConfig.secret, activeDek);
          tempBuffers.push(encryptedSecret);
          // The sanitized copy is a second string reference to the secret — drop it.
          secureClearString(totpConfig.secret);

          if (entry.mode === 'attach') {
            if (!entry.targetItemId) {
              result.skippedCount++;
              result.errors.push({
                index,
                title: entry.title ?? '',
                reason: 'missing-target-item',
              });
              continue;
            }
            try {
              assertValidId(entry.targetItemId, 'item');
            } catch (error) {
              result.skippedCount++;
              result.errors.push({
                index,
                title: entry.title ?? '',
                reason: error instanceof Error ? error.message : 'invalid-target-item',
              });
              continue;
            }
            if (!itemRepo.getById(entry.targetItemId)) {
              result.skippedCount++;
              result.errors.push({ index, title: entry.title ?? '', reason: 'item-not-found' });
              continue;
            }

            itemRepo.update(entry.targetItemId, {
              otpSecretEncrypted: encryptedSecret as unknown as ArrayBuffer,
              otpPeriod: totpConfig.period,
              otpDigits: totpConfig.digits,
              otpAlgorithm: totpConfig.algorithm,
            });
            affectedItemIds.push(entry.targetItemId);
            result.attachedCount++;
          } else if (entry.mode === 'create') {
            const title = sanitizeField(
              'itemTitle',
              typeof entry.title === 'string' ? entry.title : '',
            ).trim();
            if (!title || title.length > MAX_FIELD_LENGTHS.ITEM_TITLE) {
              result.skippedCount++;
              result.errors.push({ index, title: entry.title ?? '', reason: 'invalid-title' });
              continue;
            }
            const username = sanitizeField(
              'username',
              typeof entry.username === 'string' ? entry.username : '',
            );
            if (username.length > MAX_FIELD_LENGTHS.USERNAME) {
              result.skippedCount++;
              result.errors.push({ index, title, reason: 'invalid-username' });
              continue;
            }
            const url = sanitizeField('url', typeof entry.url === 'string' ? entry.url : '');
            if (url.length > MAX_FIELD_LENGTHS.URL) {
              result.skippedCount++;
              result.errors.push({ index, title, reason: 'invalid-url' });
              continue;
            }

            const created = itemRepo.create(createFolderId, {
              title,
              username,
              url,
              emoji: '🔐',
              otpSecretEncrypted: encryptedSecret as unknown as ArrayBuffer,
              otpPeriod: totpConfig.period,
              otpDigits: totpConfig.digits,
              otpAlgorithm: totpConfig.algorithm,
            });
            affectedItemIds.push(created.id);
            result.createdCount++;
          } else {
            result.skippedCount++;
            result.errors.push({ index, title: entry.title ?? '', reason: 'invalid-mode' });
          }
        }

        db.run('COMMIT');
      } catch (error) {
        try {
          db.run('ROLLBACK');
        } catch {
          // Transaction may already have ended; surface the original error.
        }
        throw error;
      }

      recordAuditEvent({
        eventType: 'bulk_otp_imported',
        severity: 'info',
        source: 'desktop',
        metadata: {
          itemCount: result.createdCount + result.attachedCount,
          skippedCount: result.skippedCount,
        },
      });
      saveDatabase();
      for (const itemId of affectedItemIds) {
        try {
          upsertIndexedItem(itemId, activeDek);
        } catch {
          // Index refresh is best-effort; the committed data is already safe.
        }
      }

      return { success: true, data: result };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    } finally {
      // SECURITY: Wipe sensitive material before leaving scope
      for (const buffer of tempBuffers) {
        secureClear(buffer);
      }
      for (const entry of entries) {
        if (typeof entry?.secret === 'string') {
          secureClearString(entry.secret);
        }
      }
    }
  });

  /**
   * OTP_BULK_EXPORT: Export TOTP accounts as otpauth-migration:// QR batches.
   *
   * SECURITY:
   * - Requires Master Password re-authentication via
   *   verifyActiveVaultMasterPassword() before any OTP secret is decrypted.
   * - Secrets are decrypted transiently and every secret string, decryption
   *   buffer, and the Master Password are wiped in `finally`.
   * - Never logs secrets, URIs, or the Master Password — only counts.
   */
  ipcMain.handle(IPC_CHANNELS.OTP_BULK_EXPORT, async (_event, payload: unknown) => {
    const request = (payload && typeof payload === 'object' ? payload : {}) as BulkOtpExportRequest;
    const exportEntries: OtpMigrationExportInput[] = [];
    try {
      if (!isDatabaseOpen()) {
        return { success: false, error: 'Database is not open.' };
      }

      const activeDek = getMasterKey();
      if (!activeDek) {
        return { success: false, error: 'No master key available. Unlock first.' };
      }

      const rawIds = (request as { itemIds?: unknown }).itemIds;
      if (!Array.isArray(rawIds)) {
        return { success: false, error: 'Item IDs must be an array.' };
      }
      if (rawIds.length === 0) {
        return { success: false, error: 'Select at least one item to export.' };
      }

      const ids: string[] = [];
      const seen = new Set<string>();
      for (const raw of rawIds) {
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

      if (ids.length > BULK_OTP_EXPORT_CONFIG.MAX_ENTRIES_PER_EXPORT) {
        return {
          success: false,
          error: `At most ${BULK_OTP_EXPORT_CONFIG.MAX_ENTRIES_PER_EXPORT} items can be exported at once.`,
        };
      }

      const masterPassword =
        typeof request.masterPassword === 'string' ? request.masterPassword : '';
      const verification = await verifyActiveVaultMasterPassword(masterPassword);
      if (!verification.valid) {
        return {
          success: false,
          error: verification.error ?? 'Invalid current master password.',
          ...(verification.retryAfterMs !== undefined
            ? { throttled: true, retryAfterMs: verification.retryAfterMs }
            : {}),
        };
      }

      const skipped: BulkOtpExportSkippedEntry[] = [];
      for (const itemId of ids) {
        const item = itemRepo.getById(itemId);
        if (!item) {
          skipped.push({ itemId, title: '', reason: 'item-not-found' });
          continue;
        }
        if (!item.otpSecretEncrypted) {
          skipped.push({ itemId, title: item.title, reason: 'no-otp' });
          continue;
        }
        if ((item.otpPeriod || OTP_DEFAULTS.PERIOD) !== 30) {
          skipped.push({ itemId, title: item.title, reason: 'non-standard-period' });
          continue;
        }

        const secretBuf = Buffer.from(item.otpSecretEncrypted as unknown as ArrayBuffer);
        let secret = '';
        try {
          secret = decryptString(secretBuf, activeDek);
          if (!secret) {
            skipped.push({ itemId, title: item.title, reason: 'decrypt-failed' });
            continue;
          }
          const algorithm: 'SHA1' | 'SHA256' | 'SHA512' =
            item.otpAlgorithm === 'SHA256' || item.otpAlgorithm === 'SHA512'
              ? item.otpAlgorithm
              : 'SHA1';
          const digits: 6 | 8 = item.otpDigits === 8 ? 8 : 6;
          const issuer = item.title || 'SecurePass';
          const name = item.username ? `${issuer}:${item.username}` : issuer;
          exportEntries.push({ secret, name, issuer, algorithm, digits });
        } catch {
          skipped.push({ itemId, title: item.title, reason: 'decrypt-failed' });
          secret = secureClearString(secret);
        } finally {
          // SECURITY: Wipe sensitive material before leaving scope
          secureClear(secretBuf);
        }
      }

      const batches = encodeOtpauthMigrationBatches(exportEntries);
      const data: BulkOtpExportResult = {
        exportedCount: exportEntries.length,
        skippedCount: skipped.length,
        batches,
        skipped,
      };
      recordAuditEvent({
        eventType: 'bulk_otp_exported',
        severity: 'warning',
        source: 'desktop',
        metadata: {
          itemCount: exportEntries.length,
          skippedCount: skipped.length,
        },
      });
      return { success: true, data };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    } finally {
      // SECURITY: Wipe sensitive material before leaving scope
      for (const entry of exportEntries) {
        entry.secret = secureClearString(entry.secret);
      }
      if (request && typeof request.masterPassword === 'string') {
        request.masterPassword = secureClearString(request.masterPassword);
      }
    }
  });
}
