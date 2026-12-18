/**
 * Unified Vault Path Resolver
 *
 * Single source of truth for resolving vault asset paths for both
 * `managed` vaults (the legacy layout under userData) and `portable`
 * vaults (co-located files inside a user-chosen folder for cloud sync).
 *
 * Registry entries created before v0.5.0 have no `storageMode` field and
 * are treated as `managed` for full backward compatibility.
 */

import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { app } from 'electron';
import { PORTABLE_VAULT } from '../../shared/constants';
import { containsPathTraversal, isPathWithinDirectory } from '../../shared/fileSecurity';
import { isValidVaultId } from '../../shared/vaultPathStrategy';
import type { PortableVaultManifest, VaultRegistryEntry } from '../../shared/types';
import { VaultRegistryError } from '../../shared/types';
import { getVaultById } from './vaultRegistry';

function getUserDataPath(): string {
  return app?.getPath?.('userData') ?? join(process.cwd(), 'data');
}

function getPortableEntry(vaultId: string): VaultRegistryEntry | null {
  const entry = getVaultById(vaultId);
  if (entry && entry.storageMode === 'portable' && entry.vaultDirectory) {
    return entry;
  }
  return null;
}

/**
 * Resolves the absolute path to a vault's auth metadata file.
 * Portable vaults keep `vault.auth.json` inside their vault directory;
 * managed vaults keep `{vaultId}.auth.json` under `{userData}/vault-auth/`.
 */
export function resolveVaultAuthPath(vaultId: string): string {
  if (!isValidVaultId(vaultId)) {
    throw new Error(`Invalid vault ID for auth path: ${vaultId}`);
  }
  const portable = getPortableEntry(vaultId);
  if (portable?.vaultDirectory) {
    return join(portable.vaultDirectory, PORTABLE_VAULT.AUTH_FILENAME);
  }
  return join(getUserDataPath(), 'vault-auth', `${vaultId}.auth.json`);
}

/**
 * Resolves the absolute path to a vault's attachments directory.
 * Portable vaults keep `attachments/` beside the database; managed vaults
 * keep `{userData}/attachments/{vaultId}/`.
 */
export function resolveVaultAttachmentsDir(vaultId: string): string {
  const portable = getPortableEntry(vaultId);
  if (portable?.vaultDirectory) {
    return join(portable.vaultDirectory, PORTABLE_VAULT.ATTACHMENTS_DIRNAME);
  }
  return join(getUserDataPath(), 'attachments', vaultId);
}

/**
 * Resolves the absolute path to a vault's covers directory.
 * Portable vaults keep `covers/` beside the database; managed vaults
 * keep `{userData}/covers/{vaultId}/`.
 */
export function resolveVaultCoversDir(vaultId: string): string {
  const portable = getPortableEntry(vaultId);
  if (portable?.vaultDirectory) {
    return join(portable.vaultDirectory, PORTABLE_VAULT.COVERS_DIRNAME);
  }
  return join(getUserDataPath(), 'covers', vaultId);
}

/**
 * Validates and resolves a portable vault directory path.
 * Rejects relative paths and traversal sequences.
 */
export function resolvePortableDirectory(directoryPath: unknown): string {
  if (typeof directoryPath !== 'string' || directoryPath.trim().length === 0) {
    throw new VaultRegistryError('Portable vault directory is required', 'INVALID_VAULT_DIRECTORY');
  }
  const trimmed = directoryPath.trim();
  if (containsPathTraversal(trimmed)) {
    throw new VaultRegistryError(
      'Portable vault directory contains traversal sequences',
      'INVALID_VAULT_DIRECTORY',
      { directoryPath: trimmed },
    );
  }
  if (!isAbsolute(trimmed)) {
    throw new VaultRegistryError(
      'Portable vault directory must be an absolute path',
      'INVALID_VAULT_DIRECTORY',
      { directoryPath: trimmed },
    );
  }
  return resolve(trimmed);
}

/**
 * Resolves the path of the portable vault manifest inside a directory.
 */
export function resolvePortableManifestPath(directoryPath: string): string {
  return join(resolvePortableDirectory(directoryPath), PORTABLE_VAULT.META_FILENAME);
}

/**
 * Resolves the on-disk encrypted attachment file for a stored attachment path.
 *
 * Cross-OS safety: only the basename of `storedPath` is ever used to look up
 * a file inside the vault's attachments directory, so an absolute path from
 * another machine/OS can never be used for arbitrary file reads. The final
 * path is verified with `isPathWithinDirectory()`.
 *
 * For managed vaults, an existing stored path that is already inside the
 * attachments directory is honored (legacy behavior), with a basename
 * fallback for restored/moved vaults.
 */
