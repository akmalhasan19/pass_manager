/**
 * Built-in Zero-Knowledge WebDAV Sync service (v0.17.0 Fase 3).
 *
 * Syncs the already-encrypted SPDB vault database, zero-knowledge auth
 * metadata, and raw `.enc` attachment files to a user-provided WebDAV server.
 * The vault master password / DEK never leave the device; only ciphertext
 * and metadata-only manifest fields are uploaded.
 *
 * Profile storage: `{userData}/webdav-sync.json` (atomic write, mode 0o600).
 * The WebDAV password is never stored in plaintext: it is protected with
 * Electron `safeStorage` when available and falls back to `dek_wrapped`
 * (`encryptString(password, activeDek)`) when the OS keyring is unavailable.
 */

import { app, safeStorage } from 'electron';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { APP_VERSION, WEBDAV_SYNC_CONFIG } from '../../shared/constants';
import { containsPathTraversal, isPathWithinDirectory } from '../../shared/fileSecurity';
import { secureClear, secureClearString } from '../../shared/secureMemory';
import { logger } from '../../shared/logger';
import { sanitizeForField } from '../../shared/sanitize';
import { validateVaultName } from '../../shared/validation';
import { isValidVaultId } from '../../shared/vaultPathStrategy';
import type {
  SmartMergeCommitPayload,
  VaultMergePreview,
  WebDavConflictResolution,
  WebDavConnectVaultInput,
  WebDavConnectVaultResult,
  WebDavConnectionInput,
  WebDavRemoteVaultSummary,
  WebDavStatusEvent,
  WebDavSyncConfigInput,
  WebDavSyncConfigView,
  WebDavSyncResult,
} from '../../shared/types';
import { VaultRegistryError } from '../../shared/types';
import {
  atomicWriteFile,
  closeDatabaseWithoutSave,
  decryptDatabaseBlob,
  getActiveVaultId,
  getDatabase,
  isDatabaseOpen,
  openDatabaseForVault,
  saveDatabase,
} from '../database/connection';
import { deriveDbSubkey } from '../crypto/envelopeCrypto';
import { decryptString, encryptString } from '../crypto/encryption';
import {
  deleteVault,
  getVaultById,
  registerManagedVaultWithId,
  resolveVaultDatabasePath,
} from '../file-system/vaultRegistry';
import { resolveVaultAttachmentsDir, resolveVaultAuthPath } from '../file-system/vaultPathResolver';
import { validateAuthMetadata } from '../file-system/vaultAuthStorage';
import { createVaultSnapshot } from './autoBackupService';
import { buildSearchIndex } from './searchIndexService';
import { executeSmartMerge, inspectVaultMerge } from './vaultSyncMergeService';
import { recordAuditEvent, recordPreUnlockAuditEvent } from './auditLogService';
import {
  WebDavClient,
  WebDavError,
  getWebDavRemoteHost,
  hasValidSpdbMagic,
  normalizeRemotePath,
  validateWebDavServerUrl,
  type WebDavConnectionTestResult,
} from './webdavClient';

export type WebDavSyncErrorCode =
  | 'INVALID_CONFIG'
  | 'INVALID_VAULT_ID'
  | 'NOT_CONFIGURED'
  | 'SYNC_IN_PROGRESS'
  | 'PASSWORD_UNAVAILABLE'
  | 'VAULT_NOT_FOUND'
  | 'LOCAL_DB_MISSING'
  | 'INVALID_MANIFEST'
  | 'REMOTE_DB_MISSING'
  | 'REMOTE_ATTACHMENT_MISSING'
  | 'INTEGRITY_CHECK_FAILED'
  | 'DECRYPT_CHECK_FAILED'
  | 'INVALID_ATTACHMENT_NAME'
  | 'PRECONDITION_FAILED'
  | 'FORBIDDEN_OPERATION'
  | 'RESOLUTION_FAILED'
  | 'VAULT_ALREADY_LINKED'
  | 'SYNC_FAILED';

export class WebDavSyncError extends Error {
  readonly code: WebDavSyncErrorCode;
  readonly remoteHost?: string;

  constructor(message: string, code: WebDavSyncErrorCode, remoteHost?: string) {
    super(message);
    this.name = 'WebDavSyncError';
    this.code = code;
    this.remoteHost = remoteHost;
  }
}

type CredentialStorage = 'safe_storage' | 'dek_wrapped';

interface StoredWebDavProfile {
  enabled: boolean;
  serverUrl: string;
  username: string;
  credentialStorage: CredentialStorage;
  encryptedPassword: string | null;
  remotePath: string;
  autoSyncOnUnlock: boolean;
  autoSyncOnSave: boolean;
  allowInsecureLocalhost: boolean;
  lastSyncedAt: number | null;
  lastSyncedDbSha256: string | null;
  lastRemoteEtag: string | null;
  lastError: string | null;
  periodicSyncIntervalMinutes: number;
  pendingUpload: boolean;
  consecutiveRetryFailures: number;
  nextRetryAt: number | null;
}

interface StoredWebDavFile {
  version: 1;
  profiles: Record<string, StoredWebDavProfile>;
}

export interface WebDavSyncManifest {
  manifestVersion: 1;
  vaultId: string;
  appVersion: string;
  dbSha256: string;
  authSha256: string;
  updatedAt: number;
  attachments: Record<string, string>;
}

interface LocalAttachment {
  name: string;
  path: string;
  sha256: string;
}

interface LocalVaultState {
  dbBytes: Buffer;
  dbSha256: string;
  authBytes: Buffer;
  authSha256: string;
  attachments: Map<string, LocalAttachment>;
}

const CONFIG_FILE_NAME = 'webdav-sync.json';
const HEX_64 = /^[a-f0-9]{64}$/i;
const SAFE_VAULT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_ATTACHMENT_NAME_LENGTH = 255;

const ATTACHMENTS_DIR = WEBDAV_SYNC_CONFIG.ATTACHMENTS_DIR;
const DB_FILENAME = WEBDAV_SYNC_CONFIG.DB_FILENAME;
const AUTH_FILENAME = WEBDAV_SYNC_CONFIG.AUTH_FILENAME;
const MANIFEST_FILENAME = WEBDAV_SYNC_CONFIG.MANIFEST_FILENAME;
const JSON_REMOTE_MAX_BYTES = Math.min(WEBDAV_SYNC_CONFIG.MAX_REMOTE_FILE_BYTES, 2 * 1024 * 1024);

const inFlightSync = new Map<string, Promise<unknown>>();
const pendingAutoSyncTimers = new Map<string, ReturnType<typeof setTimeout>>();
const periodicSyncTimers = new Map<string, ReturnType<typeof setInterval>>();
const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
const ONLINE_HINT_THROTTLE_MS = 3_000;
let lastOnlineHintAt = 0;
let autoSyncSuppressDepth = 0;
let statusListener: ((event: WebDavStatusEvent) => void) | null = null;

function isValidPeriodicInterval(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    (WEBDAV_SYNC_CONFIG.VALID_PERIODIC_INTERVALS_MINUTES as readonly number[]).includes(value)
  );
}

export interface WebDavSessionProvider {
  getActiveVaultId(): string | null;
  getMasterKey(): Buffer | null;
}

let sessionProvider: WebDavSessionProvider | null = null;

/** Registers the renderer status push bridge (set by webdavHandlers). */
export function setWebDavStatusListener(
  listener: ((event: WebDavStatusEvent) => void) | null,
): void {
  statusListener = listener;
}

/** Wires lazy lookups to the authenticated session without circular imports. */
export function configureWebDavSessionProvider(provider: WebDavSessionProvider | null): void {
  sessionProvider = provider;
}

function emitStatus(event: WebDavStatusEvent): void {
  if (!statusListener) return;
  try {
    statusListener(event);
  } catch {
    // Status push is best-effort.
  }
}

function getUserDataDir(): string {
  return app?.getPath?.('userData') ?? join(process.cwd(), 'data');
}

export function getWebDavConfigPath(): string {
  return join(getUserDataDir(), CONFIG_FILE_NAME);
}

function assertSafeVaultId(vaultId: string): void {
  if (typeof vaultId !== 'string' || !SAFE_VAULT_ID.test(vaultId)) {
    throw new WebDavSyncError('Invalid vault identifier.', 'INVALID_VAULT_ID');
  }
}

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function isHex64(value: unknown): value is string {
  return typeof value === 'string' && HEX_64.test(value);
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isSafeAttachmentFilename(name: unknown): name is string {
  if (typeof name !== 'string') return false;
  if (name.length === 0 || name.length > MAX_ATTACHMENT_NAME_LENGTH) return false;
  if (name === '.' || name === '..') return false;
  if (containsPathTraversal(name)) return false;
  if (name.includes('/') || name.includes('\\')) return false;
  if (basename(name) !== name) return false;
  if (hasControlChars(name)) return false;
  if (!/\.enc$/i.test(name)) return false;
  return true;
}

function normalizeStoredProfile(raw: unknown): StoredWebDavProfile | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.serverUrl !== 'string' || r.serverUrl.trim().length === 0) return null;
  if (typeof r.username !== 'string') return null;
  const credentialStorage: CredentialStorage =
    r.credentialStorage === 'dek_wrapped' ? 'dek_wrapped' : 'safe_storage';
  const encryptedPassword =
    typeof r.encryptedPassword === 'string' && r.encryptedPassword.length > 0
      ? r.encryptedPassword
      : null;
  return {
    enabled: r.enabled === true,
    serverUrl: r.serverUrl,
    username: r.username,
    credentialStorage,
    encryptedPassword,
    remotePath: typeof r.remotePath === 'string' ? r.remotePath : '/',
    autoSyncOnUnlock: r.autoSyncOnUnlock === true,
    autoSyncOnSave: r.autoSyncOnSave === true,
    allowInsecureLocalhost: r.allowInsecureLocalhost === true,
    lastSyncedAt: typeof r.lastSyncedAt === 'number' ? r.lastSyncedAt : null,
    lastSyncedDbSha256: isHex64(r.lastSyncedDbSha256) ? r.lastSyncedDbSha256 : null,
    lastRemoteEtag: typeof r.lastRemoteEtag === 'string' ? r.lastRemoteEtag : null,
    lastError: typeof r.lastError === 'string' ? r.lastError : null,
    periodicSyncIntervalMinutes: isValidPeriodicInterval(r.periodicSyncIntervalMinutes)
      ? r.periodicSyncIntervalMinutes
      : WEBDAV_SYNC_CONFIG.DEFAULT_PERIODIC_INTERVAL_MINUTES,
    pendingUpload: r.pendingUpload === true,
    consecutiveRetryFailures:
      typeof r.consecutiveRetryFailures === 'number' &&
      Number.isInteger(r.consecutiveRetryFailures) &&
      r.consecutiveRetryFailures >= 0
        ? r.consecutiveRetryFailures
        : 0,
    nextRetryAt:
      typeof r.nextRetryAt === 'number' && Number.isFinite(r.nextRetryAt) ? r.nextRetryAt : null,
  };
}

function readStoreFile(): StoredWebDavFile {
  const filePath = getWebDavConfigPath();
  if (!existsSync(filePath)) {
    return { version: 1, profiles: {} };
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { version: 1, profiles: {} };
    }
    const record = parsed as Record<string, unknown>;
    const rawProfiles = record.profiles;
    const profiles: Record<string, StoredWebDavProfile> = {};
    if (rawProfiles && typeof rawProfiles === 'object' && !Array.isArray(rawProfiles)) {
      for (const [vaultId, rawProfile] of Object.entries(rawProfiles as Record<string, unknown>)) {
        if (!SAFE_VAULT_ID.test(vaultId)) continue;
        const profile = normalizeStoredProfile(rawProfile);
        if (profile) profiles[vaultId] = profile;
      }
    }
    return { version: 1, profiles };
  } catch {
    return { version: 1, profiles: {} };
  }
}

