import { ipcMain } from 'electron';
import { existsSync, unlinkSync, copyFileSync, readFileSync } from 'node:fs';
import { IPC_CHANNELS } from '../../shared/ipcChannels';
import { secureClear, secureClearString } from '../../shared/secureMemory';
import type { AuthMetadata, RecoveryKeySlot, WrappedKeySlot } from '../../shared/types';
import { KDF_VERSION } from '../../shared/constants';
import {
  generateSalt,
  deriveMasterKey,
  deriveMasterKeyWithFallback,
  hashKeyForVerification,
  verifyKeyAgainstHash,
  DEFAULT_PBKDF2_ITERATIONS,
} from '../crypto/keyDerivation';
import { DEFAULT_ARGON2ID_PARAMS, isArgon2idAvailable } from '../crypto/argon2id';
import {
  generateVaultDek,
  wrapDek,
  unwrapDek,
  generateFormattedRecoveryKey,
  parseFormattedRecoveryKey,
  deriveDbSubkey,
} from '../crypto/envelopeCrypto';
import {
  initializeSqlJs,
  openDatabaseForVault,
  closeDatabase,
  saveDatabase,
  isDatabaseOpen,
  atomicWriteFile,
  encryptDatabaseBlob,
  decryptDatabaseBlob,
} from '../database/connection';
import { migrateVaultDatabase, getAuthPath } from '../database/migrations';
import {
  ensureDefaultVaultRegistry,
  createVaultMetadata,
  resolveVaultDatabasePath,
} from '../file-system/storageManager';
import {
  readVaultAuthMetadata,
  writeVaultAuthMetadata,
  vaultAuthFileExists,
  migrateLegacyAuthToVault,
} from '../file-system/vaultAuthStorage';
import { listVaults, getVaultById } from '../file-system/vaultRegistry';
import { evaluateStrength } from '../crypto/passwordGenerator';
import { logger } from '../../shared/logger';
import { clearClipboardOnLock } from '../services/clipboardService';
import {
  getAutoBackupSettingsFromDb,
  maybeRunScheduledBackup,
} from '../services/autoBackupService';
import { buildSearchIndex, clearSearchIndex } from '../services/searchIndexService';
import { checkThrottle, recordFailure, resetThrottle } from '../services/unlockThrottleService';
import { runAutoPurgeFromSettings } from './trashHandlers';
import { purgeTempDirectorySecurely } from './fileHandlers';

/**
 * Kicks off the in-memory search index build after a successful unlock.
 * Fire-and-forget: search failures must never block unlocking, and the
 * underlying vault data remains searchable via repository fallback.
 */
function scheduleSearchIndexBuild(): void {
  if (!activeDek) {
    return;
  }
  void buildSearchIndex(activeDek).catch((error) => {
    logger.warn('Failed to build search index', {
      cause: error instanceof Error ? error.message : String(error),
    });
  });
}

/**
 * Kicks off the trash auto-purge after a successful unlock.
 * Fire-and-forget: purge failures must never block unlocking.
 */
function scheduleTrashAutoPurge(): void {
  setTimeout(() => {
    try {
      const result = runAutoPurgeFromSettings();
      if (result.purgedCount > 0) {
        logger.info('Auto-purged expired trash entries', { purgedCount: result.purgedCount });
      }
    } catch (error) {
      logger.warn('Trash auto-purge failed', {
        cause: error instanceof Error ? error.message : String(error),
      });
    }
  }, 0);
}

/**
 * Per-vault session state.
 *
 * SECURITY: Only one vault can be unlocked at a time. When a vault is
 * unlocked, its derived key and KDF params are held here. When locked,
 * all fields are securely wiped and nulled.
 */
let activeVaultId: string | null = null;
let activeDek: Buffer | null = null;
let currentSalt: Buffer | null = null;
let sessionMasterPassword: string | null = null;
let currentKdfAlgorithm: 'pbkdf2' | 'argon2id' = 'pbkdf2';
let currentKdfIterations: number = DEFAULT_PBKDF2_ITERATIONS;

/**
 * Suffix used to identify the pre-migration backup file. The same
 * suffix is used everywhere the migration handler touches the backup
 * so a stray file is unambiguously associated with this flow.
 */
const PRE_ARGON2ID_BACKUP_SUFFIX = '.pre-argon2id-backup';

/**
 * Build the manual-recovery instructions the renderer shows when a
 * KDF migration fails and the pre-migration backup is still on disk.
 *
 * SECURITY: The text is generated from the absolute paths of the
 * backup and the vault file. No key material, password, salt, or
 * derived key ever appears in the instructions.
 */
function buildManualRecoveryInstructions(vaultPath: string, backupPath: string): string {
  return [
    'The KDF migration did not complete. Your original vault is preserved at:',
    `  ${backupPath}`,
    '',
    'To restore the original vault manually:',
    '  1. Lock the current vault and quit SecurePass Manager.',
    `  2. Copy the backup file to: ${vaultPath}`,
    '  3. Re-open SecurePass Manager and unlock with your original master password.',
    '',
    'If you want to retry the migration, open Settings → Security and click',
    '"Retry KDF migration". The backup file will be reused until the migration',
    'succeeds.',
    '',
    'If you do not want to retry, you can safely delete the backup file:',
    `  ${backupPath}`,
  ].join('\n');
}

export function getMasterKey(): Buffer | null {
  return activeDek;
}

export function getCurrentSalt(): Buffer | null {
  return currentSalt;
}

export function getCurrentKdfAlgorithm(): 'pbkdf2' | 'argon2id' {
  return currentKdfAlgorithm;
}

export function getCurrentKdfIterations(): number {
  return currentKdfIterations;
}

/**
 * Returns the vault ID of the currently unlocked vault, or null if locked.
 */
export function getActiveAuthVaultId(): string | null {
  return activeVaultId;
}

function masterSlotAad(vaultId: string): string {
  return `dek:v1:${vaultId}:master`;
}

function recoverySlotAad(vaultId: string): string {
  return `dek:v1:${vaultId}:recovery`;
}

/**
 * Builds a recovery key slot from a raw recovery key.
 *
 * SECURITY: the KEK is Argon2id(rawRecoveryKeyBytes, salt) via
 * `deriveMasterKeyWithFallback()` (Argon2id -> PBKDF2 fallback). The
 * raw key buffer and the KEK are wiped here; the caller keeps ownership
 * of the raw key bytes and must wipe them too.
 */
async function createRecoveryKeySlot(
  dek: Buffer,
  rawRecoveryKey: Buffer,
  keyHint: string,
  vaultId: string,
): Promise<RecoveryKeySlot> {
  const salt = generateSalt();
  const derived = await deriveMasterKeyWithFallback(
    rawRecoveryKey.toString('base64'),
    salt,
    DEFAULT_ARGON2ID_PARAMS,
  );
  let kek: Buffer | null = derived.key;
  try {
    const effectiveParams = derived.fallbackOccurred
      ? { algorithm: 'pbkdf2' as const, iterations: DEFAULT_PBKDF2_ITERATIONS }
      : DEFAULT_ARGON2ID_PARAMS;
    return {
      wrappedDek: wrapDek(dek, kek, recoverySlotAad(vaultId)),
      salt: salt.toString('base64'),
      kdfAlgorithm: effectiveParams.algorithm,
      kdfParams: effectiveParams,
      createdAt: Date.now(),
      keyHint,
    };
  } finally {
    secureClear(kek);
    kek = null;
  }
}

async function deriveKekFromRecoverySlot(
  rawRecoveryKey: Buffer,
  slot: RecoveryKeySlot,
): Promise<Buffer> {
  const salt = Buffer.from(slot.salt, 'base64');
  return deriveMasterKey(rawRecoveryKey.toString('base64'), salt, slot.kdfParams);
}

