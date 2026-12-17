import { describe, it, expect, vi } from 'vitest';
import {
  writeFileSync,
  readFileSync,
  unlinkSync,
  existsSync,
  mkdirSync,
  rmdirSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { join } from 'node:path';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import { registerAuthHandlers, clearKeys, getMasterKey } from '../../src/main/ipc/authHandlers';
import { registerVaultHandlers } from '../../src/main/ipc/vaultHandlers';
import { registerFileHandlers } from '../../src/main/ipc/fileHandlers';
import { closeDatabase } from '../../src/main/database/connection';
import { invalidateRegistryCache } from '../../src/main/file-system/vaultRegistry';
import { FolderRepository } from '../../src/main/database/repositories/FolderRepository';
import { ItemRepository } from '../../src/main/database/repositories/ItemRepository';
import { encryptString } from '../../src/main/crypto/encryption';
import { clearSearchIndex } from '../../src/main/services/searchIndexService';

const testDataDir = join(process.cwd(), 'test-data');
const attachmentsDir = join(testDataDir, 'attachments');
const tempDir = join(testDataDir, 'temp');

function cleanupDirs() {
  try {
    rmdirSync(attachmentsDir, { recursive: true });
  } catch {}
  try {
    rmdirSync(tempDir, { recursive: true });
  } catch {}
}

const lifecycleDir = join(testDataDir, 'file-attachment-lifecycle');

const ipcHandlers = new Map<string, (_event: unknown, ...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => {
      if (name === 'userData') return lifecycleDir;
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
  if (!handler) throw new Error(`No IPC handler registered for channel: ${channel}`);
  return handler(null, ...args) as T;
}

interface LifecycleIpcResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
}

const folderRepo = new FolderRepository();
const itemRepo = new ItemRepository();

function resetLifecycleDir(): void {
  try {
    closeDatabase();
  } catch {}
  clearKeys();
  clearSearchIndex();
  invalidateRegistryCache();
  rmSync(lifecycleDir, { recursive: true, force: true });
  mkdirSync(lifecycleDir, { recursive: true });
}

const TEST_KEY = Buffer.from('0123456789abcdef0123456789abcdef', 'utf-8');
const WRONG_KEY = Buffer.from('fedcba9876543210fedcba9876543210', 'utf-8');

// Import buffer-based encrypt/decrypt from the file handlers
// These match the functions used in fileHandlers.ts
import { encryptAES256GCM, decryptAES256GCM } from '../../src/main/crypto/encryption';

function encryptFileData(plaintext: Buffer, key: Buffer): Buffer {
  const encrypted = encryptAES256GCM(plaintext, key);
  const ivLength = Buffer.alloc(1, encrypted.iv.length);
  const tagLength = Buffer.alloc(1, encrypted.tag.length);
  return Buffer.concat([ivLength, tagLength, encrypted.iv, encrypted.tag, encrypted.ciphertext]);
}

function decryptFileData(encryptedBlob: Buffer, key: Buffer): Buffer {
  let offset = 0;
  const ivLength = encryptedBlob.readUInt8(offset);
  offset += 1;
  const tagLength = encryptedBlob.readUInt8(offset);
  offset += 1;
  const iv = encryptedBlob.subarray(offset, offset + ivLength);
  offset += ivLength;
  const tag = encryptedBlob.subarray(offset, offset + tagLength);
  offset += tagLength;
  const ciphertext = encryptedBlob.subarray(offset);
  return decryptAES256GCM({ ciphertext: Buffer.from(ciphertext), iv, tag }, key);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
describe('File Attachment Encrypt/Decrypt Flow', () => {
  beforeAll(() => {
    cleanupDirs();
    mkdirSync(attachmentsDir, { recursive: true });
    mkdirSync(tempDir, { recursive: true });
  });

  afterAll(() => {
    cleanupDirs();
  });

  it('should encrypt and decrypt data round-trip', () => {
    const plaintext = Buffer.from('Hello, SecurePass! File attachment test.');
    const encrypted = encryptFileData(plaintext, TEST_KEY);

    // Encrypted output should be different from original
    expect(encrypted.equals(plaintext)).toBe(false);
    // Should be larger (has IV + tag overhead)
    expect(encrypted.length).toBeGreaterThan(plaintext.length);

    const decrypted = decryptFileData(encrypted, TEST_KEY);
    expect(decrypted.equals(plaintext)).toBe(true);
  });

  it('should fail to decrypt with wrong key', () => {
    const plaintext = Buffer.from('Sensitive data');
    const encrypted = encryptFileData(plaintext, TEST_KEY);

    expect(() => decryptFileData(encrypted, WRONG_KEY)).toThrow();
  });

  it('should handle empty data', () => {
    const plaintext = Buffer.alloc(0);
    const encrypted = encryptFileData(plaintext, TEST_KEY);
    const decrypted = decryptFileData(encrypted, TEST_KEY);

    expect(decrypted.length).toBe(0);
  });

  it('should handle large data (1MB)', () => {
    const largeData = Buffer.alloc(1024 * 1024, 0xab);
    // Add some variation to avoid all zeros
    for (let i = 0; i < largeData.length; i++) {
      largeData[i] = i % 256;
    }

    const encrypted = encryptFileData(largeData, TEST_KEY);
    const decrypted = decryptFileData(encrypted, TEST_KEY);

    expect(decrypted.equals(largeData)).toBe(true);
  });

  it('should handle binary data with all byte values', () => {
    const binary = Buffer.alloc(256);
    for (let i = 0; i < 256; i++) {
      binary[i] = i;
    }

    const encrypted = encryptFileData(binary, TEST_KEY);
    const decrypted = decryptFileData(encrypted, TEST_KEY);

    expect(decrypted.equals(binary)).toBe(true);
  });

  it('should detect tampered ciphertext', () => {
    const plaintext = Buffer.from('Tamper detection test');
    const encrypted = encryptFileData(plaintext, TEST_KEY);

    // Tamper with the ciphertext portion (after IV + tag length headers)
    encrypted[4] ^= 0xff;

    expect(() => decryptFileData(encrypted, TEST_KEY)).toThrow();
  });

  it('should write and read encrypted file to/from disk', () => {
    const plaintext = Buffer.from('Disk read/write test for file attachments');
    const encrypted = encryptFileData(plaintext, TEST_KEY);

    const storagePath = join(attachmentsDir, `test-${Date.now()}.enc`);
    writeFileSync(storagePath, encrypted);

    // Read back
    const readBack = readFileSync(storagePath);
    const decrypted = decryptFileData(readBack, TEST_KEY);

    expect(decrypted.equals(plaintext)).toBe(true);

    // Secure delete test
    unlinkSync(storagePath);
    expect(existsSync(storagePath)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Fase 1 lifecycle: in-memory preview round-trip, lock-time temp purge,
// and secure delete — driven through the real IPC handlers and a vault.
// ---------------------------------------------------------------------------
describe('File Attachment Lifecycle (Fase 1)', () => {
  const lifecycleTempDir = join(lifecycleDir, 'temp');
  const MASTER_PASSWORD = 'Fase1!Lifecycle2026';
  const ATTACHMENT_CONTENT = 'fase1-lifecycle-attachment-payload';

  beforeAll(() => {
    registerAuthHandlers();
    registerVaultHandlers();
    registerFileHandlers();
  });

  beforeEach(() => {
    resetLifecycleDir();
  });

  afterAll(() => {
    try {
      closeDatabase();
    } catch {}
    clearKeys();
    clearSearchIndex();
    rmSync(lifecycleDir, { recursive: true, force: true });
  });

  it('previews in memory, purges temp/ on lock, and securely deletes on FILE_DELETE', async () => {
    const createResult = await invokeIpc<LifecycleIpcResult<{ id: string }>>(
      IPC_CHANNELS.VAULT_CREATE,
      { name: 'Lifecycle Vault', masterPassword: MASTER_PASSWORD },
    );
    expect(createResult.success).toBe(true);
    const vaultId = createResult.data!.id;

    const dek = getMasterKey();
    expect(dek).not.toBeNull();
    const folder = folderRepo.create(null, 'Main');
    const item = itemRepo.create(folder.id, {
      title: 'Lifecycle Item',
      username: 'life@example.com',
      passwordEncrypted: encryptString('item-password', dek!) as unknown as ArrayBuffer,
    });

    // Attach a plaintext source file (encrypted at rest by FILE_ATTACH).
    const sourcePath = join(lifecycleDir, 'source.txt');
    writeFileSync(sourcePath, ATTACHMENT_CONTENT, 'utf-8');
    const attachResult = await invokeIpc<LifecycleIpcResult>(IPC_CHANNELS.FILE_ATTACH, {
      itemId: item.id,
      filePath: sourcePath,
    });
    expect(attachResult.success).toBe(true);

    const listResult = await invokeIpc<
      LifecycleIpcResult<Array<{ id: string; storagePath: string }>>
    >(IPC_CHANNELS.FILE_GET_BY_ITEM, { itemId: item.id });
    expect(listResult.data).toHaveLength(1);
    const attachment = listResult.data![0];
    expect(existsSync(attachment.storagePath)).toBe(true);

    // Preview round-trip: plaintext returns over IPC, temp/ stays empty.
    const previewResult = await invokeIpc<
      LifecycleIpcResult<{ dataBase64: string; mimeType: string }>
    >(IPC_CHANNELS.FILE_PREVIEW, { attachmentId: attachment.id });
    expect(previewResult.success).toBe(true);
    expect(Buffer.from(previewResult.data!.dataBase64, 'base64').toString('utf-8')).toBe(
      ATTACHMENT_CONTENT,
    );
    expect(existsSync(lifecycleTempDir) ? readdirSync(lifecycleTempDir) : []).toEqual([]);

    // A legacy plaintext leftover in temp/ must be wiped when the vault locks.
    mkdirSync(lifecycleTempDir, { recursive: true });
    writeFileSync(join(lifecycleTempDir, 'leftover.txt'), 'legacy plaintext', 'utf-8');
    const lockResult = await invokeIpc<LifecycleIpcResult>(IPC_CHANNELS.AUTH_LOCK);
    expect(lockResult.success).toBe(true);
    expect(readdirSync(lifecycleTempDir)).toEqual([]);

    // Unlock again and securely delete the attachment blob.
    const unlockResult = await invokeIpc<LifecycleIpcResult>(IPC_CHANNELS.AUTH_UNLOCK, {
      masterPassword: MASTER_PASSWORD,
      vaultId,
    });
    expect(unlockResult.success).toBe(true);

    const deleteResult = await invokeIpc<LifecycleIpcResult>(IPC_CHANNELS.FILE_DELETE, {
      attachmentId: attachment.id,
    });
    expect(deleteResult.success).toBe(true);
    expect(existsSync(attachment.storagePath)).toBe(false);
  });
});