function writeStoreFile(store: StoredWebDavFile): void {
  const filePath = getWebDavConfigPath();
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const tempPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  let fd: number | null = null;
  try {
    fd = openSync(tempPath, 'w', 0o600);
    writeFileSync(fd, JSON.stringify(store, null, 2), 'utf-8');
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tempPath, filePath);
    try {
      chmodSync(filePath, 0o600);
    } catch {
      // Best-effort on filesystems without POSIX permission support.
    }
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
    try {
      if (existsSync(tempPath)) rmSync(tempPath, { force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
}

function readProfile(vaultId: string): StoredWebDavProfile | null {
  return readStoreFile().profiles[vaultId] ?? null;
}

function patchProfile(
  vaultId: string,
  patch: Partial<StoredWebDavProfile>,
): StoredWebDavProfile | null {
  const store = readStoreFile();
  const existing = store.profiles[vaultId];
  if (!existing) return null;
  const next: StoredWebDavProfile = { ...existing, ...patch };
  store.profiles[vaultId] = next;
  writeStoreFile(store);
  if (patch.pendingUpload === false) {
    clearRetryTimer(vaultId);
  }
  return next;
}

function profileToView(profile: StoredWebDavProfile): WebDavSyncConfigView {
  return {
    enabled: profile.enabled,
    serverUrl: profile.serverUrl,
    username: profile.username,
    hasPassword: Boolean(profile.encryptedPassword),
    remotePath: profile.remotePath,
    autoSyncOnUnlock: profile.autoSyncOnUnlock,
    autoSyncOnSave: profile.autoSyncOnSave,
    allowInsecureLocalhost: profile.allowInsecureLocalhost,
    lastSyncedAt: profile.lastSyncedAt,
    lastSyncedDbSha256: profile.lastSyncedDbSha256,
    lastRemoteEtag: profile.lastRemoteEtag,
    lastError: profile.lastError,
    periodicSyncIntervalMinutes: profile.periodicSyncIntervalMinutes,
    pendingUpload: profile.pendingUpload,
    nextRetryAt: profile.nextRetryAt,
  };
}

/** Returns the non-sensitive WebDAV config view for a vault, or null. */
export function getWebDavConfig(vaultId: string): WebDavSyncConfigView | null {
  assertSafeVaultId(vaultId);
  const profile = readProfile(vaultId);
  return profile ? profileToView(profile) : null;
}

function isSafeStorageAvailable(): boolean {
  try {
    return (
      typeof safeStorage?.isEncryptionAvailable === 'function' &&
      safeStorage.isEncryptionAvailable() === true
    );
  } catch {
    return false;
  }
}

function encodePassword(
  password: string,
  activeDek?: Buffer | null,
): { credentialStorage: CredentialStorage; encryptedPassword: string } {
  if (isSafeStorageAvailable()) {
    try {
      const encrypted = safeStorage.encryptString(password);
      return {
        credentialStorage: 'safe_storage',
        encryptedPassword: Buffer.from(encrypted).toString('base64'),
      };
    } catch {
      // Fall through to DEK-wrapped storage.
    }
  }
  if (!activeDek || activeDek.length !== 32) {
    throw new WebDavSyncError(
      'Secure credential storage is unavailable. Unlock the vault and try again.',
      'PASSWORD_UNAVAILABLE',
    );
  }
  const encrypted = encryptString(password, activeDek);
  return {
    credentialStorage: 'dek_wrapped',
    encryptedPassword: encrypted.toString('base64'),
  };
}

function decodeStoredPassword(profile: StoredWebDavProfile, activeDek?: Buffer | null): string {
  if (!profile.encryptedPassword) return '';
  let blob: Buffer | null = null;
  try {
    blob = Buffer.from(profile.encryptedPassword, 'base64');
    if (profile.credentialStorage === 'safe_storage') {
      if (typeof safeStorage?.decryptString !== 'function' || !isSafeStorageAvailable()) {
        throw new WebDavSyncError(
          'Stored WebDAV credentials cannot be decrypted on this device.',
          'PASSWORD_UNAVAILABLE',
        );
      }
      return safeStorage.decryptString(blob);
    }
    if (!activeDek || activeDek.length !== 32) {
      throw new WebDavSyncError(
        'Stored WebDAV credentials are locked with the vault key.',
        'PASSWORD_UNAVAILABLE',
      );
    }
    return decryptString(blob, activeDek);
  } catch (error) {
    if (error instanceof WebDavSyncError) throw error;
    throw new WebDavSyncError(
      'Stored WebDAV credentials could not be decrypted.',
      'PASSWORD_UNAVAILABLE',
    );
  } finally {
    if (blob) secureClear(blob);
  }
}

function validateConfigInput(input: WebDavSyncConfigInput): {
  enabled: boolean;
  serverUrl: string;
  username: string;
  remotePath: string;
  autoSyncOnUnlock: boolean;
  autoSyncOnSave: boolean;
  allowInsecureLocalhost: boolean;
  password: string;
  periodicSyncIntervalMinutes: number | undefined;
} {
  if (!input || typeof input !== 'object') {
    throw new WebDavSyncError('Invalid WebDAV configuration.', 'INVALID_CONFIG');
  }
  if (
    input.periodicSyncIntervalMinutes !== undefined &&
    !isValidPeriodicInterval(input.periodicSyncIntervalMinutes)
  ) {
    throw new WebDavSyncError('Invalid periodic sync interval.', 'INVALID_CONFIG');
  }
  if (
    typeof input.enabled !== 'boolean' ||
    typeof input.autoSyncOnUnlock !== 'boolean' ||
    typeof input.autoSyncOnSave !== 'boolean'
  ) {
    throw new WebDavSyncError('Invalid WebDAV configuration flags.', 'INVALID_CONFIG');
  }
  const allowInsecureLocalhost = input.allowInsecureLocalhost === true;
  const serverUrl = typeof input.serverUrl === 'string' ? input.serverUrl.trim() : '';
  if (serverUrl.length === 0) {
    throw new WebDavSyncError('WebDAV server URL is required.', 'INVALID_CONFIG');
  }
  try {
    validateWebDavServerUrl(serverUrl, allowInsecureLocalhost);
  } catch (error) {
    throw new WebDavSyncError(
      error instanceof Error ? error.message : 'Invalid WebDAV server URL.',
      'INVALID_CONFIG',
    );
  }
  const username = typeof input.username === 'string' ? input.username : '';
  if (username.length > 256 || hasControlChars(username)) {
    throw new WebDavSyncError('Invalid WebDAV username.', 'INVALID_CONFIG');
  }
  let remotePath: string;
  try {
    remotePath = normalizeRemotePath(input.remotePath ?? '/');
  } catch {
    throw new WebDavSyncError('Invalid WebDAV remote folder path.', 'INVALID_CONFIG');
  }
  const password = typeof input.password === 'string' ? input.password : '';
  if (password.length > 4096) {
    throw new WebDavSyncError('WebDAV password is too long.', 'INVALID_CONFIG');
  }
  return {
    enabled: input.enabled,
    serverUrl,
    username,
    remotePath,
    autoSyncOnUnlock: input.autoSyncOnUnlock,
    autoSyncOnSave: input.autoSyncOnSave,
    allowInsecureLocalhost,
    password,
    periodicSyncIntervalMinutes: input.periodicSyncIntervalMinutes,
  };
}

/** Saves (or updates) the per-vault WebDAV profile. */
export function saveWebDavConfig(
  vaultId: string,
  input: WebDavSyncConfigInput,
  activeDek?: Buffer | null,
): WebDavSyncConfigView {
  assertSafeVaultId(vaultId);
  const validated = validateConfigInput(input);
  const store = readStoreFile();
  const existing = store.profiles[vaultId] ?? null;

  let credentialStorage: CredentialStorage = existing?.credentialStorage ?? 'safe_storage';
  let encryptedPassword: string | null = existing?.encryptedPassword ?? null;
  if (validated.password.length > 0) {
    let password = validated.password;
    try {
      const encoded = encodePassword(password, activeDek);
      credentialStorage = encoded.credentialStorage;
      encryptedPassword = encoded.encryptedPassword;
    } finally {
      password = secureClearString(password);
    }
  }

  const identityChanged =
    !existing ||
    existing.serverUrl !== validated.serverUrl ||
    existing.username !== validated.username ||
    existing.remotePath !== validated.remotePath ||
    existing.allowInsecureLocalhost !== validated.allowInsecureLocalhost;

  const profile: StoredWebDavProfile = {
    enabled: validated.enabled,
    serverUrl: validated.serverUrl,
    username: validated.username,
    credentialStorage,
    encryptedPassword,
    remotePath: validated.remotePath,
    autoSyncOnUnlock: validated.autoSyncOnUnlock,
    autoSyncOnSave: validated.autoSyncOnSave,
    allowInsecureLocalhost: validated.allowInsecureLocalhost,
    lastSyncedAt: identityChanged ? null : (existing?.lastSyncedAt ?? null),
    lastSyncedDbSha256: identityChanged ? null : (existing?.lastSyncedDbSha256 ?? null),
    lastRemoteEtag: identityChanged ? null : (existing?.lastRemoteEtag ?? null),
    lastError: identityChanged ? null : (existing?.lastError ?? null),
    periodicSyncIntervalMinutes:
      validated.periodicSyncIntervalMinutes ??
      existing?.periodicSyncIntervalMinutes ??
      WEBDAV_SYNC_CONFIG.DEFAULT_PERIODIC_INTERVAL_MINUTES,
    pendingUpload: identityChanged ? false : (existing?.pendingUpload ?? false),
    consecutiveRetryFailures: identityChanged ? 0 : (existing?.consecutiveRetryFailures ?? 0),
    nextRetryAt: identityChanged ? null : (existing?.nextRetryAt ?? null),
  };

  store.profiles[vaultId] = profile;
  writeStoreFile(store);

  // Reconfigure the periodic scheduler live when enabled/interval changes.
  if (identityChanged || !profile.enabled) {
    clearRetryTimer(vaultId);
  }
  startPeriodicWebDavSync(vaultId);
  return profileToView(profile);
}

/** Removes stored WebDAV configuration + credentials for a vault. */
export function clearWebDavConfig(vaultId: string): boolean {
  assertSafeVaultId(vaultId);
  cancelPendingWebDavSync(vaultId);
  const store = readStoreFile();
  if (!Object.prototype.hasOwnProperty.call(store.profiles, vaultId)) {
    return false;
  }
  delete store.profiles[vaultId];
  writeStoreFile(store);
  return true;
}

/**
 * Tests WebDAV connectivity/authentication with the submitted form values.
 * When `password` is empty, the stored credential for `vaultId` is used.
 */
export async function testWebDavConnection(
  vaultId: string | null,
  input: WebDavSyncConfigInput,
  activeDek?: Buffer | null,
): Promise<WebDavConnectionTestResult> {
  let password = '';
  try {
    const validated = validateConfigInput(input);
    if (validated.password.length > 0) {
      password = validated.password;
    } else if (vaultId) {
      assertSafeVaultId(vaultId);
      const existing = readProfile(vaultId);
      if (existing) {
        password = decodeStoredPassword(existing, activeDek);
      }
    }
    const client = new WebDavClient(
      {
        serverUrl: validated.serverUrl,
        username: validated.username,
        password,
        remotePath: validated.remotePath,
        allowInsecureLocalhost: validated.allowInsecureLocalhost,
      },
      {
        timeoutMs: WEBDAV_SYNC_CONFIG.REQUEST_TIMEOUT_MS,
        maxRemoteFileBytes: WEBDAV_SYNC_CONFIG.MAX_REMOTE_FILE_BYTES,
      },
    );
    return await client.testConnection();
  } catch (error) {
    return {
      ok: false,
      message:
        error instanceof WebDavSyncError || error instanceof WebDavError
          ? error.message
          : 'Connection test failed.',
    };
  } finally {
    password = secureClearString(password);
  }
}

function validateConnectionInput(input: WebDavConnectionInput): {
  serverUrl: string;
  username: string;
  password: string;
  remotePath: string;
  allowInsecureLocalhost: boolean;
} {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new WebDavSyncError('Invalid WebDAV connection details.', 'INVALID_CONFIG');
  }
  const allowInsecureLocalhost = input.allowInsecureLocalhost === true;
  const serverUrl = typeof input.serverUrl === 'string' ? input.serverUrl.trim() : '';
  if (serverUrl.length === 0) {
    throw new WebDavSyncError('WebDAV server URL is required.', 'INVALID_CONFIG');
  }
  try {
    validateWebDavServerUrl(serverUrl, allowInsecureLocalhost);
  } catch (error) {
    throw new WebDavSyncError(
      error instanceof Error ? error.message : 'Invalid WebDAV server URL.',
      'INVALID_CONFIG',
    );
  }
  const username = typeof input.username === 'string' ? input.username : '';
  if (username.length > 256 || hasControlChars(username)) {
    throw new WebDavSyncError('Invalid WebDAV username.', 'INVALID_CONFIG');
  }
  const password = typeof input.password === 'string' ? input.password : '';
  if (password.length > 4096) {
    throw new WebDavSyncError('WebDAV password is too long.', 'INVALID_CONFIG');
  }
  let remotePath: string;
  try {
    remotePath = normalizeRemotePath(input.remotePath ?? '/');
  } catch {
    throw new WebDavSyncError('Invalid WebDAV remote folder path.', 'INVALID_CONFIG');
  }
  return { serverUrl, username, password, remotePath, allowInsecureLocalhost };
}

function createOnboardingClient(
  connection: {
    serverUrl: string;
    username: string;
    password: string;
    remotePath: string;
    allowInsecureLocalhost: boolean;
  },
  password: string,
): WebDavClient {
  try {
    return new WebDavClient(
      {
        serverUrl: connection.serverUrl,
        username: connection.username,
        password,
        remotePath: connection.remotePath,
        allowInsecureLocalhost: connection.allowInsecureLocalhost,
      },
      {
        timeoutMs: WEBDAV_SYNC_CONFIG.REQUEST_TIMEOUT_MS,
        maxRemoteFileBytes: WEBDAV_SYNC_CONFIG.MAX_REMOTE_FILE_BYTES,
      },
    );
  } catch (error) {
    if (error instanceof WebDavSyncError || error instanceof WebDavError) throw error;
    throw new WebDavSyncError('Invalid WebDAV configuration.', 'INVALID_CONFIG');
  }
}

function wipePasswordFromInput(input: unknown): void {
  try {
    if (input && typeof input === 'object') {
      (input as { password?: unknown }).password = '';
    }
  } catch {
    // Best-effort wipe of the IPC-cloned input object.
  }
}

/**
 * Discovers remote vaults under the configured WebDAV base folder.
 * 100% metadata-only: only manifest metadata and the non-sensitive
 * `masterKeySlot.keyfileRequired` flag are read. Never downloads the DB.
 */
export async function discoverRemoteWebDavVaults(
  input: WebDavConnectionInput,
): Promise<WebDavRemoteVaultSummary[]> {
  const connection = validateConnectionInput(input);
  let password = connection.password;
  try {
    const client = createOnboardingClient(connection, password);
    const entries = await client.listDirectory('');
    const cappedEntries = entries.slice(0, WEBDAV_SYNC_CONFIG.MAX_DISCOVERY_ENTRIES);
    const hasRootManifest = cappedEntries.some(
      (entry) => !entry.isDirectory && entry.name === MANIFEST_FILENAME,
    );

    const directoryCandidates: string[] = [];
    if (hasRootManifest) directoryCandidates.push('');
    for (const entry of cappedEntries) {
      if (!entry.isDirectory) continue;
      if (!isValidVaultId(entry.name)) continue;
      if (!directoryCandidates.includes(entry.name)) {
        directoryCandidates.push(entry.name);
      }
      if (directoryCandidates.length >= WEBDAV_SYNC_CONFIG.MAX_DISCOVERY_ENTRIES) break;
    }

    const summaries: WebDavRemoteVaultSummary[] = [];
    for (const directory of directoryCandidates) {
      if (summaries.length >= WEBDAV_SYNC_CONFIG.MAX_DISCOVERY_ENTRIES) break;
      const prefix = directory.length > 0 ? `${directory}/` : '';
      try {
        const manifestRes = await client.getJson<unknown>(`${prefix}${MANIFEST_FILENAME}`, {
          maxBytes: JSON_REMOTE_MAX_BYTES,
        });
        if (!manifestRes) continue;
        const rawManifest = manifestRes.data;
        let vaultId = directory;
        if (vaultId.length === 0) {
          if (!rawManifest || typeof rawManifest !== 'object' || Array.isArray(rawManifest)) {
            continue;
          }
          const rawVaultId = (rawManifest as Record<string, unknown>).vaultId;
          if (typeof rawVaultId !== 'string' || !isValidVaultId(rawVaultId)) continue;
          vaultId = rawVaultId;
        }
        const manifest = parseManifest(rawManifest, vaultId);

        const authRes = await client.getBytes(`${prefix}${AUTH_FILENAME}`, {
          maxBytes: JSON_REMOTE_MAX_BYTES,
        });
        if (!authRes) continue;
        let parsedAuth: unknown;
        try {
          parsedAuth = JSON.parse(authRes.bytes.toString('utf-8'));
        } catch {
          continue;
        } finally {
          secureClear(authRes.bytes);
        }
        if (!parsedAuth || typeof parsedAuth !== 'object' || Array.isArray(parsedAuth)) continue;
        const authRecord = parsedAuth as Record<string, unknown>;
        if (validateAuthMetadata(authRecord) !== null) continue;
        const masterSlot = authRecord.masterKeySlot;
        const keyfileRequired =
          !!masterSlot &&
          typeof masterSlot === 'object' &&
          !Array.isArray(masterSlot) &&
          (masterSlot as Record<string, unknown>).keyfileRequired === true;

        summaries.push({
          vaultId,
          dbSha256: manifest.dbSha256,
          updatedAt: manifest.updatedAt,
          attachmentCount: Object.keys(manifest.attachments).length,
          appVersion: manifest.appVersion,
          alreadyExistsLocally: getVaultById(vaultId) !== null,
          keyfileRequired,
        });
      } catch (error) {
        logger.warn('Skipping invalid remote vault during WebDAV discovery', {
          code: getSafeErrorCode(error),
        });
      }
    }
    summaries.sort((a, b) => b.updatedAt - a.updatedAt);
    return summaries;
  } catch (error) {
    if (error instanceof WebDavSyncError || error instanceof WebDavError) throw error;
    throw new WebDavSyncError('WebDAV vault discovery failed.', 'SYNC_FAILED');
  } finally {
    password = secureClearString(password);
    wipePasswordFromInput(input);
  }
}

async function downloadRemoteFileToStaging(
  client: WebDavClient,
  remotePath: string,
  stagingPath: string,
  missingMessage: string,
  missingCode: WebDavSyncErrorCode,
  maxBytes?: number,
): Promise<{ etag: string | null }> {
  const result = await client.getBytes(remotePath, {
    maxBytes: maxBytes ?? WEBDAV_SYNC_CONFIG.MAX_REMOTE_FILE_BYTES,
  });
  if (!result) {
    throw new WebDavSyncError(missingMessage, missingCode);
  }
  try {
    atomicWriteFile(stagingPath, result.bytes);
    return { etag: result.etag };
  } finally {
    secureClear(result.bytes);
  }
}

async function fetchRemoteDbEtagInDirectory(
  client: WebDavClient,
  directory: string,
): Promise<string | null> {
  try {
    const entries = await client.listDirectory(directory);
    const dbEntry = entries.find((entry) => !entry.isDirectory && entry.name === DB_FILENAME);
    return dbEntry?.etag ?? null;
  } catch {
    return null;
  }
}

/**
 * Pulls a remote vault into local managed storage and links it for sync.
 *
 * All-or-nothing: every downloaded artifact is staged and fully verified
 * (SPDB magic, SHA-256, auth metadata schema, safe attachment names) before
 * any permanent vault file or registry entry is written. Any failure rolls
 * back all partially committed state.
 */
export async function connectWebDavVault(
  input: WebDavConnectVaultInput,
): Promise<WebDavConnectVaultResult> {
  let password = '';
  let stagingDir: string | null = null;
  let finalAttachmentsDir: string | null = null;
  let attachmentsDirCreated = false;
  let registeredVaultId: string | null = null;
  let verifiedAuthBytes: Buffer | null = null;
  let verifiedDbBytes: Buffer | null = null;
  const committedFiles: string[] = [];

  try {
    const connection = validateConnectionInput(input);
    password = connection.password;

    const remoteVaultId = typeof input.remoteVaultId === 'string' ? input.remoteVaultId : '';
    if (!isValidVaultId(remoteVaultId)) {
      throw new WebDavSyncError('Invalid remote vault identifier.', 'INVALID_VAULT_ID');
    }

    const rawName = typeof input.localVaultName === 'string' ? input.localVaultName : '';
    if (validateVaultName(rawName)) {
      throw new WebDavSyncError('Invalid local vault name.', 'INVALID_CONFIG');
    }
    const sanitizedName = sanitizeForField('vaultName', rawName);
    if (validateVaultName(sanitizedName)) {
      throw new WebDavSyncError('Invalid local vault name.', 'INVALID_CONFIG');
    }
    const localVaultName = sanitizedName.trim();

    if (getVaultById(remoteVaultId)) {
      throw new WebDavSyncError(
        'This vault is already linked on this device.',
        'VAULT_ALREADY_LINKED',
      );
    }

    const client = createOnboardingClient(connection, password);

    stagingDir = mkdtempSync(join(tmpdir(), 'securepass-webdav-onboard-'));
    const stagingAttachmentsDir = join(stagingDir, ATTACHMENTS_DIR);

    // --- Download manifest to staging ---
    const manifestRes = await client.getBytes(`${remoteVaultId}/${MANIFEST_FILENAME}`, {
      maxBytes: JSON_REMOTE_MAX_BYTES,
    });
    if (!manifestRes) {
      throw new WebDavSyncError('Remote sync manifest is missing.', 'INVALID_MANIFEST');
    }
    let parsedManifestRaw: unknown;
    try {
      try {
        parsedManifestRaw = JSON.parse(manifestRes.bytes.toString('utf-8'));
      } catch {
        throw new WebDavSyncError('Remote sync manifest is invalid.', 'INVALID_MANIFEST');
      }
      atomicWriteFile(join(stagingDir, MANIFEST_FILENAME), manifestRes.bytes);
    } finally {
      secureClear(manifestRes.bytes);
    }
    const manifest = parseManifest(parsedManifestRaw, remoteVaultId);
    const attachmentNames = Object.keys(manifest.attachments);

    // --- Download auth, DB, and referenced attachments to staging ---
    await downloadRemoteFileToStaging(
      client,
      `${remoteVaultId}/${AUTH_FILENAME}`,
      join(stagingDir, AUTH_FILENAME),
      'Remote vault auth metadata is missing.',
      'INTEGRITY_CHECK_FAILED',
      JSON_REMOTE_MAX_BYTES,
    );
    const dbDownload = await downloadRemoteFileToStaging(
      client,
      `${remoteVaultId}/${DB_FILENAME}`,
      join(stagingDir, DB_FILENAME),
      'Remote vault database is missing.',
      'REMOTE_DB_MISSING',
    );
    if (attachmentNames.length > 0) {
      mkdirSync(stagingAttachmentsDir, { recursive: true });
    }
    for (const name of attachmentNames) {
      if (!isSafeAttachmentFilename(name)) {
        throw new WebDavSyncError(
          'Remote manifest contains an unsafe attachment filename.',
          'INVALID_ATTACHMENT_NAME',
        );
      }
      const expectedSha = manifest.attachments[name];
      if (!isHex64(expectedSha)) {
        throw new WebDavSyncError(
          'Remote sync manifest contains an invalid attachment entry.',
          'INVALID_MANIFEST',
        );
      }
      await downloadRemoteFileToStaging(
        client,
        `${remoteVaultId}/${ATTACHMENTS_DIR}/${name}`,
        join(stagingAttachmentsDir, name),
        'A remote attachment referenced by the manifest is missing.',
        'REMOTE_ATTACHMENT_MISSING',
      );
    }

    // --- Full integrity verification in staging (before touching permanent dirs) ---
    verifiedAuthBytes = readFileSync(join(stagingDir, AUTH_FILENAME));
    if (sha256Hex(verifiedAuthBytes) !== manifest.authSha256) {
      throw new WebDavSyncError(
        'Remote vault auth metadata failed SHA-256 integrity verification.',
        'INTEGRITY_CHECK_FAILED',
      );
    }
    let parsedAuth: unknown;
    try {
      parsedAuth = JSON.parse(verifiedAuthBytes.toString('utf-8'));
    } catch {
      throw new WebDavSyncError('Remote vault auth metadata is invalid.', 'INTEGRITY_CHECK_FAILED');
    }
    if (!parsedAuth || typeof parsedAuth !== 'object' || Array.isArray(parsedAuth)) {
      throw new WebDavSyncError('Remote vault auth metadata is invalid.', 'INTEGRITY_CHECK_FAILED');
    }
    const authRecord = parsedAuth as Record<string, unknown>;
    if (validateAuthMetadata(authRecord) !== null) {
      throw new WebDavSyncError('Remote vault auth metadata is invalid.', 'INTEGRITY_CHECK_FAILED');
    }
    const masterSlot = authRecord.masterKeySlot;
    const keyfileRequired =
      !!masterSlot &&
      typeof masterSlot === 'object' &&
      !Array.isArray(masterSlot) &&
      (masterSlot as Record<string, unknown>).keyfileRequired === true;

    verifiedDbBytes = readFileSync(join(stagingDir, DB_FILENAME));
    if (verifiedDbBytes.length === 0) {
      throw new WebDavSyncError('Remote vault database is empty.', 'INTEGRITY_CHECK_FAILED');
    }
    if (verifiedDbBytes.length > WEBDAV_SYNC_CONFIG.MAX_REMOTE_FILE_BYTES) {
      throw new WebDavSyncError(
        'Remote vault database exceeds the maximum allowed size.',
        'INTEGRITY_CHECK_FAILED',
      );
    }
    if (!hasValidSpdbMagic(verifiedDbBytes)) {
      throw new WebDavSyncError(
        'Remote vault database has an invalid or missing SPDB header.',
        'INTEGRITY_CHECK_FAILED',
      );
    }
    if (sha256Hex(verifiedDbBytes) !== manifest.dbSha256) {
      throw new WebDavSyncError(
        'Remote vault database failed SHA-256 integrity verification.',
        'INTEGRITY_CHECK_FAILED',
      );
    }

    for (const name of attachmentNames) {
      const expectedSha = manifest.attachments[name];
      let attachmentBytes: Buffer | null = null;
      try {
        attachmentBytes = readFileSync(join(stagingAttachmentsDir, name));
        if (sha256Hex(attachmentBytes) !== expectedSha) {
          throw new WebDavSyncError(
            'Remote attachment failed integrity verification.',
            'INTEGRITY_CHECK_FAILED',
          );
        }
      } finally {
        if (attachmentBytes) secureClear(attachmentBytes);
      }
    }

    // --- Prepare credential storage (never plaintext on disk) ---
    let credentialStorage: CredentialStorage = 'safe_storage';
    let encryptedPassword: string | null = null;
    let credentialsSaved = false;
    if (isSafeStorageAvailable()) {
      try {
        const encrypted = safeStorage.encryptString(password);
        encryptedPassword = Buffer.from(encrypted).toString('base64');
        credentialsSaved = true;
      } catch {
        encryptedPassword = null;
        credentialsSaved = false;
        credentialStorage = 'safe_storage';
      }
    }

    // --- Commit staged artifacts atomically to managed vault locations ---
    const finalDbPath = resolveVaultDatabasePath(remoteVaultId);
    const finalAuthPath = resolveVaultAuthPath(remoteVaultId);
    finalAttachmentsDir = resolveVaultAttachmentsDir(remoteVaultId);

    atomicWriteFile(finalDbPath, verifiedDbBytes);
    committedFiles.push(finalDbPath);
    atomicWriteFile(finalAuthPath, verifiedAuthBytes);
    committedFiles.push(finalAuthPath);

    if (attachmentNames.length > 0) {
      mkdirSync(finalAttachmentsDir, { recursive: true });
      attachmentsDirCreated = true;
      for (const name of attachmentNames) {
        let attachmentBytes: Buffer | null = null;
        try {
          const stagedPath = join(stagingAttachmentsDir, name);
          attachmentBytes = readFileSync(stagedPath);
          const targetPath = join(finalAttachmentsDir, name);
          if (!isPathWithinDirectory(finalAttachmentsDir, targetPath)) {
            throw new WebDavSyncError(
              'Attachment path escapes the vault attachments directory.',
              'INVALID_ATTACHMENT_NAME',
            );
          }
          atomicWriteFile(targetPath, attachmentBytes);
          committedFiles.push(targetPath);
        } finally {
          if (attachmentBytes) secureClear(attachmentBytes);
        }
      }
    }

    let entry;
    try {
      entry = registerManagedVaultWithId({
        id: remoteVaultId,
        name: localVaultName,
        databasePath: finalDbPath,
      });
    } catch (error) {
      if (error instanceof VaultRegistryError) {
        const code =
          error.code === 'VAULT_ALREADY_EXISTS'
            ? 'VAULT_ALREADY_LINKED'
            : ('SYNC_FAILED' as WebDavSyncErrorCode);
        const message =
          error.code === 'DUPLICATE_VAULT_NAME'
            ? 'A vault with this name already exists.'
            : error.code === 'VAULT_ALREADY_EXISTS'
              ? 'This vault is already linked on this device.'
              : error.code === 'INVALID_VAULT_NAME'
                ? 'Invalid local vault name.'
                : 'Vault could not be registered.';
        throw new WebDavSyncError(message, code);
      }
      throw error;
    }
    registeredVaultId = entry.id;

    // --- Persist WebDAV profile (password encrypted via OS keyring only) ---
    const dbEtag = dbDownload.etag ?? (await fetchRemoteDbEtagInDirectory(client, remoteVaultId));
    const store = readStoreFile();
    const profile: StoredWebDavProfile = {
      enabled: true,
      serverUrl: connection.serverUrl,
      username: connection.username,
      credentialStorage,
      encryptedPassword,
      remotePath: connection.remotePath,
      autoSyncOnUnlock: input.autoSyncOnUnlock !== false,
      autoSyncOnSave: input.autoSyncOnSave !== false,
      allowInsecureLocalhost: connection.allowInsecureLocalhost,
      lastSyncedAt: Date.now(),
      lastSyncedDbSha256: manifest.dbSha256,
      lastRemoteEtag: dbEtag,
      lastError: null,
      periodicSyncIntervalMinutes: isValidPeriodicInterval(input.periodicSyncIntervalMinutes)
        ? input.periodicSyncIntervalMinutes
        : WEBDAV_SYNC_CONFIG.DEFAULT_PERIODIC_INTERVAL_MINUTES,
      pendingUpload: false,
      consecutiveRetryFailures: 0,
      nextRetryAt: null,
    };
    store.profiles[remoteVaultId] = profile;
    writeStoreFile(store);

    recordPreUnlockAuditEvent(remoteVaultId, {
      eventType: 'webdav_vault_connected',
      severity: 'info',
      source: 'desktop',
      metadata: {
        remoteHost: client.getRemoteHost(),
        attachmentCount: attachmentNames.length,
      },
    });
    logger.info('Vault connected from WebDAV', {
      vaultId: remoteVaultId,
      remoteHost: client.getRemoteHost(),
      attachmentCount: attachmentNames.length,
    });

    return {
      vault: entry,
      downloadedAttachments: attachmentNames.length,
      credentialsSaved,
      keyfileRequired,
    };
  } catch (error) {
    // All-or-nothing rollback of any partially committed state.
    if (registeredVaultId) {
      try {
        deleteVault(registeredVaultId);
      } catch {
        // Best-effort registry rollback.
      }
      registeredVaultId = null;
    }
    for (const filePath of committedFiles) {
      try {
        if (existsSync(filePath)) rmSync(filePath, { force: true });
      } catch {
        // Best-effort file rollback.
      }
    }
    if (attachmentsDirCreated && finalAttachmentsDir) {
      try {
        rmSync(finalAttachmentsDir, { recursive: true, force: true });
      } catch {
        // Best-effort directory rollback.
      }
    }
    if (error instanceof WebDavSyncError || error instanceof WebDavError) throw error;
    throw new WebDavSyncError('WebDAV vault connection failed.', 'SYNC_FAILED');
  } finally {
    if (verifiedAuthBytes) secureClear(verifiedAuthBytes);
    if (verifiedDbBytes) secureClear(verifiedDbBytes);
    password = secureClearString(password);
    wipePasswordFromInput(input);
    if (stagingDir) {
      try {
        rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // Ignore temp cleanup errors.
      }
    }
  }
}

function joinRemotePath(basePath: string, ...segments: string[]): string {
  const parts = [basePath, ...segments]
    .join('/')
    .split('/')
    .filter((segment) => segment.length > 0);
  return `/${parts.join('/')}`;
}

function buildClient(
  profile: StoredWebDavProfile,
  password: string,
  vaultId?: string,
): WebDavClient {
  let remotePath: string;
  try {
    const basePath = normalizeRemotePath(profile.remotePath);
    remotePath = vaultId ? joinRemotePath(basePath, vaultId) : basePath;
  } catch {
    throw new WebDavSyncError('Invalid WebDAV remote folder path.', 'INVALID_CONFIG');
  }
  try {
    return new WebDavClient(
      {
        serverUrl: profile.serverUrl,
        username: profile.username,
        password,
        remotePath,
        allowInsecureLocalhost: profile.allowInsecureLocalhost,
      },
      {
        timeoutMs: WEBDAV_SYNC_CONFIG.REQUEST_TIMEOUT_MS,
        maxRemoteFileBytes: WEBDAV_SYNC_CONFIG.MAX_REMOTE_FILE_BYTES,
      },
    );
  } catch (error) {
    throw new WebDavSyncError(
      error instanceof Error ? error.message : 'Invalid WebDAV configuration.',
      'INVALID_CONFIG',
    );
  }
}

function resolveAuthPathSafe(vaultId: string): string {
  try {
    return resolveVaultAuthPath(vaultId);
  } catch {
    return join(getUserDataDir(), 'vault-auth', `${vaultId}.auth.json`);
  }
}

function readLocalVaultState(vaultId: string): LocalVaultState {
  const vault = getVaultById(vaultId);
  if (!vault) {
    throw new WebDavSyncError('Vault not found.', 'VAULT_NOT_FOUND');
  }
  if (!existsSync(vault.databasePath)) {
    throw new WebDavSyncError('Local vault database file is missing.', 'LOCAL_DB_MISSING');
  }
  let dbBytes: Buffer;
  let authBytes: Buffer;
  try {
    dbBytes = readFileSync(vault.databasePath);
    authBytes = readFileSync(resolveAuthPathSafe(vaultId));
  } catch {
    throw new WebDavSyncError('Local vault files could not be read.', 'LOCAL_DB_MISSING');
  }

  const attachments = new Map<string, LocalAttachment>();
  const attachmentsDir = resolveVaultAttachmentsDir(vaultId);
  if (existsSync(attachmentsDir)) {
    let names: string[];
    try {
      names = readdirSync(attachmentsDir, { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name);
    } catch {
      secureClear(dbBytes);
      secureClear(authBytes);
      throw new WebDavSyncError('Local attachments could not be listed.', 'LOCAL_DB_MISSING');
    }
    for (const name of names) {
      if (!name.toLowerCase().endsWith('.enc')) continue;
      if (!isSafeAttachmentFilename(name)) {
        secureClear(dbBytes);
        secureClear(authBytes);
        throw new WebDavSyncError(
          'Unsafe attachment filename detected in vault attachments.',
          'INVALID_ATTACHMENT_NAME',
        );
      }
      const filePath = join(attachmentsDir, name);
      if (!isPathWithinDirectory(attachmentsDir, filePath)) {
        secureClear(dbBytes);
        secureClear(authBytes);
        throw new WebDavSyncError(
          'Attachment path escapes the vault attachments directory.',
          'INVALID_ATTACHMENT_NAME',
        );
      }
      let bytes: Buffer | null = null;
      try {
        bytes = readFileSync(filePath);
        attachments.set(name, { name, path: filePath, sha256: sha256Hex(bytes) });
      } catch {
        secureClear(dbBytes);
        secureClear(authBytes);
        throw new WebDavSyncError('Local attachment could not be read.', 'LOCAL_DB_MISSING');
      } finally {
        if (bytes) secureClear(bytes);
      }
    }
  }

  return {
    dbBytes,
    dbSha256: sha256Hex(dbBytes),
    authBytes,
    authSha256: sha256Hex(authBytes),
    attachments,
  };
}

function wipeLocalState(state: LocalVaultState | null): void {
  if (!state) return;
  secureClear(state.dbBytes);
  secureClear(state.authBytes);
}

function parseManifest(raw: unknown, vaultId: string): WebDavSyncManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new WebDavSyncError('Remote sync manifest is invalid.', 'INVALID_MANIFEST');
  }
  const r = raw as Record<string, unknown>;
  if (r.manifestVersion !== 1) {
    throw new WebDavSyncError('Unsupported remote sync manifest version.', 'INVALID_MANIFEST');
  }
  if (r.vaultId !== vaultId) {
    throw new WebDavSyncError(
      'Remote sync manifest belongs to a different vault.',
      'INVALID_MANIFEST',
    );
  }
  if (!isHex64(r.dbSha256) || !isHex64(r.authSha256)) {
    throw new WebDavSyncError('Remote sync manifest checksums are invalid.', 'INVALID_MANIFEST');
  }
  if (typeof r.updatedAt !== 'number' || !Number.isFinite(r.updatedAt)) {
    throw new WebDavSyncError('Remote sync manifest timestamp is invalid.', 'INVALID_MANIFEST');
  }
  const attachments: Record<string, string> = {};
  if (r.attachments !== undefined) {
    if (!r.attachments || typeof r.attachments !== 'object' || Array.isArray(r.attachments)) {
      throw new WebDavSyncError(
        'Remote sync manifest attachments are invalid.',
        'INVALID_MANIFEST',
      );
    }
    for (const [name, hash] of Object.entries(r.attachments as Record<string, unknown>)) {
      if (!isSafeAttachmentFilename(name) || !isHex64(hash)) {
        throw new WebDavSyncError(
          'Remote sync manifest contains an invalid attachment entry.',
          'INVALID_MANIFEST',
        );
      }
      attachments[name] = hash.toLowerCase();
    }
  }
  return {
    manifestVersion: 1,
    vaultId,
    appVersion: typeof r.appVersion === 'string' ? r.appVersion : APP_VERSION,
    dbSha256: r.dbSha256.toLowerCase(),
    authSha256: r.authSha256.toLowerCase(),
    updatedAt: r.updatedAt,
    attachments,
  };
}

function buildManifest(
  vaultId: string,
  state: LocalVaultState,
  attachments: Record<string, string>,
): WebDavSyncManifest {
  return {
    manifestVersion: 1,
    vaultId,
    appVersion: APP_VERSION,
    dbSha256: state.dbSha256,
    authSha256: state.authSha256,
    updatedAt: Date.now(),
    attachments,
  };
}

function verifyRemoteDbBytes(
  bytes: Buffer,
  manifest: WebDavSyncManifest,
  vaultId: string,
  activeDek: Buffer,
): void {
  if (bytes.length === 0) {
    throw new WebDavSyncError('Remote vault database is empty.', 'INTEGRITY_CHECK_FAILED');
  }
  if (bytes.length > WEBDAV_SYNC_CONFIG.MAX_REMOTE_FILE_BYTES) {
    throw new WebDavSyncError(
      'Remote vault database exceeds the maximum allowed size.',
      'INTEGRITY_CHECK_FAILED',
    );
  }
  if (!hasValidSpdbMagic(bytes)) {
    throw new WebDavSyncError(
      'Remote vault database has an invalid or missing SPDB header.',
      'INTEGRITY_CHECK_FAILED',
    );
  }
  if (sha256Hex(bytes) !== manifest.dbSha256) {
    throw new WebDavSyncError(
      'Remote vault database failed SHA-256 integrity verification.',
      'INTEGRITY_CHECK_FAILED',
    );
  }
  if (!activeDek || activeDek.length !== 32) {
    throw new WebDavSyncError(
      'Remote vault database could not be verified with the active vault key.',
      'DECRYPT_CHECK_FAILED',
    );
  }
  let dbKey: Buffer | null = null;
  let rawSqlite: Buffer | null = null;
  try {
    dbKey = deriveDbSubkey(activeDek);
    rawSqlite = decryptDatabaseBlob(bytes, dbKey, vaultId);
    if (rawSqlite.length === 0) {
      throw new Error('empty');
    }
  } catch (error) {
    if (error instanceof WebDavSyncError) throw error;
    throw new WebDavSyncError(
      'Remote vault database failed decryption verification.',
      'DECRYPT_CHECK_FAILED',
    );
  } finally {
    if (rawSqlite) secureClear(rawSqlite);
    if (dbKey) secureClear(dbKey);
  }
}

async function fetchRemoteDbEtag(client: WebDavClient): Promise<string | null> {
  try {
    const entries = await client.listDirectory('');
    const dbEntry = entries.find((entry) => !entry.isDirectory && entry.name === DB_FILENAME);
    return dbEntry?.etag ?? null;
  } catch {
    return null;
  }
}

async function uploadAttachmentDiff(
  client: WebDavClient,
  localAttachments: Map<string, LocalAttachment>,
  remoteAttachments: Record<string, string>,
): Promise<{ uploaded: number; nextManifestAttachments: Record<string, string> }> {
  const nextManifestAttachments: Record<string, string> = {};
  let uploaded = 0;
  for (const [name, info] of localAttachments) {
    nextManifestAttachments[name] = info.sha256;
    if (remoteAttachments[name] === info.sha256) continue;
    let bytes: Buffer | null = null;
    try {
      bytes = readFileSync(info.path);
      if (sha256Hex(bytes) !== info.sha256) {
        throw new WebDavSyncError(
          'Local attachment changed during sync.',
          'INTEGRITY_CHECK_FAILED',
        );
      }
      await client.putBytes(`${ATTACHMENTS_DIR}/${name}`, bytes, {
        contentType: 'application/octet-stream',
      });
      uploaded++;
    } catch (error) {
      if (error instanceof WebDavSyncError) throw error;
      if (error instanceof WebDavError) throw error;
      throw new WebDavSyncError('Local attachment could not be uploaded.', 'SYNC_FAILED');
    } finally {
      if (bytes) secureClear(bytes);
    }
  }
  return { uploaded, nextManifestAttachments };
}

async function downloadAttachmentDiff(
  client: WebDavClient,
  vaultId: string,
  remoteAttachments: Record<string, string>,
  localAttachments: Map<string, LocalAttachment>,
): Promise<{ downloaded: number }> {
  const attachmentsDir = resolveVaultAttachmentsDir(vaultId);
  let downloaded = 0;
  for (const [name, expectedSha] of Object.entries(remoteAttachments)) {
    if (!isSafeAttachmentFilename(name)) {
      throw new WebDavSyncError(
        'Remote manifest contains an unsafe attachment filename.',
        'INVALID_ATTACHMENT_NAME',
      );
    }
    const existing = localAttachments.get(name);
    if (existing && existing.sha256 === expectedSha) continue;
    const targetPath = join(attachmentsDir, name);
    if (!isPathWithinDirectory(attachmentsDir, targetPath)) {
      throw new WebDavSyncError(
        'Remote attachment path escapes the vault attachments directory.',
        'INVALID_ATTACHMENT_NAME',
      );
    }
    const result = await client.getBytes(`${ATTACHMENTS_DIR}/${name}`, {
      maxBytes: WEBDAV_SYNC_CONFIG.MAX_REMOTE_FILE_BYTES,
    });
    if (!result) {
      throw new WebDavSyncError(
        'A remote attachment referenced by the manifest is missing.',
        'REMOTE_ATTACHMENT_MISSING',
      );
    }
    try {
      if (sha256Hex(result.bytes) !== expectedSha) {
        throw new WebDavSyncError(
          'Remote attachment failed integrity verification.',
          'INTEGRITY_CHECK_FAILED',
        );
      }
      if (!existsSync(attachmentsDir)) {
        mkdirSync(attachmentsDir, { recursive: true });
      }
      atomicWriteFile(targetPath, result.bytes);
      downloaded++;
      localAttachments.set(name, { name, path: targetPath, sha256: expectedSha });
    } finally {
      secureClear(result.bytes);
    }
  }
  return { downloaded };
}

function runWithAutoSyncSuppressed<T>(fn: () => T): T {
  autoSyncSuppressDepth++;
  try {
    return fn();
  } finally {
    autoSyncSuppressDepth = Math.max(0, autoSyncSuppressDepth - 1);
  }
}

function flushActiveVaultDatabase(vaultId: string, activeDek: Buffer): void {
  if (!isDatabaseOpen() || getActiveVaultId() !== vaultId) return;

  // Saving always re-encrypts with a fresh IV, which changes the SPDB hash
  // even when the plaintext SQLite content is unchanged. Skip redundant saves
  // so an unlocked, unmodified vault still resolves as `up_to_date` instead of
  // triggering a spurious fast-forward push.
  const vault = getVaultById(vaultId);
  let rawSqlite: Buffer | null = null;
  let diskBuffer: Buffer | null = null;
  let diskSqlite: Buffer | null = null;
  let subkey: Buffer | null = null;
  try {
    if (vault && existsSync(vault.databasePath)) {
      rawSqlite = Buffer.from(getDatabase().export());
      diskBuffer = readFileSync(vault.databasePath);
      subkey = deriveDbSubkey(activeDek);
      diskSqlite = decryptDatabaseBlob(diskBuffer, subkey, vaultId);
      if (sha256Hex(rawSqlite) === sha256Hex(diskSqlite)) {
        return;
      }
    }
  } catch {
    // Any comparison failure falls through to a normal save.
  } finally {
    if (rawSqlite) secureClear(rawSqlite);
    if (diskBuffer) secureClear(diskBuffer);
    if (diskSqlite) secureClear(diskSqlite);
    if (subkey) secureClear(subkey);
  }

  runWithAutoSyncSuppressed(() => {
    saveDatabase();
  });
}

async function reloadActiveVaultAfterDiskChange(vaultId: string, activeDek: Buffer): Promise<void> {
  if (!isDatabaseOpen() || getActiveVaultId() !== vaultId) return;
  closeDatabaseWithoutSave();
  openDatabaseForVault(vaultId, activeDek);
  await buildSearchIndex(activeDek);
}

function getRemoteHostSafe(profile: StoredWebDavProfile | null): string {
  return profile ? getWebDavRemoteHost(profile.serverUrl) : 'unknown';
}

function getSafeErrorCode(error: unknown): string {
  if (error instanceof WebDavSyncError) return error.code;
  if (error instanceof WebDavError) return error.code;
  return 'SYNC_ERROR';
}

function getSafeErrorMessage(error: unknown): string {
  if (error instanceof WebDavSyncError || error instanceof WebDavError) {
    return error.message;
  }
  return 'WebDAV sync failed.';
}

function makeStatusEvent(
  vaultId: string,
  status: WebDavStatusEvent['status'],
  profile: StoredWebDavProfile | null,
  lastError: string | null,
  mergePreview?: VaultMergePreview,
): WebDavStatusEvent {
  return {
    vaultId,
    status,
    lastSyncedAt: profile?.lastSyncedAt ?? null,
    lastError,
    periodicSyncIntervalMinutes:
      profile?.periodicSyncIntervalMinutes ?? WEBDAV_SYNC_CONFIG.DEFAULT_PERIODIC_INTERVAL_MINUTES,
    pendingUpload: profile?.pendingUpload ?? false,
    nextRetryAt: profile?.nextRetryAt ?? null,
    ...(mergePreview ? { mergePreview } : {}),
  };
}

function recordSyncAudit(
  eventType:
    | 'webdav_sync_completed'
    | 'webdav_sync_conflict'
    | 'webdav_sync_failed'
    | 'webdav_sync_retried'
    | 'sync_conflict_resolved',
  profile: StoredWebDavProfile | null,
  metadata: Record<string, string | number | boolean>,
): void {
  try {
    recordAuditEvent({
      eventType,
      severity: eventType === 'webdav_sync_failed' ? 'warning' : 'info',
      source: 'desktop',
      metadata: {
        remoteHost: getRemoteHostSafe(profile),
        ...metadata,
      },
    });
  } catch {
    // Audit logging is best-effort.
  }
}

/**
 * Synchronizes a vault with its configured WebDAV remote.
 *
 * State machine:
 *  - first push when the remote manifest is absent (MKCOL + attachments + auth + DB + manifest)
 *  - up-to-date when remote DB SHA-256 equals local DB SHA-256
 *  - fast-forward push when only local changed (`If-Match` guards races -> 412 conflict)
 *  - fast-forward pull when only remote changed (verified before atomic write + reload)
 *  - true conflict -> pre_conflict snapshot + isolated remote temp + merge preview
 */
export async function syncVaultNow(vaultId: string, activeDek: Buffer): Promise<WebDavSyncResult> {
  assertSafeVaultId(vaultId);
  if (inFlightSync.has(vaultId)) {
    throw new WebDavSyncError(
      'A WebDAV sync is already in progress for this vault.',
      'SYNC_IN_PROGRESS',
    );
  }
  const task = runSyncVaultNow(vaultId, activeDek);
  inFlightSync.set(vaultId, task);
  try {
    return await task;
  } finally {
    if (inFlightSync.get(vaultId) === task) {
      inFlightSync.delete(vaultId);
    }
  }
}

async function runSyncVaultNow(vaultId: string, activeDek: Buffer): Promise<WebDavSyncResult> {
  let profile = readProfile(vaultId);
  if (!profile || !profile.enabled) {
    throw new WebDavSyncError(
      'WebDAV sync is not configured or disabled for this vault.',
      'NOT_CONFIGURED',
    );
  }
  let password = '';
  let localState: LocalVaultState | null = null;
  let remoteDbBytes: Buffer | null = null;

  const remoteHost = getRemoteHostSafe(profile);
  emitStatus(makeStatusEvent(vaultId, 'syncing', profile, null));

  try {
    password = decodeStoredPassword(profile, activeDek);
    const clientWithVault = buildClient(profile, password, vaultId);

    // Persist the in-memory database before comparing checksums.
    flushActiveVaultDatabase(vaultId, activeDek);
    localState = readLocalVaultState(vaultId);

    const remoteManifestRes = await clientWithVault.getJson<unknown>(MANIFEST_FILENAME);
    const remoteManifest = remoteManifestRes
      ? parseManifest(remoteManifestRes.data, vaultId)
      : null;
    const syncedAt = Date.now();

    // --- First push: remote manifest does not exist ---
    if (!remoteManifest) {
      await clientWithVault.ensureDirectory('');
      await clientWithVault.ensureDirectory(ATTACHMENTS_DIR);
      const { uploaded: uploadedAttachments, nextManifestAttachments } = await uploadAttachmentDiff(
        clientWithVault,
        localState.attachments,
        {},
      );
      await clientWithVault.putBytes(AUTH_FILENAME, localState.authBytes, {
        contentType: 'application/json',
      });
      const dbPut = await clientWithVault.putBytes(DB_FILENAME, localState.dbBytes, {
        contentType: 'application/octet-stream',
      });
      const dbEtag = dbPut.etag ?? (await fetchRemoteDbEtag(clientWithVault));
      const manifest = buildManifest(vaultId, localState, nextManifestAttachments);
      await clientWithVault.putBytes(
        MANIFEST_FILENAME,
        Buffer.from(JSON.stringify(manifest, null, 2), 'utf-8'),
        { contentType: 'application/json' },
      );

      profile =
        patchProfile(vaultId, {
          lastSyncedAt: syncedAt,
          lastSyncedDbSha256: localState.dbSha256,
          lastRemoteEtag: dbEtag,
          lastError: null,
          pendingUpload: false,
          consecutiveRetryFailures: 0,
          nextRetryAt: null,
        }) ?? profile;
      emitStatus(makeStatusEvent(vaultId, 'synced', profile, null));
      recordSyncAudit('webdav_sync_completed', profile, {
        syncOutcome: 'pushed',
        attachmentCount: uploadedAttachments,
      });
      logger.info('WebDAV sync completed', {
        vaultId,
        remoteHost,
        syncOutcome: 'pushed',
        attachmentCount: uploadedAttachments,
      });
      return {
        outcome: 'pushed',
        syncedAt,
        uploadedAttachments,
        downloadedAttachments: 0,
      };
    }

    // --- Up-to-date ---
    if (remoteManifest.dbSha256 === localState.dbSha256) {
      let dbEtag = profile.lastRemoteEtag;
      if (profile.lastSyncedDbSha256 !== localState.dbSha256 || !dbEtag) {
        dbEtag = (await fetchRemoteDbEtag(clientWithVault)) ?? dbEtag;
      }
      profile =
        patchProfile(vaultId, {
          lastSyncedAt: syncedAt,
          lastSyncedDbSha256: localState.dbSha256,
          lastRemoteEtag: dbEtag,
          lastError: null,
          pendingUpload: false,
          consecutiveRetryFailures: 0,
          nextRetryAt: null,
        }) ?? profile;
      emitStatus(makeStatusEvent(vaultId, 'synced', profile, null));
      logger.info('WebDAV sync completed', {
        vaultId,
        remoteHost,
        syncOutcome: 'up_to_date',
        attachmentCount: 0,
      });
      return {
        outcome: 'up_to_date',
        syncedAt,
        uploadedAttachments: 0,
        downloadedAttachments: 0,
      };
    }

    const lastSynced = profile.lastSyncedDbSha256;

    // --- Fast-forward push: only local changed ---
    if (lastSynced !== null && remoteManifest.dbSha256 === lastSynced) {
      await clientWithVault.ensureDirectory(ATTACHMENTS_DIR);
      const { uploaded: uploadedAttachments, nextManifestAttachments } = await uploadAttachmentDiff(
        clientWithVault,
        localState.attachments,
        remoteManifest.attachments,
      );

      let ifMatch = profile.lastRemoteEtag;
      if (!ifMatch) {
        ifMatch = await fetchRemoteDbEtag(clientWithVault);
      }
      let dbPut: { etag: string | null };
      try {
        dbPut = await clientWithVault.putBytes(DB_FILENAME, localState.dbBytes, {
          ifMatch,
          contentType: 'application/octet-stream',
        });
      } catch (error) {
        if (
          error instanceof WebDavError &&
          (error.code === 'PRECONDITION_FAILED' || error.status === 412)
        ) {
          // Race: remote changed between manifest read and PUT -> true conflict.
          return await handleTrueConflict(
            vaultId,
            profile,
            activeDek,
            clientWithVault,
            remoteManifest.dbSha256,
            localState,
          );
        }
        throw error;
      }

      if (localState.authSha256 !== remoteManifest.authSha256) {
        await clientWithVault.putBytes(AUTH_FILENAME, localState.authBytes, {
          contentType: 'application/json',
        });
      }
      const dbEtag = dbPut.etag ?? (await fetchRemoteDbEtag(clientWithVault));
      const manifest = buildManifest(vaultId, localState, nextManifestAttachments);
      await clientWithVault.putBytes(
        MANIFEST_FILENAME,
        Buffer.from(JSON.stringify(manifest, null, 2), 'utf-8'),
        { contentType: 'application/json' },
      );

      profile =
        patchProfile(vaultId, {
          lastSyncedAt: syncedAt,
          lastSyncedDbSha256: localState.dbSha256,
          lastRemoteEtag: dbEtag,
          lastError: null,
          pendingUpload: false,
          consecutiveRetryFailures: 0,
          nextRetryAt: null,
        }) ?? profile;
      emitStatus(makeStatusEvent(vaultId, 'synced', profile, null));
      recordSyncAudit('webdav_sync_completed', profile, {
        syncOutcome: 'pushed',
        attachmentCount: uploadedAttachments,
      });
      logger.info('WebDAV sync completed', {
        vaultId,
        remoteHost,
        syncOutcome: 'pushed',
        attachmentCount: uploadedAttachments,
      });
      return {
        outcome: 'pushed',
        syncedAt,
        uploadedAttachments,
        downloadedAttachments: 0,
      };
    }

    // --- Fast-forward pull: only remote changed ---
    if (lastSynced !== null && localState.dbSha256 === lastSynced) {
      const remoteDbRes = await clientWithVault.getBytes(DB_FILENAME, {
        maxBytes: WEBDAV_SYNC_CONFIG.MAX_REMOTE_FILE_BYTES,
      });
      if (!remoteDbRes) {
        throw new WebDavSyncError(
          'Remote vault database is missing despite an existing manifest.',
          'REMOTE_DB_MISSING',
        );
      }
      remoteDbBytes = remoteDbRes.bytes;
      verifyRemoteDbBytes(remoteDbBytes, remoteManifest, vaultId, activeDek);

      const attachmentResult = await downloadAttachmentDiff(
        clientWithVault,
        vaultId,
        remoteManifest.attachments,
        localState.attachments,
      );

      const vault = getVaultById(vaultId);
      if (!vault) {
        throw new WebDavSyncError('Vault not found.', 'VAULT_NOT_FOUND');
      }
      atomicWriteFile(vault.databasePath, remoteDbBytes);
      await reloadActiveVaultAfterDiskChange(vaultId, activeDek);

      profile =
        patchProfile(vaultId, {
          lastSyncedAt: syncedAt,
          lastSyncedDbSha256: remoteManifest.dbSha256,
          lastRemoteEtag: remoteDbRes.etag ?? (await fetchRemoteDbEtag(clientWithVault)),
          lastError: null,
          pendingUpload: false,
          consecutiveRetryFailures: 0,
          nextRetryAt: null,
        }) ?? profile;
      emitStatus(makeStatusEvent(vaultId, 'synced', profile, null));
      recordSyncAudit('webdav_sync_completed', profile, {
        syncOutcome: 'pulled',
        attachmentCount: attachmentResult.downloaded,
      });
      logger.info('WebDAV sync completed', {
        vaultId,
        remoteHost,
        syncOutcome: 'pulled',
        attachmentCount: attachmentResult.downloaded,
      });
      return {
        outcome: 'pulled',
        syncedAt,
        uploadedAttachments: 0,
        downloadedAttachments: attachmentResult.downloaded,
      };
    }

    // --- True conflict: both local and remote changed ---
    return await handleTrueConflict(
      vaultId,
      profile,
      activeDek,
      clientWithVault,
      remoteManifest.dbSha256,
      localState,
    );
  } catch (error) {
    const safeMessage = getSafeErrorMessage(error);
    let failedProfile: StoredWebDavProfile | null;
    if (isTransientNetworkError(error)) {
      failedProfile = scheduleOfflineRetry(vaultId, error) ?? readProfile(vaultId);
    } else {
      failedProfile = patchProfile(vaultId, { lastError: safeMessage }) ?? readProfile(vaultId);
      emitStatus(makeStatusEvent(vaultId, 'error', failedProfile, safeMessage));
    }
    recordSyncAudit('webdav_sync_failed', failedProfile ?? profile, {
      syncOutcome: 'failed',
    });
    logger.warn('WebDAV sync failed', {
      vaultId,
      remoteHost: failedProfile ? getRemoteHostSafe(failedProfile) : remoteHost,
      code: getSafeErrorCode(error),
    });
    if (error instanceof WebDavSyncError || error instanceof WebDavError) {
      throw error;
    }
    throw new WebDavSyncError('WebDAV sync failed.', 'SYNC_FAILED');
  } finally {
    password = secureClearString(password);
    if (remoteDbBytes) secureClear(remoteDbBytes);
    wipeLocalState(localState);
  }
}

async function handleTrueConflict(
  vaultId: string,
  profile: StoredWebDavProfile,
  activeDek: Buffer,
  client: WebDavClient,
  _remoteDbSha256: string,
  _localState: LocalVaultState,
): Promise<WebDavSyncResult> {
  let remoteDbRes: { bytes: Buffer; etag: string | null; status: number } | null = null;
  let tempDir: string | null = null;

  try {
    // Fetch + validate manifest first so the downloaded DB is verified against
    // the exact manifest snapshot we inspected.
    const manifestRes = await client.getJson<unknown>(MANIFEST_FILENAME);
    if (!manifestRes) {
      throw new WebDavSyncError('Remote sync manifest is missing.', 'INVALID_MANIFEST');
    }
    const manifest = parseManifest(manifestRes.data, vaultId);
    remoteDbRes = await client.getBytes(DB_FILENAME, {
      maxBytes: WEBDAV_SYNC_CONFIG.MAX_REMOTE_FILE_BYTES,
    });
    if (!remoteDbRes) {
      throw new WebDavSyncError(
        'Remote vault database is missing during conflict inspection.',
        'REMOTE_DB_MISSING',
      );
    }
    verifyRemoteDbBytes(remoteDbRes.bytes, manifest, vaultId, activeDek);

    // Pre-mutation safety snapshot (never blocks conflict detection fatally).
    try {
      createVaultSnapshot(vaultId, 'pre_conflict');
    } catch (snapshotError) {
      logger.warn('Failed to create pre_conflict snapshot for WebDAV sync', {
        vaultId,
        code: snapshotError instanceof Error ? snapshotError.name : 'SNAPSHOT_ERROR',
      });
    }

    // Isolated temp file for synchronous vaultSyncMergeService inspection.
    tempDir = mkdtempSync(join(tmpdir(), `securepass-webdav-${vaultId}-`));
    const tempDbPath = join(tempDir, DB_FILENAME);
    atomicWriteFile(tempDbPath, remoteDbRes.bytes);

    const mergePreview = inspectVaultMerge(getDatabase(), tempDbPath, activeDek, vaultId);

    const latestProfile = patchProfile(vaultId, { lastError: null }) ?? profile;
    emitStatus(makeStatusEvent(vaultId, 'conflict', latestProfile, null, mergePreview));
    recordSyncAudit('webdav_sync_conflict', latestProfile, {
      syncOutcome: 'conflict',
    });
    logger.info('WebDAV sync conflict detected', {
      vaultId,
      remoteHost: getRemoteHostSafe(latestProfile),
      syncOutcome: 'conflict',
    });

    return {
      outcome: 'conflict',
      syncedAt: Date.now(),
      uploadedAttachments: 0,
      downloadedAttachments: 0,
      mergePreview,
    };
  } finally {
    if (remoteDbRes) secureClear(remoteDbRes.bytes);
    if (tempDir) {
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // Ignore temp cleanup errors.
      }
    }
  }
}