function flatFieldsFromParams(params: WrappedKeySlot['kdfParams']): {
  kdfAlgorithm: 'pbkdf2' | 'argon2id';
  kdfIterations: number;
  kdfMemory: number | null;
  kdfParallelism: number | null;
} {
  if (params.algorithm === 'argon2id') {
    return {
      kdfAlgorithm: 'argon2id',
      kdfIterations: params.timeCost,
      kdfMemory: params.memoryCost,
      kdfParallelism: params.parallelism,
    };
  }
  return {
    kdfAlgorithm: 'pbkdf2',
    kdfIterations: params.iterations,
    kdfMemory: null,
    kdfParallelism: null,
  };
}

function effectiveKdfParamsFromMetadata(
  authMetadata: AuthMetadata,
): { algorithm: 'pbkdf2'; iterations: number } | WrappedKeySlot['kdfParams'] | null {
  if (authMetadata.kdfVersion && authMetadata.kdfVersion >= 1 && authMetadata.kdfParams) {
    return authMetadata.kdfParams;
  }
  const detected = authMetadata.kdfAlgorithm ?? 'pbkdf2';
  if (detected === 'argon2id') {
    return {
      algorithm: 'argon2id',
      memoryCost: authMetadata.kdfMemory ?? 65536,
      timeCost: 3,
      parallelism: authMetadata.kdfParallelism ?? 4,
    };
  }
  if (typeof authMetadata.kdfIterations !== 'number' || authMetadata.kdfIterations < 1) {
    return null;
  }
  return { algorithm: 'pbkdf2', iterations: authMetadata.kdfIterations };
}

export async function createMasterKeySlot(
  dek: Buffer,
  masterPassword: string,
  vaultId: string,
): Promise<WrappedKeySlot> {
  const salt = generateSalt();
  const derived = await deriveMasterKeyWithFallback(masterPassword, salt, DEFAULT_ARGON2ID_PARAMS);
  let kek: Buffer | null = derived.key;
  try {
    const effectiveParams = derived.fallbackOccurred
      ? { algorithm: 'pbkdf2' as const, iterations: DEFAULT_PBKDF2_ITERATIONS }
      : DEFAULT_ARGON2ID_PARAMS;
    return {
      wrappedDek: wrapDek(dek, kek, masterSlotAad(vaultId)),
      salt: salt.toString('base64'),
      kdfAlgorithm: effectiveParams.algorithm,
      kdfParams: effectiveParams,
      createdAt: Date.now(),
    };
  } finally {
    secureClear(kek);
    kek = null;
  }
}

async function deriveKekFromMasterSlot(
  masterPassword: string,
  slot: WrappedKeySlot,
): Promise<Buffer> {
  const salt = Buffer.from(slot.salt, 'base64');
  return deriveMasterKey(masterPassword, salt, slot.kdfParams);
}

/**
 * Re-verify the active vault's Master Password (used by sensitive actions
 * such as recovery-key generation and bulk 2FA export).
 *
 * SECURITY:
 * - Shares the unlock throttle bucket so this path cannot be used to
 *   brute-force the Master Password.
 * - Supports both `masterKeySlot` (Envelope Encryption) and legacy KDF
 *   metadata, and confirms the unwrapped DEK matches the active session DEK.
 * - Wipes `kek`, `verifiedDek`, and `masterPassword` in `finally`.
 */
export async function verifyActiveVaultMasterPassword(
  masterPassword: string,
): Promise<{ valid: boolean; error?: string; retryAfterMs?: number }> {
  let password = typeof masterPassword === 'string' ? masterPassword : '';
  try {
    const vaultId = activeVaultId;
    const dek = activeDek;
    if (!vaultId || !dek) {
      return { valid: false, error: 'No vault is currently unlocked.' };
    }
    if (!password) {
      return { valid: false, error: 'Current master password is required.' };
    }

    const throttleStatus = checkThrottle(vaultId);
    if (throttleStatus.isThrottled) {
      return {
        valid: false,
        error: 'Too many failed attempts. Please try again later.',
        retryAfterMs: throttleStatus.retryAfterMs,
      };
    }

    let authMetadata: AuthMetadata;
    try {
      authMetadata = readVaultAuthMetadata(vaultId);
    } catch (error) {
      return {
        valid: false,
        error: `Failed to read vault authentication data: ${error instanceof Error ? error.message : 'Unknown error'}. The vault may be corrupt.`,
      };
    }

    let valid = false;
    let kek: Buffer | null = null;
    let verifiedDek: Buffer | null = null;
    try {
      if (authMetadata.masterKeySlot) {
        try {
          kek = await deriveKekFromMasterSlot(password, authMetadata.masterKeySlot);
          verifiedDek = unwrapDek(
            authMetadata.masterKeySlot.wrappedDek,
            kek,
            masterSlotAad(vaultId),
          );
          valid = verifiedDek.equals(dek);
        } catch {
          valid = false;
        } finally {
          // SECURITY: Wipe sensitive material before leaving scope
          secureClear(kek);
          secureClear(verifiedDek);
          kek = null;
          verifiedDek = null;
        }
      } else {
        const kdfParams = effectiveKdfParamsFromMetadata(authMetadata);
        if (!kdfParams) {
          return {
            valid: false,
            error:
              'Vault authentication data is corrupt: invalid PBKDF2 iterations count. Please restore from backup or contact support.',
          };
        }
        if (!Buffer.isBuffer(authMetadata.salt) || authMetadata.salt.length === 0) {
          return {
            valid: false,
            error:
              'Vault authentication data is corrupt: invalid salt. Please restore from backup or contact support.',
          };
        }
        const legacyKey = await deriveMasterKey(password, authMetadata.salt, kdfParams);
        try {
          const matchesHash = verifyKeyAgainstHash(legacyKey, authMetadata.verificationHash);
          const matchesSession = legacyKey.equals(dek);
          valid = matchesHash && matchesSession;
        } finally {
          // SECURITY: Wipe sensitive material before leaving scope
          secureClear(legacyKey);
        }
      }
    } finally {
      // SECURITY: Wipe sensitive material before leaving scope
      secureClear(kek);
      secureClear(verifiedDek);
    }

    if (!valid) {
      const failure = recordFailure(vaultId);
      return {
        valid: false,
        error: 'Invalid current master password.',
        ...(failure.retryAfterMs > 0 ? { retryAfterMs: failure.retryAfterMs } : {}),
      };
    }

    resetThrottle(vaultId);
    return { valid: true };
  } finally {
    // SECURITY: Wipe sensitive material before leaving scope
    password = secureClearString(password);
    masterPassword = secureClearString(masterPassword);
  }
}

/**
 * Securely wipes all in-memory key material and resets session state.
 */
export function clearKeys(): void {
  secureClear(activeDek);
  secureClear(currentSalt);
  activeDek = null;
  currentSalt = null;
  sessionMasterPassword = null;
  activeVaultId = null;
  currentKdfAlgorithm = 'pbkdf2';
  currentKdfIterations = DEFAULT_PBKDF2_ITERATIONS;
}

/**
 * Locks the currently active vault: saves and closes the database,
 * wipes key material, and resets session state.
 *
 * Returns the vault ID that was locked, or null if no vault was active.
 */
export function lockCurrentVault(): string | null {
  const lockedVaultId = activeVaultId;

  // Wipe the decrypted in-memory search index first, so no notes or
  // custom-field plaintext survives even if the save below aborts on a
  // sync conflict.
  clearSearchIndex();

  clearClipboardOnLock();

  // SECURITY: Wipe any plaintext attachment leftovers in temp/ so no
  // decrypted file survives the lock on disk.
  purgeTempDirectorySecurely();

  if (isDatabaseOpen()) {
    saveDatabase();
    // Scheduled auto-backup (on_lock / daily / weekly) runs against the
    // just-saved encrypted bytes before the database is closed.
    if (lockedVaultId) {
      try {
        maybeRunScheduledBackup(lockedVaultId, getAutoBackupSettingsFromDb());
      } catch (backupError) {
        logger.warn('Scheduled auto-backup failed during lock', {
          vaultId: lockedVaultId,
          cause: backupError instanceof Error ? backupError.message : String(backupError),
        });
      }
    }
    closeDatabase();
  }

  clearKeys();

  return lockedVaultId;
}

