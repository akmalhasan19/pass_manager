import { BrowserWindow, dialog, ipcMain } from 'electron';
import { existsSync, unlinkSync, copyFileSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { IPC_CHANNELS } from '../../shared/ipcChannels';
import { secureClear, secureClearString } from '../../shared/secureMemory';
import type {
  AuthMetadata,
  RecoveryKeySlot,
  RemoveKeyfileRequest,
  SetKeyfileRequest,
  VaultLockReason,
  WrappedKeySlot,
} from '../../shared/types';
import { DEFAULT_AUTO_LOCK_TIME, KDF_VERSION, KEYFILE_CONFIG } from '../../shared/constants';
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
  combineKekWithKeyfile,
} from '../crypto/envelopeCrypto';
import {
  generateKeyfile,
  KeyfileError,
  keyfileFingerprintFromDigest,
  readAndDigestKeyfile,
} from '../crypto/keyfile';
import {
  initializeSqlJs,
  openDatabaseForVault,
  closeDatabase,
  saveDatabase,
  isDatabaseOpen,
  getDatabase,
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
import {
  autoSyncOnUnlock,
  cancelPendingWebDavSync,
  startPeriodicWebDavSync,
} from '../services/webdavSyncService';
import { flushAndClearUsageTracking } from '../services/usageTrackingService';
import { checkThrottle, recordFailure, resetThrottle } from '../services/unlockThrottleService';
import {
  extendAutoLock,
  getAutoLockStatus,
  recordVaultActivity,
  startAutoLockWatchdog,
  stopAutoLockWatchdog,
} from '../services/autoLockService';
import { runAutoPurgeFromSettings } from './trashHandlers';
import { purgeTempDirectorySecurely } from './fileHandlers';
import {
  flushPreUnlockAuditEvents,
  recordAuditEvent,
  recordPreUnlockAuditEvent,
} from '../services/auditLogService';

/**
 * Buffers pre-unlock failure audit events in RAM (best-effort, never throws).
 */
function bufferUnlockFailureAudit(
  vaultId: string,
  failure: { failedAttempts: number; retryAfterMs: number },
  reason: string = 'invalid_password',
): void {
  recordPreUnlockAuditEvent(vaultId, {
    eventType: 'unlock_failed',
    severity: 'warning',
    source: 'desktop',
    metadata: { failedAttempts: failure.failedAttempts, reason },
  });
  if (failure.retryAfterMs > 0) {
    recordPreUnlockAuditEvent(vaultId, {
      eventType: 'unlock_throttled',
      severity: 'critical',
      source: 'desktop',
      metadata: {
        failedAttempts: failure.failedAttempts,
        retryAfterMs: failure.retryAfterMs,
      },
    });
  }
}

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
 * SHA-256 digest of the active vault's keyfile while unlocked (never the path
 * or raw bytes). Used for re-authentication flows such as password change or
 * Recovery Kit generation without prompting for the keyfile again. Wiped on
 * lock, keyfile removal, and recovery reset.
 */
let sessionKeyfileDigest: Buffer | null = null;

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
 * Reads a keyfile and verifies its fingerprint against the slot before
 * returning the digest. Caller owns and must wipe the returned buffer.
 */
function readVerifiedKeyfileDigest(slot: WrappedKeySlot, keyfilePath?: string): Buffer {
  if (typeof keyfilePath !== 'string' || keyfilePath.trim().length === 0) {
    throw new KeyfileError('Keyfile is required for this vault.', 'MISSING_PATH');
  }
  const keyfile = readAndDigestKeyfile(keyfilePath);
  const expected = slot.keyfileFingerprint?.toLowerCase();
  if (!expected || keyfile.fingerprint !== expected) {
    secureClear(keyfile.digest);
    throw new KeyfileError('Selected keyfile does not match this vault.', 'MISMATCH');
  }
  return keyfile.digest;
}

/**
 * Returns the cached session keyfile digest when it matches the given slot.
 * The returned buffer is owned by module state and must NOT be wiped by callers.
 */
function getActiveKeyfileDigestForSlot(slot: WrappedKeySlot): Buffer | null {
  if (!slot.keyfileRequired || !sessionKeyfileDigest || !slot.keyfileFingerprint) {
    return null;
  }
  if (
    keyfileFingerprintFromDigest(sessionKeyfileDigest) !== slot.keyfileFingerprint?.toLowerCase()
  ) {
    return null;
  }
  return sessionKeyfileDigest;
}