/**
 * Resolves a pending WebDAV conflict:
 *  - `smart_merge`: downloads missing remote attachments, merges disk remote
 *    into the active local DB via `executeSmartMerge`, saves, rebuilds the
 *    search index, then pushes the merged state.
 *  - `keep_local`: pushes the local state over the remote (If-Match guarded).
 *  - `keep_remote`: verifies + adopts remote DB/attachments, reloads DB + index.
 */
export async function resolveWebDavConflict(
  vaultId: string,
  activeDek: Buffer,
  resolution: WebDavConflictResolution,
): Promise<WebDavSyncResult> {
  assertSafeVaultId(vaultId);
  if (!resolution || typeof resolution !== 'object') {
    throw new WebDavSyncError('Invalid conflict resolution.', 'INVALID_CONFIG');
  }
  const strategy = resolution.strategy;
  if (strategy !== 'smart_merge' && strategy !== 'keep_local' && strategy !== 'keep_remote') {
    throw new WebDavSyncError('Invalid conflict resolution.', 'INVALID_CONFIG');
  }
  if (inFlightSync.has(vaultId)) {
    throw new WebDavSyncError(
      'A WebDAV sync is already in progress for this vault.',
      'SYNC_IN_PROGRESS',
    );
  }
  const task = runResolveWebDavConflict(vaultId, activeDek, resolution);
  inFlightSync.set(vaultId, task);
  try {
    return await task;
  } finally {
    if (inFlightSync.get(vaultId) === task) {
      inFlightSync.delete(vaultId);
    }
  }
}