/**
 * Re-binds a restored vault to its own vaultId.
 *
 * A restored `.spmv` vault arrives with its SPDB payload and key slots
 * AAD-bound to the SOURCE vaultId (recorded as `restoredFromVaultId`).
 * Once the DEK has been recovered (via the source AAD), this:
 *   1. Re-encrypts the SPDB file under the new vaultId's DB subkey
 *      (idempotent: an already-rebound file decrypts under the new
 *      subkey, so an interrupted re-bind can simply be retried).
 *   2. Creates a fresh masterKeySlot bound to the new vaultId.
 *   3. Clears `restoredFromVaultId` and drops the source-bound recovery
 *      slot — it cannot be re-wrapped without the Recovery Key; the
 *      user regenerates one from Settings after first unlock.
 *
 * The rebound metadata is persisted before returning.
 */
async function rebindRestoredVaultAad(
  vaultId: string,
  sourceVaultId: string,
  dek: Buffer,
  passwordForSlot: string,
  currentMetadata: AuthMetadata,
): Promise<AuthMetadata> {
  const dbPath = resolveVaultDatabasePath(vaultId);
  if (existsSync(dbPath)) {
    const fileBytes = readFileSync(dbPath);
    if (fileBytes.subarray(0, 4).toString('utf-8') === 'SPDB') {
      const sourceDbKey = deriveDbSubkey(dek, sourceVaultId);
      const newDbKey = deriveDbSubkey(dek, vaultId);
      let rawSqlite: Buffer | null = null;
      try {
        try {
          rawSqlite = decryptDatabaseBlob(fileBytes, sourceDbKey, sourceVaultId);
        } catch {
          // Idempotency: a previous interrupted re-bind may have already
          // re-encrypted the file under the new vaultId.
          rawSqlite = decryptDatabaseBlob(fileBytes, newDbKey, vaultId);
        }
        atomicWriteFile(dbPath, encryptDatabaseBlob(rawSqlite, newDbKey, vaultId));
      } finally {
        secureClear(sourceDbKey);
        secureClear(newDbKey);
        if (rawSqlite) {
          secureClear(rawSqlite);
        }
      }
    }
  }

  const masterKeySlot = await createMasterKeySlot(dek, passwordForSlot, vaultId);
  const flat = flatFieldsFromParams(masterKeySlot.kdfParams);
  const rebound: AuthMetadata = {
    ...currentMetadata,
    salt: Buffer.from(masterKeySlot.salt, 'base64'),
    ...flat,
    kdfParams: masterKeySlot.kdfParams,
    kdfVersion: KDF_VERSION,
    masterKeySlot,
    recoveryKeySlot: null,
    restoredFromVaultId: undefined,
  };
  writeVaultAuthMetadata(vaultId, rebound);

  if (currentMetadata.recoveryKeySlot) {
    logger.warn(
      'Restored vault Recovery Key slot dropped during re-bind; regenerate it from Settings',
      { vaultId },
    );
  }
  logger.info('Restored vault re-bound to its vaultId', { vaultId, sourceVaultId });
  return rebound;
}

export interface UnlockVaultResult {
  success: boolean;
  vaultId?: string;
  error?: string;
  /** True when the vault was unlocked with PBKDF2 and should be migrated to Argon2id. */
  needsMigration?: boolean;
  /** True when Argon2id is not available and PBKDF2 will be used as fallback. */
  argon2idUnavailable?: boolean;
  /** True when the attempt was rejected (or will be delayed) by unlock throttling. */
  throttled?: boolean;
  /** Milliseconds to wait before the next attempt is allowed (0 when not throttled). */
  retryAfterMs?: number;
  /** Consecutive failed credential verifications for this vault. */
  failedAttempts?: number;
}

/**
 * Unlocks a specific vault by verifying the password against its per-vault
 * auth metadata, running migrations, opening the database, and setting
 * the session state.
 *
 * This is the core unlock logic shared by AUTH_UNLOCK IPC and selectVault.
 */