function keyfileFailureReason(error: unknown): string {
  if (error instanceof KeyfileError) {
    return error.code === 'MISMATCH' ? 'keyfile_mismatch' : 'keyfile_invalid';
  }
  return 'invalid_password';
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

/**
 * Wraps the vault DEK into a fresh master key slot. When `keyfileDigest` is
 * provided, the password KEK is combined with it via HKDF and the resulting
 * slot records `keyfileRequired` + `keyfileFingerprint` (never the path).
 */
async function buildMasterKeySlot(
  dek: Buffer,
  masterPassword: string,
  vaultId: string,
  keyfileDigest: Buffer | null,
): Promise<WrappedKeySlot> {
  const salt = generateSalt();
  const derived = await deriveMasterKeyWithFallback(masterPassword, salt, DEFAULT_ARGON2ID_PARAMS);
  let passwordKek: Buffer | null = derived.key;
  let combinedKek: Buffer | null = null;
  try {
    let slotKek = passwordKek;
    if (keyfileDigest) {
      combinedKek = combineKekWithKeyfile(passwordKek, keyfileDigest);
      secureClear(passwordKek);
      passwordKek = null;
      slotKek = combinedKek;
    }
    const effectiveParams = derived.fallbackOccurred
      ? { algorithm: 'pbkdf2' as const, iterations: DEFAULT_PBKDF2_ITERATIONS }
      : DEFAULT_ARGON2ID_PARAMS;
    const slot: WrappedKeySlot = {
      wrappedDek: wrapDek(dek, slotKek, masterSlotAad(vaultId)),
      salt: salt.toString('base64'),
      kdfAlgorithm: effectiveParams.algorithm,
      kdfParams: effectiveParams,
      createdAt: Date.now(),
    };
    if (keyfileDigest) {
      slot.keyfileRequired = true;
      slot.keyfileFingerprint = keyfileFingerprintFromDigest(keyfileDigest);
    }
    return slot;
  } finally {
    secureClear(passwordKek);
    secureClear(combinedKek);
    passwordKek = null;
    combinedKek = null;
  }
}

export async function createMasterKeySlot(
  dek: Buffer,
  masterPassword: string,
  vaultId: string,
  keyfilePath?: string,
): Promise<WrappedKeySlot> {
  let keyfileDigest: Buffer | null = null;
  try {
    if (typeof keyfilePath === 'string' && keyfilePath.trim().length > 0) {
      keyfileDigest = readAndDigestKeyfile(keyfilePath).digest;
    }
    return await buildMasterKeySlot(dek, masterPassword, vaultId, keyfileDigest);
  } finally {
    secureClear(keyfileDigest);
    keyfileDigest = null;
  }
}

async function deriveMasterSlotKekWithDigest(
  masterPassword: string,
  slot: WrappedKeySlot,
  keyfileDigest: Buffer | null,
): Promise<Buffer> {
  const salt = Buffer.from(slot.salt, 'base64');
  let passwordKek: Buffer | null = null;
  let combinedKek: Buffer | null = null;
  try {
    passwordKek = await deriveMasterKey(masterPassword, salt, slot.kdfParams);
    if (slot.keyfileRequired === true) {
      if (!keyfileDigest) {
        throw new KeyfileError('Keyfile is required for this vault.', 'MISSING_PATH');
      }
      combinedKek = combineKekWithKeyfile(passwordKek, keyfileDigest);
      secureClear(passwordKek);
      passwordKek = null;
      const result = combinedKek;
      combinedKek = null;
      return result;
    }
    const result = passwordKek;
    passwordKek = null;
    return result;
  } finally {
    secureClear(passwordKek);
    secureClear(combinedKek);
    passwordKek = null;
    combinedKek = null;
  }
}

/**
 * Derives the KEK for a master key slot. When the slot requires a keyfile,
 * the password KEK is combined with the keyfile digest via HKDF-SHA256.
 * All intermediate buffers are wiped before returning.
 */
async function deriveMasterSlotKek(
  masterPassword: string,
  slot: WrappedKeySlot,
  keyfilePath?: string,
): Promise<Buffer> {
  let keyfileDigest: Buffer | null = null;
  try {
    if (slot.keyfileRequired === true) {
      keyfileDigest = readVerifiedKeyfileDigest(slot, keyfilePath);
    }
    return await deriveMasterSlotKekWithDigest(masterPassword, slot, keyfileDigest);
  } finally {
    secureClear(keyfileDigest);
    keyfileDigest = null;
  }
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
  keyfilePath?: string,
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
    let failureReason = 'verification_failed';
    let failureMessage = 'Invalid current master password.';
    let kek: Buffer | null = null;
    let verifiedDek: Buffer | null = null;
    try {
      if (authMetadata.masterKeySlot) {
        const slot = authMetadata.masterKeySlot;
        let keyfileDigest: Buffer | null = null;
        try {
          if (
            slot.keyfileRequired === true &&
            typeof keyfilePath === 'string' &&
            keyfilePath.trim().length > 0
          ) {
            kek = await deriveMasterSlotKek(password, slot, keyfilePath);
          } else {
            if (slot.keyfileRequired === true) {
              keyfileDigest = getActiveKeyfileDigestForSlot(slot);
              if (!keyfileDigest) {
                throw new KeyfileError(
                  'Keyfile is required to verify the current master password.',
                  'MISSING_PATH',
                );
              }
            }
            kek = await deriveMasterSlotKekWithDigest(password, slot, keyfileDigest);
          }
          verifiedDek = unwrapDek(slot.wrappedDek, kek, masterSlotAad(vaultId));
          valid = verifiedDek.equals(dek);
        } catch (error) {
          valid = false;
          if (error instanceof KeyfileError) {
            failureReason = keyfileFailureReason(error);
            failureMessage = error.message;
          }
        } finally {
          // SECURITY: Wipe sensitive material before leaving scope
          keyfileDigest = null;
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
      recordAuditEvent({
        eventType: 'unlock_failed',
        severity: 'warning',
        source: 'desktop',
        metadata: { failedAttempts: failure.failedAttempts, reason: failureReason },
      });
      if (failure.retryAfterMs > 0) {
        recordAuditEvent({
          eventType: 'unlock_throttled',
          severity: 'critical',
          source: 'desktop',
          metadata: {
            failedAttempts: failure.failedAttempts,
            retryAfterMs: failure.retryAfterMs,
          },
        });
      }
      return {
        valid: false,
        error: failureMessage,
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
 * Result of verifying credentials for a NON-ACTIVE vault (cross-vault
 * transfer, Task 3.1). On success the caller owns the returned DEK buffer
 * and MUST wipe it with `secureClear()` when done.
 */
export type TargetVaultAuthResult =
  | { ok: true; dek: Buffer }
  | {
      ok: false;
      error: string;
      code?: 'KEYFILE_REQUIRED' | 'INVALID_CREDENTIALS' | 'THROTTLED' | 'VAULT_UNAVAILABLE';
      retryAfterMs?: number;
      throttled?: boolean;
      failedAttempts?: number;
    };

/**
 * Unwraps the DEK of a non-active vault from its Master Password (+ optional
 * Keyfile 2FA), reusing the exact throttle bucket and key-derivation logic of
 * `unlockVault` so the cross-vault transfer dialog can never be used to
 * bypass brute-force protection on another vault.
 *
 * Supports: v3 `masterKeySlot` (Argon2id / PBKDF2 KDF params), legacy PBKDF2
 * metadata verified via `verificationHash`, Keyfile 2FA (`keyfileRequired`),
 * and restored-vault AAD retry (`restoredFromVaultId`, read-only — unlike
 * `unlockVault` this helper never re-binds the slot or writes auth metadata).
 *
 * SECURITY: KEK, keyfile digest and every intermediate buffer are wiped via
 * `secureClear()` on both success and failure paths. Only the returned DEK
 * (success) survives, owned by the caller.
 */
export async function unwrapNonActiveVaultDek(
  vaultId: string,
  masterPassword: string,
  keyfilePath?: string,
): Promise<TargetVaultAuthResult> {
  let password = typeof masterPassword === 'string' ? masterPassword : '';
  try {
    if (!vaultId || typeof vaultId !== 'string') {
      return { ok: false, error: 'Target vault is required.', code: 'VAULT_UNAVAILABLE' };
    }
    if (!password) {
      return { ok: false, error: 'Master password is required.', code: 'INVALID_CREDENTIALS' };
    }

    const throttleStatus = checkThrottle(vaultId);
    if (throttleStatus.isThrottled) {
      return {
        ok: false,
        error: 'Too many failed attempts. Please try again later.',
        code: 'THROTTLED',
        throttled: true,
        retryAfterMs: throttleStatus.retryAfterMs,
        failedAttempts: throttleStatus.failedAttempts,
      };
    }

    if (!vaultAuthFileExists(vaultId)) {
      return {
        ok: false,
        error: 'Auth metadata not found for this vault.',
        code: 'VAULT_UNAVAILABLE',
      };
    }

    let authMetadata: AuthMetadata;
    try {
      authMetadata = readVaultAuthMetadata(vaultId);
    } catch {
      return {
        ok: false,
        error: 'Failed to read target vault authentication data.',
        code: 'VAULT_UNAVAILABLE',
      };
    }

    const fail = (
      error: string,
      code: 'INVALID_CREDENTIALS' | 'KEYFILE_REQUIRED',
    ): TargetVaultAuthResult => {
      if (code === 'KEYFILE_REQUIRED') {
        // Missing keyfile is not a password guess: do not burn throttle budget,
        // the UI prompts for the keyfile and the user retries.
        return { ok: false, error, code };
      }
      const failure = recordFailure(vaultId);
      return {
        ok: false,
        error,
        code,
        throttled: failure.retryAfterMs > 0,
        retryAfterMs: failure.retryAfterMs,
        failedAttempts: failure.failedAttempts,
      };
    };

    if (authMetadata.masterKeySlot) {
      const slot = authMetadata.masterKeySlot;
      if (slot.keyfileRequired === true && !(keyfilePath && keyfilePath.trim().length > 0)) {
        return fail('Keyfile is required for this vault.', 'KEYFILE_REQUIRED');
      }
      let kek: Buffer | null = null;
      let keyfileDigest: Buffer | null = null;
      let dek: Buffer | null = null;
      try {
        if (slot.keyfileRequired === true) {
          try {
            keyfileDigest = readVerifiedKeyfileDigest(slot, keyfilePath);
          } catch (error) {
            if (error instanceof KeyfileError && error.code === 'MISMATCH') {
              return fail('Selected keyfile does not match this vault.', 'INVALID_CREDENTIALS');
            }
            return fail('Keyfile is required for this vault.', 'KEYFILE_REQUIRED');
          }
        }
        kek = await deriveMasterSlotKekWithDigest(password, slot, keyfileDigest);
        try {
          dek = unwrapDek(slot.wrappedDek, kek, masterSlotAad(vaultId));
        } catch {
          const sourceVaultId = authMetadata.restoredFromVaultId;
          if (!sourceVaultId || sourceVaultId === vaultId) {
            return fail('Invalid master password.', 'INVALID_CREDENTIALS');
          }
          try {
            dek = unwrapDek(slot.wrappedDek, kek, masterSlotAad(sourceVaultId));
          } catch {
            return fail('Invalid master password.', 'INVALID_CREDENTIALS');
          }
        }
        resetThrottle(vaultId);
        const result = dek;
        dek = null;
        return { ok: true, dek: result };
      } finally {
        secureClear(kek);
        secureClear(keyfileDigest);
        secureClear(dek);
        kek = null;
        keyfileDigest = null;
        dek = null;
      }
    }

    // Legacy vault (no masterKeySlot): DEK is the derived key itself.
    const kdfParams = effectiveKdfParamsFromMetadata(authMetadata);
    if (!kdfParams) {
      return {
        ok: false,
        error: 'Target vault authentication data is corrupt.',
        code: 'VAULT_UNAVAILABLE',
      };
    }
    if (!Buffer.isBuffer(authMetadata.salt) || authMetadata.salt.length === 0) {
      return {
        ok: false,
        error: 'Target vault authentication data is corrupt.',
        code: 'VAULT_UNAVAILABLE',
      };
    }
    const legacyKey = await deriveMasterKey(password, authMetadata.salt, kdfParams);
    if (!verifyKeyAgainstHash(legacyKey, authMetadata.verificationHash)) {
      secureClear(legacyKey);
      return fail('Invalid master password.', 'INVALID_CREDENTIALS');
    }
    resetThrottle(vaultId);
    return { ok: true, dek: legacyKey };
  } finally {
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
  secureClear(sessionKeyfileDigest);
  activeDek = null;
  currentSalt = null;
  sessionMasterPassword = null;
  activeVaultId = null;
  currentKdfAlgorithm = 'pbkdf2';
  currentKdfIterations = DEFAULT_PBKDF2_ITERATIONS;
  sessionKeyfileDigest = null;
}

/**
 * Reads the configured auto-lock duration (ms) from the vault settings table.
 * Falls back to `DEFAULT_AUTO_LOCK_TIME` when the database is closed or the
 * stored value is missing/invalid. Both the legacy snake_case key created by
 * the schema and the camelCase key written by the renderer settings store are
 * honoured.
 */
function readAutoLockTimeSettingMs(): number {
  if (!isDatabaseOpen()) {
    return DEFAULT_AUTO_LOCK_TIME;
  }
  try {
    const db = getDatabase();
    if (!db) {
      return DEFAULT_AUTO_LOCK_TIME;
    }
    const stmt = db.prepare('SELECT key, value FROM settings WHERE key IN (?, ?)');
    try {
      stmt.bind(['autoLockTime', 'auto_lock_time']);
      const values: Record<string, string> = {};
      while (stmt.step()) {
        const row = stmt.getAsObject() as { key: string; value: string };
        values[row.key] = row.value;
      }
      const raw = values.autoLockTime ?? values.auto_lock_time;
      if (raw === undefined) {
        return DEFAULT_AUTO_LOCK_TIME;
      }
      const parsed = Number.parseInt(raw, 10);
      if (!Number.isFinite(parsed) || parsed < 0) {
        return DEFAULT_AUTO_LOCK_TIME;
      }
      return parsed;
    } finally {
      stmt.free();
    }
  } catch {
    return DEFAULT_AUTO_LOCK_TIME;
  }
}

/**
 * Notify renderer windows that the vault was locked by the Main Process
 * (auto-lock watchdog or direct OS lock/suspend). The renderer only resets
 * its local session state; the vault is already locked here.
 */
export function notifyRendererVaultLocked(vaultId: string | null, reason: VaultLockReason): void {
  try {
    const windows = BrowserWindow?.getAllWindows?.() ?? [];
    for (const win of windows) {
      if (!win.isDestroyed()) {
        win.webContents.send(IPC_CHANNELS.AUTH_LOCKED, { vaultId, reason });
      }
    }
  } catch (error) {
    logger.warn('Failed to notify renderer of vault lock', {
      reason,
      cause: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Main-Process lock callback used by the auto-lock watchdog and OS events.
 * Locks the vault first, then informs the renderer.
 */
function lockVaultForReason(reason: VaultLockReason): void {
  const lockedVaultId = lockCurrentVault(reason);
  notifyRendererVaultLocked(lockedVaultId, reason);
}

/**
 * Start (or restart) the Main-Process auto-lock watchdog using the auto-lock
 * duration stored in the currently open vault database.
 */
function startWatchdogForActiveVault(): void {
  startAutoLockWatchdog(readAutoLockTimeSettingMs(), { onLock: lockVaultForReason });
}

/**
 * Locks the currently active vault: stops the auto-lock watchdog, saves and
 * closes the database, wipes key material, and resets session state.
 *
 * Returns the vault ID that was locked, or null if no vault was active.
 */
export function lockCurrentVault(reason: VaultLockReason = 'manual'): string | null {
  const lockedVaultId = activeVaultId;

  // Cancel any debounced WebDAV auto-sync before keys/database are torn down.
  if (lockedVaultId) {
    cancelPendingWebDavSync(lockedVaultId);
  } else {
    cancelPendingWebDavSync();
  }

  stopAutoLockWatchdog();

  // Persist buffered local usage stats before keys/DB are torn down.
  flushAndClearUsageTracking();

  // Wipe the decrypted in-memory search index first, so no notes or
  // custom-field plaintext survives even if the save below aborts on a
  // sync conflict.
  clearSearchIndex();

  clearClipboardOnLock();

  // SECURITY: Wipe any plaintext attachment leftovers in temp/ so no
  // decrypted file survives the lock on disk.
  purgeTempDirectorySecurely();

  if (isDatabaseOpen()) {
    recordAuditEvent({
      eventType: 'vault_locked',
      severity: 'info',
      source: reason === 'os_lock_screen' || reason === 'os_suspend' ? 'system' : 'desktop',
      metadata: { reason },
    });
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

  if (lockedVaultId) {
    logger.info('Vault locked', { vaultId: lockedVaultId, reason });
  }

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
  keyfileDigest: Buffer | null = null,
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

  const masterKeySlot = await buildMasterKeySlot(dek, passwordForSlot, vaultId, keyfileDigest);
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
  keyfilePath?: string,
): Promise<UnlockVaultResult> {
  let dek: Buffer | null = null;
  let sessionSalt: Buffer | null = null;
  let sessionKdfAlgorithm: 'pbkdf2' | 'argon2id' = 'pbkdf2';
  let sessionKdfIterations = DEFAULT_PBKDF2_ITERATIONS;
  let needsMigration = false;
  let pendingKeyfileDigest: Buffer | null = null;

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
      recordPreUnlockAuditEvent(vaultId, {
        eventType: 'unlock_throttled',
        severity: 'critical',
        source: 'desktop',
        metadata: {
          failedAttempts: throttleStatus.failedAttempts,
          retryAfterMs: throttleStatus.retryAfterMs,
        },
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
      let keyfileDigest: Buffer | null = null;
      let rebindSourceVaultId: string | null = null;
      try {
        let firstUnwrapError: unknown = null;
        try {
          if (slot.keyfileRequired === true) {
            keyfileDigest = readVerifiedKeyfileDigest(slot, keyfilePath);
          }
          kek = await deriveMasterSlotKekWithDigest(masterPassword, slot, keyfileDigest);
          dek = unwrapDek(slot.wrappedDek, kek, masterSlotAad(vaultId));
        } catch (error) {
          if (error instanceof KeyfileError) {
            throw error;
          }
          firstUnwrapError = error;
        }

        if (!dek) {
          // Restored vault: the slot is AAD-bound to the SOURCE vaultId.
          // Retry once with that AAD; success triggers a re-bind below.
          const sourceVaultId = authMetadata.restoredFromVaultId;
          if (!sourceVaultId || sourceVaultId === vaultId || !kek) {
            throw firstUnwrapError instanceof Error
              ? firstUnwrapError
              : new Error('Invalid master password.');
          }
          try {
            dek = unwrapDek(slot.wrappedDek, kek, masterSlotAad(sourceVaultId));
            rebindSourceVaultId = sourceVaultId;
          } catch {
            throw firstUnwrapError instanceof Error
              ? firstUnwrapError
              : new Error('Invalid master password.');
          }
        }

        pendingKeyfileDigest = keyfileDigest;
        keyfileDigest = null;
      } catch (error) {
        const keyfileError = error instanceof KeyfileError ? error : null;
        const reason = keyfileFailureReason(error);
        secureClear(keyfileDigest);
        keyfileDigest = null;
        const failure = recordFailure(vaultId);
        bufferUnlockFailureAudit(vaultId, failure, reason);
        logger.warn('Vault unlock failed', {
          vaultId,
          failedAttempts: failure.failedAttempts,
          retryAfterMs: failure.retryAfterMs,
          reason,
        });
        return {
          success: false,
          throttled: failure.retryAfterMs > 0,
          retryAfterMs: failure.retryAfterMs,
          failedAttempts: failure.failedAttempts,
          error: keyfileError ? keyfileError.message : 'Invalid master password.',
        };
      } finally {
        secureClear(kek);
        secureClear(keyfileDigest);
        kek = null;
        keyfileDigest = null;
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
            pendingKeyfileDigest,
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
        bufferUnlockFailureAudit(vaultId, failure);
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
      bufferUnlockFailureAudit(vaultId, failure);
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
    secureClear(sessionKeyfileDigest);
    sessionKeyfileDigest = pendingKeyfileDigest;
    pendingKeyfileDigest = null;

    resetThrottle(vaultId);

    // Flushes buffered pre-unlock events, records vault_unlocked, and persists.
    flushPreUnlockAuditEvents(vaultId);

    scheduleSearchIndexBuild();
    scheduleTrashAutoPurge();
    startWatchdogForActiveVault();

    // Start periodic background WebDAV sync scheduler for the unlocked vault.
    startPeriodicWebDavSync(vaultId);

    // Non-blocking WebDAV auto-sync on unlock (honors autoSyncOnUnlock flag).
    const unlockedDek = activeDek;
    if (unlockedDek) {
      void autoSyncOnUnlock(vaultId, unlockedDek);
    }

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
  } finally {
    secureClear(pendingKeyfileDigest);
    pendingKeyfileDigest = null;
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
      {
        masterPassword,
        vaultId: _requestedVaultId,
        keyfilePath,
      }: { masterPassword: string; vaultId?: string; keyfilePath?: string },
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
        let keyfileDigest: Buffer | null = null;
        let masterKeySlot: WrappedKeySlot;
        try {
          if (typeof keyfilePath === 'string' && keyfilePath.trim().length > 0) {
            keyfileDigest = readAndDigestKeyfile(keyfilePath).digest;
          }
          masterKeySlot = await buildMasterKeySlot(dek, masterPassword, vault.id, keyfileDigest);
        } catch (error) {
          secureClear(dek);
          secureClear(keyfileDigest);
          keyfileDigest = null;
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
          secureClear(keyfileDigest);
          keyfileDigest = null;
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
          secureClear(sessionKeyfileDigest);
          sessionKeyfileDigest = keyfileDigest;
          keyfileDigest = null;

          scheduleSearchIndexBuild();
          startWatchdogForActiveVault();

          return { success: true, vaultId: vault.id };
        } catch (innerError) {
          secureClear(dek);
          secureClear(keyfileDigest);
          keyfileDigest = null;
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
      {
        masterPassword,
        vaultId: requestedVaultId,
        keyfilePath,
      }: { masterPassword: string; vaultId?: string; keyfilePath?: string },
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

        return await unlockVault(vaultId, masterPassword, keyfilePath);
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

  ipcMain.handle(IPC_CHANNELS.AUTH_ACTIVITY_HEARTBEAT, () => {
    try {
      recordVaultActivity('renderer');
      return { success: true };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error during activity heartbeat',
      };
    }
  });

  ipcMain.handle(IPC_CHANNELS.AUTH_EXTEND_AUTO_LOCK, () => {
    try {
      const status = extendAutoLock();
      return { success: true, data: status };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error extending auto-lock',
      };
    }
  });

  ipcMain.handle(IPC_CHANNELS.AUTH_GET_AUTO_LOCK_STATUS, () => {
    try {
      return { success: true, data: getAutoLockStatus() };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error reading auto-lock status',
      };
    }
  });

  ipcMain.handle(IPC_CHANNELS.AUTH_GET_KEYFILE_STATUS, (_event, params?: { vaultId?: string }) => {
    try {
      const vaultId = params?.vaultId ?? activeVaultId;
      if (!vaultId || !vaultAuthFileExists(vaultId)) {
        return { success: true, data: { enabled: false, fingerprint: null } };
      }
      const authMetadata = readVaultAuthMetadata(vaultId);
      const slot = authMetadata.masterKeySlot;
      const enabled = slot?.keyfileRequired === true;
      return {
        success: true,
        data: {
          enabled,
          fingerprint: enabled ? (slot?.keyfileFingerprint ?? null) : null,
        },
      };
    } catch (error) {
      return {
        success: false,
        error:
          error instanceof Error ? error.message : 'Unknown error while reading keyfile status',
      };
    }
  });

  ipcMain.handle(IPC_CHANNELS.AUTH_SELECT_KEYFILE_DIALOG, async () => {
    try {
      const result = await dialog.showOpenDialog({
        title: 'Select Keyfile',
        properties: ['openFile'],
      });
      if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
        return { success: true, data: null };
      }
      const filePath = result.filePaths[0];
      const keyfile = readAndDigestKeyfile(filePath);
      try {
        return {
          success: true,
          data: {
            filePath,
            fileName: basename(filePath),
            fingerprint: keyfile.fingerprint,
          },
        };
      } finally {
        secureClear(keyfile.digest);
      }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unable to select keyfile.',
      };
    }
  });

  ipcMain.handle(IPC_CHANNELS.AUTH_GENERATE_KEYFILE_DIALOG, async () => {
    try {
      const result = await dialog.showSaveDialog({
        title: 'Generate Keyfile',
        defaultPath: `securepass-keyfile${KEYFILE_CONFIG.GENERATED_FILE_EXTENSION}`,
        filters: [{ name: 'SecurePass Keyfile', extensions: ['spkey'] }],
      });
      if (result.canceled || !result.filePath) {
        return { success: true, data: null };
      }
      let targetPath = result.filePath;
      if (!targetPath.toLowerCase().endsWith(KEYFILE_CONFIG.GENERATED_FILE_EXTENSION)) {
        targetPath += KEYFILE_CONFIG.GENERATED_FILE_EXTENSION;
      }
      const generated = generateKeyfile(targetPath);
      return { success: true, data: generated };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unable to generate keyfile.',
      };
    }
  });

  ipcMain.handle(IPC_CHANNELS.AUTH_SET_KEYFILE, async (_event, request: SetKeyfileRequest) => {
    let currentMasterPassword =
      typeof request?.currentMasterPassword === 'string' ? request.currentMasterPassword : '';
    let newKeyfileDigest: Buffer | null = null;
    try {
      const vaultId = activeVaultId;
      const dek = activeDek;
      if (!vaultId || !dek) {
        return { success: false, error: 'No vault is currently unlocked.' };
      }
      if (!currentMasterPassword) {
        return { success: false, error: 'Current master password is required.' };
      }
      const newKeyfilePath =
        typeof request?.newKeyfilePath === 'string' ? request.newKeyfilePath.trim() : '';
      if (!newKeyfilePath) {
        return { success: false, error: 'A new keyfile path is required.' };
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
      const currentSlot = authMetadata.masterKeySlot;
      if (!currentSlot) {
        return {
          success: false,
          error: 'This vault does not use envelope encryption and cannot use keyfile protection.',
        };
      }

      const wasEnabled = currentSlot.keyfileRequired === true;
      const currentKeyfilePath =
        typeof request?.currentKeyfilePath === 'string' ? request.currentKeyfilePath.trim() : '';
      if (wasEnabled && !currentKeyfilePath) {
        return {
          success: false,
          error: 'Current keyfile is required to rotate keyfile protection.',
        };
      }

      const verification = await verifyActiveVaultMasterPassword(
        currentMasterPassword,
        wasEnabled ? currentKeyfilePath : undefined,
      );
      if (!verification.valid) {
        return {
          success: false,
          error: verification.error ?? 'Invalid current master password.',
          ...(verification.retryAfterMs !== undefined
            ? { throttled: true, retryAfterMs: verification.retryAfterMs }
            : {}),
        };
      }

      const keyfile = readAndDigestKeyfile(newKeyfilePath);
      newKeyfileDigest = keyfile.digest;
      const newFingerprint = keyfile.fingerprint;

      const masterKeySlot = await buildMasterKeySlot(
        dek,
        currentMasterPassword,
        vaultId,
        newKeyfileDigest,
      );
      const flat = flatFieldsFromParams(masterKeySlot.kdfParams);
      const newAuthMetadata: AuthMetadata = {
        ...authMetadata,
        salt: Buffer.from(masterKeySlot.salt, 'base64'),
        ...flat,
        kdfParams: masterKeySlot.kdfParams,
        kdfVersion: KDF_VERSION,
        masterKeySlot,
      };
      writeVaultAuthMetadata(vaultId, newAuthMetadata);

      secureClear(sessionKeyfileDigest);
      sessionKeyfileDigest = newKeyfileDigest;
      newKeyfileDigest = null;
      currentSalt = newAuthMetadata.salt;
      sessionMasterPassword = currentMasterPassword;
      currentKdfAlgorithm = flat.kdfAlgorithm;
      currentKdfIterations = flat.kdfIterations;

      recordAuditEvent({
        eventType: wasEnabled ? 'keyfile_rotated' : 'keyfile_enabled',
        severity: 'critical',
        source: 'desktop',
        metadata: { keyfileFingerprint: newFingerprint },
      });

      return {
        success: true,
        data: { enabled: true, fingerprint: newFingerprint },
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unable to configure keyfile protection.',
      };
    } finally {
      secureClear(newKeyfileDigest);
      newKeyfileDigest = null;
      currentMasterPassword = secureClearString(currentMasterPassword);
    }
  });

  ipcMain.handle(
    IPC_CHANNELS.AUTH_REMOVE_KEYFILE,
    async (_event, request: RemoveKeyfileRequest) => {
      let currentMasterPassword =
        typeof request?.currentMasterPassword === 'string' ? request.currentMasterPassword : '';
      let currentKeyfilePath =
        typeof request?.currentKeyfilePath === 'string' ? request.currentKeyfilePath.trim() : '';
      try {
        const vaultId = activeVaultId;
        const dek = activeDek;
        if (!vaultId || !dek) {
          return { success: false, error: 'No vault is currently unlocked.' };
        }
        if (!currentMasterPassword) {
          return { success: false, error: 'Current master password is required.' };
        }
        if (!currentKeyfilePath) {
          return {
            success: false,
            error: 'Current keyfile is required to remove keyfile protection.',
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
        const currentSlot = authMetadata.masterKeySlot;
        if (!currentSlot) {
          return {
            success: false,
            error: 'This vault does not use envelope encryption and cannot use keyfile protection.',
          };
        }
        if (currentSlot.keyfileRequired !== true) {
          return { success: false, error: 'Keyfile protection is not enabled for this vault.' };
        }
        const previousFingerprint = currentSlot.keyfileFingerprint ?? null;

        const verification = await verifyActiveVaultMasterPassword(
          currentMasterPassword,
          currentKeyfilePath,
        );
        if (!verification.valid) {
          return {
            success: false,
            error: verification.error ?? 'Invalid current master password.',
            ...(verification.retryAfterMs !== undefined
              ? { throttled: true, retryAfterMs: verification.retryAfterMs }
              : {}),
          };
        }

        const masterKeySlot = await buildMasterKeySlot(dek, currentMasterPassword, vaultId, null);
        const flat = flatFieldsFromParams(masterKeySlot.kdfParams);
        const newAuthMetadata: AuthMetadata = {
          ...authMetadata,
          salt: Buffer.from(masterKeySlot.salt, 'base64'),
          ...flat,
          kdfParams: masterKeySlot.kdfParams,
          kdfVersion: KDF_VERSION,
          masterKeySlot,
        };
        writeVaultAuthMetadata(vaultId, newAuthMetadata);

        secureClear(sessionKeyfileDigest);
        sessionKeyfileDigest = null;
        currentSalt = newAuthMetadata.salt;
        sessionMasterPassword = currentMasterPassword;
        currentKdfAlgorithm = flat.kdfAlgorithm;
        currentKdfIterations = flat.kdfIterations;

        recordAuditEvent({
          eventType: 'keyfile_removed',
          severity: 'critical',
          source: 'desktop',
          metadata: previousFingerprint ? { keyfileFingerprint: previousFingerprint } : undefined,
        });

        return { success: true, data: { enabled: false, fingerprint: null } };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unable to remove keyfile protection.',
        };
      } finally {
        currentMasterPassword = secureClearString(currentMasterPassword);
        currentKeyfilePath = secureClearString(currentKeyfilePath);
      }
    },
  );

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
        let changeKeyfileDigest: Buffer | null = null;
        if (authMetadata.masterKeySlot) {
          const slot = authMetadata.masterKeySlot;
          if (slot.keyfileRequired === true) {
            changeKeyfileDigest = getActiveKeyfileDigestForSlot(slot);
            if (!changeKeyfileDigest) {
              return {
                success: false,
                error:
                  'Keyfile is required to change the master password. Unlock with your keyfile first.',
              };
            }
          }
          let oldKek: Buffer | null = null;
          try {
            oldKek = await deriveMasterSlotKekWithDigest(oldPassword, slot, changeKeyfileDigest);
            dekToWrap = unwrapDek(slot.wrappedDek, oldKek, masterSlotAad(vaultId));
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

        const masterKeySlot = await buildMasterKeySlot(
          dekToWrap,
          newPassword,
          vaultId,
          changeKeyfileDigest,
        );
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
        recordAuditEvent({
          eventType: 'master_password_changed',
          severity: 'critical',
          source: 'desktop',
        });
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

      let migrationKeyfileDigest: Buffer | null = null;
      let migrationKeyfileFingerprint: string | null = null;
      if (existingMetadata.masterKeySlot?.keyfileRequired === true) {
        migrationKeyfileDigest = getActiveKeyfileDigestForSlot(existingMetadata.masterKeySlot);
        if (!migrationKeyfileDigest) {
          return buildFailureResult(
            'Keyfile is required to migrate this vault.',
            undefined,
            'preflight',
          );
        }
        migrationKeyfileFingerprint =
          existingMetadata.masterKeySlot.keyfileFingerprint ??
          keyfileFingerprintFromDigest(migrationKeyfileDigest);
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

      let combinedKek: Buffer | null = null;
      try {
        const effectiveParams = fallbackOccurred
          ? { algorithm: 'pbkdf2' as const, iterations: DEFAULT_PBKDF2_ITERATIONS }
          : DEFAULT_ARGON2ID_PARAMS;
        let slotKek = derivedKey;
        if (migrationKeyfileDigest) {
          combinedKek = combineKekWithKeyfile(derivedKey, migrationKeyfileDigest);
          slotKek = combinedKek;
        }
        masterKeySlot = {
          wrappedDek: wrapDek(dek, slotKek, masterSlotAad(vaultId)),
          salt: newSalt.toString('base64'),
          kdfAlgorithm: effectiveParams.algorithm,
          kdfParams: effectiveParams,
          createdAt: Date.now(),
        };
        if (migrationKeyfileDigest && migrationKeyfileFingerprint) {
          masterKeySlot.keyfileRequired = true;
          masterKeySlot.keyfileFingerprint = migrationKeyfileFingerprint;
        }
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
        secureClear(combinedKek);
        combinedKek = null;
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
        recordAuditEvent({
          eventType: 'recovery_key_generated',
          severity: 'warning',
          source: 'desktop',
          metadata: { keyHint: recoverySlot.keyHint },
        });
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
          recordPreUnlockAuditEvent(vaultId, {
            eventType: 'unlock_throttled',
            severity: 'critical',
            source: 'desktop',
            metadata: {
              failedAttempts: throttleStatus.failedAttempts,
              retryAfterMs: throttleStatus.retryAfterMs,
            },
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
          bufferUnlockFailureAudit(vaultId, failure, 'invalid_recovery_key');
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
          bufferUnlockFailureAudit(vaultId, failure, 'invalid_recovery_key');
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
          bufferUnlockFailureAudit(vaultId, failure, 'invalid_recovery_key');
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
          // Recovery resets keyfile protection: the new masterKeySlot is
          // password-only by design (recovery slot stays independent).
          secureClear(sessionKeyfileDigest);
          sessionKeyfileDigest = null;

          resetThrottle(vaultId);
          recordAuditEvent({
            eventType: 'recovery_key_used',
            severity: 'critical',
            source: 'desktop',
            metadata: { keyHint: recoverySlot.keyHint },
          });
          flushPreUnlockAuditEvents(vaultId);
          startWatchdogForActiveVault();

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
