import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import { registerAuthHandlers, clearKeys, getMasterKey } from '@main/ipc/authHandlers';
import { registerVaultHandlers } from '@main/ipc/vaultHandlers';
import { registerItemHandlers } from '@main/ipc/itemHandlers';
import { registerFileHandlers } from '@main/ipc/fileHandlers';
import { closeDatabase } from '@main/database/connection';
import { invalidateRegistryCache, listVaults, getVaultById } from '@main/file-system/vaultRegistry';
import { FolderRepository } from '@main/database/repositories/FolderRepository';
import { ItemRepository } from '@main/database/repositories/ItemRepository';
import { encryptString } from '@main/crypto/encryption';
import { clearSearchIndex } from '@main/services/searchIndexService';
import { PORTABLE_VAULT } from '@shared/constants';

const testDataDir = join(process.cwd(), 'test-data', 'portable-sync-flow');
const cloudVaultDir = join(testDataDir, 'cloud', 'MyVault');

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

async function invokeIpc<T>(channel: string, ...args: unknown[]): Promise<T> {
  const handler = ipcHandlers.get(channel);
  if (!handler) {
    throw new Error(`No IPC handler registered for channel: ${channel}`);
  }
  return handler(null, ...args) as T;
}

interface IpcResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
}

const folderRepo = new FolderRepository();
const itemRepo = new ItemRepository();
const MASTER_PASSWORD = 'Portable!Sync2026#Master';
const ATTACHMENT_CONTENT = 'portable-attachment-payload-content';

