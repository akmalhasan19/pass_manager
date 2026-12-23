import { getMasterKey } from '../../ipc/authHandlers';
import {
  createImportPayload,
  createImportFolder,
  createImportTag,
  makeImportPayload,
  ImportFormatError,
  ImportParseError,
  type Importer,
  type ImportParseOptions,
} from '../importer';
import { decryptAES256GCM, decryptString, deserializeEncrypted } from '../../crypto/encryption';
import { deriveMasterKey } from '../../crypto/keyDerivation';
import {
  isEncryptedExportFileV2,
  validateEncryptedFileStructure,
  validateExportPayloadSchema,
  validateExportPayloadSchemaV2,
} from '../schemaValidator';
import { secureClear } from '../../../shared/secureMemory';
import { EXPORT_V2 } from '../../../shared/constants';
import type {
  CustomFieldInput,
  EncryptedExportFile,
  EncryptedExportFileV2,
  ExportFolder,
  ExportInspectResult,
  ExportItem,
  ExportItemV2,
  ExportPayload,
  ExportPayloadV2,
  ExportTag,
  ImportFormat,
  ImportItem,
  ImportPasswordHistoryEntry,
  ImportPayload,
} from '../../../shared/types';

export const LEGACY_V1_WRONG_VAULT_MESSAGE =
  'This legacy .spm v1 export can only be imported into the original vault. ' +
  'Re-export as .spm v2 with a passphrase for cross-vault portability.';

export const WRONG_PASSPHRASE_MESSAGE = 'Incorrect export passphrase or corrupted file.';

function parseJsonOrThrow(content: string): unknown {
  try {
    return JSON.parse(content);
  } catch (cause) {
    throw new ImportParseError(
      `Invalid JSON in encrypted backup file: ${cause instanceof Error ? cause.message : 'Malformed JSON'}`,
      undefined,
      { cause },
    );
  }
}

/**
 * Reads only the plaintext header of a `.spm` file (no decryption) so the UI
 * knows whether an export passphrase must be requested.
 */
export function inspectEncryptedExport(content: string): ExportInspectResult {
  const file = validateEncryptedFileStructure(parseJsonOrThrow(content));
  if (isEncryptedExportFileV2(file)) {
    return { formatVersion: 2, requiresPassphrase: true, kdfAlgorithm: file.kdfAlgorithm };
  }
  return { formatVersion: 1, requiresPassphrase: false };
}

// ---------------------------------------------------------------------------
// `.spm` v1 mapping (fields encrypted under the original vault DEK)
// ---------------------------------------------------------------------------

function decryptV1Field(base64: string | null | undefined, masterKey: Buffer): string | null {
  if (!base64) return null;
  const buf = Buffer.from(base64, 'base64');
  try {
    return decryptString(buf, masterKey);
  } catch {
    return null;
  } finally {
    // SECURITY: Wipe temporary buffer containing encrypted data
    secureClear(buf);
  }
}