async function runResolveWebDavConflict(
  vaultId: string,
  activeDek: Buffer,
  resolution: WebDavConflictResolution,
): Promise<WebDavSyncResult> {
  let profile = readProfile(vaultId);
  if (!profile || !profile.enabled) {
    throw new WebDavSyncError(
      'WebDAV sync is not configured or disabled for this vault.',
      'NOT_CONFIGURED',
    );
  }
  const remoteHost = getRemoteHostSafe(profile);
  let password = '';
  let remoteDbBytes: Buffer | null = null;
  let localState: LocalVaultState | null = null;
  let tempDir: string | null = null;
  let remoteManifest: WebDavSyncManifest | null = null;

  emitStatus(makeStatusEvent(vaultId, 'syncing', profile, null));

  try {
    if (resolution.strategy === 'smart_merge' && !isDatabaseOpen()) {
      throw new WebDavSyncError(
        'Unlock the vault before resolving a WebDAV conflict with smart merge.',
        'RESOLUTION_FAILED',
      );
    }

    password = decodeStoredPassword(profile, activeDek);
    const client = buildClient(profile, password, vaultId);

    // Ensure local state reflects in-memory edits before any push/merge.
    flushActiveVaultDatabase(vaultId, activeDek);
    localState = readLocalVaultState(vaultId);

    const manifestRes = await client.getJson<unknown>(MANIFEST_FILENAME);
    if (!manifestRes) {
      throw new WebDavSyncError('Remote sync manifest is missing.', 'INVALID_MANIFEST');
    }
    remoteManifest = parseManifest(manifestRes.data, vaultId);

    const remoteDbRes = await client.getBytes(DB_FILENAME, {
      maxBytes: WEBDAV_SYNC_CONFIG.MAX_REMOTE_FILE_BYTES,
    });
    if (!remoteDbRes) {
      throw new WebDavSyncError('Remote vault database is missing.', 'REMOTE_DB_MISSING');
    }
    remoteDbBytes = remoteDbRes.bytes;
    verifyRemoteDbBytes(remoteDbBytes, remoteManifest, vaultId, activeDek);
    const remoteDbEtag = remoteDbRes.etag ?? (await fetchRemoteDbEtag(client));
    const syncedAt = Date.now();

    if (resolution.strategy === 'keep_local') {
      await client.ensureDirectory(ATTACHMENTS_DIR);
      const { uploaded: uploadedAttachments, nextManifestAttachments } = await uploadAttachmentDiff(
        client,
        localState.attachments,
        remoteManifest.attachments,
      );
      const dbPut = await client.putBytes(DB_FILENAME, localState.dbBytes, {
        ifMatch: remoteDbEtag,
        contentType: 'application/octet-stream',
      });
      if (localState.authSha256 !== remoteManifest.authSha256) {
        await client.putBytes(AUTH_FILENAME, localState.authBytes, {
          contentType: 'application/json',
        });
      }
      const newEtag = dbPut.etag ?? (await fetchRemoteDbEtag(client));
      const manifest = buildManifest(vaultId, localState, nextManifestAttachments);
      await client.putBytes(
        MANIFEST_FILENAME,
        Buffer.from(JSON.stringify(manifest, null, 2), 'utf-8'),
        { contentType: 'application/json' },
      );
      profile =
        patchProfile(vaultId, {
          lastSyncedAt: syncedAt,
          lastSyncedDbSha256: localState.dbSha256,
          lastRemoteEtag: newEtag,
          lastError: null,
        }) ?? profile;
      emitStatus(makeStatusEvent(vaultId, 'synced', profile, null));
      recordSyncAudit('sync_conflict_resolved', profile, {
        strategy: 'keep_local',
        attachmentCount: uploadedAttachments,
      });
      recordSyncAudit('webdav_sync_completed', profile, {
        syncOutcome: 'pushed',
        attachmentCount: uploadedAttachments,
      });
      logger.info('WebDAV conflict resolved', {
        vaultId,
        remoteHost,
        strategy: 'keep_local',
      });
      return {
        outcome: 'pushed',
        syncedAt,
        uploadedAttachments,
        downloadedAttachments: 0,
      };
    }

    if (resolution.strategy === 'keep_remote') {
      const attachmentResult = await downloadAttachmentDiff(
        client,
        vaultId,
        remoteManifest.attachments,
        localState.attachments,
      );
      const vault = getVaultById(vaultId);
      if (!vault) {
        throw new WebDavSyncError('Vault not found.', 'VAULT_NOT_FOUND');
      }
      atomicWriteFile(vault.databasePath, remoteDbBytes);
      await reloadActiveVaultAfterDiskChange(vaultId, activeDek);

      profile =
        patchProfile(vaultId, {
          lastSyncedAt: syncedAt,
          lastSyncedDbSha256: remoteManifest.dbSha256,
          lastRemoteEtag: remoteDbEtag,
          lastError: null,
          pendingUpload: false,
          consecutiveRetryFailures: 0,
          nextRetryAt: null,
        }) ?? profile;
      emitStatus(makeStatusEvent(vaultId, 'synced', profile, null));
      recordSyncAudit('sync_conflict_resolved', profile, {
        strategy: 'keep_remote',
        attachmentCount: attachmentResult.downloaded,
      });
      recordSyncAudit('webdav_sync_completed', profile, {
        syncOutcome: 'pulled',
        attachmentCount: attachmentResult.downloaded,
      });
      logger.info('WebDAV conflict resolved', {
        vaultId,
        remoteHost,
        strategy: 'keep_remote',
      });
      return {
        outcome: 'pulled',
        syncedAt,
        uploadedAttachments: 0,
        downloadedAttachments: attachmentResult.downloaded,
      };
    }

    // --- smart_merge ---
    // Download remote attachments not available locally before merging.
    const attachmentResult = await downloadAttachmentDiff(
      client,
      vaultId,
      remoteManifest.attachments,
      localState.attachments,
    );
    tempDir = mkdtempSync(join(tmpdir(), `securepass-webdav-merge-${vaultId}-`));
    const tempDbPath = join(tempDir, DB_FILENAME);
    atomicWriteFile(tempDbPath, remoteDbBytes);

    try {
      runWithAutoSyncSuppressed(() => {
        executeSmartMerge(
          getDatabase(),
          tempDbPath,
          activeDek,
          vaultId,
          resolution.mergeChoices as SmartMergeCommitPayload | undefined,
        );
      });
      runWithAutoSyncSuppressed(() => {
        saveDatabase({ forceOverwrite: true });
      });
    } catch (mergeError) {
      if (mergeError instanceof WebDavSyncError) throw mergeError;
      throw new WebDavSyncError('Smart merge could not be completed.', 'RESOLUTION_FAILED');
    }
    await buildSearchIndex(activeDek);

    // Refresh local state after merge, then push merged DB + attachments.
    wipeLocalState(localState);
    localState = readLocalVaultState(vaultId);
    await client.ensureDirectory(ATTACHMENTS_DIR);
    const { uploaded: uploadedAttachments, nextManifestAttachments } = await uploadAttachmentDiff(
      client,
      localState.attachments,
      remoteManifest.attachments,
    );
    const dbPut = await client.putBytes(DB_FILENAME, localState.dbBytes, {
      ifMatch: remoteDbEtag,
      contentType: 'application/octet-stream',
    });
    if (localState.authSha256 !== remoteManifest.authSha256) {
      await client.putBytes(AUTH_FILENAME, localState.authBytes, {
        contentType: 'application/json',
      });
    }
    const newEtag = dbPut.etag ?? (await fetchRemoteDbEtag(client));
    const manifest = buildManifest(vaultId, localState, nextManifestAttachments);
    await client.putBytes(
      MANIFEST_FILENAME,
      Buffer.from(JSON.stringify(manifest, null, 2), 'utf-8'),
      { contentType: 'application/json' },
    );
    profile =
      patchProfile(vaultId, {
        lastSyncedAt: syncedAt,
        lastSyncedDbSha256: localState.dbSha256,
        lastRemoteEtag: newEtag,
        lastError: null,
        pendingUpload: false,
        consecutiveRetryFailures: 0,
        nextRetryAt: null,
      }) ?? profile;

    emitStatus(makeStatusEvent(vaultId, 'synced', profile, null));
    recordSyncAudit('sync_conflict_resolved', profile, {
      strategy: 'smart_merge',
      attachmentCount: uploadedAttachments,
    });
    recordSyncAudit('webdav_sync_completed', profile, {
      syncOutcome: 'pushed',
      attachmentCount: uploadedAttachments,
    });
    logger.info('WebDAV conflict resolved', {
      vaultId,
      remoteHost,
      strategy: 'smart_merge',
    });
    return {
      outcome: 'pushed',
      syncedAt,
      uploadedAttachments,
      downloadedAttachments: attachmentResult.downloaded,
    };
  } catch (error) {
    const safeMessage = getSafeErrorMessage(error);
    const failedProfile = patchProfile(vaultId, { lastError: safeMessage }) ?? readProfile(vaultId);
    emitStatus(makeStatusEvent(vaultId, 'error', failedProfile, safeMessage));
    recordSyncAudit('webdav_sync_failed', failedProfile ?? profile, {
      syncOutcome: 'failed',
    });
    logger.warn('WebDAV conflict resolution failed', {
      vaultId,
      remoteHost: failedProfile ? getRemoteHostSafe(failedProfile) : remoteHost,
      code: getSafeErrorCode(error),
    });
    if (error instanceof WebDavSyncError || error instanceof WebDavError) {
      throw error;
    }
    throw new WebDavSyncError('WebDAV conflict resolution failed.', 'RESOLUTION_FAILED');
  } finally {
    password = secureClearString(password);
    if (remoteDbBytes) secureClear(remoteDbBytes);
    wipeLocalState(localState);
    if (tempDir) {
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // Ignore temp cleanup errors.
      }
    }
  }
}