describe('Portable Vault Sync Flow (Fase 1)', () => {
  beforeAll(() => {
    registerAuthHandlers();
    registerVaultHandlers();
    registerItemHandlers();
    registerFileHandlers();
  });

  afterAll(() => {
    try {
      closeDatabase();
    } catch {
      // ignore
    }
    clearKeys();
    clearSearchIndex();
    invalidateRegistryCache();
    rmSync(testDataDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    try {
      closeDatabase();
    } catch {
      // ignore
    }
    clearKeys();
    clearSearchIndex();
    invalidateRegistryCache();
    rmSync(testDataDir, { recursive: true, force: true });
    mkdirSync(testDataDir, { recursive: true });
  });

  it('creates, syncs to a second PC, links, unlocks, reads attachments, and unlinks safely', async () => {
    // --- PC A: create portable vault inside the cloud folder ---
    const createResult = await invokeIpc<
      IpcResult<{ id: string; databasePath: string; storageMode?: string; vaultDirectory?: string }>
    >(IPC_CHANNELS.VAULT_CREATE, {
      name: 'Personal Vault',
      masterPassword: MASTER_PASSWORD,
      storageMode: 'portable',
      portableDirectory: cloudVaultDir,
    });

    expect(createResult.success).toBe(true);
    const vaultId = createResult.data!.id;
    expect(createResult.data!.storageMode).toBe('portable');
    expect(createResult.data!.vaultDirectory).toBe(cloudVaultDir);
    expect(createResult.data!.databasePath).toBe(join(cloudVaultDir, PORTABLE_VAULT.DB_FILENAME));

    // All portable files exist in the single folder.
    expect(existsSync(join(cloudVaultDir, PORTABLE_VAULT.META_FILENAME))).toBe(true);
    expect(existsSync(join(cloudVaultDir, PORTABLE_VAULT.AUTH_FILENAME))).toBe(true);
    expect(existsSync(join(cloudVaultDir, PORTABLE_VAULT.DB_FILENAME))).toBe(true);
    expect(existsSync(join(cloudVaultDir, PORTABLE_VAULT.ATTACHMENTS_DIRNAME))).toBe(true);

    const manifest = JSON.parse(
      readFileSync(join(cloudVaultDir, PORTABLE_VAULT.META_FILENAME), 'utf-8'),
    );
    expect(manifest.magic).toBe('SPMV_DIR');
    expect(manifest.formatVersion).toBe(1);
    expect(manifest.vaultId).toBe(vaultId);
    expect(manifest.name).toBe('Personal Vault');

    // DB header is SPDB and no sensitive local vault copies exist yet.
    const dbHeader = readFileSync(join(cloudVaultDir, PORTABLE_VAULT.DB_FILENAME)).subarray(0, 4);
    expect(dbHeader.toString('utf-8')).toBe('SPDB');
    expect(existsSync(join(testDataDir, 'vault-auth', `${vaultId}.auth.json`))).toBe(false);
    expect(existsSync(join(testDataDir, 'attachments', vaultId))).toBe(false);

    // --- PC A: create an item + encrypted attachment ---
    const dek = getMasterKey();
    expect(dek).not.toBeNull();
    const folder = folderRepo.create(null, 'Main');
    const item = itemRepo.create(folder.id, {
      title: 'Cloud Entry',
      username: 'cloud@example.com',
      passwordEncrypted: encryptString('secret-password', dek!) as unknown as ArrayBuffer,
    });

    const sourcePath = join(testDataDir, 'source.txt');
    writeFileSync(sourcePath, ATTACHMENT_CONTENT, 'utf-8');
    const attachResult = await invokeIpc<IpcResult>(IPC_CHANNELS.FILE_ATTACH, {
      itemId: item.id,
      filePath: sourcePath,
    });
    expect(attachResult.success).toBe(true);

    const attachments = await invokeIpc<IpcResult<Array<{ id: string; storagePath: string }>>>(
      IPC_CHANNELS.FILE_GET_BY_ITEM,
      { itemId: item.id },
    );
    expect(attachments.data).toHaveLength(1);
    const attachment = attachments.data![0];
    // Portable storage path is a relative filename (cross-OS safe).
    expect(attachment.storagePath).not.toContain('/');
    expect(attachment.storagePath).not.toContain('\\');
    const portableAttachmentPath = join(
      cloudVaultDir,
      PORTABLE_VAULT.ATTACHMENTS_DIRNAME,
      attachment.storagePath,
    );
    expect(existsSync(portableAttachmentPath)).toBe(true);

    // Lock PC A (saves database to the cloud folder).
    const lockResult = await invokeIpc<IpcResult>(IPC_CHANNELS.AUTH_LOCK);
    expect(lockResult.success).toBe(true);

    // --- Simulate PC B: fresh local registry, no local vault/auth/attachment files ---
    rmSync(join(testDataDir, 'vault-registry.json'), { force: true });
    rmSync(join(testDataDir, 'vault-auth'), { recursive: true, force: true });
    rmSync(join(testDataDir, 'attachments'), { recursive: true, force: true });
    rmSync(join(testDataDir, 'vaults'), { recursive: true, force: true });
    invalidateRegistryCache();
    expect(listVaults()).toHaveLength(0);

    // Inspect the synced folder before linking.
    const inspectResult = await invokeIpc<
      IpcResult<{ valid: boolean; manifest?: { vaultId: string; name: string } }>
    >(IPC_CHANNELS.VAULT_INSPECT_PORTABLE_DIR, { directoryPath: cloudVaultDir });
    expect(inspectResult.success).toBe(true);
    expect(inspectResult.data?.valid).toBe(true);
    expect(inspectResult.data?.manifest?.vaultId).toBe(vaultId);

    // Link the folder on PC B.
    const linkResult = await invokeIpc<IpcResult<{ id: string; storageMode?: string }>>(
      IPC_CHANNELS.VAULT_LINK_PORTABLE,
      { directoryPath: cloudVaultDir },
    );
    expect(linkResult.success).toBe(true);
    expect(linkResult.data!.id).toBe(vaultId);
    expect(linkResult.data!.storageMode).toBe('portable');
    expect(getVaultById(vaultId)?.vaultDirectory).toBe(cloudVaultDir);

    // Linking a second time is rejected as duplicate.
    const duplicateLink = await invokeIpc<IpcResult>(IPC_CHANNELS.VAULT_LINK_PORTABLE, {
      directoryPath: cloudVaultDir,
    });
    expect(duplicateLink.success).toBe(false);

    // Unlock on PC B with the same master password.
    const unlockResult = await invokeIpc<IpcResult & { vaultId?: string }>(
      IPC_CHANNELS.AUTH_UNLOCK,
      { masterPassword: MASTER_PASSWORD, vaultId },
    );
    expect(unlockResult.success).toBe(true);
    expect(unlockResult.vaultId).toBe(vaultId);

    // Item is readable.
    const itemResult = await invokeIpc<IpcResult<{ id: string; title: string; username: string }>>(
      IPC_CHANNELS.ITEM_GET_BY_ID,
      { id: item.id },
    );
    expect(itemResult.success).toBe(true);
    expect(itemResult.data?.title).toBe('Cloud Entry');
    expect(itemResult.data?.username).toBe('cloud@example.com');

    // Attachment is readable cross-machine.
    const previewResult = await invokeIpc<IpcResult<{ dataBase64: string }>>(
      IPC_CHANNELS.FILE_PREVIEW,
      { attachmentId: attachment.id },
    );
    expect(previewResult.success).toBe(true);
    expect(Buffer.from(previewResult.data!.dataBase64, 'base64').toString('utf-8')).toBe(
      ATTACHMENT_CONTENT,
    );

    // --- Unlink on PC B without deleting files in the cloud folder ---
    const unlinkResult = await invokeIpc<IpcResult>(IPC_CHANNELS.VAULT_DELETE, { vaultId });
    expect(unlinkResult.success).toBe(true);
    expect(getVaultById(vaultId)).toBeNull();
    expect(listVaults()).toHaveLength(0);

    expect(existsSync(join(cloudVaultDir, PORTABLE_VAULT.META_FILENAME))).toBe(true);
    expect(existsSync(join(cloudVaultDir, PORTABLE_VAULT.AUTH_FILENAME))).toBe(true);
    expect(existsSync(join(cloudVaultDir, PORTABLE_VAULT.DB_FILENAME))).toBe(true);
    expect(existsSync(portableAttachmentPath)).toBe(true);
  });

  it('rejects linking a folder missing a valid manifest or SPDB database', async () => {
    const emptyDir = join(testDataDir, 'not-a-vault');
    mkdirSync(emptyDir, { recursive: true });

    const inspect = await invokeIpc<IpcResult<{ valid: boolean; reason?: string }>>(
      IPC_CHANNELS.VAULT_INSPECT_PORTABLE_DIR,
      { directoryPath: emptyDir },
    );
    expect(inspect.success).toBe(true);
    expect(inspect.data?.valid).toBe(false);

    const link = await invokeIpc<IpcResult>(IPC_CHANNELS.VAULT_LINK_PORTABLE, {
      directoryPath: emptyDir,
    });
    expect(link.success).toBe(false);

    const traversalLink = await invokeIpc<IpcResult>(IPC_CHANNELS.VAULT_LINK_PORTABLE, {
      directoryPath: `${testDataDir}/../evil`,
    });
    expect(traversalLink.success).toBe(false);
  });
});
