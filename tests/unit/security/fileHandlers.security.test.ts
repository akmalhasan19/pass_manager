import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import { ATTACHMENT_PREVIEW_LIMITS } from '@shared/constants';
import type { Attachment, AttachmentPreviewPayload } from '@shared/types';
import { encryptAES256GCM } from '@main/crypto/encryption';

/**
 * Fase 1 / Sub-Task 1.4.1 — File handler security invariants:
 * - `file:preview` decrypts in RAM and never writes to `temp/`
 * - preview rejects files over the 10 MB limit and active SVG
 * - `purgeTempDirectorySecurely()` wipes `temp/` leftovers
 * - `FILE_DELETE` securely removes the encrypted blob
 *
 * The database, master key, and attachment repository are mocked so the
 * real IPC handlers run against a real on-disk encrypted fixture.
 */

const testDataDir = join(process.cwd(), 'test-data', 'file-handlers-security');
const vaultId = 'vault-security-test';
const attachmentsDir = join(testDataDir, 'attachments', vaultId);
const tempDir = join(testDataDir, 'temp');

const hoisted = vi.hoisted(() => ({
  handlers: new Map<string, (_event: unknown, ...args: unknown[]) => unknown>(),
  attachments: new Map<string, Attachment>(),
  showSaveDialog: vi.fn(),
  testKey: Buffer.from('0123456789abcdef0123456789abcdef', 'utf-8'),
}));

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => {
      if (name === 'userData') return testDataDir;
      throw new Error(`Unexpected Electron path request: ${name}`);
    },
  },
  ipcMain: {
    handle: (channel: string, handler: (_event: unknown, ...args: unknown[]) => unknown) => {
      hoisted.handlers.set(channel, handler);
    },
  },
  dialog: {
    showSaveDialog: hoisted.showSaveDialog,
  },
  BrowserWindow: {
    getFocusedWindow: () => null,
  },
}));

vi.mock('@main/ipc/authHandlers', () => ({
  getMasterKey: () => hoisted.testKey,
}));

vi.mock('@main/database/connection', () => ({
  isDatabaseOpen: () => true,
  getActiveVaultId: () => vaultId,
  atomicWriteFile: (targetPath: string, data: Buffer) => {
    mkdirSync(dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, data);
  },
}));

vi.mock('@main/database/repositories/FileAttachmentRepository', () => ({
  FileAttachmentRepository: class {
    getById(id: string): Attachment | null {
      const attachment = hoisted.attachments.get(id);
      return attachment ? { ...attachment } : null;
    }

    getByItem(): Attachment[] {
      return [...hoisted.attachments.values()].map((a) => ({ ...a }));
    }

    delete(id: string): Attachment | null {
      const attachment = hoisted.attachments.get(id) ?? null;
      hoisted.attachments.delete(id);
      return attachment ? { ...attachment } : null;
    }

    create(
      itemId: string | null,
      folderId: string | null,
      fileName: string,
      mimeType: string,
      fileSize: number,
      storagePath: string,
    ): Attachment {
      const attachment: Attachment = {
        id: `mock-${hoisted.attachments.size}`,
        itemId,
        folderId,
        fileName,
        mimeType,
        fileSize,
        storagePath,
        createdAt: Date.now(),
      };
      hoisted.attachments.set(attachment.id, attachment);
      return { ...attachment };
    }
  },
}));

import {
  registerFileHandlers,
  secureOverwriteAndUnlink,
  purgeTempDirectorySecurely,
} from '@main/ipc/fileHandlers';

interface IpcResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
}

async function invokeIpc<T>(channel: string, ...args: unknown[]): Promise<T> {
  const handler = hoisted.handlers.get(channel);
  if (!handler) throw new Error(`No IPC handler registered for channel: ${channel}`);
  return handler(null, ...args) as T;
}

/** Mirrors the production encryptFileData framing in fileHandlers.ts. */
function encryptFileData(plaintext: Buffer, key: Buffer): Buffer {
  const encrypted = encryptAES256GCM(plaintext, key);
  const ivLength = Buffer.alloc(1, encrypted.iv.length);
  const tagLength = Buffer.alloc(1, encrypted.tag.length);
  return Buffer.concat([ivLength, tagLength, encrypted.iv, encrypted.tag, encrypted.ciphertext]);
}

interface SeedOptions {
  id: string;
  fileName: string;
  mimeType: string;
  plaintext: Buffer;
  claimedFileSize?: number;
}

function seedAttachment({
  id,
  fileName,
  mimeType,
  plaintext,
  claimedFileSize,
}: SeedOptions): Attachment {
  mkdirSync(attachmentsDir, { recursive: true });
  const storagePath = join(attachmentsDir, `${id}.enc`);
  writeFileSync(storagePath, encryptFileData(plaintext, hoisted.testKey));
  const attachment: Attachment = {
    id,
    itemId: 'item-security-test',
    folderId: null,
    fileName,
    mimeType,
    fileSize: claimedFileSize ?? plaintext.length,
    storagePath,
    createdAt: Date.now(),
  };
  hoisted.attachments.set(id, attachment);
  return attachment;
}

