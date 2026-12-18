import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import { PORTABLE_VAULT } from '@shared/constants';
import { invalidateRegistryCache, getVaultById } from '@main/file-system/vaultRegistry';
import { createVaultMetadata } from '@main/file-system/storageManager';
import { writeVaultAuthMetadata } from '@main/file-system/vaultAuthStorage';
import { resolveVaultCoversDir } from '@main/file-system/vaultPathResolver';
import { closeDatabase } from '@main/database/connection';
import { clearKeys } from '@main/ipc/authHandlers';
import type { ConvertToPortableResult, WrappedKeySlot } from '@shared/types';

const testDataDir = join(process.cwd(), 'test-data', 'convert-to-portable-unit');

const ipcHandlers = new Map<string, (_event: unknown, ...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => {
      if (name === 'userData') return testDataDir;
      if (name === 'appPath') return process.cwd();
      throw new Error(`Unexpected Electron path request: ${name}`);
    },
    getAppPath: () => process.cwd(),
  },
  ipcMain: {
    handle: (channel: string, handler: (_event: unknown, ...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, handler);
    },
    on: vi.fn(),
    once: vi.fn(),
    removeHandler: vi.fn(),
    removeAllListeners: vi.fn(),
  },
  dialog: {
    showOpenDialog: vi.fn(),
    showSaveDialog: vi.fn(),
  },
  BrowserWindow: {
    getFocusedWindow: vi.fn(() => null),
    getAllWindows: vi.fn(() => []),
  },
  shell: {
    showItemInFolder: vi.fn(),
  },
}));

import { registerVaultHandlers } from '@main/ipc/vaultHandlers';
import { registerAuthHandlers } from '@main/ipc/authHandlers';

interface IpcResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
}

async function invokeIpc<T>(channel: string, ...args: unknown[]): Promise<T> {
  const handler = ipcHandlers.get(channel);
  if (!handler) {
    throw new Error(`No IPC handler registered for channel: ${channel}`);
  }
  return handler(null, ...args) as T;
}

function resetTestData(): void {
  try {
    closeDatabase();
  } catch {
    // ignore
  }
  clearKeys();
  invalidateRegistryCache();
  rmSync(testDataDir, { recursive: true, force: true });
  mkdirSync(testDataDir, { recursive: true });
}

function seedManagedVault(name: string) {
  const vault = createVaultMetadata({ name });
  writeFileSync(
    vault.databasePath,
    Buffer.concat([Buffer.from('SPDB', 'utf-8'), Buffer.alloc(32, 7)]),
  );

  const masterKeySlot = {
    version: 1,
    wrappedDek: Buffer.alloc(48, 9).toString('base64'),
    salt: Buffer.alloc(32, 7).toString('base64'),
    iv: Buffer.alloc(12, 3).toString('base64'),
    authTag: Buffer.alloc(16, 5).toString('base64'),
    kdfAlgorithm: 'argon2id',
    kdfParams: { algorithm: 'argon2id', memoryCost: 47104, timeCost: 1, parallelism: 1 },
    createdAt: 1700000000000,
  } as unknown as WrappedKeySlot;

  writeVaultAuthMetadata(vault.id, {
    salt: Buffer.alloc(32, 1),
    kdfAlgorithm: 'argon2id',
    kdfIterations: 3,
    kdfMemory: 47104,
    kdfParallelism: 1,
    verificationHash: 'a'.repeat(64),
    createdAt: 1700000000000,
    masterKeySlot,
    recoveryKeySlot: null,
    vaultFormatVersion: 2,
  });

  const attachmentsDir = join(testDataDir, 'attachments', vault.id);
  mkdirSync(attachmentsDir, { recursive: true });
  writeFileSync(join(attachmentsDir, 'doc.enc'), Buffer.from('encrypted-attachment', 'utf-8'));

  const coversDir = resolveVaultCoversDir(vault.id);
  mkdirSync(coversDir, { recursive: true });
  writeFileSync(join(coversDir, 'cover-1.png'), Buffer.from('cover-bytes', 'utf-8'));

  return vault;
}