/**
 * Schedules a debounced auto-sync (5s) after `saveDatabase()`. Called from the
 * connection post-save hook and is a no-op when the profile is disabled, the
 * auto-sync flag is off, or a WebDAV operation itself triggered the save.
 */
export function scheduleAutoSyncAfterSave(vaultId?: string): void {
  try {
    if (autoSyncSuppressDepth > 0) return;
    const target = vaultId ?? sessionProvider?.getActiveVaultId() ?? null;
    if (!target || !SAFE_VAULT_ID.test(target)) return;
    const profile = readProfile(target);
    if (!profile || !profile.enabled || !profile.autoSyncOnSave) return;

    const existing = pendingAutoSyncTimers.get(target);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
      pendingAutoSyncTimers.delete(target);
      const activeVaultId = sessionProvider?.getActiveVaultId();
      const activeDek = sessionProvider?.getMasterKey();
      if (!activeVaultId || activeVaultId !== target || !activeDek) return;
      void syncVaultNow(target, activeDek).catch((error) => {
        logger.warn('WebDAV auto-sync failed', {
          vaultId: target,
          code: getSafeErrorCode(error),
        });
      });
    }, WEBDAV_SYNC_CONFIG.AUTO_SYNC_DEBOUNCE_MS);
    if (typeof timer.unref === 'function') timer.unref();
    pendingAutoSyncTimers.set(target, timer);
  } catch {
    // Auto-sync scheduling must never throw into persistence.
  }
}

