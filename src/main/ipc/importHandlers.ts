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
  type ExportInspectResult,
} from '../../shared/types';
import {
  createImporterFactoryWithAllDefaults,
  createGenericCsvImporterWithMapping,
} from '../import-export/registry';
import { parseCsvLine } from '../import-export/plainTextFormats';
import { detectDuplicates, buildExistingItemRefs } from '../import-export/duplicateDetection';
import { commitImportPayload } from '../import-export/importCommit';
import { inspectEncryptedExport } from '../import-export/parsers/encryptedJsonParser';
import { ItemRepository } from '../database/repositories/ItemRepository';
import { isDatabaseOpen, getActiveVaultId, saveDatabase } from '../database/connection';
import { getMasterKey } from './authHandlers';
import { getVaultById } from '../file-system/vaultRegistry';
import { DatabaseConflictError } from '../../shared/types';
import { logger } from '../../shared/logger';
import {
  getAutoBackupSettingsFromDb,
  maybeRunScheduledBackup,
} from '../services/autoBackupService';
import { buildSearchIndex } from '../services/searchIndexService';

/** Hard cap on the size of an import file passed over IPC (matches FILE_SIZE_LIMITS.IMPORT). */
const MAX_IMPORT_CONTENT_CHARS = 100 * 1024 * 1024;

const itemRepo = new ItemRepository();

const FORMAT_FILTERS: Record<ImportFormat, Electron.FileFilter> = {
  'keepass-xml': { name: 'KeePass XML', extensions: ['xml'] },
  'bitwarden-json': { name: 'Bitwarden JSON', extensions: ['json'] },
  '1password-csv': { name: '1Password CSV', extensions: ['csv'] },
  'chrome-csv': { name: 'Chrome / Edge / Brave CSV', extensions: ['csv'] },
  'firefox-csv': { name: 'Firefox CSV', extensions: ['csv'] },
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
      event,
      { format }: { format: ImportFormat },
    ): Promise<{ success: boolean; data?: ImportDialogResult; error?: string }> => {
      try {
        const win =
          BrowserWindow.getFocusedWindow() ??
          (event?.sender && typeof BrowserWindow.fromWebContents === 'function'
            ? BrowserWindow.fromWebContents(event.sender)
            : null) ??
          (typeof BrowserWindow.getAllWindows === 'function'
            ? (BrowserWindow.getAllWindows()[0] ?? null)
            : null);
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
      {
        format,
        filePath: _filePath,
        content,
        passphrase,
      }: ImportDialogResult & {
        passphrase?: string;
      },
    ): Promise<{ success: boolean; data?: ImportPayload; error?: string }> => {
      try {
        if (!content || typeof content !== 'string') {
          return { success: false, error: 'No file content provided.' };
        }

        if (content.length > MAX_IMPORT_CONTENT_CHARS) {
          return { success: false, error: 'File is too large to import.' };
        }

        if (passphrase !== undefined && typeof passphrase !== 'string') {
          return { success: false, error: 'Invalid export passphrase.' };
        }

        const factory = createImporterFactoryWithAllDefaults();

        if (!factory.has(format)) {
          return {
            success: false,
            error: `Unsupported file format. Please verify the file is a valid ${IMPORT_FORMAT_LABELS[format] ?? format} file and try again.`,
          };
        }

        const importer = factory.get(format);
        // Prefer the async path (Argon2id derivation for `.spm` v2).
        const payload = importer.parseAsync
          ? await importer.parseAsync(content, { passphrase })
          : importer.parse(content, { passphrase });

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
    IPC_CHANNELS.IMPORT_INSPECT_ENCRYPTED,
    async (
      _event,
      { content }: { content: string },
    ): Promise<{ success: boolean; data?: ExportInspectResult; error?: string }> => {
      try {
        if (!content || typeof content !== 'string') {
          return { success: false, error: 'No file content provided.' };
        }
        if (content.length > MAX_IMPORT_CONTENT_CHARS) {
          return { success: false, error: 'File is too large to import.' };
        }
        return { success: true, data: inspectEncryptedExport(content) };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error inspecting file.',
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

        if (
          !payload ||
          !Array.isArray(payload.items) ||
          !Array.isArray(payload.folders) ||
          !Array.isArray(payload.tags) ||
          !Array.isArray(payload.attachments) ||
          !resolutionMap ||
          !Array.isArray(resolutionMap.items)
        ) {
          return { success: false, error: 'Invalid import payload.' };
        }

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

        // Folders, tags, items (create / replace), favorites, TOTP, history,
        // custom fields and attachments are committed in ONE transaction.
        const { importedCount, replacedCount } = commitImportPayload({
          payload,
          resolutionMap,
          key,
          vaultId: ctx.vaultId,
        });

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
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error committing import.',
        };
      }
    },
  );
}