describe('vault:convertToPortable', () => {
  beforeAll(() => {
    registerAuthHandlers();
    registerVaultHandlers();
  });

  beforeEach(() => {
    resetTestData();
  });

  afterAll(() => {
    resetTestData();
  });

  it('copies db, auth, attachments, and covers with verification and manifest', async () => {
    const vault = seedManagedVault('Managed Source');
    const originalDbPath = vault.databasePath;
    const originalDbBytes = readFileSync(originalDbPath);
    const targetDirectory = join(testDataDir, 'cloud', 'MyVault');

    const result = await invokeIpc<IpcResult<ConvertToPortableResult>>(
      IPC_CHANNELS.VAULT_CONVERT_TO_PORTABLE,
      { vaultId: vault.id, targetDirectory },
    );

    expect(result.success).toBe(true);
    const data = result.data!;
    expect(data.vault.storageMode).toBe('portable');
    expect(data.vault.vaultDirectory).toBe(targetDirectory);
    expect(data.vault.databasePath).toBe(join(targetDirectory, PORTABLE_VAULT.DB_FILENAME));
    expect(data.vault.isCustomLocation).toBe(true);
    expect(data.migratedFiles).toEqual({
      database: true,
      auth: true,
      attachmentsCount: 1,
      coversCount: 1,
    });

    expect(existsSync(join(targetDirectory, PORTABLE_VAULT.META_FILENAME))).toBe(true);
    expect(existsSync(join(targetDirectory, PORTABLE_VAULT.DB_FILENAME))).toBe(true);
    expect(existsSync(join(targetDirectory, PORTABLE_VAULT.AUTH_FILENAME))).toBe(true);
    expect(existsSync(join(targetDirectory, PORTABLE_VAULT.ATTACHMENTS_DIRNAME, 'doc.enc'))).toBe(
      true,
    );
    expect(existsSync(join(targetDirectory, PORTABLE_VAULT.COVERS_DIRNAME, 'cover-1.png'))).toBe(
      true,
    );
    expect(
      readFileSync(join(targetDirectory, PORTABLE_VAULT.DB_FILENAME)).subarray(0, 4).toString(),
    ).toBe('SPDB');
    expect(readFileSync(join(targetDirectory, PORTABLE_VAULT.DB_FILENAME))).toEqual(
      originalDbBytes,
    );

    const manifest = JSON.parse(
      readFileSync(join(targetDirectory, PORTABLE_VAULT.META_FILENAME), 'utf-8'),
    );
    expect(manifest).toMatchObject({
      magic: PORTABLE_VAULT.META_MAGIC,
      formatVersion: PORTABLE_VAULT.META_FORMAT_VERSION,
      vaultId: vault.id,
      name: 'Managed Source',
    });

    // Old copy kept by default.
    expect(existsSync(originalDbPath)).toBe(true);
    expect(getVaultById(vault.id)?.storageMode).toBe('portable');
  });

  it('removes old managed files only when requested', async () => {
    const vault = seedManagedVault('Managed Remove Old');
    const originalDbPath = vault.databasePath;
    const targetDirectory = join(testDataDir, 'cloud', 'RemoveOld');

    const result = await invokeIpc<IpcResult<ConvertToPortableResult>>(
      IPC_CHANNELS.VAULT_CONVERT_TO_PORTABLE,
      { vaultId: vault.id, targetDirectory, removeOldManagedFiles: true },
    );

    expect(result.success).toBe(true);
    expect(existsSync(originalDbPath)).toBe(false);
    expect(existsSync(join(testDataDir, 'vault-auth', `${vault.id}.auth.json`))).toBe(false);
    expect(existsSync(join(testDataDir, 'attachments', vault.id))).toBe(false);
    expect(existsSync(join(testDataDir, 'covers', vault.id))).toBe(false);
    expect(existsSync(join(targetDirectory, PORTABLE_VAULT.DB_FILENAME))).toBe(true);
    expect(existsSync(join(targetDirectory, PORTABLE_VAULT.AUTH_FILENAME))).toBe(true);
  });

  it('rejects invalid target directories and already-portable vaults', async () => {
    const vault = seedManagedVault('Validation Vault');

    const relative = await invokeIpc<IpcResult>(IPC_CHANNELS.VAULT_CONVERT_TO_PORTABLE, {
      vaultId: vault.id,
      targetDirectory: 'relative/folder',
    });
    expect(relative.success).toBe(false);

    const traversal = await invokeIpc<IpcResult>(IPC_CHANNELS.VAULT_CONVERT_TO_PORTABLE, {
      vaultId: vault.id,
      targetDirectory: `${testDataDir}/../evil`,
    });
    expect(traversal.success).toBe(false);

    const occupied = join(testDataDir, 'occupied');
    mkdirSync(occupied, { recursive: true });
    writeFileSync(join(occupied, PORTABLE_VAULT.DB_FILENAME), 'SPDB');
    const occupiedResult = await invokeIpc<IpcResult>(IPC_CHANNELS.VAULT_CONVERT_TO_PORTABLE, {
      vaultId: vault.id,
      targetDirectory: occupied,
    });
    expect(occupiedResult.success).toBe(false);

    const portableDir = join(testDataDir, 'cloud', 'Portable');
    const first = await invokeIpc<IpcResult<ConvertToPortableResult>>(
      IPC_CHANNELS.VAULT_CONVERT_TO_PORTABLE,
      { vaultId: vault.id, targetDirectory: portableDir },
    );
    expect(first.success).toBe(true);
    const second = await invokeIpc<IpcResult>(IPC_CHANNELS.VAULT_CONVERT_TO_PORTABLE, {
      vaultId: vault.id,
      targetDirectory: join(testDataDir, 'cloud', 'Portable2'),
    });
    expect(second.success).toBe(false);
  });

  it('rolls back partial copies and leaves the registry unchanged on failure', async () => {
    const vault = seedManagedVault('Rollback Vault');
    const originalDbPath = vault.databasePath;
    const targetDirectory = join(testDataDir, 'cloud', 'Rollback');
    mkdirSync(targetDirectory, { recursive: true });
    // A file where the attachments directory must be created makes the copy fail.
    writeFileSync(join(targetDirectory, PORTABLE_VAULT.ATTACHMENTS_DIRNAME), 'blocker');

    const result = await invokeIpc<IpcResult>(IPC_CHANNELS.VAULT_CONVERT_TO_PORTABLE, {
      vaultId: vault.id,
      targetDirectory,
    });

    expect(result.success).toBe(false);
    expect(existsSync(join(targetDirectory, PORTABLE_VAULT.DB_FILENAME))).toBe(false);
    expect(existsSync(join(targetDirectory, PORTABLE_VAULT.AUTH_FILENAME))).toBe(false);
    expect(existsSync(join(targetDirectory, PORTABLE_VAULT.META_FILENAME))).toBe(false);
    expect(getVaultById(vault.id)?.storageMode).toBe('managed');
    expect(existsSync(originalDbPath)).toBe(true);
  });
});
