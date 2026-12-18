import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import { PORTABLE_VAULT } from '@shared/constants';
import { registerAuthHandlers, clearKeys, getMasterKey } from '@main/ipc/authHandlers';
import { registerVaultHandlers } from '@main/ipc/vaultHandlers';
import { registerItemHandlers } from '@main/ipc/itemHandlers';
import { registerFileHandlers } from '@main/ipc/fileHandlers';
import { closeDatabase, saveDatabase } from '@main/database/connection';
import { invalidateRegistryCache, getVaultById } from '@main/file-system/vaultRegistry';
import { FolderRepository } from '@main/database/repositories/FolderRepository';
import { ItemRepository } from '@main/database/repositories/ItemRepository';
import { encryptString } from '@main/crypto/encryption';
import { saveCoverImage, readCoverImage } from '@main/file-system/coverImageStorage';
import { clearSearchIndex } from '@main/services/searchIndexService';
import { stopVaultSyncWatcher } from '@main/services/vaultSyncWatcher';
import type { ConvertToPortableResult } from '@shared/types';

const testDataDir = join(process.cwd(), 'test-data', 'managed-to-portable-flow');
const portableDir = join(testDataDir, 'cloud', 'MigratedVault');

const ipcHandlers = new Map<string, (_event: unknown, ...args: unknown[]) => unknown>();
const windowSendMock = vi.fn();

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
    getAllWindows: vi.fn(() => [{ webContents: { send: windowSendMock } }]),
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
  vaultId?: string;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (check()) return;
    await delay(50);
  }
  throw new Error('Timed out waiting for condition');
}

const folderRepo = new FolderRepository();
const itemRepo = new ItemRepository();
const MASTER_PASSWORD = 'Managed!Portable2026#Master';
const ATTACHMENT_CONTENT = 'managed-to-portable-attachment-content';

function resetTestData(): void {
  stopVaultSyncWatcher();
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
}