function exportItemToImportItem(exportItem: ExportItem, masterKey: Buffer): ImportItem {
  const password = decryptV1Field(exportItem.passwordEncrypted, masterKey) ?? '';
  const notes = decryptV1Field(exportItem.notesEncrypted, masterKey);

  // Decrypt archived passwords so the import commit can re-encrypt them
  // under the target vault key. Older `.spm` files have no history entries.
  let passwordHistory: ImportPasswordHistoryEntry[] | undefined;
  if (exportItem.passwordHistory && exportItem.passwordHistory.length > 0) {
    passwordHistory = [];
    for (const entry of exportItem.passwordHistory) {
      if (!entry?.passwordEncrypted) continue;
      const decrypted = decryptV1Field(entry.passwordEncrypted, masterKey);
      // Skip history entries that cannot be decrypted under this key;
      // the item itself is still imported.
      if (decrypted === null) continue;
      passwordHistory.push({ password: decrypted, changedAt: entry.changedAt });
    }
    if (passwordHistory.length === 0) {
      passwordHistory = undefined;
    }
  }

  // Decrypt custom field values so the import commit can re-encrypt them
  // under the target vault key. Older `.spm` files have no custom fields.
  let customFields: CustomFieldInput[] | undefined;
  if (exportItem.customFields && exportItem.customFields.length > 0) {
    customFields = [];
    for (const entry of exportItem.customFields) {
      if (!entry?.valueEncrypted) continue;
      const value = decryptV1Field(entry.valueEncrypted, masterKey);
      if (value === null) continue;
      customFields.push({
        label: entry.label,
        fieldType: entry.fieldType,
        value,
        sortOrder: entry.sortOrder,
      });
    }
    if (customFields.length === 0) {
      customFields = undefined;
    }
  }

  // TOTP: the secret is decrypted transiently and re-encrypted on commit.
  const otpSecret = decryptV1Field(exportItem.otpSecretEncrypted, masterKey);
  const otp = otpSecret
    ? {
        secret: otpSecret,
        period: exportItem.otpPeriod,
        digits: exportItem.otpDigits,
        algorithm: exportItem.otpAlgorithm,
      }
    : null;

  return {
    id: exportItem.id,
    folderId: exportItem.folderId,
    title: exportItem.title,
    username: exportItem.username,
    password,
    url: exportItem.url,
    notes,
    emoji: exportItem.emoji ?? null,
    coverImage: exportItem.coverImage ?? null,
    createdAt: exportItem.createdAt,
    updatedAt: exportItem.updatedAt,
    passwordUpdatedAt: exportItem.passwordUpdatedAt ?? null,
    isFavorite: exportItem.isFavorite,
    sortOrder: exportItem.sortOrder,
    tagIds: exportItem.tagIds ?? [],
    otp,
    ...(passwordHistory ? { passwordHistory } : {}),
    ...(customFields ? { customFields } : {}),
  };
}

/**
 * v1 attachments were exported as `encryptString(base64(<file blob>))` where
 * the file blob is itself the on-disk AES-GCM blob under the vault DEK.
 * Returns the raw file bytes, or an empty buffer when it cannot be recovered.
 */
function decodeV1Attachment(dataEncrypted: string, masterKey: Buffer): Buffer {
  let outer: Buffer | null = null;
  let innerBase64: string | null = null;
  let blob: Buffer | null = null;
  try {
    outer = Buffer.from(dataEncrypted, 'base64');
    innerBase64 = decryptString(outer, masterKey);
    blob = Buffer.from(innerBase64, 'base64');
    return decryptAES256GCM(deserializeEncrypted(blob), masterKey);
  } catch {
    return Buffer.alloc(0);
  } finally {
    secureClear(outer);
    secureClear(blob);
  }
}

// ---------------------------------------------------------------------------
// `.spm` v2 mapping (plaintext fields inside the passphrase envelope)
// ---------------------------------------------------------------------------