/** Clears any scheduled offline-retry timer for a vault. */
function clearRetryTimer(vaultId: string): void {
  const timer = retryTimers.get(vaultId);
  if (timer) {
    clearTimeout(timer);
    retryTimers.delete(vaultId);
  }
}

/**
 * Classifies whether an error is worth retrying automatically. Only transient
 * network failures and gateway/throttling HTTP statuses qualify. Auth errors
 * (401/403), invalid config, integrity/decrypt failures, conflicts, and other
 * permanent errors are never retried.
 */
export function isTransientNetworkError(error: unknown): boolean {
  if (!(error instanceof WebDavError)) return false;
  if (error.code === 'NETWORK_ERROR' || error.code === 'TIMEOUT') return true;
  if (
    typeof error.status === 'number' &&
    (error.status === 429 || error.status === 502 || error.status === 503 || error.status === 504)
  ) {
    return true;
  }
  return false;
}

/**
 * Starts (or restarts) the periodic background sync timer for a vault. Only
 * runs when the profile is enabled and the interval is > 0. Ticks are skipped
 * silently when the vault is not the active unlocked vault, a sync is already
 * in flight, or auto-sync is suppressed (e.g. during a sync-triggered save).
 */
export function startPeriodicWebDavSync(vaultId: string): void {
  assertSafeVaultId(vaultId);
  stopPeriodicWebDavSync(vaultId);
  const profile = readProfile(vaultId);
  if (!profile || !profile.enabled) return;
  const intervalMinutes = profile.periodicSyncIntervalMinutes;
  if (!isValidPeriodicInterval(intervalMinutes) || intervalMinutes <= 0) return;

  const timer = setInterval(() => {
    try {
      if (autoSyncSuppressDepth > 0) return;
      const activeVaultId = sessionProvider?.getActiveVaultId();
      if (!activeVaultId || activeVaultId !== vaultId) return;
      const activeDek = sessionProvider?.getMasterKey();
      if (!activeDek || activeDek.length !== 32) return;
      if (inFlightSync.has(vaultId)) return;
      void syncVaultNow(vaultId, activeDek).catch((error) => {
        logger.warn('WebDAV periodic sync failed', {
          vaultId,
          code: getSafeErrorCode(error),
        });
      });
    } catch {
      // Periodic ticks must never throw uncaught.
    }
  }, intervalMinutes * 60_000);
  if (typeof timer.unref === 'function') timer.unref();
  periodicSyncTimers.set(vaultId, timer);
}

