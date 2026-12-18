import React, { useState, useCallback, useEffect, useRef, useId } from 'react';
import Modal from '../ui/Modal';
import ColumnMapper from './ColumnMapper';
import DuplicatePreview from './DuplicatePreview';
import { useToast } from '../../hooks/useToast';
import { useTranslation } from '../../i18n/useTranslation';
import {
  IMPORT_FORMATS,
  IMPORT_FORMAT_LABELS,
  type ImportFormat,
  type ImportPayload,
  type DuplicateReport,
  type DuplicateResolutionMap,
} from '../../../shared/types';
import type { CsvColumnMapping } from '../../../shared/types';
import { detectBrowserCsvFormat } from './csvFormatDetect';

interface ImportDialogProps {
  isOpen: boolean;
  onClose: () => void;
  activeVaultName?: string | null;
  initialFile?: {
    format: ImportFormat;
    filePath: string;
    content: string;
  } | null;
}

type DialogStep =
  | 'select-format'
  | 'select-file'
  | 'enter-passphrase'
  | 'column-mapping'
  | 'importing'
  | 'duplicate-preview'
  | 'committing'
  | 'success'
  | 'error';

export default function ImportDialog({
  isOpen,
  onClose,
  activeVaultName,
  initialFile,
}: ImportDialogProps): React.ReactElement {
  const { t } = useTranslation();
  const [step, setStep] = useState<DialogStep>('select-format');
  const [selectedFormat, setSelectedFormat] = useState<ImportFormat | null>(null);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [fileContent, setFileContent] = useState<string>('');
  const [csvHeaders, setCsvHeaders] = useState<string[]>([]);
  const [csvSampleRow, setCsvSampleRow] = useState<string[]>([]);
  const [parsedPayload, setParsedPayload] = useState<ImportPayload | null>(null);
  const [duplicateReport, setDuplicateReport] = useState<DuplicateReport | null>(null);
  const [errorMessage, setErrorMessage] = useState('');
  const [importPassphrase, setImportPassphrase] = useState('');
  const [passphraseError, setPassphraseError] = useState('');
  const [showImportPassphrase, setShowImportPassphrase] = useState(false);
  const passphraseInputId = useId();
  const [importResult, setImportResult] = useState<{ itemCount?: number }>({});
  const { showSuccess, showError } = useToast();
  const initialFileProcessedRef = useRef(false);

  const clearPassphraseState = useCallback(() => {
    setImportPassphrase('');
    setPassphraseError('');
    setShowImportPassphrase(false);
  }, []);

  useEffect(() => {
    return () => {
      // SECURITY: Clear transient import passphrase state on unmount
      setImportPassphrase('');
    };
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    if (!activeVaultName) {
      setErrorMessage(t('import.error.noActiveVault'));
      setStep('error');
    }
  }, [isOpen, activeVaultName, t]);

  const resetDialog = useCallback(() => {
    setStep('select-format');
    setSelectedFormat(null);
    setSelectedFile(null);
    setFileContent('');
    setCsvHeaders([]);
    setCsvSampleRow([]);
    setParsedPayload(null);
    setDuplicateReport(null);
    setErrorMessage('');
    clearPassphraseState();
    setImportResult({});
    initialFileProcessedRef.current = false;
  }, [clearPassphraseState]);

  const handleClose = useCallback(() => {
    resetDialog();
    onClose();
  }, [onClose, resetDialog]);

  useEffect(() => {
    if (!isOpen || !initialFile || initialFileProcessedRef.current) return;
    initialFileProcessedRef.current = true;

    const fmt = initialFile.format;
    const fPath = initialFile.filePath;
    const content = initialFile.content;
    const detected = detectBrowserCsvFormat(content);
    const effectiveFmt =
      detected &&
      (fmt === 'generic-csv' ||
        fmt === '1password-csv' ||
        fmt === 'chrome-csv' ||
        fmt === 'firefox-csv')
        ? detected
        : fmt;

    setSelectedFormat(effectiveFmt);
    setSelectedFile(fPath);
    setFileContent(content);

    if (effectiveFmt === 'generic-csv') {
      const parseGeneric = async () => {
        setStep('importing');
        try {
          const headersResult = await window.electron.import.getCsvHeaders(content);
          if (!headersResult.success) {
            setErrorMessage(headersResult.error ?? t('import.error.failedReadHeaders'));
            setStep('error');
            showError(headersResult.error ?? t('import.error.failedReadHeaders'));
            return;
          }
          setCsvHeaders(headersResult.data.headers);
          setCsvSampleRow(headersResult.data.sampleRow);
          setStep('column-mapping');
        } catch (err) {
          setErrorMessage(err instanceof Error ? err.message : t('import.error.unknown'));
          setStep('error');
          showError(err instanceof Error ? err.message : t('import.error.failedProcessFile'));
        }
      };
      parseGeneric();
    } else {
      const parseFile = async () => {
        setStep('importing');
        try {
          if (effectiveFmt === 'encrypted-json') {
            const inspectResult = await window.electron.import.inspectEncrypted(content);
            if (!inspectResult.success) {
              const msg = inspectResult.error ?? t('import.error.failedParseFile');
              setErrorMessage(msg);
              setStep('error');
              showError(msg);
              return;
            }
            if (inspectResult.data.requiresPassphrase) {
              clearPassphraseState();
              setStep('enter-passphrase');
              return;
            }
          }

          const parseResult = await window.electron.import.parseFile({
            format: effectiveFmt,
            filePath: fPath,
            content,
          });

          if (!parseResult.success) {
            setErrorMessage(parseResult.error ?? t('import.error.failedParseFile'));
            setStep('error');
            showError(parseResult.error ?? t('import.error.failedParseFile'));
            return;
          }

          const payload = parseResult.data;
          setParsedPayload(payload);

          const dupResult = await window.electron.import.checkDuplicates(payload);

          if (!dupResult.success) {
            setErrorMessage(dupResult.error ?? t('import.error.failedCheckDuplicates'));
            setStep('error');
            showError(dupResult.error ?? t('import.error.failedCheckDuplicates'));
            return;
          }

          const report = dupResult.data;

          if (report.duplicates.length > 0) {
            setDuplicateReport(report);
            setStep('duplicate-preview');
          } else {
            setStep('committing');
            const commitResult = await window.electron.import.commitImport({
              payload,
              resolutionMap: {
                items: [],
                globalResolution: 'skip',
                perItemResolutions: {},
              },
            });

            if (!commitResult.success) {
              setErrorMessage(commitResult.error ?? t('import.error.failedImportData'));
              setStep('error');
              showError(commitResult.error ?? t('import.error.failedImportData'));
              return;
            }

            setImportResult({ itemCount: commitResult.data.importedCount });
            setStep('success');
            if (commitResult.data.importedCount > 0) {
              showSuccess(t('import.toast.success', { count: commitResult.data.importedCount }));
            } else {
              showSuccess(t('import.toast.noCount'));
            }
          }
        } catch (err) {
          setErrorMessage(err instanceof Error ? err.message : t('import.error.unknown'));
          setStep('error');
          showError(err instanceof Error ? err.message : t('import.error.failedImportData'));
        }
      };
      parseFile();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- showError/showSuccess/t are stable refs; initialFileProcessedRef guard ensures single execution
  }, [isOpen, initialFile]);

  const handleFormatSelect = useCallback((format: ImportFormat) => {
    setSelectedFormat(format);
    setStep('select-file');
  }, []);

  const handlePickFile = useCallback(async () => {
    if (!selectedFormat) return;

    setStep('importing');
    try {
      const result = await window.electron.import.openFileDialog(selectedFormat);

      if (!result.success) {
        if (result.error === 'User cancelled file selection.') {
          setStep('select-file');
          return;
        }
        const msg = result.error ?? 'Failed to open file.';
        setErrorMessage(msg);
        setStep('error');
        showError(msg);
        return;
      }

      setSelectedFile(result.data.filePath);
      setFileContent(result.data.content);

      const detected = detectBrowserCsvFormat(result.data.content);
      if (detected && detected !== selectedFormat) {
        setSelectedFormat(detected);
        await parseAndCheckDuplicates(
          result.data.content,
          result.data.filePath,
          undefined,
          detected,
        );
        return;
      }

      if (selectedFormat === 'generic-csv') {
        const headersResult = await window.electron.import.getCsvHeaders(result.data.content);

        if (!headersResult.success) {
          setErrorMessage(headersResult.error ?? 'Failed to read CSV headers.');
          setStep('error');
          showError(headersResult.error ?? 'Failed to read CSV headers.');
          return;
        }

        setCsvHeaders(headersResult.data.headers);
        setCsvSampleRow(headersResult.data.sampleRow);
        setStep('column-mapping');
      } else if (selectedFormat === 'encrypted-json') {
        const inspectResult = await window.electron.import.inspectEncrypted(result.data.content);
        if (!inspectResult.success) {
          const msg = inspectResult.error ?? t('import.error.failedParseFile');
          setErrorMessage(msg);
          setStep('error');
          showError(msg);
          return;
        }
        if (inspectResult.data.requiresPassphrase) {
          clearPassphraseState();
          setStep('enter-passphrase');
          return;
        }
        await parseAndCheckDuplicates(result.data.content, result.data.filePath);
      } else {
        await parseAndCheckDuplicates(result.data.content, result.data.filePath);
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unknown error.');
      setStep('error');
      showError(err instanceof Error ? err.message : 'Failed to import file.');
    }
  }, [selectedFormat]); // eslint-disable-line react-hooks/exhaustive-deps -- parseAndCheckDuplicates is defined below with stable deps

  const parseAndCheckDuplicates = useCallback(
    async (
      content: string,
      filePathOverride?: string,
      passphrase?: string,
      formatOverride?: ImportFormat,
    ) => {
      const formatToUse = formatOverride ?? selectedFormat;
      if (!formatToUse) return;

      try {
        const parseResult = await window.electron.import.parseFile({
          format: formatToUse,
          filePath: filePathOverride ?? selectedFile ?? '',
          content,
          ...(passphrase !== undefined ? { passphrase } : {}),
        });

        if (!parseResult.success) {
          if (formatToUse === 'encrypted-json' && passphrase !== undefined) {
            setPassphraseError(parseResult.error ?? t('import.passphrase.error.incorrect'));
            setStep('enter-passphrase');
            return;
          }
          setErrorMessage(parseResult.error ?? 'Failed to parse file.');
          setStep('error');
          showError(parseResult.error ?? 'Failed to parse file.');
          return;
        }

        const payload = parseResult.data;
        setParsedPayload(payload);

        const dupResult = await window.electron.import.checkDuplicates(payload);

        if (!dupResult.success) {
          setErrorMessage(dupResult.error ?? 'Failed to check duplicates.');
          setStep('error');
          showError(dupResult.error ?? 'Failed to check duplicates.');
          return;
        }

        const report = dupResult.data;

        if (report.duplicates.length > 0) {
          setDuplicateReport(report);
          setStep('duplicate-preview');
        } else {
          await commitImport(payload, {
            items: [],
            globalResolution: 'skip',
            perItemResolutions: {},
          });
        }
      } catch (err) {
        if (formatToUse === 'encrypted-json' && passphrase !== undefined) {
          setPassphraseError(
            err instanceof Error ? err.message : t('import.passphrase.error.incorrect'),
          );
          setStep('enter-passphrase');
          return;
        }
        setErrorMessage(err instanceof Error ? err.message : 'Unknown error.');
        setStep('error');
        showError(err instanceof Error ? err.message : 'Import failed.');
      }
    },
    [selectedFormat, selectedFile, t],
  ); // eslint-disable-line react-hooks/exhaustive-deps -- commitImport is defined below with stable deps

  const handlePassphraseSubmit = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (!importPassphrase) {
        setPassphraseError(t('import.passphrase.error.required'));
        return;
      }
      const passphraseToUse = importPassphrase;
      // SECURITY: Clear passphrase state immediately upon submit
      clearPassphraseState();
      setStep('importing');
      await parseAndCheckDuplicates(fileContent, selectedFile ?? '', passphraseToUse);
    },
    [importPassphrase, clearPassphraseState, parseAndCheckDuplicates, fileContent, selectedFile, t],
  );

  const handleColumnMapping = useCallback(
    async (mapping: CsvColumnMapping) => {
      if (!fileContent) return;

      setStep('importing');
      try {
        const result = await window.electron.import.parseGenericCsv({
          content: fileContent,
          columnMapping: mapping,
        });

        if (!result.success) {
          setErrorMessage(result.error ?? 'Failed to parse CSV file.');
          setStep('error');
          showError(result.error ?? 'Failed to parse CSV file.');
          return;
        }

        const payload = result.data;
        setParsedPayload(payload);

        const dupResult = await window.electron.import.checkDuplicates(payload);

        if (!dupResult.success) {
          setErrorMessage(dupResult.error ?? 'Failed to check duplicates.');
          setStep('error');
          showError(dupResult.error ?? 'Failed to check duplicates.');
          return;
        }

        const report = dupResult.data;

        if (report.duplicates.length > 0) {
          setDuplicateReport(report);
          setStep('duplicate-preview');
        } else {
          await commitImport(payload, {
            items: [],
            globalResolution: 'skip',
            perItemResolutions: {},
          });
        }
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'Unknown error.');
        setStep('error');
        showError(err instanceof Error ? err.message : 'Import failed.');
      }
    },
    [fileContent],
  ); // eslint-disable-line react-hooks/exhaustive-deps -- commitImport is defined below with stable deps

  const handleDuplicateConfirm = useCallback(
    async (resolutionMap: DuplicateResolutionMap) => {
      if (!parsedPayload) return;
      await commitImport(parsedPayload, resolutionMap);
    },
    [parsedPayload], // eslint-disable-line react-hooks/exhaustive-deps -- commitImport is defined below with stable deps
  );

  const commitImport = useCallback(
    async (payload: ImportPayload, resolutionMap: DuplicateResolutionMap) => {
      setStep('committing');
      try {
        const result = await window.electron.import.commitImport({
          payload,
          resolutionMap,
        });

        if (!result.success) {
          setErrorMessage(result.error ?? 'Failed to import data.');
          setStep('error');
          showError(result.error ?? 'Failed to import data.');
          return;
        }

        setImportResult({ itemCount: result.data.importedCount });
        setStep('success');
        if (result.data.importedCount > 0) {
          showSuccess(t('import.toast.success', { count: result.data.importedCount }));
        } else {
          showSuccess(t('import.toast.noCount'));
        }
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'Unknown error.');
        setStep('error');
        showError(err instanceof Error ? err.message : 'Import failed.');
      }
    },
    [showSuccess, showError, t],
  );

  const handleBackToFileSelect = useCallback(() => {
    setStep('select-file');
  }, []);

  const handleBackToParsing = useCallback(() => {
    setStep('importing');
    setDuplicateReport(null);
  }, []);

  const handleTryAgain = useCallback(() => {
    setStep('select-format');
    setSelectedFormat(null);
    setSelectedFile(null);
    setFileContent('');
    setCsvHeaders([]);
    setCsvSampleRow([]);
    setParsedPayload(null);
    setDuplicateReport(null);
    setErrorMessage('');
    clearPassphraseState();
  }, [clearPassphraseState]);

  const formatIcons: Record<ImportFormat, string> = {
    'keepass-xml': '\u{1F5DD}\u{FE0F}',
    'bitwarden-json': '\u{1F7E6}',
    '1password-csv': '\u{1F511}',
    'chrome-csv': '\u{1F310}',
    'firefox-csv': '\u{1F98A}',
    'generic-csv': '\u{1F4C4}',
    'encrypted-json': '\u{1F512}',
  };

  const visibleFormats = IMPORT_FORMATS;

  return (
    <Modal
      isOpen={isOpen}
      onClose={handleClose}
      className="max-w-xl"
      ariaLabel={t('import.dialog.ariaLabel')}
    >
      <div className="p-6">
        <div className="mb-6 flex items-center justify-between">
          <div>
            <h2 className="text-lg font-semibold text-surface-900 dark:text-surface-50">
              {t('import.dialog.title')}
            </h2>
            {activeVaultName && (
              <p className="mt-0.5 text-xs text-surface-400 dark:text-surface-500">
                {t('import.dialog.targetVault', { vaultName: activeVaultName })}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={handleClose}
            className="rounded p-1 text-surface-400 transition-colors hover:text-surface-600 dark:hover:text-surface-300"
            aria-label={t('import.dialog.ariaLabelClose')}
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              className="h-5 w-5"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        {step === 'select-format' && (
          <div className="space-y-3">
            <p className="text-sm text-surface-500 dark:text-surface-400">
              {t('import.selectFormat.title')}
            </p>
            <div className="grid gap-2">
              {visibleFormats.map((fmt) => (
                <button
                  key={fmt}
                  type="button"
                  onClick={() => handleFormatSelect(fmt)}
                  className="flex items-start gap-3 rounded-lg border border-surface-200 p-3 text-left transition-all hover:border-accent-400 hover:bg-accent-50 dark:border-surface-700 dark:hover:border-accent-600 dark:hover:bg-accent-900/20"
                >
                  <span className="mt-0.5 text-xl" role="img" aria-hidden="true">
                    {formatIcons[fmt]}
                  </span>
                  <div className="flex-1">
                    <span className="text-sm font-medium text-surface-800 dark:text-surface-200">
                      {IMPORT_FORMAT_LABELS[fmt]}
                    </span>
                    <p className="mt-0.5 text-xs text-surface-400 dark:text-surface-500">
                      {t(`import.formatDesc.${fmt}`)}
                    </p>
                  </div>
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    className="mt-1 h-4 w-4 shrink-0 text-surface-300 dark:text-surface-600"
                    fill="none"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                    strokeWidth={2}
                  >
                    <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
                  </svg>
                </button>
              ))}
            </div>
          </div>
        )}

        {step === 'select-file' && selectedFormat && (
          <div className="space-y-4">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setStep('select-format')}
                className="text-xs text-accent-500 hover:text-accent-600 dark:text-accent-400"
              >
                {t('import.selectFile.changeFormat')}
              </button>
            </div>
            <div className="rounded-lg border border-surface-200 bg-surface-50 p-6 text-center dark:border-surface-700 dark:bg-surface-800">
              <p className="mb-1 text-sm font-medium text-surface-700 dark:text-surface-300">
                {IMPORT_FORMAT_LABELS[selectedFormat]}
              </p>
              <p className="mb-4 text-xs text-surface-400">{t('import.selectFile.selectFile')}</p>
              <button
                type="button"
                onClick={handlePickFile}
                className="notion-button-primary inline-flex items-center gap-2 rounded-lg px-4 py-2 text-sm"
              >
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  className="h-4 w-4"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={2}
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M15.172 7l-6.586 6.586a2 2 0 102.828 2.828l6.414-6.586a4 4 0 00-5.656-5.656l-6.415 6.585a6 6 0 108.486 8.486L20.5 13"
                  />
                </svg>
                {t('import.selectFile.browseFiles')}
              </button>
            </div>
          </div>
        )}

        {step === 'enter-passphrase' && (
          <form onSubmit={handlePassphraseSubmit} className="space-y-4">
            <div className="rounded-lg border border-accent-200 bg-accent-50 p-3 text-xs text-accent-800 dark:border-accent-800 dark:bg-accent-900/20 dark:text-accent-200">
              <p className="font-semibold">{t('import.passphrase.title')}</p>
              <p className="mt-1 opacity-90">{t('import.passphrase.description')}</p>
            </div>

            {selectedFile && (
              <p className="truncate text-xs text-surface-500 dark:text-surface-400">
                {selectedFile.split(/[/\\]/).pop()}
              </p>
            )}

            <div className="space-y-1.5">
              <label
                htmlFor={passphraseInputId}
                className="text-xs font-medium text-surface-700 dark:text-surface-300"
              >
                {t('import.passphrase.label')}
              </label>
              <div className="relative">
                <input
                  id={passphraseInputId}
                  type={showImportPassphrase ? 'text' : 'password'}
                  value={importPassphrase}
                  onChange={(e) => {
                    setImportPassphrase(e.target.value);
                    setPassphraseError('');
                  }}
                  placeholder={t('import.passphrase.placeholder')}
                  autoFocus
                  autoComplete="current-password"
                  className="w-full rounded-lg border border-surface-300 bg-white px-3 py-2 pr-16 text-sm text-surface-900 outline-none focus:border-accent-500 dark:border-surface-600 dark:bg-surface-800 dark:text-surface-100"
                />
                <button
                  type="button"
                  onClick={() => setShowImportPassphrase((v) => !v)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded px-2 py-0.5 text-xs text-surface-500 hover:text-surface-700 dark:text-surface-400 dark:hover:text-surface-200"
                >
                  {t(showImportPassphrase ? 'export.passphrase.hide' : 'export.passphrase.show')}
                </button>
              </div>
            </div>

            {passphraseError && (
              <p className="text-xs text-danger-600 dark:text-danger-400" role="alert">
                {passphraseError}
              </p>
            )}

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  clearPassphraseState();
                  setStep('select-file');
                }}
                className="notion-button-ghost rounded-lg px-4 py-2 text-sm"
              >
                {t('import.error.cancel')}
              </button>
              <button type="submit" className="notion-button-primary rounded-lg px-4 py-2 text-sm">
                {t('import.passphrase.submit')}
              </button>
            </div>
          </form>
        )}

        {step === 'column-mapping' && selectedFormat === 'generic-csv' && (
          <ColumnMapper
            csvHeaders={csvHeaders}
            sampleRow={csvSampleRow}
            onConfirm={handleColumnMapping}
            onBack={handleBackToFileSelect}
          />
        )}

        {step === 'importing' && (
          <div className="flex flex-col items-center justify-center py-8">
            <svg
              className="mb-4 h-8 w-8 animate-spin text-accent-500"
              xmlns="http://www.w3.org/2000/svg"
              fill="none"
              viewBox="0 0 24 24"
            >
              <circle
                className="opacity-25"
                cx="12"
                cy="12"
                r="10"
                stroke="currentColor"
                strokeWidth="4"
              />
              <path
                className="opacity-75"
                fill="currentColor"
                d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
              />
            </svg>
            <p className="text-sm text-surface-500 dark:text-surface-400">
              {t('import.importing.readingFile')}
            </p>
          </div>
        )}

        {step === 'duplicate-preview' && parsedPayload && duplicateReport && (
          <DuplicatePreview
            payload={parsedPayload}
            report={duplicateReport}
            onConfirm={handleDuplicateConfirm}
            onBack={handleBackToParsing}
          />
        )}

        {step === 'committing' && (
          <div className="flex flex-col items-center justify-center py-8">
            <svg
              className="mb-4 h-8 w-8 animate-spin text-accent-500"
              xmlns="http://www.w3.org/2000/svg"
              fill="none"
              viewBox="0 0 24 24"
            >
              <circle
                className="opacity-25"
                cx="12"
                cy="12"
                r="10"
                stroke="currentColor"
                strokeWidth="4"
              />
              <path
                className="opacity-75"
                fill="currentColor"
                d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
              />
            </svg>
            <p className="text-sm text-surface-500 dark:text-surface-400">
              {t('import.committing.importingData')}
            </p>
          </div>
        )}

        {step === 'success' && (
          <div className="space-y-4">
            <div className="border-success-200 dark:border-success-800 dark:bg-success-900/20 flex flex-col items-center justify-center rounded-lg border bg-success-50 p-6">
              <svg
                xmlns="http://www.w3.org/2000/svg"
                className="mb-2 h-10 w-10 text-success-500"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2}
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"
                />
              </svg>
              <p className="text-success-700 dark:text-success-300 text-sm font-medium">
                {importResult.itemCount !== undefined
                  ? t('import.success.title', { count: importResult.itemCount })
                  : t('import.success.titleNoCount')}
              </p>
              {selectedFile && (
                <p className="mt-1 text-xs text-success-500">{selectedFile.split(/[/\\]/).pop()}</p>
              )}
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={handleClose}
                className="notion-button-ghost rounded-lg px-4 py-2 text-sm"
              >
                {t('import.success.done')}
              </button>
              <button
                type="button"
                onClick={handleTryAgain}
                className="notion-button-primary rounded-lg px-4 py-2 text-sm"
              >
                {t('import.success.importAnother')}
              </button>
            </div>
          </div>
        )}

        {step === 'error' && (
          <div className="space-y-4">
            <div className="border-danger-200 dark:border-danger-800 dark:bg-danger-900/20 flex flex-col items-center justify-center rounded-lg border bg-danger-50 p-6">
              <svg
                xmlns="http://www.w3.org/2000/svg"
                className="mb-2 h-10 w-10 text-danger-500"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2}
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
                />
              </svg>
              <p className="text-danger-700 dark:text-danger-300 text-sm font-medium">
                {t('import.error.title')}
              </p>
              <p className="mt-1 text-xs text-danger-500">{errorMessage}</p>
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={handleClose}
                className="notion-button-ghost rounded-lg px-4 py-2 text-sm"
              >
                {t('import.error.cancel')}
              </button>
              <button
                type="button"
                onClick={handleTryAgain}
                className="notion-button-primary rounded-lg px-4 py-2 text-sm"
              >
                {t('import.error.tryAgain')}
              </button>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