describe('fileHandlers security (Fase 1)', () => {
  beforeAll(() => {
    registerFileHandlers();
  });

  beforeEach(() => {
    hoisted.attachments.clear();
    hoisted.showSaveDialog.mockReset();
    rmSync(testDataDir, { recursive: true, force: true });
    mkdirSync(attachmentsDir, { recursive: true });
    mkdirSync(tempDir, { recursive: true });
  });

  it('file:preview returns decrypted bytes without touching temp/', async () => {
    const plaintext = Buffer.from('preview-me-plaintext-content', 'utf-8');
    seedAttachment({
      id: 'att-preview-ok',
      fileName: 'notes.txt',
      mimeType: 'text/plain',
      plaintext,
    });

    // Sentinel proves preview neither writes nor deletes in temp/.
    writeFileSync(join(tempDir, 'sentinel.txt'), 'do not touch', 'utf-8');

    const result = await invokeIpc<IpcResult<AttachmentPreviewPayload>>(IPC_CHANNELS.FILE_PREVIEW, {
      attachmentId: 'att-preview-ok',
    });

    expect(result.success).toBe(true);
    expect(result.data?.mimeType).toBe('text/plain');
    expect(Buffer.from(result.data!.dataBase64, 'base64').equals(plaintext)).toBe(true);

    const tempEntries = readdirSync(tempDir);
    expect(tempEntries).toEqual(['sentinel.txt']);
    expect(readFileSync(join(tempDir, 'sentinel.txt'), 'utf-8')).toBe('do not touch');
    expect(existsSync(join(tempDir, 'notes.txt'))).toBe(false);
  });

  it('file:preview rejects files larger than the 10 MB preview limit', async () => {
    seedAttachment({
      id: 'att-too-large',
      fileName: 'huge.txt',
      mimeType: 'text/plain',
      plaintext: Buffer.from('small content, oversized metadata', 'utf-8'),
      claimedFileSize: ATTACHMENT_PREVIEW_LIMITS.MAX_PREVIEW_BYTES + 1,
    });

    const result = await invokeIpc<IpcResult>(IPC_CHANNELS.FILE_PREVIEW, {
      attachmentId: 'att-too-large',
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/too large/i);
    expect(readdirSync(tempDir)).toEqual([]);
  });

  it('file:preview rejects active SVG content', async () => {
    seedAttachment({
      id: 'att-svg',
      fileName: 'evil.svg',
      mimeType: 'image/svg+xml',
      plaintext: Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>',
        'utf-8',
      ),
    });

    const result = await invokeIpc<IpcResult>(IPC_CHANNELS.FILE_PREVIEW, {
      attachmentId: 'att-svg',
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/not available/i);
    expect(readdirSync(tempDir)).toEqual([]);
  });

  it('file:preview rejects unsupported MIME types', async () => {
    seedAttachment({
      id: 'att-zip',
      fileName: 'archive.zip',
      mimeType: 'application/zip',
      plaintext: Buffer.from('PK\x03\x04 fake zip', 'utf-8'),
    });

    const result = await invokeIpc<IpcResult>(IPC_CHANNELS.FILE_PREVIEW, {
      attachmentId: 'att-zip',
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/not available/i);
  });

  it('file:saveAs writes the decrypted bytes to the chosen path only', async () => {
    const plaintext = Buffer.from('save-as-plaintext', 'utf-8');
    seedAttachment({
      id: 'att-saveas',
      fileName: 'report.txt',
      mimeType: 'text/plain',
      plaintext,
    });

    const chosenPath = join(testDataDir, 'chosen', 'report.txt');
    hoisted.showSaveDialog.mockResolvedValue({ canceled: false, filePath: chosenPath });

    const result = await invokeIpc<IpcResult<{ filePath: string; fileName: string }>>(
      IPC_CHANNELS.FILE_SAVE_AS,
      { attachmentId: 'att-saveas' },
    );

    expect(result.success).toBe(true);
    expect(result.data?.filePath).toBe(chosenPath);
    expect(result.data?.fileName).toBe('report.txt');
    expect(readFileSync(chosenPath).equals(plaintext)).toBe(true);
    // Nothing was staged through temp/.
    expect(readdirSync(tempDir)).toEqual([]);
  });

  it('file:saveAs returns null data when the user cancels the dialog', async () => {
    seedAttachment({
      id: 'att-cancel',
      fileName: 'report.txt',
      mimeType: 'text/plain',
      plaintext: Buffer.from('never saved', 'utf-8'),
    });

    hoisted.showSaveDialog.mockResolvedValue({ canceled: true, filePath: undefined });

    const result = await invokeIpc<IpcResult<{ filePath: string } | null>>(
      IPC_CHANNELS.FILE_SAVE_AS,
      {
        attachmentId: 'att-cancel',
      },
    );

    expect(result.success).toBe(true);
    expect(result.data ?? null).toBeNull();
    expect(readdirSync(tempDir)).toEqual([]);
  });

  it('purgeTempDirectorySecurely removes every temp/ leftover', () => {
    writeFileSync(join(tempDir, 'leftover-a.txt'), 'plaintext a', 'utf-8');
    writeFileSync(join(tempDir, 'leftover-b.bin'), Buffer.alloc(2048, 0x41));

    purgeTempDirectorySecurely();

    expect(readdirSync(tempDir)).toEqual([]);
  });

  it('secureOverwriteAndUnlink removes the file and tolerates missing paths', () => {
    const target = join(tempDir, 'wipe-me.txt');
    writeFileSync(target, 'sensitive plaintext', 'utf-8');

    secureOverwriteAndUnlink(target);
    expect(existsSync(target)).toBe(false);

    expect(() => secureOverwriteAndUnlink(target)).not.toThrow();
  });

  it('file:delete securely removes the encrypted blob and the record', async () => {
    const attachment = seedAttachment({
      id: 'att-delete',
      fileName: 'delete-me.txt',
      mimeType: 'text/plain',
      plaintext: Buffer.from('delete me', 'utf-8'),
    });
    expect(existsSync(attachment.storagePath)).toBe(true);

    const result = await invokeIpc<IpcResult>(IPC_CHANNELS.FILE_DELETE, {
      attachmentId: 'att-delete',
    });

    expect(result.success).toBe(true);
    expect(existsSync(attachment.storagePath)).toBe(false);
    expect(hoisted.attachments.has('att-delete')).toBe(false);
  });
});
