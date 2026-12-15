import { ipcMain, dialog, BrowserWindow } from 'electron';
import { readFileSync, existsSync } from 'node:fs';
import { IPC_CHANNELS } from '../../shared/ipcChannels';
import {
  IMPORT_FORMAT_EXTENSIONS,
  IMPORT_FORMAT_LABELS,
  type ImportFormat,
  type ImportDialogResult,
  type ImportPayload,
  type CsvColumnMapping,
  type DuplicateReport,
  type ImportCommitRequest,
} from '../../shared/types';
import {
  createImporterFactoryWithAllDefaults,
  createGenericCsvImporterWithMapping,
} from '../import-export/registry';
import { parseCsvLine } from '../import-export/plainTextFormats';
import {
  detectDuplicates,
  buildExistingItemRefs,
  applyResolutionMap,
} from '../import-export/duplicateDetection';
import { ItemRepository } from '../database/repositories/ItemRepository';
import { PasswordHistoryRepository } from '../database/repositories/PasswordHistoryRepository';
import { CustomFieldRepository } from '../database/repositories/CustomFieldRepository';
import { CUSTOM_FIELD_LIMITS, PASSWORD_HISTORY_MAX_ENTRIES } from '../../shared/constants';
import { isCustomFieldType, sanitizeCustomFieldLabel } from '../../shared/validation';
import {
  isDatabaseOpen,
  getDatabase,
  getActiveVaultId,
  saveDatabase,
} from '../database/connection';
import { getMasterKey } from './authHandlers';
import { getVaultById } from '../file-system/vaultRegistry';
import { encryptString } from '../crypto/encryption';
import { secureClear } from '../../shared/secureMemory';
import { DatabaseConflictError } from '../../shared/types';
import { logger } from '../../shared/logger';
import {
  getAutoBackupSettingsFromDb,
  maybeRunScheduledBackup,
} from '../services/autoBackupService';
import { buildSearchIndex } from '../services/searchIndexService';

const itemRepo = new ItemRepository();
const historyRepo = new PasswordHistoryRepository();
const customFieldRepo = new CustomFieldRepository();

const FORMAT_FILTERS: Record<ImportFormat, Electron.FileFilter> = {
  'keepass-xml': { name: 'KeePass XML', extensions: ['xml'] },
  'bitwarden-json': { name: 'Bitwarden JSON', extensions: ['json'] },
  '1password-csv': { name: '1Password CSV', extensions: ['csv'] },
  'generic-csv': { name: 'CSV Files', extensions: ['csv'] },
  'encrypted-json': { name: 'SecurePass Backup', extensions: ['spm', 'json.encr'] },
};

function getAllowedExtensions(format: ImportFormat): string[] {
  return IMPORT_FORMAT_EXTENSIONS[format];
}

function validateFileExtension(filePath: string, format: ImportFormat): boolean {
  const lower = filePath.toLowerCase();
  const allowed = getAllowedExtensions(format);
  return allowed.some((ext) => lower.endsWith(ext));
}

function validateMimeType(_filePath: string, _format: ImportFormat): boolean {
  return true;
}

interface ActiveVaultContext {
  vaultId: string;
  vaultName: string;
}

function getActiveVaultContext(): ActiveVaultContext | null {
  if (!isDatabaseOpen()) return null;
  const vaultId = getActiveVaultId();
  if (!vaultId) return null;
  const vault = getVaultById(vaultId);
  return { vaultId, vaultName: vault?.name ?? vaultId };
}

