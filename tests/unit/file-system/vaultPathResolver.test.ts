import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

const testUserDataDir = join(process.cwd(), 'test-data', 'portable-path-resolver-test');
const registryPath = join(testUserDataDir, 'vault-registry.json');

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => (name === 'userData' ? testUserDataDir : process.cwd()),
  },
}));

import {
  createVault,
  getVaultById,
  invalidateRegistryCache,
} from '../../../src/main/file-system/vaultRegistry';
import {
  resolveVaultAuthPath,
  resolveVaultAttachmentsDir,
  resolvePortableManifestPath,
  resolveAttachmentFilePath,
  validatePortableManifest,
  readPortableManifest,
  writePortableManifest,
} from '../../../src/main/file-system/vaultPathResolver';
import { getVaultAuthPath } from '../../../src/main/file-system/vaultAuthStorage';
import { PORTABLE_VAULT } from '../../../src/shared/constants';
import type { PortableVaultManifest } from '../../../src/shared/types';

const LEGACY_VAULT_ID = '550e8400-e29b-41d4-a716-446655440000';

function resetUserData(): void {
  invalidateRegistryCache();
  rmSync(testUserDataDir, { recursive: true, force: true });
  mkdirSync(testUserDataDir, { recursive: true });
}

describe('vaultPathResolver', () => {
  beforeEach(() => {
    resetUserData();
  });

  afterEach(() => {
    invalidateRegistryCache();
  });

  it('resolves managed vault paths under userData', () => {
    const entry = createVault({ name: 'Managed Vault' });

    expect(entry.storageMode).toBe('managed');
    expect(entry.databasePath).toContain(join('vaults', `vault-${entry.id}.db`));
    expect(resolveVaultAuthPath(entry.id)).toBe(
      join(testUserDataDir, 'vault-auth', `${entry.id}.auth.json`),
    );
    expect(resolveVaultAttachmentsDir(entry.id)).toBe(
      join(testUserDataDir, 'attachments', entry.id),
    );
    expect(getVaultAuthPath(entry.id)).toBe(resolveVaultAuthPath(entry.id));
  });

  it('treats legacy registry entries without storageMode as managed', () => {
    writeFileSync(
      registryPath,
      JSON.stringify({
        version: 1,
        vaults: [
          {
            id: LEGACY_VAULT_ID,
            name: 'Legacy Vault',
            databasePath: join(testUserDataDir, 'vaults', `vault-${LEGACY_VAULT_ID}.db`),
            createdAt: 1700000000000,
            lastOpenedAt: null,
            lastOpenedVersion: null,
            description: null,
            color: null,
            icon: null,
            isDefault: true,
            sortOrder: 1,
            isCustomLocation: false,
          },
        ],
      }),
      'utf-8',
    );
    invalidateRegistryCache();

    const entry = getVaultById(LEGACY_VAULT_ID);
    expect(entry).not.toBeNull();
    expect(entry!.storageMode).toBeUndefined();
    expect(resolveVaultAuthPath(LEGACY_VAULT_ID)).toBe(
      join(testUserDataDir, 'vault-auth', `${LEGACY_VAULT_ID}.auth.json`),
    );
    expect(resolveVaultAttachmentsDir(LEGACY_VAULT_ID)).toBe(
      join(testUserDataDir, 'attachments', LEGACY_VAULT_ID),
    );
  });

  it('resolves portable vault paths inside vaultDirectory', () => {
    const vaultDir = join(testUserDataDir, 'cloud', 'MyVault');
    const entry = createVault({
      name: 'Portable Vault',
      storageMode: 'portable',
      vaultDirectory: vaultDir,
    });

    expect(entry.storageMode).toBe('portable');
    expect(entry.vaultDirectory).toBe(vaultDir);
    expect(entry.databasePath).toBe(join(vaultDir, PORTABLE_VAULT.DB_FILENAME));
    expect(resolveVaultAuthPath(entry.id)).toBe(join(vaultDir, PORTABLE_VAULT.AUTH_FILENAME));
    expect(resolveVaultAttachmentsDir(entry.id)).toBe(
      join(vaultDir, PORTABLE_VAULT.ATTACHMENTS_DIRNAME),
    );
    expect(resolvePortableManifestPath(vaultDir)).toBe(
      join(vaultDir, PORTABLE_VAULT.META_FILENAME),
    );
  });

  it('rejects relative paths and path traversal for portable manifest', () => {
    expect(() => resolvePortableManifestPath('relative/folder')).toThrow();
    expect(() => resolvePortableManifestPath(`${testUserDataDir}/../evil`)).toThrow();
    expect(() => resolvePortableManifestPath('')).toThrow();
    expect(() =>
      createVault({
        name: 'Traversal Vault',
        storageMode: 'portable',
        vaultDirectory: `${testUserDataDir}/../evil`,
      }),
    ).toThrow();
  });

  it('writes and reads vault.meta.json atomically with strict validation', () => {
    const vaultDir = join(testUserDataDir, 'cloud', 'ManifestVault');
    mkdirSync(vaultDir, { recursive: true });
    const manifest: PortableVaultManifest = {
      magic: 'SPMV_DIR',
      formatVersion: 1,
      vaultId: LEGACY_VAULT_ID,
      name: 'Personal Vault',
      createdAt: 1765948800000,
    };

    writePortableManifest(vaultDir, manifest);

    const files = readdirSync(vaultDir);
    expect(files).toEqual([PORTABLE_VAULT.META_FILENAME]);
    expect(JSON.parse(readFileSync(resolvePortableManifestPath(vaultDir), 'utf-8'))).toEqual(
      manifest,
    );
    expect(readPortableManifest(vaultDir)).toEqual(manifest);

    expect(validatePortableManifest(manifest)).toBeNull();
    expect(validatePortableManifest({ ...manifest, magic: 'WRONG' })).toContain('magic');
    expect(validatePortableManifest({ ...manifest, formatVersion: 2 })).toContain('version');
    expect(validatePortableManifest({ ...manifest, vaultId: 'not-a-uuid' })).toContain('vaultId');
    expect(validatePortableManifest({ ...manifest, name: '' })).toContain('name');

    writeFileSync(
      resolvePortableManifestPath(vaultDir),
      JSON.stringify({ ...manifest, vaultId: 'bad' }),
      'utf-8',
    );
    expect(() => readPortableManifest(vaultDir)).toThrow();
  });

  it('resolves cross-OS attachment paths using basename inside attachments dir', () => {
    const vaultDir = join(testUserDataDir, 'cloud', 'AttachmentVault');
    const entry = createVault({
      name: 'Attachment Vault',
      storageMode: 'portable',
      vaultDirectory: vaultDir,
    });
    const attachmentsDir = resolveVaultAttachmentsDir(entry.id);

    // Absolute Windows path from another machine must resolve to the local
    // attachments directory by basename only.
    expect(
      resolveAttachmentFilePath(
        entry.id,
        'C:\\Users\\A\\OneDrive\\MyVault\\attachments\\1765948812-doc.pdf.enc',
      ),
    ).toBe(join(attachmentsDir, '1765948812-doc.pdf.enc'));

    expect(resolveAttachmentFilePath(entry.id, '1765948900-key.pem.enc')).toBe(
      join(attachmentsDir, '1765948900-key.pem.enc'),
    );

    // Traversal components are stripped to the basename; the result always
    // stays inside the attachments directory.
    const resolved = resolveAttachmentFilePath(entry.id, '../../etc/passwd');
    expect(resolved).toBe(join(attachmentsDir, 'passwd'));
    expect(resolved.startsWith(attachmentsDir)).toBe(true);

    expect(() => resolveAttachmentFilePath(entry.id, '..')).toThrow();
    expect(() => resolveAttachmentFilePath(entry.id, '')).toThrow();
  });

  it('falls back to basename for managed attachments outside the directory', () => {
    const entry = createVault({ name: 'Managed Attachment Vault' });
    const attachmentsDir = resolveVaultAttachmentsDir(entry.id);

    const resolved = resolveAttachmentFilePath(
      entry.id,
      join(testUserDataDir, 'somewhere-else', '123-file.enc'),
    );
    expect(resolved).toBe(join(attachmentsDir, '123-file.enc'));

    mkdirSync(attachmentsDir, { recursive: true });
    const legacyPath = join(attachmentsDir, 'legacy.enc');
    writeFileSync(legacyPath, 'enc', 'utf-8');
    expect(resolveAttachmentFilePath(entry.id, legacyPath)).toBe(legacyPath);
    unlinkSync(legacyPath);

    // Missing stored paths still resolve inside the attachments directory
    // (existence is checked by callers).
    expect(existsSync(join(attachmentsDir, 'missing.enc'))).toBe(false);
  });
});