export function resolveAttachmentFilePath(vaultId: string, storedPath: string): string {
  const attachmentsDir = resolveVaultAttachmentsDir(vaultId);
  const isPortable = getPortableEntry(vaultId) !== null;

  if (
    !isPortable &&
    !containsPathTraversal(storedPath) &&
    isAbsolute(storedPath) &&
    isPathWithinDirectory(attachmentsDir, storedPath) &&
    existsSync(storedPath)
  ) {
    return storedPath;
  }

  // Normalize both separators so Windows paths resolve correctly on POSIX
  // and vice versa, then keep only the file name.
  const normalized = typeof storedPath === 'string' ? storedPath.replace(/\\/g, '/') : '';
  const safeName = basename(normalized);
  if (!safeName || safeName === '.' || safeName === '..') {
    throw new Error('Invalid attachment storage path.');
  }

  const resolvedPath = resolve(attachmentsDir, safeName);
  if (!isPathWithinDirectory(attachmentsDir, resolvedPath)) {
    throw new Error('Attachment storage path is outside the vault attachments directory.');
  }
  return resolvedPath;
}

/**
 * Validates a parsed `vault.meta.json` object strictly.
 * Returns a human-readable reason on failure, or null when valid.
 */
export function validatePortableManifest(data: unknown): string | null {
  if (!data || typeof data !== 'object') {
    return 'Manifest is not a valid object.';
  }
  const manifest = data as Record<string, unknown>;
  if (manifest.magic !== PORTABLE_VAULT.META_MAGIC) {
    return `Invalid manifest magic: expected "${PORTABLE_VAULT.META_MAGIC}".`;
  }
  if (manifest.formatVersion !== PORTABLE_VAULT.META_FORMAT_VERSION) {
    return `Unsupported manifest format version: ${String(manifest.formatVersion)}.`;
  }
  if (typeof manifest.vaultId !== 'string' || !isValidVaultId(manifest.vaultId)) {
    return 'Manifest has an invalid vaultId.';
  }
  if (typeof manifest.name !== 'string' || manifest.name.trim().length === 0) {
    return 'Manifest has an invalid name.';
  }
  if (typeof manifest.createdAt !== 'number' || !Number.isFinite(manifest.createdAt)) {
    return 'Manifest has an invalid createdAt.';
  }
  return null;
}

/**
 * Reads and validates `vault.meta.json` from a portable vault directory.
 */
export function readPortableManifest(directoryPath: string): PortableVaultManifest {
  const manifestPath = resolvePortableManifestPath(directoryPath);
  if (!existsSync(manifestPath)) {
    throw new VaultRegistryError(
      `Portable vault manifest not found: ${PORTABLE_VAULT.META_FILENAME}`,
      'PORTABLE_MANIFEST_MISSING',
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf-8'));
  } catch {
    throw new VaultRegistryError(
      'Portable vault manifest is not valid JSON',
      'PORTABLE_MANIFEST_INVALID',
    );
  }

  const error = validatePortableManifest(parsed);
  if (error) {
    throw new VaultRegistryError(error, 'PORTABLE_MANIFEST_INVALID');
  }

  const manifest = parsed as PortableVaultManifest;
  return {
    magic: PORTABLE_VAULT.META_MAGIC,
    formatVersion: PORTABLE_VAULT.META_FORMAT_VERSION,
    vaultId: manifest.vaultId,
    name: manifest.name.trim(),
    createdAt: manifest.createdAt,
  };
}

/**
 * Atomically writes `vault.meta.json` into a portable vault directory.
 * The file is written to a temp file in the same directory, fsynced, then
 * renamed over the target so it is never left partially written.
 */
export function writePortableManifest(
  directoryPath: string,
  manifest: PortableVaultManifest,
): string {
  const manifestPath = resolvePortableManifestPath(directoryPath);
  const dir = dirname(manifestPath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }

  const payload = JSON.stringify(manifest, null, 2);
  const tempPath = `${manifestPath}.tmp.${process.pid}.${Date.now()}`;
  let fd: number | null = null;
  try {
    fd = openSync(tempPath, 'w');
    writeSync(fd, payload, 0, 'utf-8');
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tempPath, manifestPath);
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Best-effort cleanup
      }
    }
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath);
    } catch {
      // Best-effort cleanup
    }
    throw error;
  }
  return manifestPath;
}