export function registerImportHandlers(): void {
  ipcMain.handle(
    IPC_CHANNELS.IMPORT_OPEN_FILE_DIALOG,
    async (
      _event,
      { format }: { format: ImportFormat },
    ): Promise<{ success: boolean; data?: ImportDialogResult; error?: string }> => {
      try {
        const win = BrowserWindow.getFocusedWindow();
        if (!win) {
          return { success: false, error: 'No active window.' };
        }

        const filter = FORMAT_FILTERS[format];
        const result = await dialog.showOpenDialog(win, {
          properties: ['openFile'],
          filters: [filter],
          title: `Select ${filter.name} file`,
        });

        if (result.canceled || result.filePaths.length === 0) {
          return { success: false, error: 'User cancelled file selection.' };
        }

        const filePath = result.filePaths[0];

        if (!existsSync(filePath)) {
          return { success: false, error: 'Selected file does not exist.' };
        }

        if (!validateFileExtension(filePath, format)) {
          const allowed = getAllowedExtensions(format).join(', ');
          return {
            success: false,
            error: `Unsupported file format. Please verify the file extension. Expected: ${allowed} for ${FORMAT_FILTERS[format].name}.`,
          };
        }

        if (!validateMimeType(filePath, format)) {
          return {
            success: false,
            error: 'File MIME type does not match the selected format.',
          };
        }

        const content = readFileSync(filePath, 'utf-8');

        return {
          success: true,
          data: {
            format,
            filePath,
            content,
          },
        };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error opening file.',
        };
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.IMPORT_PARSE_FILE,
    async (
      _event,
      { format, filePath: _filePath, content }: ImportDialogResult,
    ): Promise<{ success: boolean; data?: ImportPayload; error?: string }> => {
      try {
        if (!content) {
          return { success: false, error: 'No file content provided.' };
        }

        if (content.length === 0) {
          return { success: false, error: 'File is empty.' };
        }

        const factory = createImporterFactoryWithAllDefaults();

        if (!factory.has(format)) {
          return {
            success: false,
            error: `Unsupported file format. Please verify the file is a valid ${IMPORT_FORMAT_LABELS[format] ?? format} file and try again.`,
          };
        }

        const importer = factory.get(format);
        const payload = importer.parse(content);

        return { success: true, data: payload };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error parsing file.',
        };
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.IMPORT_GET_CSV_HEADERS,
    async (
      _event,
      { content }: { content: string },
    ): Promise<{
      success: boolean;
      data?: { headers: string[]; sampleRow: string[] };
      error?: string;
    }> => {
      try {
        if (!content || content.trim().length === 0) {
          return { success: false, error: 'No file content provided.' };
        }

        const lines = content.split(/\r?\n/).filter((line) => line.trim().length > 0);

        if (lines.length < 1) {
          return { success: false, error: 'CSV file is empty.' };
        }

        const headers = parseCsvLine(lines[0]);
        const sampleRow = lines.length > 1 ? parseCsvLine(lines[1]) : [];

        return { success: true, data: { headers, sampleRow } };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error reading CSV headers.',
        };
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.IMPORT_PARSE_GENERIC_CSV,
    async (
      _event,
      { content, columnMapping }: { content: string; columnMapping: CsvColumnMapping },
    ): Promise<{ success: boolean; data?: ImportPayload; error?: string }> => {
      try {
        if (!content) {
          return { success: false, error: 'No file content provided.' };
        }

        if (content.length === 0) {
          return { success: false, error: 'File is empty.' };
        }

        const importer = createGenericCsvImporterWithMapping(columnMapping);
        const payload = importer.parse(content);

        return { success: true, data: payload };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error parsing file.',
        };
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.IMPORT_CHECK_DUPLICATES,
    async (
      _event,
      { payload }: { payload: ImportPayload },
    ): Promise<{ success: boolean; data?: DuplicateReport; error?: string }> => {
      try {
        const ctx = getActiveVaultContext();
        if (!ctx) {
          return {
            success: false,
            error: 'No active vault is unlocked. Please unlock a vault before importing data.',
          };
        }

        const allDbItems = itemRepo.getAll();
        const existingRefs = buildExistingItemRefs(allDbItems);
        const report = detectDuplicates(payload.items, existingRefs);

        return { success: true, data: report };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error checking duplicates.',
        };
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.IMPORT_COMMIT,
    async (
      _event,
      { payload, resolutionMap }: ImportCommitRequest,
    ): Promise<{
      success: boolean;
      data?: { importedCount: number; replacedCount: number };
      error?: string;
    }> => {
      try {
        const ctx = getActiveVaultContext();
        if (!ctx) {
          return {
            success: false,
            error: 'No active vault is unlocked. Please unlock a vault before importing data.',
          };
        }

        const key = getMasterKey();
        if (!key) {
          return { success: false, error: 'No master key available. Unlock first.' };
        }

        const finalPayload = applyResolutionMap(payload, resolutionMap);
        const db = getDatabase();

        if (!db) {
          return { success: false, error: 'Database not available.' };
        }

        const replaceMap = new Map<number, string>();
        for (const dup of resolutionMap.items) {
          const res =
            resolutionMap.perItemResolutions[dup.importItemIndex] ?? resolutionMap.globalResolution;
          if (res === 'replace') {
            replaceMap.set(dup.importItemIndex, dup.existingItemId);
          }
        }

        let importedCount = 0;
        const replacedCount = 0;

        // Pre-import safety snapshot: flush pending changes to disk, then
        // bundle a `.spmv` v2 rollback point before mutating anything.
        // A sync-conflict error aborts the import (the conflict dialog
        // takes over); other snapshot failures are non-fatal.
        try {
          saveDatabase();
          maybeRunScheduledBackup(ctx.vaultId, getAutoBackupSettingsFromDb(), 'pre_import');
        } catch (backupError) {
          if (backupError instanceof DatabaseConflictError) {
            throw backupError;
          }
          logger.warn('Pre-import snapshot failed; continuing with import', {
            vaultId: ctx.vaultId,
            cause: backupError instanceof Error ? backupError.message : String(backupError),
          });
        }

        db.run('BEGIN TRANSACTION');

        try {
          for (const item of finalPayload.items) {
            const passwordEncrypted = item.password
              ? (encryptString(item.password, key) as unknown as ArrayBuffer)
              : null;
            const notesEncrypted = item.notes
              ? (encryptString(item.notes, key) as unknown as ArrayBuffer)
              : null;

            const created = itemRepo.create(item.folderId, {
              title: item.title,
              username: item.username,
              passwordEncrypted,
              // Preserve the exported password-change timestamp when present;
              // otherwise create() stamps "now" for items with a password.
              passwordUpdatedAt: item.passwordUpdatedAt ?? undefined,
              url: item.url,
              notesEncrypted,
              emoji: item.emoji ?? null,
              coverImage: item.coverImage ?? null,
            });

            // SECURITY: Wipe encrypted buffers after storing in database
            if (passwordEncrypted) secureClear(passwordEncrypted as Buffer);
            if (notesEncrypted) secureClear(notesEncrypted as Buffer);

            // Re-encrypt and store any imported password history under the
            // target vault key (inside the same import transaction).
            if (item.passwordHistory && item.passwordHistory.length > 0) {
              for (const entry of item.passwordHistory) {
                if (!entry.password) continue;
                const entryEncrypted = encryptString(entry.password, key) as unknown as ArrayBuffer;
                historyRepo.add(created.id, entryEncrypted, entry.changedAt);
                secureClear(entryEncrypted as Buffer);
              }
              historyRepo.prune(created.id, PASSWORD_HISTORY_MAX_ENTRIES);
            }

            // Re-encrypt and store any imported custom fields under the
            // target vault key (inside the same import transaction).
            // Invalid entries (bad type / empty label) are skipped rather
            // than failing the whole import.
            if (item.customFields && item.customFields.length > 0) {
              const encryptedFields = item.customFields
                .slice(0, CUSTOM_FIELD_LIMITS.MAX_FIELDS_PER_ITEM)
                .filter(
                  (field) =>
                    field &&
                    typeof field.label === 'string' &&
                    field.label.trim().length > 0 &&
                    isCustomFieldType(field.fieldType),
                )
                .map((field, index) => ({
                  label: sanitizeCustomFieldLabel(field.label),
                  fieldType: field.fieldType,
                  valueEncrypted: encryptString(
                    typeof field.value === 'string' ? field.value : '',
                    key,
                  ) as unknown as ArrayBuffer,
                  sortOrder: typeof field.sortOrder === 'number' ? field.sortOrder : index,
                }));
              try {
                if (encryptedFields.length > 0) {
                  // Join the import transaction instead of nesting a new one.
                  customFieldRepo.replaceForItem(created.id, encryptedFields, {
                    transactional: false,
                  });
                }
              } finally {
                // SECURITY: Wipe encrypted buffers after storing in database
                for (const field of encryptedFields) {
                  secureClear(field.valueEncrypted as Buffer);
                }
              }
            }

            importedCount++;
          }

          db.run('COMMIT');

          // Rebuild the in-memory search index so imported items (notes,
          // custom fields, tags) are searchable immediately. Best-effort:
          // a failed rebuild must not fail the committed import.
          try {
            saveDatabase();
            await buildSearchIndex(key);
          } catch (indexError) {
            logger.warn('Failed to rebuild search index after import', {
              vaultId: ctx.vaultId,
              cause: indexError instanceof Error ? indexError.message : String(indexError),
            });
          }

          return {
            success: true,
            data: { importedCount, replacedCount },
          };
        } catch (err) {
          db.run('ROLLBACK');
          throw err;
        }
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error committing import.',
        };
      }
    },
  );
}