describe('Managed -> Portable migration and live reload flow', () => {
  beforeAll(() => {
    registerAuthHandlers();
    registerVaultHandlers();
    registerItemHandlers();
    registerFileHandlers();
  });

  afterAll(() => {
    resetTestData();
  });

  beforeEach(() => {
    resetTestData();
    windowSendMock.mockClear();
  });

  it('migrates a managed vault, links on a second PC, and reloads after an external change', async () => {
    // --- PC A: create a managed vault with item, attachment, and cover ---
    const createResult = await invokeIpc<IpcResult<{ id: string; databasePath: string }>>(
      IPC_CHANNELS.VAULT_CREATE,
      { name: 'Migrate Me', masterPassword: MASTER_PASSWORD },
    );
    expect(createResult.success).toBe(true);
    const vaultId = createResult.data!.id;
    expect(getVaultById(vaultId)?.storageMode).toBe('managed');

    const dek = getMasterKey();
    expect(dek).not.toBeNull();
    const folder = folderRepo.create(null, 'Main');
    const item = itemRepo.create(folder.id, {
      title: 'Migrated Entry',
      username: 'migrated@example.com',
      passwordEncrypted: encryptString('secret-password', dek!) as unknown as ArrayBuffer,
    });

    const sourceAttachment = join(testDataDir, 'source.txt');
    writeFileSync(sourceAttachment, ATTACHMENT_CONTENT, 'utf-8');
    const attachResult = await invokeIpc<IpcResult>(IPC_CHANNELS.FILE_ATTACH, {
      itemId: item.id,
      filePath: sourceAttachment,
    });
    expect(attachResult.success).toBe(true);
    const attachments = await invokeIpc<IpcResult<Array<{ id: string; storagePath: string }>>>(
      IPC_CHANNELS.FILE_GET_BY_ITEM,
      { itemId: item.id },
    );
    expect(attachments.data).toHaveLength(1);
    const attachment = attachments.data![0];

    const sourceCover = join(testDataDir, 'cover.png');
    writeFileSync(sourceCover, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const coverName = saveCoverImage(sourceCover, vaultId);
    expect(existsSync(join(testDataDir, 'covers', vaultId, coverName))).toBe(true);

    // --- Convert managed -> portable while the vault is active ---
    const convertResult = await invokeIpc<IpcResult<ConvertToPortableResult>>(
      IPC_CHANNELS.VAULT_CONVERT_TO_PORTABLE,
      { vaultId, targetDirectory: portableDir, removeOldManagedFiles: false },
    );
    expect(convertResult.success).toBe(true);
    expect(convertResult.data!.backupSnapshotPath).toBeTruthy();
    expect(existsSync(convertResult.data!.backupSnapshotPath!)).toBe(true);
    expect(convertResult.data!.migratedFiles).toEqual({
      database: true,
      auth: true,
      attachmentsCount: 1,
      coversCount: 1,
    });
    expect(getVaultById(vaultId)?.storageMode).toBe('portable');
    expect(getVaultById(vaultId)?.vaultDirectory).toBe(portableDir);
    expect(existsSync(join(portableDir, PORTABLE_VAULT.META_FILENAME))).toBe(true);
    expect(existsSync(join(portableDir, PORTABLE_VAULT.COVERS_DIRNAME, coverName))).toBe(true);

    // Lock PC A.
    const lockResult = await invokeIpc<IpcResult>(IPC_CHANNELS.AUTH_LOCK);
    expect(lockResult.success).toBe(true);

    // --- Simulate PC B: fresh local state, then link the portable folder ---
    rmSync(join(testDataDir, 'vault-registry.json'), { force: true });
    rmSync(join(testDataDir, 'vault-auth'), { recursive: true, force: true });
    rmSync(join(testDataDir, 'attachments'), { recursive: true, force: true });
    rmSync(join(testDataDir, 'covers'), { recursive: true, force: true });
    rmSync(join(testDataDir, 'vaults'), { recursive: true, force: true });
    invalidateRegistryCache();

    const linkResult = await invokeIpc<IpcResult<{ id: string }>>(
      IPC_CHANNELS.VAULT_LINK_PORTABLE,
      { directoryPath: portableDir },
    );
    expect(linkResult.success).toBe(true);

    const unlockResult = await invokeIpc<IpcResult & { vaultId?: string }>(
      IPC_CHANNELS.AUTH_UNLOCK,
      { masterPassword: MASTER_PASSWORD, vaultId },
    );
    expect(unlockResult.success).toBe(true);

    const itemResult = await invokeIpc<IpcResult<{ title: string }>>(IPC_CHANNELS.ITEM_GET_BY_ID, {
      id: item.id,
    });
    expect(itemResult.success).toBe(true);
    expect(itemResult.data?.title).toBe('Migrated Entry');

    const previewResult = await invokeIpc<IpcResult<{ dataBase64: string }>>(
      IPC_CHANNELS.FILE_PREVIEW,
      { attachmentId: attachment.id },
    );
    expect(previewResult.success).toBe(true);
    expect(Buffer.from(previewResult.data!.dataBase64, 'base64').toString('utf-8')).toBe(
      ATTACHMENT_CONTENT,
    );

    const coverDataUrl = readCoverImage(coverName, vaultId);
    expect(coverDataUrl.startsWith('data:image/png;base64,')).toBe(true);

    // --- Simulate an external change on another device ---
    const dbPath = join(portableDir, PORTABLE_VAULT.DB_FILENAME);
    const oldDbBytes = readFileSync(dbPath);
    const itemB = itemRepo.create(folder.id, {
      title: 'Second Device Entry',
      username: 'other@example.com',
      passwordEncrypted: encryptString('other-password', dek!) as unknown as ArrayBuffer,
    });
    saveDatabase();
    // External write replaces the database with the older valid SPDB file.
    writeFileSync(dbPath, oldDbBytes);

    await waitFor(() =>
      windowSendMock.mock.calls.some(
        (call) => call[0] === IPC_CHANNELS.VAULT_EXTERNAL_CHANGE_DETECTED,
      ),
    );

    const reloadResult = await invokeIpc<IpcResult>(IPC_CHANNELS.VAULT_RELOAD_FROM_DISK);
    expect(reloadResult.success).toBe(true);
    expect(itemRepo.getById(item.id)?.title).toBe('Migrated Entry');
    expect(itemRepo.getById(itemB.id)).toBeNull();
  });
});