export async function unlockVault(
  vaultId: string,
  masterPassword: string,
): Promise<UnlockVaultResult> {
  let dek: Buffer | null = null;
  let sessionSalt: Buffer | null = null;
  let sessionKdfAlgorithm: 'pbkdf2' | 'argon2id' = 'pbkdf2';
  let sessionKdfIterations = DEFAULT_PBKDF2_ITERATIONS;
  let needsMigration = false;

  try {
    await initializeSqlJs();

    // Throttle guard runs before any KDF work so AUTH_UNLOCK and VAULT_SELECT
    // (which both funnel through unlockVault) are protected, and a throttled
    // attempt cannot burn CPU/memory on Argon2id/PBKDF2.
    const throttleStatus = checkThrottle(vaultId);
    if (throttleStatus.isThrottled) {
      logger.warn('Vault unlock throttled', {
        vaultId,
        failedAttempts: throttleStatus.failedAttempts,
        retryAfterMs: throttleStatus.retryAfterMs,
      });
      return {
        success: false,
        throttled: true,
        retryAfterMs: throttleStatus.retryAfterMs,
        failedAttempts: throttleStatus.failedAttempts,
        error: 'Too many failed unlock attempts. Please wait and try again.',
      };
    }

    if (!vaultAuthFileExists(vaultId)) {
      return {
        success: false,
        error: 'Auth metadata not found for this vault. It may need to be re-initialized.',
      };
    }

    let authMetadata: AuthMetadata;
    try {
      authMetadata = readVaultAuthMetadata(vaultId);
    } catch (error) {
      return {
        success: false,
        error: `Failed to read vault authentication data: ${error instanceof Error ? error.message : 'Unknown error'}. The vault may be corrupt.`,
      };
    }

    if (authMetadata.masterKeySlot) {
      const slot = authMetadata.masterKeySlot;
      let kek: Buffer | null = null;
      let rebindSourceVaultId: string | null = null;
      try {
        kek = await deriveKekFromMasterSlot(masterPassword, slot);
        dek = unwrapDek(slot.wrappedDek, kek, masterSlotAad(vaultId));
      } catch {
        // Restored vault: the slot is AAD-bound to the SOURCE vaultId.
        // Retry once with that AAD; success triggers a re-bind below.
        const sourceVaultId = authMetadata.restoredFromVaultId;
        if (!sourceVaultId || sourceVaultId === vaultId || !kek) {
          secureClear(kek);
          const failure = recordFailure(vaultId);
          logger.warn('Vault unlock failed', {
            vaultId,
            failedAttempts: failure.failedAttempts,
            retryAfterMs: failure.retryAfterMs,
          });
          return {
            success: false,
            throttled: failure.retryAfterMs > 0,
            retryAfterMs: failure.retryAfterMs,
            failedAttempts: failure.failedAttempts,
            error: 'Invalid master password.',
          };
        }
        try {
          dek = unwrapDek(slot.wrappedDek, kek, masterSlotAad(sourceVaultId));
          rebindSourceVaultId = sourceVaultId;
        } catch {
          secureClear(kek);
          const failure = recordFailure(vaultId);
          logger.warn('Vault unlock failed', {
            vaultId,
            failedAttempts: failure.failedAttempts,
            retryAfterMs: failure.retryAfterMs,
          });
          return {
            success: false,
            throttled: failure.retryAfterMs > 0,
            retryAfterMs: failure.retryAfterMs,
            failedAttempts: failure.failedAttempts,
            error: 'Invalid master password.',
          };
        }
      } finally {
        secureClear(kek);
      }
      sessionSalt = Buffer.from(slot.salt, 'base64');
      sessionKdfAlgorithm = slot.kdfAlgorithm;
      sessionKdfIterations =
        slot.kdfParams.algorithm === 'pbkdf2' ? slot.kdfParams.iterations : slot.kdfParams.timeCost;
      needsMigration = slot.kdfAlgorithm === 'pbkdf2';

      if (rebindSourceVaultId && dek) {
        try {
          const rebound = await rebindRestoredVaultAad(
            vaultId,
            rebindSourceVaultId,
            dek,
            masterPassword,
            authMetadata,
          );
          sessionSalt = rebound.salt;
          sessionKdfAlgorithm = rebound.kdfAlgorithm;
          sessionKdfIterations = rebound.kdfIterations;
        } catch (rebindError) {
          secureClear(dek);
          dek = null;
          return {
            success: false,
            error: `Failed to finish restoring vault: ${rebindError instanceof Error ? rebindError.message : String(rebindError)}`,
          };
        }
      }
    } else {
      const kdfParams = effectiveKdfParamsFromMetadata(authMetadata);
      if (!kdfParams) {
        return {
          success: false,
          error:
            'Vault authentication data is corrupt: invalid PBKDF2 iterations count. Please restore from backup or contact support.',
        };
      }
      if (!Buffer.isBuffer(authMetadata.salt) || authMetadata.salt.length === 0) {
        return {
          success: false,
          error:
            'Vault authentication data is corrupt: invalid salt. Please restore from backup or contact support.',
        };
      }

      const legacyKey = await deriveMasterKey(masterPassword, authMetadata.salt, kdfParams);
      if (!verifyKeyAgainstHash(legacyKey, authMetadata.verificationHash)) {
        secureClear(legacyKey);
        const failure = recordFailure(vaultId);
        logger.warn('Vault unlock failed', {
          vaultId,
          failedAttempts: failure.failedAttempts,
          retryAfterMs: failure.retryAfterMs,
        });
        return {
          success: false,
          throttled: failure.retryAfterMs > 0,
          retryAfterMs: failure.retryAfterMs,
          failedAttempts: failure.failedAttempts,
          error: 'Invalid master password.',
        };
      }

      dek = legacyKey;
      // Plan Sub-Task 1.3.3: promote legacyKey to initial DEK and write
      // a new Argon2id masterKeySlot atomically (0 re-encryption).
      const masterKeySlot = await createMasterKeySlot(dek, masterPassword, vaultId);
      const flat = flatFieldsFromParams(masterKeySlot.kdfParams);
      const upgradedMetadata: AuthMetadata = {
        ...authMetadata,
        salt: Buffer.from(masterKeySlot.salt, 'base64'),
        ...flat,
        verificationHash: authMetadata.verificationHash,
        kdfParams: masterKeySlot.kdfParams,
        kdfVersion: KDF_VERSION,
        masterKeySlot,
        recoveryKeySlot: authMetadata.recoveryKeySlot ?? null,
        vaultFormatVersion: authMetadata.vaultFormatVersion ?? 1,
        migratedAt: authMetadata.migratedAt ?? Date.now(),
      };
      writeVaultAuthMetadata(vaultId, upgradedMetadata);
      sessionSalt = upgradedMetadata.salt;
      sessionKdfAlgorithm = flat.kdfAlgorithm;
      sessionKdfIterations = flat.kdfIterations;
      needsMigration = false;
    }

    if (!dek) {
      const failure = recordFailure(vaultId);
      logger.warn('Vault unlock failed', {
        vaultId,
        failedAttempts: failure.failedAttempts,
        retryAfterMs: failure.retryAfterMs,
      });
      return {
        success: false,
        throttled: failure.retryAfterMs > 0,
        retryAfterMs: failure.retryAfterMs,
        failedAttempts: failure.failedAttempts,
        error: 'Invalid master password.',
      };
    }

    try {
      migrateVaultDatabase(vaultId, dek);
    } catch (migrationError) {
      secureClear(dek);
      dek = null;
      return {
        success: false,
        error: `Database migration failed: ${migrationError instanceof Error ? migrationError.message : String(migrationError)}`,
      };
    }

    openDatabaseForVault(vaultId, dek);

    activeVaultId = vaultId;
    activeDek = dek;
    dek = null;
    currentSalt = sessionSalt;
    sessionMasterPassword = masterPassword;
    currentKdfAlgorithm = sessionKdfAlgorithm;
    currentKdfIterations = sessionKdfIterations;

    resetThrottle(vaultId);

    scheduleSearchIndexBuild();
    scheduleTrashAutoPurge();

    const argon2idAvailable = isArgon2idAvailable();
    return {
      success: true,
      vaultId,
      needsMigration,
      argon2idUnavailable: needsMigration && !argon2idAvailable,
    };
  } catch (error) {
    secureClear(dek);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error during unlock',
    };
  }
}

/**
 * Checks whether the app has been initialized with at least one vault
 * that has auth metadata. Also handles migration from legacy global auth.json.
 */
function isAppInitialized(): boolean {
  // Check if any vault auth file exists
  const vaults = listVaults();
  for (const vault of vaults) {
    if (vaultAuthFileExists(vault.id)) {
      return true;
    }
  }

  // Check legacy global auth.json for backward compatibility
  const legacyPath = getAuthPath();
  if (existsSync(legacyPath)) {
    return true;
  }

  return false;
}

/**
 * Attempts to migrate legacy global auth.json to per-vault auth for the
 * default vault. Returns the vault ID if migration succeeded or if the
 * vault already has per-vault auth.
 */
function attemptLegacyMigration(): string | null {
  const legacyPath = getAuthPath();
  if (!existsSync(legacyPath)) {
    return null;
  }

  // Find or create the default vault
  const vault = ensureDefaultVaultRegistry();
  if (!vault) {
    return null;
  }

  // If the vault already has per-vault auth, just clean up legacy file
  if (vaultAuthFileExists(vault.id)) {
    try {
      unlinkSync(legacyPath);
    } catch {
      // Non-fatal: legacy file cleanup is best-effort
    }
    return vault.id;
  }

  // Migrate legacy auth.json to per-vault auth
  const migrated = migrateLegacyAuthToVault(legacyPath, vault.id);
  if (migrated) {
    // Delete legacy auth.json after successful migration
    try {
      unlinkSync(legacyPath);
      logger.info('Legacy auth.json deleted after migration');
    } catch {
      // Non-fatal
    }
    return vault.id;
  }

  return null;
}