function exportItemV2ToImportItem(exportItem: ExportItemV2): ImportItem {
  const passwordHistory: ImportPasswordHistoryEntry[] | undefined =
    exportItem.passwordHistory && exportItem.passwordHistory.length > 0
      ? exportItem.passwordHistory.map((entry) => ({
          password: entry.password,
          changedAt: entry.changedAt,
        }))
      : undefined;

  const customFields: CustomFieldInput[] | undefined =
    exportItem.customFields && exportItem.customFields.length > 0
      ? exportItem.customFields.map((field) => ({
          label: field.label,
          fieldType: field.fieldType,
          value: field.value,
          sortOrder: field.sortOrder,
        }))
      : undefined;

  return {
    id: exportItem.id,
    folderId: exportItem.folderId,
    title: exportItem.title,
    username: exportItem.username,
    password: exportItem.password ?? '',
    url: exportItem.url,
    ...(exportItem.urlMatchMode ? { urlMatchMode: exportItem.urlMatchMode } : {}),
    notes: exportItem.notes ?? null,
    emoji: exportItem.emoji ?? null,
    coverImage: exportItem.coverImage ?? null,
    createdAt: exportItem.createdAt,
    updatedAt: exportItem.updatedAt,
    passwordUpdatedAt: exportItem.passwordUpdatedAt ?? null,
    isFavorite: exportItem.isFavorite,
    sortOrder: exportItem.sortOrder,
    tagIds: exportItem.tagIds ?? [],
    otp: exportItem.otp
      ? {
          secret: exportItem.otp.secret,
          period: exportItem.otp.period,
          digits: exportItem.otp.digits,
          algorithm: exportItem.otp.algorithm,
        }
      : null,
    ...(passwordHistory ? { passwordHistory } : {}),
    ...(customFields ? { customFields } : {}),
  };
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function addFoldersAndTags(
  payload: ImportPayload,
  folders: ExportFolder[],
  tags: ExportTag[],
): Map<string, string> {
  const folderMap = new Map<string, string>();

  for (const exportFolder of folders) {
    folderMap.set(exportFolder.id, exportFolder.id);
    payload.folders.push(
      createImportFolder({
        id: exportFolder.id,
        parentId: exportFolder.parentId,
        name: exportFolder.name,
        emoji: exportFolder.emoji ?? null,
        coverImage: exportFolder.coverImage ?? null,
        createdAt: exportFolder.createdAt,
        updatedAt: exportFolder.updatedAt,
        sortOrder: exportFolder.sortOrder,
      }),
    );
  }

  for (const exportTag of tags) {
    payload.tags.push(
      createImportTag({
        id: exportTag.id,
        name: exportTag.name,
        color: exportTag.color,
      }),
    );
  }

  return folderMap;
}

function resolveItemFolderId(folderMap: Map<string, string>, folderId: string | null): string {
  return folderId ? folderMap.get(folderId) || folderId : '';
}

function requireMasterKey(): Buffer {
  const masterKey = getMasterKey();
  if (!masterKey) {
    throw new ImportParseError(
      'No master key available. Please unlock the vault first before importing encrypted backups.',
    );
  }
  return masterKey;
}

export class EncryptedJsonImporter implements Importer {
  readonly format: ImportFormat = 'encrypted-json';

  /**
   * Synchronous parse for legacy `.spm` v1 files (decrypted with the active
   * vault DEK). `.spm` v2 needs an asynchronous KDF, so it is handled by
   * `parseAsync()`.
   */
  parse(content: string, _options?: ImportParseOptions): ImportPayload {
    const encryptedFile = validateEncryptedFileStructure(parseJsonOrThrow(content));
    if (isEncryptedExportFileV2(encryptedFile)) {
      throw new ImportParseError(
        'This backup is protected with an export passphrase (.spm v2). Use the passphrase import flow.',
      );
    }
    return this.parseV1(encryptedFile);
  }

  /** Parses both `.spm` v1 and v2 (v2 requires `options.passphrase`). */
  async parseAsync(content: string, options?: ImportParseOptions): Promise<ImportPayload> {
    const encryptedFile = validateEncryptedFileStructure(parseJsonOrThrow(content));
    if (isEncryptedExportFileV2(encryptedFile)) {
      return this.parseV2(encryptedFile, options?.passphrase);
    }
    return this.parseV1(encryptedFile);
  }

  private parseV1(encryptedFile: EncryptedExportFile): ImportPayload {
    const masterKey = requireMasterKey();

    const iv = Buffer.from(encryptedFile.iv, 'base64');
    const tag = Buffer.from(encryptedFile.authTag, 'base64');
    const ciphertext = Buffer.from(encryptedFile.ciphertext, 'base64');

    let decryptedPayload: ExportPayload;
    let plaintextBuffer: Buffer | null = null;
    try {
      try {
        plaintextBuffer = decryptAES256GCM({ ciphertext, iv, tag }, masterKey);
      } catch (cause) {
        throw new ImportParseError(LEGACY_V1_WRONG_VAULT_MESSAGE, undefined, { cause });
      }
      try {
        decryptedPayload = validateExportPayloadSchema(
          JSON.parse(plaintextBuffer.toString('utf-8')),
        );
      } catch (cause) {
        throw new ImportParseError(
          `Backup file has an unexpected structure: ${cause instanceof Error ? cause.message : 'invalid payload'}`,
          undefined,
          { cause },
        );
      }
    } catch (cause) {
      if (cause instanceof ImportParseError || cause instanceof ImportFormatError) {
        throw cause;
      }
      throw new ImportParseError(
        `Failed to read backup file: ${cause instanceof Error ? cause.message : 'Decryption error'}.`,
        undefined,
        { cause },
      );
    } finally {
      // SECURITY: Wipe sensitive material before leaving scope
      secureClear(plaintextBuffer);
      secureClear(iv);
      secureClear(tag);
      secureClear(ciphertext);
    }

    const payload = createImportPayload();
    const folderMap = addFoldersAndTags(payload, decryptedPayload.folders, decryptedPayload.tags);

    for (const exportItem of decryptedPayload.items) {
      if (!exportItem.title) continue;
      const importItem = exportItemToImportItem(exportItem, masterKey);
      importItem.folderId = resolveItemFolderId(folderMap, exportItem.folderId);
      payload.items.push(importItem);
    }

    for (const exportAtt of decryptedPayload.attachments) {
      const rawData = decodeV1Attachment(exportAtt.dataEncrypted, masterKey);
      payload.attachments.push({
        id: exportAtt.id,
        itemId: exportAtt.itemId,
        folderId: exportAtt.folderId,
        fileName: exportAtt.fileName,
        mimeType: exportAtt.mimeType,
        fileSize: rawData.length,
        rawData,
        createdAt: exportAtt.createdAt,
      });
    }

    return makeImportPayload(payload);
  }

  private async parseV2(
    encryptedFile: EncryptedExportFileV2,
    passphrase: string | undefined,
  ): Promise<ImportPayload> {
    if (typeof passphrase !== 'string' || passphrase.length === 0) {
      throw new ImportParseError(
        'This backup is protected with an export passphrase. Enter the passphrase to continue.',
      );
    }

    const salt = Buffer.from(encryptedFile.salt, 'base64');
    const iv = Buffer.from(encryptedFile.iv, 'base64');
    const tag = Buffer.from(encryptedFile.authTag, 'base64');
    const ciphertext = Buffer.from(encryptedFile.ciphertext, 'base64');
    const aad = Buffer.from(EXPORT_V2.AAD_PREFIX, 'utf-8');

    let exportKey: Buffer | null = null;
    let plaintextBuffer: Buffer | null = null;
    let decryptedPayload: ExportPayloadV2;

    try {
      exportKey = await deriveMasterKey(passphrase, salt, encryptedFile.kdfParams);

      try {
        plaintextBuffer = decryptAES256GCM({ ciphertext, iv, tag }, exportKey, aad);
      } catch (cause) {
        // AES-GCM authentication failure: wrong passphrase or tampered file.
        throw new ImportParseError(WRONG_PASSPHRASE_MESSAGE, undefined, { cause });
      }

      try {
        decryptedPayload = validateExportPayloadSchemaV2(
          JSON.parse(plaintextBuffer.toString('utf-8')),
        );
      } catch (cause) {
        throw new ImportParseError(
          `Backup file has an unexpected structure: ${cause instanceof Error ? cause.message : 'invalid payload'}`,
          undefined,
          { cause },
        );
      }
    } finally {
      // SECURITY: Wipe key material and plaintext before leaving scope
      secureClear(plaintextBuffer);
      secureClear(exportKey);
      secureClear(salt);
      secureClear(iv);
      secureClear(tag);
      secureClear(ciphertext);
      secureClear(aad);
    }

    const payload = createImportPayload();
    const folderMap = addFoldersAndTags(payload, decryptedPayload.folders, decryptedPayload.tags);

    for (const exportItem of decryptedPayload.items) {
      if (!exportItem.title) continue;
      const importItem = exportItemV2ToImportItem(exportItem);
      importItem.folderId = resolveItemFolderId(folderMap, exportItem.folderId);
      payload.items.push(importItem);
    }

    for (const exportAtt of decryptedPayload.attachments) {
      const rawData = Buffer.from(exportAtt.dataBase64, 'base64');
      payload.attachments.push({
        id: exportAtt.id,
        itemId: exportAtt.itemId,
        folderId: exportAtt.folderId,
        fileName: exportAtt.fileName,
        mimeType: exportAtt.mimeType,
        fileSize: rawData.length,
        rawData,
        createdAt: exportAtt.createdAt,
      });
    }

    return makeImportPayload(payload);
  }
}

export function createEncryptedJsonImporter(): Importer {
  return new EncryptedJsonImporter();
}
