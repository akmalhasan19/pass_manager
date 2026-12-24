import { ipcMain, app, dialog, BrowserWindow } from 'electron';
import { randomBytes } from 'node:crypto';
import {
  readFileSync,
  writeFileSync,
  existsSync,
  unlinkSync,
  mkdirSync,
  statSync,
  openSync,
  writeSync,
  fsyncSync,
  closeSync,
  readdirSync,
} from 'node:fs';
import { join, basename } from 'node:path';
import { IPC_CHANNELS } from '../../shared/ipcChannels';
import { ATTACHMENT_PREVIEW_LIMITS } from '../../shared/constants';
import type { Attachment, AttachmentPreviewPayload } from '../../shared/types';
import { FileAttachmentRepository } from '../database/repositories/FileAttachmentRepository';
import { isDatabaseOpen, getActiveVaultId, atomicWriteFile } from '../database/connection';
import { getMasterKey } from './authHandlers';
import { encryptAES256GCM, decryptAES256GCM } from '../crypto/encryption';
import {
  containsPathTraversal,
  sanitizeFileName,
  validateFileUpload,
  FILE_SIZE_LIMITS,
} from '../../shared/fileSecurity';
import { secureClear } from '../../shared/secureMemory';
import {
  resolveVaultAttachmentsDir,
  resolveAttachmentFilePath,
} from '../file-system/vaultPathResolver';
import { getVaultById } from '../file-system/vaultRegistry';
import { updateIndexedItemAttachments } from '../services/searchIndexService';

const fileRepo = new FileAttachmentRepository();

const MIME_TYPES: Record<string, string> = {
  '.txt': 'text/plain',
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.csv': 'text/csv',
  '.md': 'text/markdown',
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.enc': 'application/octet-stream',
};

function getMimeType(fileName: string): string {
  const ext = fileName.toLowerCase().match(/\.[^.]+$/)?.[0] ?? '';
  return MIME_TYPES[ext] ?? 'application/octet-stream';
}