/** Stops the periodic sync timer for one vault, or all vaults when omitted. */
export function stopPeriodicWebDavSync(vaultId?: string): void {
  if (vaultId) {
    const timer = periodicSyncTimers.get(vaultId);
    if (timer) {
      clearInterval(timer);
      periodicSyncTimers.delete(vaultId);
    }
    return;
  }
  for (const timer of periodicSyncTimers.values()) {
    clearInterval(timer);
  }
  periodicSyncTimers.clear();
}

/**
 * Records a transient sync failure as a pending upload and schedules an
 * exponential-backoff auto-retry (15s → 30s → 60s → 120s → 300s, max 5).
 * Once the cap is exceeded, keeps `pendingUpload: true` and emits `'error'`.
 */
function scheduleOfflineRetry(vaultId: string, error: unknown): StoredWebDavProfile | null {
  const existing = readProfile(vaultId);
  if (!existing || !existing.enabled) return existing;

  const safeMessage = getSafeErrorMessage(error);
  const nextFailures = existing.consecutiveRetryFailures + 1;
  clearRetryTimer(vaultId);

  if (nextFailures <= WEBDAV_SYNC_CONFIG.MAX_AUTO_RETRIES) {
    const schedule = WEBDAV_SYNC_CONFIG.RETRY_BACKOFF_SCHEDULE_MS;
    const delayMs = schedule[Math.min(nextFailures - 1, schedule.length - 1)];
    const nextRetryAt = Date.now() + delayMs;
    const pendingProfile =
      patchProfile(vaultId, {
        pendingUpload: true,
        consecutiveRetryFailures: nextFailures,
        nextRetryAt,
        lastError: safeMessage,
      }) ?? existing;

    emitStatus(makeStatusEvent(vaultId, 'pending_retry', pendingProfile, safeMessage));

    const attempt = nextFailures;
    const timer = setTimeout(() => {
      retryTimers.delete(vaultId);
      try {
        const latest = readProfile(vaultId);
        if (!latest || !latest.enabled || !latest.pendingUpload) return;
        const activeVaultId = sessionProvider?.getActiveVaultId();
        const activeDek = sessionProvider?.getMasterKey();
        if (!activeVaultId || activeVaultId !== vaultId || !activeDek) return;
        if (inFlightSync.has(vaultId)) return;

        void syncVaultNow(vaultId, activeDek)
          .then((result) => {
            if (result.outcome === 'conflict') return;
            const syncedProfile = readProfile(vaultId);
            recordSyncAudit('webdav_sync_retried', syncedProfile ?? latest, {
              retryAttempt: attempt,
            });
          })
          .catch((retryError) => {
            logger.warn('WebDAV auto-retry sync failed', {
              vaultId,
              code: getSafeErrorCode(retryError),
            });
          });
      } catch {
        // Retry ticks must never throw uncaught.
      }
    }, delayMs);
    if (typeof timer.unref === 'function') timer.unref();
    retryTimers.set(vaultId, timer);
    return pendingProfile;
  }

  const exhaustedProfile =
    patchProfile(vaultId, {
      pendingUpload: true,
      consecutiveRetryFailures: nextFailures,
      nextRetryAt: null,
      lastError: safeMessage,
    }) ?? existing;
  emitStatus(makeStatusEvent(vaultId, 'error', exhaustedProfile, safeMessage));
  return exhaustedProfile;
}