export function registerAuthHandlers(): void {
  ipcMain.handle(
    IPC_CHANNELS.AUTH_INIT,
    async (
      _event,
      { masterPassword, vaultId: _requestedVaultId }: { masterPassword: string; vaultId?: string },
    ) => {
      try {
        const strength = evaluateStrength(masterPassword);
        if (strength.score < 2) {
          return {
            success: false,
            error: `Master password too weak: ${strength.label}. Choose a stronger password.`,
          };
        }

        // Check if the app is already initialized
        if (isAppInitialized()) {
          return { success: false, error: 'App is already initialized.' };
        }

        // Before creating a new vault, check if a legacy single-vault
        // database exists. If so, the user should use the unlock flow
        // with their existing master password rather than creating a
        // new vault that would orphan their existing data.
        const legacyVault = ensureDefaultVaultRegistry();
        if (legacyVault) {
          return {
            success: false,
            error:
              'A legacy vault database was detected. Please unlock it with your existing master password instead of creating a new vault.',
          };
        }

        await initializeSqlJs();

        // Create the default vault in the registry
        const vault = createVaultMetadata({ name: 'Default Vault', isDefault: true });

        // Envelope Encryption: random DEK wrapped by an Argon2id KEK.
        const dek = generateVaultDek();
        let masterKeySlot: WrappedKeySlot;
        try {
          masterKeySlot = await createMasterKeySlot(dek, masterPassword, vault.id);
        } catch (error) {
          secureClear(dek);
          return {
            success: false,
            error: `Failed to derive encryption key: ${error instanceof Error ? error.message : 'Unknown error'}. Please try again.`,
          };
        }
        const flat = flatFieldsFromParams(masterKeySlot.kdfParams);

        // Run schema and migrations on the vault's own database file
        try {
          migrateVaultDatabase(vault.id, dek);
        } catch (migrationError) {
          secureClear(dek);
          return {
            success: false,
            error: `Database migration failed for vault "${vault.name}": ${migrationError instanceof Error ? migrationError.message : String(migrationError)}`,
          };
        }

        // Re-open the vault database for ongoing use
        openDatabaseForVault(vault.id, dek);

        try {
          const authMetadata: AuthMetadata = {
            salt: Buffer.from(masterKeySlot.salt, 'base64'),
            ...flat,
            verificationHash: hashKeyForVerification(dek),
            createdAt: Date.now(),
            kdfParams: masterKeySlot.kdfParams,
            kdfVersion: KDF_VERSION,
            masterKeySlot,
            recoveryKeySlot: null,
            vaultFormatVersion: 1,
          };

          writeVaultAuthMetadata(vault.id, authMetadata);

          activeVaultId = vault.id;
          activeDek = dek;
          currentSalt = authMetadata.salt;
          sessionMasterPassword = masterPassword;
          currentKdfAlgorithm = flat.kdfAlgorithm;
          currentKdfIterations = flat.kdfIterations;

          scheduleSearchIndexBuild();

          return { success: true, vaultId: vault.id };
        } catch (innerError) {
          secureClear(dek);
          throw innerError;
        }
      } catch (error) {
        const msg =
          error instanceof Error ? `${error.message}` : 'Unknown error during initialization';
        return { success: false, error: msg };
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.AUTH_UNLOCK,
    async (
      _event,
      { masterPassword, vaultId: requestedVaultId }: { masterPassword: string; vaultId?: string },
    ) => {
      try {
        await initializeSqlJs();

        // Determine which vault to unlock
        let vaultId = requestedVaultId;

        if (!vaultId) {
          // Try legacy migration first
          const migratedVaultId = attemptLegacyMigration();
          if (migratedVaultId) {
            vaultId = migratedVaultId;
          } else {
            // Fall back to default vault
            const vault = ensureDefaultVaultRegistry();
            if (!vault) {
              return {
                success: false,
                error: 'No vault found. The vault database file may have been moved or deleted.',
              };
            }
            vaultId = vault.id;
          }
        } else {
          // A vault ID was explicitly provided (e.g., by the vault selector
          // after ensureDefaultVaultRegistry ran during AUTH_CHECK).
          // If the vault entry exists but has no auth metadata yet (because
          // the legacy auth.json migration hasn't run), try migration.
          if (!vaultAuthFileExists(vaultId)) {
            const migratedVaultId = attemptLegacyMigration();
            if (migratedVaultId) {
              vaultId = migratedVaultId;
            }
          }
        }

        return await unlockVault(vaultId, masterPassword);
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error during unlock',
        };
      }
    },
  );

  ipcMain.handle(IPC_CHANNELS.AUTH_LOCK, () => {
    try {
      const lockedVaultId = lockCurrentVault();
      return { success: true, vaultId: lockedVaultId };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error during lock',
      };
    }
  });

  ipcMain.handle(
    IPC_CHANNELS.AUTH_CHANGE_PASSWORD,
    async (
      _event,
      {
        oldPassword,
        newPassword,
        vaultId: requestedVaultId,
      }: { oldPassword: string; newPassword: string; vaultId?: string },
    ) => {
      try {
        // Determine which vault to change password for
        const vaultId = requestedVaultId ?? activeVaultId;
        if (!vaultId) {
          return {
            success: false,
            error: 'No vault specified and no vault is currently unlocked.',
          };
        }

        if (!vaultAuthFileExists(vaultId)) {
          return { success: false, error: 'Auth metadata not found for this vault.' };
        }

        if (!isDatabaseOpen()) {
          return { success: false, error: 'Database is not open. Unlock first.' };
        }

        // Verify the vault context matches
        const currentVaultId = activeVaultId;
        if (currentVaultId !== vaultId) {
          return {
            success: false,
            error: 'The specified vault is not the currently open vault. Unlock it first.',
          };
        }

        let authMetadata: AuthMetadata;
        try {
          authMetadata = readVaultAuthMetadata(vaultId);
        } catch (error) {
          return {
            success: false,
            error: `Failed to read vault authentication data: ${error instanceof Error ? error.message : 'Unknown error'}. The vault may be corrupt.`,
          };
        }

        if (!activeDek) {
          return { success: false, error: 'No vault is currently unlocked.' };
        }

        let dekToWrap: Buffer;
        if (authMetadata.masterKeySlot) {
          let oldKek: Buffer | null = null;
          try {
            oldKek = await deriveKekFromMasterSlot(oldPassword, authMetadata.masterKeySlot);
            dekToWrap = unwrapDek(
              authMetadata.masterKeySlot.wrappedDek,
              oldKek,
              masterSlotAad(vaultId),
            );
          } catch {
            return { success: false, error: 'Invalid current master password.' };
          } finally {
            secureClear(oldKek);
          }
          if (!dekToWrap.equals(activeDek)) {
            secureClear(dekToWrap);
            return { success: false, error: 'Invalid current master password.' };
          }
          secureClear(dekToWrap);
          dekToWrap = activeDek;
        } else {
          const oldKdfParams = effectiveKdfParamsFromMetadata(authMetadata);
          if (!oldKdfParams) {
            return {
              success: false,
              error:
                'Vault authentication data is corrupt: invalid PBKDF2 iterations count. Please restore from backup or contact support.',
            };
          }
          if (!Buffer.isBuffer(authMetadata.salt) || authMetadata.salt.length === 0) {
            return {
              success: false,
              error:
                'Vault authentication data is corrupt: invalid salt. Please restore from backup or contact support.',
            };
          }
          const legacyKey = await deriveMasterKey(oldPassword, authMetadata.salt, oldKdfParams);
          if (!verifyKeyAgainstHash(legacyKey, authMetadata.verificationHash)) {
            secureClear(legacyKey);
            return { success: false, error: 'Invalid current master password.' };
          }
          if (!legacyKey.equals(activeDek)) {
            secureClear(legacyKey);
            return { success: false, error: 'Invalid current master password.' };
          }
          secureClear(legacyKey);
          dekToWrap = activeDek;
        }

        const strength = evaluateStrength(newPassword);
        if (strength.score < 2) {
          return {
            success: false,
            error: `New master password too weak: ${strength.label}. Choose a stronger password.`,
          };
        }

        const masterKeySlot = await createMasterKeySlot(dekToWrap, newPassword, vaultId);
        const flat = flatFieldsFromParams(masterKeySlot.kdfParams);
        const newAuthMetadata: AuthMetadata = {
          ...authMetadata,
          salt: Buffer.from(masterKeySlot.salt, 'base64'),
          ...flat,
          verificationHash: authMetadata.masterKeySlot
            ? authMetadata.verificationHash
            : hashKeyForVerification(dekToWrap),
          createdAt: authMetadata.createdAt,
          kdfParams: masterKeySlot.kdfParams,
          kdfVersion: KDF_VERSION,
          masterKeySlot,
          recoveryKeySlot: authMetadata.recoveryKeySlot ?? null,
          vaultFormatVersion: authMetadata.vaultFormatVersion ?? 1,
        };

        writeVaultAuthMetadata(vaultId, newAuthMetadata);
        saveDatabase();

        currentSalt = newAuthMetadata.salt;
        sessionMasterPassword = newPassword;
        currentKdfAlgorithm = flat.kdfAlgorithm;
        currentKdfIterations = flat.kdfIterations;

        return { success: true };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error during password change',
        };
      }
    },
  );

  ipcMain.handle(IPC_CHANNELS.AUTH_CHECK, () => {
    // Proactively detect any legacy single-vault database and create the
    // default vault registry entry when the app opens. This ensures the
    // migration is detected on launch rather than being deferred until
    // the first unlock attempt.
    try {
      ensureDefaultVaultRegistry();
    } catch {
      // Non-fatal: if migration fails here (e.g. backup I/O error), the
      // unlock flow will retry migration when the user attempts to unlock.
    }

    const initialized = isAppInitialized();
    const currentVaultId = activeVaultId;

    if (currentVaultId) {
      const vault = getVaultById(currentVaultId);
      return {
        initialized,
        vaultId: currentVaultId,
        vaultName: vault?.name ?? null,
      };
    }

    return { initialized, vaultId: null, vaultName: null };
  });

  /**
   * AUTH_GET_KDF_STATUS: Returns the current KDF algorithm and Argon2id availability.
   * Used by the Settings > Security panel to display encryption status and
   * offer manual migration re-trigger.
   */
  ipcMain.handle(IPC_CHANNELS.AUTH_GET_KDF_STATUS, () => {
    const vaultId = activeVaultId;
    const kdfAlgorithm = vaultId ? currentKdfAlgorithm : null;
    const argon2idAvailable = isArgon2idAvailable();
    const needsMigration = kdfAlgorithm === 'pbkdf2';

    return {
      success: true,
      data: {
        vaultId,
        kdfAlgorithm,
        argon2idAvailable,
        needsMigration,
      },
    };
  });

  /**
   * AUTH_MIGRATE_KDF: Migrates the currently unlocked vault from PBKDF2 to Argon2id.
   *
   * This handler is called from the renderer after a successful unlock when
   * needsMigration is true. The migration runs asynchronously — the renderer
   * does NOT await completion, it only fires and shows a toast.
   *
   * Security notes:
   * - The masterKey must be available in session state (vault is unlocked).
   * - A new salt is generated and a new key derived with Argon2id.
   * - All encrypted data is re-encrypted with the new key.
   * - The old vault file is backed up before overwrite.
   * - On failure, the old vault remains usable with PBKDF2 and the
   *   backup file is preserved so the user can recover manually.
   * - On failure, the response includes `backupAvailable` and
   *   `manualRecoveryInstructions` so the renderer can guide the user.
   * - Every failure is logged with the full stack trace. The logger
   *   redacts sensitive field names (password, salt, key, etc.) before
   *   emitting to console, so no password, key, salt, or hash ever
   *   reaches the log output.
   */
  ipcMain.handle(IPC_CHANNELS.AUTH_MIGRATE_KDF, async () => {
    let backupPath: string | null = null;
    let vaultPath: string | null = null;

    const buildFailureResult = (error: string, cause?: unknown, source?: string) => {
      const backupStillAvailable = backupPath !== null && existsSync(backupPath);
      const result: {
        success: boolean;
        error: string;
        cause?: string;
        stack?: string;
        failureStage?: string;
        backupAvailable?: boolean;
        backupPath?: string;
        vaultPath?: string;
        manualRecoveryInstructions?: string;
      } = {
        success: false,
        error,
        backupAvailable: backupStillAvailable,
        backupPath: backupStillAvailable ? backupPath : undefined,
        vaultPath: vaultPath ?? undefined,
      };
      if (result.vaultPath === null) delete result.vaultPath;
      if (cause !== undefined) {
        if (cause instanceof Error) {
          result.cause = cause.message;
          result.stack = cause.stack;
        } else {
          result.cause = String(cause);
        }
      }
      if (source) {
        result.failureStage = source;
      }
      if (backupStillAvailable && vaultPath) {
        result.manualRecoveryInstructions = buildManualRecoveryInstructions(
          vaultPath,
          backupPath as string,
        );
      }
      return result;
    };

    const restoreFromBackup = (): { restored: boolean; reason?: string } => {
      if (!backupPath || !vaultPath) {
        return { restored: false, reason: 'no backup path' };
      }
      if (!existsSync(backupPath)) {
        logger.error('Cannot restore from backup — backup file is missing', {
          vaultPath,
          backupPath,
        });
        return { restored: false, reason: 'backup file missing' };
      }
      try {
        copyFileSync(backupPath, vaultPath);
        logger.info('Vault restored from backup', { vaultPath, backupPath });
        return { restored: true };
      } catch (restoreError) {
        logger.error('Failed to restore vault from backup', {
          vaultPath,
          backupPath,
          cause: restoreError instanceof Error ? restoreError.message : String(restoreError),
          stack: restoreError instanceof Error ? restoreError.stack : undefined,
        });
        return {
          restored: false,
          reason: restoreError instanceof Error ? restoreError.message : String(restoreError),
        };
      }
    };

    try {
      const vaultId = activeVaultId;
      const dek = activeDek;

      if (!vaultId || !dek) {
        return buildFailureResult('No vault is currently unlocked.', undefined, 'preflight');
      }

      if (!vaultAuthFileExists(vaultId)) {
        return buildFailureResult(
          'Auth metadata not found for this vault.',
          undefined,
          'preflight',
        );
      }

      vaultPath = resolveVaultDatabasePath(vaultId);
      backupPath = `${vaultPath}${PRE_ARGON2ID_BACKUP_SUFFIX}`;

      try {
        copyFileSync(vaultPath, backupPath);
        logger.info('Vault backup created before Argon2id migration', {
          vaultId,
          backupPath,
        });
      } catch (backupError) {
        logger.error('Failed to create vault backup before migration', {
          vaultId,
          vaultPath,
          cause: backupError instanceof Error ? backupError.message : String(backupError),
          stack: backupError instanceof Error ? backupError.stack : undefined,
        });
        return buildFailureResult(
          `Failed to create vault backup: ${backupError instanceof Error ? backupError.message : 'Unknown error'}. Migration aborted for safety.`,
          backupError,
          'backup',
        );
      }

      let existingMetadata: AuthMetadata;
      try {
        existingMetadata = readVaultAuthMetadata(vaultId);
      } catch (error) {
        logger.error('Failed to read vault auth metadata during migration', {
          vaultId,
          vaultPath,
          backupPath,
          cause: error instanceof Error ? error.message : 'Unknown error',
          stack: error instanceof Error ? error.stack : undefined,
        });
        return buildFailureResult(
          `Failed to read vault authentication data: ${error instanceof Error ? error.message : 'Unknown error'}`,
          error,
          'key-derivation',
        );
      }

      const alreadyMigrated =
        existingMetadata.masterKeySlot !== undefined &&
        existingMetadata.masterKeySlot.kdfAlgorithm !== 'pbkdf2';
      if (currentKdfAlgorithm !== 'pbkdf2' || alreadyMigrated) {
        try {
          unlinkSync(backupPath);
        } catch {
          // Best-effort cleanup
        }
        backupPath = null;
        return buildFailureResult(
          'Vault is not using PBKDF2. Migration not needed.',
          undefined,
          'preflight',
        );
      }

      if (!sessionMasterPassword) {
        return buildFailureResult(
          'Master password is not available for migration.',
          undefined,
          'preflight',
        );
      }

      let masterKeySlot: WrappedKeySlot;
      let fallbackOccurred = false;
      let newSalt: Buffer;
      let derivedKey: Buffer;
      try {
        newSalt = generateSalt();
        const derived = await deriveMasterKeyWithFallback(
          sessionMasterPassword,
          newSalt,
          DEFAULT_ARGON2ID_PARAMS,
        );
        fallbackOccurred = derived.fallbackOccurred;
        derivedKey = derived.key;
        if (fallbackOccurred) {
          logger.info('Argon2id fell back to PBKDF2 during migration', {
            vaultId,
            reason: derived.fallbackReason,
          });
        }
      } catch (error) {
        logger.error('Argon2id key derivation failed during migration', {
          vaultId,
          vaultPath,
          backupPath,
          cause: error instanceof Error ? error.message : 'Unknown error',
          stack: error instanceof Error ? error.stack : undefined,
        });
        return buildFailureResult(
          `Failed to derive Argon2id key: ${error instanceof Error ? error.message : 'Unknown error'}`,
          error,
          'key-derivation',
        );
      }

      try {
        const effectiveParams = fallbackOccurred
          ? { algorithm: 'pbkdf2' as const, iterations: DEFAULT_PBKDF2_ITERATIONS }
          : DEFAULT_ARGON2ID_PARAMS;
        masterKeySlot = {
          wrappedDek: wrapDek(dek, derivedKey, masterSlotAad(vaultId)),
          salt: newSalt.toString('base64'),
          kdfAlgorithm: effectiveParams.algorithm,
          kdfParams: effectiveParams,
          createdAt: Date.now(),
        };
      } catch (error) {
        logger.error('re-encryption failed during migration (DEK re-wrap)', {
          vaultId,
          vaultPath,
          backupPath,
          cause: error instanceof Error ? error.message : 'Unknown error',
          stack: error instanceof Error ? error.stack : undefined,
        });
        return buildFailureResult(
          `Failed to re-encrypt vault data: ${error instanceof Error ? error.message : 'Unknown error'}`,
          error,
          're-encrypt',
        );
      } finally {
        secureClear(derivedKey);
      }

      const flat = flatFieldsFromParams(masterKeySlot.kdfParams);
      const newAuthMetadata: AuthMetadata = {
        ...existingMetadata,
        salt: Buffer.from(masterKeySlot.salt, 'base64'),
        ...flat,
        verificationHash: hashKeyForVerification(dek),
        createdAt: existingMetadata.createdAt,
        migratedAt: Date.now(),
        kdfParams: masterKeySlot.kdfParams,
        kdfVersion: KDF_VERSION,
        masterKeySlot,
        recoveryKeySlot: existingMetadata.recoveryKeySlot ?? null,
        vaultFormatVersion: existingMetadata.vaultFormatVersion ?? 1,
      };

      try {
        writeVaultAuthMetadata(vaultId, newAuthMetadata);
      } catch (error) {
        logger.error('re-encryption failed during migration (writing auth metadata)', {
          vaultId,
          vaultPath,
          backupPath,
          cause: error instanceof Error ? error.message : 'Unknown error',
          stack: error instanceof Error ? error.stack : undefined,
        });
        return buildFailureResult(
          `Failed to re-encrypt vault data: ${error instanceof Error ? error.message : 'Unknown error'}`,
          error,
          're-encrypt',
        );
      }

      let verifiedMetadata: AuthMetadata;
      try {
        verifiedMetadata = readVaultAuthMetadata(vaultId);
      } catch (error) {
        logger.error('Post-migration metadata verification failed, restoring vault', {
          vaultId,
          vaultPath,
          backupPath,
          cause: error instanceof Error ? error.message : 'Unknown error',
          stack: error instanceof Error ? error.stack : undefined,
        });
        restoreFromBackup();
        return buildFailureResult(
          'Migration verification failed. Vault restored from backup.',
          error,
          'verify-metadata',
        );
      }

      if (!verifyKeyAgainstHash(dek, verifiedMetadata.verificationHash)) {
        logger.error('Post-migration key verification failed, restoring vault', {
          vaultId,
          vaultPath,
          backupPath,
        });
        restoreFromBackup();
        return buildFailureResult(
          'Migration verification failed. Vault restored from backup.',
          undefined,
          'verify-key',
        );
      }

      try {
        unlinkSync(backupPath);
        logger.info('Vault backup removed after successful Argon2id migration', { vaultId });
      } catch (cleanupError) {
        logger.warn('Failed to remove vault backup after successful migration', {
          vaultId,
          backupPath,
          cause: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
        });
      }

      currentSalt = newAuthMetadata.salt;
      currentKdfAlgorithm = flat.kdfAlgorithm;
      currentKdfIterations = flat.kdfIterations;

      logger.info('Vault KDF migrated from PBKDF2 to Argon2id', { vaultId });

      return {
        success: true,
        fallbackOccurred,
        fallbackReason: fallbackOccurred ? 'Argon2id fell back to PBKDF2' : undefined,
      };
    } catch (error) {
      logger.error('KDF migration failed with unexpected error', {
        vaultId: activeVaultId ?? 'unknown',
        vaultPath: vaultPath ?? undefined,
        backupPath: backupPath ?? undefined,
        cause: error instanceof Error ? error.message : 'Unknown error',
        stack: error instanceof Error ? error.stack : undefined,
      });
      const restore = restoreFromBackup();
      const result = buildFailureResult(
        error instanceof Error ? error.message : 'Unknown error during KDF migration',
        error,
        'unexpected',
      );
      if (!restore.restored && backupPath) {
        logger.warn('Unexpected migration failure: backup was not auto-restored', {
          restoreReason: restore.reason,
        });
      }
      return result;
    }
  });

  ipcMain.handle(IPC_CHANNELS.AUTH_GET_RECOVERY_STATUS, (_event, params?: { vaultId?: string }) => {
    try {
      const vaultId = params?.vaultId ?? activeVaultId;
      if (!vaultId) {
        return { success: true, data: { hasRecoveryKey: false, keyHint: null, createdAt: null } };
      }
      if (!vaultAuthFileExists(vaultId)) {
        return { success: true, data: { hasRecoveryKey: false, keyHint: null, createdAt: null } };
      }
      const slot = readVaultAuthMetadata(vaultId).recoveryKeySlot ?? null;
      const hasRecoveryKey = slot !== null;
      return {
        success: true,
        data: {
          hasRecoveryKey,
          keyHint: hasRecoveryKey ? (slot?.keyHint ?? null) : null,
          createdAt: hasRecoveryKey ? (slot?.createdAt ?? null) : null,
        },
      };
    } catch (error) {
      return {
        success: false,
        error:
          error instanceof Error ? error.message : 'Unknown error while reading recovery status',
      };
    }
  });

  ipcMain.handle(
    IPC_CHANNELS.AUTH_GENERATE_RECOVERY_KEY,
    async (_event, params: { masterPassword: string }) => {
      const vaultId = activeVaultId;
      const dek = activeDek;
      if (!vaultId || !dek) {
        return { success: false, error: 'No vault is currently unlocked.' };
      }
      const password = params?.masterPassword ?? '';
      if (!password) {
        return { success: false, error: 'Current master password is required.' };
      }
      const verification = await verifyActiveVaultMasterPassword(password);
      if (!verification.valid) {
        return {
          success: false,
          error: verification.error ?? 'Invalid current master password.',
          ...(verification.retryAfterMs !== undefined
            ? { throttled: true, retryAfterMs: verification.retryAfterMs }
            : {}),
        };
      }
      let authMetadata: AuthMetadata;
      try {
        authMetadata = readVaultAuthMetadata(vaultId);
      } catch (error) {
        return {
          success: false,
          error: `Failed to read vault authentication data: ${error instanceof Error ? error.message : 'Unknown error'}. The vault may be corrupt.`,
        };
      }
      const generated = generateFormattedRecoveryKey();
      const rawBytes = generated.rawBytes;
      const formatted = generated.formatted;
      const keyHint = generated.keyHint;
      try {
        const recoverySlot = await createRecoveryKeySlot(dek, rawBytes, keyHint, vaultId);
        const newAuthMetadata: AuthMetadata = { ...authMetadata, recoveryKeySlot: recoverySlot };
        writeVaultAuthMetadata(vaultId, newAuthMetadata);
        return {
          success: true,
          data: {
            recoveryKey: formatted,
            keyHint: recoverySlot.keyHint,
            createdAt: recoverySlot.createdAt,
            vaultName: getVaultById(vaultId)?.name ?? '',
            vaultId,
          },
        };
      } finally {
        secureClear(rawBytes);
      }
    },
  );

  ipcMain.handle(IPC_CHANNELS.AUTH_GET_THROTTLE_STATUS, (_event, params?: { vaultId?: string }) => {
    try {
      const vaultId = params?.vaultId ?? activeVaultId;
      if (!vaultId) {
        return {
          success: true,
          data: { isThrottled: false, retryAfterMs: 0, failedAttempts: 0, lockedUntil: null },
        };
      }
      return { success: true, data: checkThrottle(vaultId) };
    } catch (error) {
      return {
        success: false,
        error:
          error instanceof Error ? error.message : 'Unknown error while reading throttle status',
      };
    }
  });

  ipcMain.handle(
    IPC_CHANNELS.AUTH_RECOVER_WITH_KEY,
    async (
      _event,
      {
        vaultId,
        recoveryKey,
        newMasterPassword,
      }: { vaultId: string; recoveryKey: string; newMasterPassword: string },
    ) => {
      try {
        await initializeSqlJs();

        if (!vaultId) {
          return { success: false, error: 'Vault is required to recover.' };
        }

        // Shared throttle bucket with unlock: recovery cannot be used to
        // bypass the unlock cooldown (and vice versa).
        const throttleStatus = checkThrottle(vaultId);
        if (throttleStatus.isThrottled) {
          logger.warn('Vault unlock throttled', {
            vaultId,
            failedAttempts: throttleStatus.failedAttempts,
            retryAfterMs: throttleStatus.retryAfterMs,
          });
          return {
            success: false,
            throttled: true,
            retryAfterMs: throttleStatus.retryAfterMs,
            failedAttempts: throttleStatus.failedAttempts,
            error: 'Too many failed attempts. Please wait and try again.',
          };
        }

        if (!vaultAuthFileExists(vaultId)) {
          return { success: false, error: 'Auth metadata not found for this vault.' };
        }
        const authMetadata = readVaultAuthMetadata(vaultId);
        const recoverySlot = authMetadata.recoveryKeySlot ?? null;
        if (!recoverySlot) {
          return { success: false, error: 'This vault has no recovery key configured.' };
        }
        if (!authMetadata.masterKeySlot) {
          return {
            success: false,
            error:
              'This vault does not use envelope encryption and cannot be recovered with a recovery key.',
          };
        }

        const strength = evaluateStrength(newMasterPassword);
        if (strength.score < 2) {
          return {
            success: false,
            error: `New master password too weak: ${strength.label}. Choose a stronger password.`,
          };
        }

        let rawRecoveryKey: Buffer | null = null;
        let recoveryKek: Buffer | null = null;
        let dek: Buffer | null = null;
        let reboundMetadata: AuthMetadata | null = null;
        try {
          rawRecoveryKey = parseFormattedRecoveryKey(recoveryKey);
          recoveryKek = await deriveKekFromRecoverySlot(rawRecoveryKey, recoverySlot);
          try {
            dek = unwrapDek(recoverySlot.wrappedDek, recoveryKek, recoverySlotAad(vaultId));
          } catch {
            // Restored vault: the recovery slot is AAD-bound to the
            // SOURCE vaultId. Retry once with that AAD.
            const sourceVaultId = authMetadata.restoredFromVaultId;
            if (!sourceVaultId || sourceVaultId === vaultId) {
              throw new Error('recovery unwrap failed');
            }
            dek = unwrapDek(recoverySlot.wrappedDek, recoveryKek, recoverySlotAad(sourceVaultId));
            reboundMetadata = await rebindRestoredVaultAad(
              vaultId,
              sourceVaultId,
              dek,
              newMasterPassword,
              authMetadata,
            );
          }
        } catch {
          if (dek) {
            secureClear(dek);
            dek = null;
          }
          const failure = recordFailure(vaultId);
          logger.warn('Vault recovery failed', {
            vaultId,
            failedAttempts: failure.failedAttempts,
            retryAfterMs: failure.retryAfterMs,
          });
          return {
            success: false,
            throttled: failure.retryAfterMs > 0,
            retryAfterMs: failure.retryAfterMs,
            failedAttempts: failure.failedAttempts,
            error: 'Invalid recovery key.',
          };
        } finally {
          secureClear(rawRecoveryKey);
          secureClear(recoveryKek);
        }

        if (!dek) {
          const failure = recordFailure(vaultId);
          logger.warn('Vault recovery failed', {
            vaultId,
            failedAttempts: failure.failedAttempts,
            retryAfterMs: failure.retryAfterMs,
          });
          return {
            success: false,
            throttled: failure.retryAfterMs > 0,
            retryAfterMs: failure.retryAfterMs,
            failedAttempts: failure.failedAttempts,
            error: 'Invalid recovery key.',
          };
        }

        if (
          authMetadata.verificationHash &&
          !verifyKeyAgainstHash(dek, authMetadata.verificationHash)
        ) {
          secureClear(dek);
          const failure = recordFailure(vaultId);
          logger.warn('Vault recovery failed', {
            vaultId,
            failedAttempts: failure.failedAttempts,
            retryAfterMs: failure.retryAfterMs,
          });
          return {
            success: false,
            throttled: failure.retryAfterMs > 0,
            retryAfterMs: failure.retryAfterMs,
            failedAttempts: failure.failedAttempts,
            error: 'Invalid recovery key.',
          };
        }

        // Verify DEK opens vault (SPDB or legacy) — design flow step 2.
        // Do not write auth metadata yet. If this fails, metadata stays unchanged.
        try {
          migrateVaultDatabase(vaultId, dek);
        } catch {
          secureClear(dek);
          return { success: false, error: 'Invalid recovery key.' };
        }
        openDatabaseForVault(vaultId, dek);

        try {
          const masterKeySlot = await createMasterKeySlot(dek, newMasterPassword, vaultId);
          const flat = flatFieldsFromParams(masterKeySlot.kdfParams);
          const nextGenerated = generateFormattedRecoveryKey();
          const nextRaw = nextGenerated.rawBytes;
          const nextFormatted = nextGenerated.formatted;
          const nextHint = nextGenerated.keyHint;
          const newRecoverySlot = await createRecoveryKeySlot(dek, nextRaw, nextHint, vaultId);
          secureClear(nextRaw);

          const baseMetadata = reboundMetadata ?? authMetadata;
          const newAuthMetadata: AuthMetadata = {
            ...baseMetadata,
            salt: Buffer.from(masterKeySlot.salt, 'base64'),
            ...flat,
            verificationHash: hashKeyForVerification(dek),
            kdfParams: masterKeySlot.kdfParams,
            kdfVersion: KDF_VERSION,
            masterKeySlot,
            recoveryKeySlot: newRecoverySlot,
            vaultFormatVersion: baseMetadata.vaultFormatVersion ?? 2,
            restoredFromVaultId: undefined,
          };
          writeVaultAuthMetadata(vaultId, newAuthMetadata);
          saveDatabase();

          activeVaultId = vaultId;
          activeDek = dek;
          dek = null;
          currentSalt = newAuthMetadata.salt;
          sessionMasterPassword = newMasterPassword;
          currentKdfAlgorithm = flat.kdfAlgorithm;
          currentKdfIterations = flat.kdfIterations;

          resetThrottle(vaultId);

          return {
            success: true,
            vaultId,
            data: {
              recoveryKey: nextFormatted,
              keyHint: newRecoverySlot.keyHint,
              createdAt: newRecoverySlot.createdAt,
              vaultName: getVaultById(vaultId)?.name ?? '',
              vaultId,
            },
          };
        } catch (error) {
          secureClear(dek);
          return {
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error during vault recovery',
          };
        }
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error during vault recovery',
        };
      }
    },
  );
}