function getAttachmentsDir(vaultId: string): string {
  const dir = resolveVaultAttachmentsDir(vaultId);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function getTempDir(): string {
  const userDataPath = app?.getPath?.('userData') ?? join(process.cwd(), 'data');
  const dir = join(userDataPath, 'temp');
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  return dir;
}

/**
 * Securely deletes a single file: overwrites its contents with random
 * bytes (1 pass), fsyncs, then unlinks it. No-ops when the file is
 * missing. Throws only on unexpected I/O errors during the overwrite;
 * the unlink is attempted only after a successful overwrite.
 */
export function secureOverwriteAndUnlink(filePath: string): void {
  if (!existsSync(filePath)) {
    return;
  }
  const stats = statSync(filePath);
  if (!stats.isFile()) {
    return;
  }

  if (stats.size > 0) {
    const fd = openSync(filePath, 'r+');
    try {
      const chunkSize = 64 * 1024;
      let offset = 0;
      while (offset < stats.size) {
        const length = Math.min(chunkSize, stats.size - offset);
        const random = randomBytes(length);
        try {
          writeSync(fd, random, 0, length, offset);
        } finally {
          secureClear(random);
        }
        offset += length;
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  unlinkSync(filePath);
}

/**
 * Securely wipes every file in the `{userData}/temp/` directory.
 *
 * Best-effort by design: called on vault lock, app quit, and startup
 * (crash leftovers), so it must never throw into those lifecycle flows.
 * Individual failures are swallowed and the remaining files are still
 * purged.
 */
export function purgeTempDirectorySecurely(): void {
  let entries: string[];
  try {
    entries = readdirSync(getTempDir());
  } catch {
    return;
  }

  for (const entry of entries) {
    const fullPath = join(getTempDir(), entry);
    try {
      const stats = statSync(fullPath);
      if (stats.isFile()) {
        secureOverwriteAndUnlink(fullPath);
      }
    } catch {
      // File may have vanished mid-purge or be locked; continue best-effort.
    }
  }
}

/**
 * Whether a MIME type may be rendered through the in-memory preview.
 * `image/svg+xml` is deliberately excluded: SVG can carry active script
 * content and must never be rendered as an active image/document.
 */
export function isPreviewableMime(mimeType: string): boolean {
  return (
    (ATTACHMENT_PREVIEW_LIMITS.PREVIEWABLE_IMAGE_MIMES as readonly string[]).includes(mimeType) ||
    (ATTACHMENT_PREVIEW_LIMITS.PREVIEWABLE_TEXT_MIMES as readonly string[]).includes(mimeType) ||
    mimeType === ATTACHMENT_PREVIEW_LIMITS.PREVIEWABLE_PDF_MIME
  );
}

/**
 * Resolves the on-disk path of an attachment's encrypted file.
 *
 * Restoring a vault backup (or moving the vault) can leave the absolute
 * `storagePath` stored in the database pointing at the old location.
 * Resolution order:
 *   1. The stored absolute path, when it exists and is inside the current
 *      vault's attachments directory.
 *   2. Fallback: `join(getAttachmentsDir(vaultId), basename(storagePath))`
 *      when the old absolute path is not found (basename keeps the lookup
 *      safely inside the vault directory).
 *
 * Returns `null` when neither location exists.
 */
export function resolveAttachmentStoragePath(vaultId: string, storagePath: string): string | null {
  let resolved: string;
  try {
    resolved = resolveAttachmentFilePath(vaultId, storagePath);
  } catch {
    return null;
  }
  return existsSync(resolved) ? resolved : null;
}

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

  return decryptAES256GCM({ ciphertext, iv, tag }, key);
}

type AttachmentDecryptContext =
  | { ok: true; attachment: Attachment; resolvedStoragePath: string; key: Buffer }
  | { ok: false; error: string };

/**
 * Shared preamble for handlers that decrypt an attachment in RAM
 * (preview / save-as): vault must be unlocked, the attachment must
 * exist, and its storage path must resolve inside the vault directory.
 */
function loadAttachmentForDecryption(attachmentId: string): AttachmentDecryptContext {
  if (!isDatabaseOpen()) {
    return { ok: false, error: 'Database is not open.' };
  }

  const vaultId = getActiveVaultId();
  if (!vaultId) {
    return { ok: false, error: 'No active vault.' };
  }

  const key = getMasterKey();
  if (!key) {
    return { ok: false, error: 'No master key available. Unlock first.' };
  }

  const attachment = fileRepo.getById(attachmentId);
  if (!attachment) {
    return { ok: false, error: 'Attachment not found.' };
  }

  // Validate storage path for traversal, then resolve against the
  // current vault directory (with basename fallback for restores).
  if (containsPathTraversal(attachment.storagePath)) {
    return { ok: false, error: 'Invalid attachment storage path.' };
  }

  const resolvedStoragePath = resolveAttachmentStoragePath(vaultId, attachment.storagePath);
  if (!resolvedStoragePath) {
    return { ok: false, error: 'Encrypted file not found on disk.' };
  }

  return { ok: true, attachment, resolvedStoragePath, key };
}

export function registerFileHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.FILE_GET_BY_ITEM, async (_event, { itemId }: { itemId: string }) => {
    try {
      if (!isDatabaseOpen()) {
        return { success: false, error: 'Database is not open.' };
      }
      const attachments = fileRepo.getByItem(itemId);
      return { success: true, data: attachments };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  });

  ipcMain.handle(
    IPC_CHANNELS.FILE_ATTACH,
    async (_event, { itemId, filePath }: { itemId: string; filePath: string }) => {
      try {
        if (!isDatabaseOpen()) {
          return { success: false, error: 'Database is not open.' };
        }

        const vaultId = getActiveVaultId();
        if (!vaultId) {
          return { success: false, error: 'No active vault.' };
        }

        const key = getMasterKey();
        if (!key) {
          return { success: false, error: 'No master key available. Unlock first.' };
        }

        // Validate file path for security
        if (!filePath || containsPathTraversal(filePath)) {
          return { success: false, error: 'Invalid file path.' };
        }

        if (!existsSync(filePath)) {
          return { success: false, error: 'Source file not found.' };
        }

        // Get file stats for size validation
        const stats = statSync(filePath);

        // Validate file (extension + size)
        const validation = validateFileUpload(filePath, stats.size, {
          maxSize: FILE_SIZE_LIMITS.ATTACHMENT,
        });
        if (!validation.valid) {
          return { success: false, error: validation.error };
        }

        const rawFileName = filePath.split(/[/\\]/).pop() ?? 'unnamed';
        const fileName = sanitizeFileName(rawFileName);
        const fileBuffer = readFileSync(filePath);
        const encrypted = encryptFileData(fileBuffer, key);

        // SECURITY: Wipe plaintext file data after encryption
        secureClear(fileBuffer);

        const attachmentsDir = getAttachmentsDir(vaultId);
        const storageName = `${Date.now()}-${fileName.replace(/[^a-zA-Z0-9._-]/g, '_')}.enc`;
        const storagePath = join(attachmentsDir, storageName);
        const vaultEntry = getVaultById(vaultId);
        // Portable vaults store the relative filename so attachments remain
        // valid when the folder is synced to another OS/machine.
        const storedPath = vaultEntry?.storageMode === 'portable' ? storageName : storagePath;

        writeFileSync(storagePath, encrypted);

        // SECURITY: Wipe encrypted buffer after writing to disk
        secureClear(encrypted);

        const attachment = fileRepo.create(
          itemId,
          null,
          fileName,
          getMimeType(fileName),
          fileBuffer.length,
          storedPath,
        );

        updateIndexedItemAttachments(itemId, true);

        return { success: true, data: attachment };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error',
        };
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.FILE_DOWNLOAD,
    async (_event, { attachmentId }: { attachmentId: string }) => {
      try {
        if (!isDatabaseOpen()) {
          return { success: false, error: 'Database is not open.' };
        }

        const vaultId = getActiveVaultId();
        if (!vaultId) {
          return { success: false, error: 'No active vault.' };
        }

        const key = getMasterKey();
        if (!key) {
          return { success: false, error: 'No master key available. Unlock first.' };
        }

        const attachment = fileRepo.getById(attachmentId);
        if (!attachment) {
          return { success: false, error: 'Attachment not found.' };
        }

        // Validate storage path for traversal, then resolve against the
        // current vault directory (with basename fallback for restores).
        if (containsPathTraversal(attachment.storagePath)) {
          return { success: false, error: 'Invalid attachment storage path.' };
        }

        const resolvedStoragePath = resolveAttachmentStoragePath(vaultId, attachment.storagePath);
        if (!resolvedStoragePath) {
          return { success: false, error: 'Encrypted file not found on disk.' };
        }

        const encryptedBlob = readFileSync(resolvedStoragePath);
        const decrypted = decryptFileData(encryptedBlob, key);

        // SECURITY: Wipe encrypted data after decryption
        secureClear(encryptedBlob);

        const tempDir = getTempDir();
        const safeFileName = sanitizeFileName(attachment.fileName);
        const tempPath = join(tempDir, safeFileName);

        writeFileSync(tempPath, decrypted);

        // SECURITY: Wipe decrypted data after writing to temp file
        secureClear(decrypted);

        return {
          success: true,
          data: {
            filePath: tempPath,
            fileName: safeFileName,
            mimeType: attachment.mimeType,
          },
        };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error',
        };
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.FILE_PREVIEW,
    async (_event, { attachmentId }: { attachmentId: string }) => {
      try {
        const ctx = loadAttachmentForDecryption(attachmentId);
        if (!ctx.ok) {
          return { success: false, error: ctx.error };
        }
        const { attachment, resolvedStoragePath, key } = ctx;

        // SECURITY: Only preview allow-listed MIME types. Active content
        // such as image/svg+xml is never rendered as a live document.
        if (!isPreviewableMime(attachment.mimeType)) {
          return { success: false, error: 'Preview is not available for this file type.' };
        }

        if (attachment.fileSize > ATTACHMENT_PREVIEW_LIMITS.MAX_PREVIEW_BYTES) {
          return { success: false, error: 'File is too large to preview.' };
        }

        let encryptedBlob: Buffer | null = null;
        let decrypted: Buffer | null = null;
        try {
          // SECURITY: Decrypt in RAM only — preview must never write
          // plaintext to disk (in particular, temp/ stays untouched).
          encryptedBlob = readFileSync(resolvedStoragePath);
          decrypted = decryptFileData(encryptedBlob, key);

          if (decrypted.length > ATTACHMENT_PREVIEW_LIMITS.MAX_PREVIEW_BYTES) {
            return { success: false, error: 'File is too large to preview.' };
          }

          const payload: AttachmentPreviewPayload = {
            attachmentId: attachment.id,
            fileName: sanitizeFileName(attachment.fileName),
            mimeType: attachment.mimeType,
            fileSize: attachment.fileSize,
            dataBase64: decrypted.toString('base64'),
          };

          return { success: true, data: payload };
        } finally {
          if (encryptedBlob) {
            secureClear(encryptedBlob);
          }
          if (decrypted) {
            secureClear(decrypted);
          }
        }
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error',
        };
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.FILE_SAVE_AS,
    async (_event, { attachmentId }: { attachmentId: string }) => {
      try {
        const ctx = loadAttachmentForDecryption(attachmentId);
        if (!ctx.ok) {
          return { success: false, error: ctx.error };
        }
        const { attachment, resolvedStoragePath, key } = ctx;

        const safeFileName = sanitizeFileName(attachment.fileName);
        const win = BrowserWindow.getFocusedWindow();
        const dialogResult = win
          ? await dialog.showSaveDialog(win, { defaultPath: safeFileName })
          : await dialog.showSaveDialog({ defaultPath: safeFileName });

        if (dialogResult.canceled || !dialogResult.filePath) {
          return { success: true, data: null };
        }

        let encryptedBlob: Buffer | null = null;
        let decrypted: Buffer | null = null;
        try {
          // SECURITY: Decrypt in RAM, then atomically write only to the
          // path the user explicitly chose in the save dialog.
          encryptedBlob = readFileSync(resolvedStoragePath);
          decrypted = decryptFileData(encryptedBlob, key);

          atomicWriteFile(dialogResult.filePath, decrypted);

          return {
            success: true,
            data: { filePath: dialogResult.filePath, fileName: safeFileName },
          };
        } finally {
          if (encryptedBlob) {
            secureClear(encryptedBlob);
          }
          if (decrypted) {
            secureClear(decrypted);
          }
        }
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error',
        };
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.FILE_DELETE,
    async (_event, { attachmentId }: { attachmentId: string }) => {
      try {
        if (!isDatabaseOpen()) {
          return { success: false, error: 'Database is not open.' };
        }

        const vaultId = getActiveVaultId();
        if (!vaultId) {
          return { success: false, error: 'No active vault.' };
        }

        const attachment = fileRepo.getById(attachmentId);
        if (!attachment) {
          return { success: false, error: 'Attachment not found.' };
        }

        // Validate storage path for traversal, then resolve against the
        // current vault directory (with basename fallback for restores).
        if (containsPathTraversal(attachment.storagePath)) {
          return { success: false, error: 'Invalid attachment storage path.' };
        }

        const resolvedStoragePath = resolveAttachmentStoragePath(vaultId, attachment.storagePath);
        if (resolvedStoragePath) {
          try {
            // SECURITY: overwrite the encrypted blob with random bytes
            // before unlinking so its ciphertext does not linger on disk.
            secureOverwriteAndUnlink(resolvedStoragePath);
          } catch {
            // File may have already been deleted
          }
        }

        fileRepo.delete(attachmentId);

        if (attachment.itemId) {
          const remaining = fileRepo.getByItem(attachment.itemId);
          updateIndexedItemAttachments(attachment.itemId, remaining.length > 0);
        }

        return { success: true };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error',
        };
      }
    },
  );
}