/**
 * Handles a renderer "network is back" hint. Throttled to at most once every
 * 3 seconds. Immediately triggers `syncVaultNow()` once when the active vault
 * has a pending upload and no sync is currently in flight.
 */
export function handleNetworkOnlineHint(vaultId?: string): boolean {
  try {
    const now = Date.now();
    if (now - lastOnlineHintAt < ONLINE_HINT_THROTTLE_MS) return false;

    const activeVaultId = sessionProvider?.getActiveVaultId() ?? null;
    const target = vaultId ?? activeVaultId;
    if (!target || !SAFE_VAULT_ID.test(target) || target !== activeVaultId) return false;

    const activeDek = sessionProvider?.getMasterKey();
    if (!activeDek || activeDek.length !== 32) return false;
    if (inFlightSync.has(target)) return false;

    const profile = readProfile(target);
    if (!profile || !profile.enabled || !profile.pendingUpload) return false;

    lastOnlineHintAt = now;
    clearRetryTimer(target);
    patchProfile(target, { nextRetryAt: null });

    void syncVaultNow(target, activeDek).catch((error) => {
      logger.warn('WebDAV online-hint sync failed', {
        vaultId: target,
        code: getSafeErrorCode(error),
      });
    });
    return true;
  } catch {
    return false;
  }
}

/** Cancels debounced auto-sync, periodic, and retry timers (lock / quit / disconnect). */
export function cancelPendingWebDavSync(vaultId?: string): void {
  if (vaultId) {
    const timer = pendingAutoSyncTimers.get(vaultId);
    if (timer) {
      clearTimeout(timer);
      pendingAutoSyncTimers.delete(vaultId);
    }
    clearRetryTimer(vaultId);
    stopPeriodicWebDavSync(vaultId);
    return;
  }
  for (const timer of pendingAutoSyncTimers.values()) {
    clearTimeout(timer);
  }
  pendingAutoSyncTimers.clear();
  for (const timer of retryTimers.values()) {
    clearTimeout(timer);
  }
  retryTimers.clear();
  stopPeriodicWebDavSync();
}

/**
 * Non-blocking sync on vault unlock. Safe to fire-and-forget from
 * `authHandlers.ts`; all failures are reported via status events and audit.
 */
export async function autoSyncOnUnlock(vaultId: string, activeDek: Buffer): Promise<void> {
  try {
    assertSafeVaultId(vaultId);
    const profile = readProfile(vaultId);
    if (!profile || !profile.enabled || !profile.autoSyncOnUnlock) return;
    await syncVaultNow(vaultId, activeDek);
  } catch (error) {
    logger.warn('WebDAV auto-sync on unlock failed', {
      vaultId,
      code: getSafeErrorCode(error),
    });
  }
}

/** Test-only helper: true when an auto-sync timer is pending for the vault. */
export function hasPendingWebDavAutoSync(vaultId: string): boolean {
  return pendingAutoSyncTimers.has(vaultId);
}

/** Test-only helper: whether a sync operation is currently in flight. */
export function isWebDavSyncInFlight(vaultId: string): boolean {
  return inFlightSync.has(vaultId);
}
