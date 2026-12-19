import React, { useState, useCallback, useEffect, useRef, useId } from 'react';
import Modal from '../ui/Modal';
import { useToast } from '../../hooks/useToast';
import { useTranslation } from '../../i18n/useTranslation';
import { renderRichText } from '../../utils/richText';
import { EXPORT_V2 } from '../../../shared/constants';
import { generatePassphrase } from '../../../shared/passwordGenerator';
import type { ExportScope } from '../../../shared/types';
import {
  evaluateStrength,
  getStrengthBarColor,
  getStrengthTextColor,
  STRENGTH_I18N_KEYS,
} from '../../utils/passwordStrength';

type ExportFormat = 'encrypted-json' | 'json-plain' | 'csv';

type DialogStep = 'select-format' | 'passphrase' | 'warning' | 'exporting' | 'success' | 'error';

interface ExportDialogProps {
  isOpen: boolean;
  onClose: () => void;
  activeVaultName?: string | null;
  scope?: ExportScope;
  scopeLabel?: string;
  lockedFormat?: ExportFormat;
}

export default function ExportDialog({
  isOpen,
  onClose,
  activeVaultName,
  scope,
  scopeLabel,
  lockedFormat,
}: ExportDialogProps): React.ReactElement {
  const { t } = useTranslation();
  const [selectedFormat, setSelectedFormat] = useState<ExportFormat>(
    lockedFormat ?? 'encrypted-json',
  );
  const [step, setStep] = useState<DialogStep>(
    lockedFormat === 'encrypted-json' ? 'passphrase' : 'select-format',
  );
  const [errorMessage, setErrorMessage] = useState('');
  const [exportedFilePath, setExportedFilePath] = useState('');
  const [progress, setProgress] = useState({ percent: 0, phase: 'preparing' });
  const [exportPassphrase, setExportPassphrase] = useState('');
  const [confirmPassphrase, setConfirmPassphrase] = useState('');
  const [showPassphrase, setShowPassphrase] = useState(false);
  const [passphraseError, setPassphraseError] = useState('');
  const passphraseInputId = useId();
  const confirmPassphraseInputId = useId();
  const cleanupRef = useRef<(() => void) | null>(null);
  const { showSuccess, showError } = useToast();

  const clearPassphraseState = useCallback(() => {
    setExportPassphrase('');
    setConfirmPassphrase('');
    setShowPassphrase(false);
    setPassphraseError('');
  }, []);

  const resetDialog = useCallback(() => {
    setSelectedFormat(lockedFormat ?? 'encrypted-json');
    setStep(lockedFormat === 'encrypted-json' ? 'passphrase' : 'select-format');
    setErrorMessage('');
    setExportedFilePath('');
    setProgress({ percent: 0, phase: 'preparing' });
    clearPassphraseState();
    if (cleanupRef.current) {
      cleanupRef.current();
      cleanupRef.current = null;
    }
  }, [clearPassphraseState, lockedFormat]);

  const handleClose = useCallback(() => {
    resetDialog();
    onClose();
  }, [onClose, resetDialog]);

  useEffect(() => {
    return () => {
      // SECURITY: Clear transient export passphrase state on unmount
      setExportPassphrase('');
      setConfirmPassphrase('');
      if (cleanupRef.current) {
        cleanupRef.current();
        cleanupRef.current = null;
      }
    };
  }, []);

  const handleFormatSelect = useCallback((format: ExportFormat) => {
    setSelectedFormat(format);
    if (format === 'encrypted-json') {
      setPassphraseError('');
      setStep('passphrase');
    } else {
      setStep('warning');
    }
  }, []);

  const handleGeneratePassphrase = useCallback(() => {
    const result = generatePassphrase();
    setExportPassphrase(result.value);
    setConfirmPassphrase(result.value);
    setShowPassphrase(true);
    setPassphraseError('');
  }, []);

  const handleConfirmWarning = useCallback(() => {
    setStep('exporting');
    performExport(selectedFormat);
  }, [selectedFormat]); // eslint-disable-line react-hooks/exhaustive-deps -- performExport is defined below with stable deps

  const handleBackToFormat = useCallback(() => {
    clearPassphraseState();
    setStep('select-format');
  }, [clearPassphraseState]);

  const performExport = useCallback(
    async (format: ExportFormat, passphrase?: string) => {
      try {
        setProgress({ percent: 0, phase: 'preparing' });

        window.electron.export.onProgress((p) => {
          setProgress(p);
        });

        const result = await window.electron.export.exportData(format, passphrase, scope);

        if (cleanupRef.current) {
          cleanupRef.current();
          cleanupRef.current = null;
        }

        if (!result.success) {
          setErrorMessage(result.error ?? t('export.error.unknown'));
          setStep('error');
          showError(result.error ?? t('export.error.unknown'));
          return;
        }

        setExportedFilePath(result.data.filePath);
        setStep('success');
        showSuccess(t('export.toast.success', { path: result.data.filePath }));
      } catch (err) {
        if (cleanupRef.current) {
          cleanupRef.current();
          cleanupRef.current = null;
        }
        const msg = err instanceof Error ? err.message : t('export.error.unknown');
        setErrorMessage(msg);
        setStep('error');
        showError(msg);
      }
    },
    [showSuccess, showError, t, scope],
  );

  const handlePassphraseSubmit = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();
      if (exportPassphrase.length < EXPORT_V2.MIN_PASSPHRASE_LENGTH) {
        setPassphraseError(
          t('export.passphrase.error.tooShort', { min: EXPORT_V2.MIN_PASSPHRASE_LENGTH }),
        );
        return;
      }
      if (exportPassphrase !== confirmPassphrase) {
        setPassphraseError(t('export.passphrase.error.mismatch'));
        return;
      }
      const passphraseToUse = exportPassphrase;
      // SECURITY: Clear passphrase state immediately upon submit
      clearPassphraseState();
      setStep('exporting');
      void performExport('encrypted-json', passphraseToUse);
    },
    [exportPassphrase, confirmPassphrase, clearPassphraseState, performExport, t],
  );

  const passphraseStrength = evaluateStrength(exportPassphrase);

  const handleExportAnother = useCallback(() => {
    resetDialog();
  }, [resetDialog]);

  const formatOptions: Array<{
    value: ExportFormat;
    labelKey: string;
    descKey: string;
    icon: string;
  }> = [
    {
      value: 'encrypted-json',
      labelKey: 'export.format.encrypted-json.label',
      descKey: 'export.format.encrypted-json.description',
      icon: '\u{1F512}',
    },
    {
      value: 'json-plain',
      labelKey: 'export.format.json-plain.label',
      descKey: 'export.format.json-plain.description',
      icon: '\u{1F4C4}',
    },
    {
      value: 'csv',
      labelKey: 'export.format.csv.label',
      descKey: 'export.format.csv.description',
      icon: '\u{1F4CA}',
    },
  ];

  return (
    <Modal
      isOpen={isOpen}
      onClose={handleClose}
      className="max-w-lg"
      ariaLabel={t('export.dialog.ariaLabel')}
      closeOnOverlayClick={step !== 'exporting'}
    >
      <div className="p-6">
        <div className="mb-6 flex items-center justify-between">
          <div>
            <h2 className="text-lg font-semibold text-surface-900 dark:text-surface-50">
              {t('export.dialog.title')}
            </h2>
            {activeVaultName && (
              <p className="mt-0.5 text-xs text-surface-400 dark:text-surface-500">
                {t('export.dialog.sourceVault', { vaultName: activeVaultName })}
              </p>
            )}
            {scopeLabel && (
              <p className="mt-1.5 inline-flex items-center rounded-full bg-accent-50 px-2.5 py-0.5 text-xs font-medium text-accent-700 dark:bg-accent-900/20 dark:text-accent-300">
                {scopeLabel}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={handleClose}
            className="rounded p-1 text-surface-400 transition-colors hover:text-surface-600 dark:hover:text-surface-300"
            aria-label={t('export.dialog.ariaLabelClose')}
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
              {t('export.selectFormat.title')}
            </p>
            <div className="grid gap-2">
              {formatOptions.map((fmt) => (
                <button
                  key={fmt.value}
                  type="button"
                  onClick={() => handleFormatSelect(fmt.value)}
                  className={`flex items-start gap-3 rounded-lg border p-3 text-left transition-all hover:border-accent-400 hover:bg-accent-50 dark:border-surface-700 dark:hover:border-accent-600 dark:hover:bg-accent-900/20 ${
                    selectedFormat === fmt.value
                      ? 'border-accent-400 bg-accent-50 dark:border-accent-600 dark:bg-accent-900/20'
                      : 'border-surface-200'
                  }`}
                >
                  <span className="mt-0.5 text-xl" role="img" aria-hidden="true">
                    {fmt.icon}
                  </span>
                  <div className="flex-1">
                    <span className="text-sm font-medium text-surface-800 dark:text-surface-200">
                      {t(fmt.labelKey)}
                    </span>
                    <p className="mt-0.5 text-xs text-surface-400 dark:text-surface-500">
                      {t(fmt.descKey)}
                    </p>
                  </div>
                  {selectedFormat === fmt.value && (
                    <svg
                      xmlns="http://www.w3.org/2000/svg"
                      className="mt-1 h-4 w-4 shrink-0 text-accent-500"
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                      strokeWidth={2}
                    >
                      <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                    </svg>
                  )}
                </button>
              ))}
            </div>
          </div>
        )}

        {step === 'passphrase' && (
          <form onSubmit={handlePassphraseSubmit} className="space-y-4">
            <div className="rounded-lg border border-accent-200 bg-accent-50 p-3 text-xs text-accent-800 dark:border-accent-800 dark:bg-accent-900/20 dark:text-accent-200">
              <p className="font-semibold">{t('export.passphrase.title')}</p>
              <p className="mt-1 opacity-90">{t('export.passphrase.description')}</p>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label
                  htmlFor={passphraseInputId}
                  className="text-xs font-medium text-surface-700 dark:text-surface-300"
                >
                  {t('export.passphrase.label')}
                </label>
                <button
                  type="button"
                  onClick={handleGeneratePassphrase}
                  className="text-xs font-medium text-accent-600 hover:text-accent-700 dark:text-accent-400"
                >
                  {t('export.passphrase.generate')}
                </button>
              </div>
              <div className="relative">
                <input
                  id={passphraseInputId}
                  type={showPassphrase ? 'text' : 'password'}
                  value={exportPassphrase}
                  onChange={(e) => {
                    setExportPassphrase(e.target.value);
                    setPassphraseError('');
                  }}
                  placeholder={t('export.passphrase.placeholder', {
                    min: EXPORT_V2.MIN_PASSPHRASE_LENGTH,
                  })}
                  autoFocus
                  autoComplete="new-password"
                  className="w-full rounded-lg border border-surface-300 bg-white px-3 py-2 pr-16 text-sm text-surface-900 outline-none focus:border-accent-500 dark:border-surface-600 dark:bg-surface-800 dark:text-surface-100"
                />
                <button
                  type="button"
                  onClick={() => setShowPassphrase((v) => !v)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded px-2 py-0.5 text-xs text-surface-500 hover:text-surface-700 dark:text-surface-400 dark:hover:text-surface-200"
                  aria-label={t(
                    showPassphrase ? 'export.passphrase.hide' : 'export.passphrase.show',
                  )}
                >
                  {t(showPassphrase ? 'export.passphrase.hide' : 'export.passphrase.show')}
                </button>
              </div>

              {exportPassphrase.length > 0 && (
                <div className="space-y-1 pt-1">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-surface-500 dark:text-surface-400">
                      {t('export.passphrase.strengthLabel')}
                    </span>
                    <span
                      className={`font-medium ${getStrengthTextColor(passphraseStrength.score)}`}
                    >
                      {t(STRENGTH_I18N_KEYS[passphraseStrength.score])}
                    </span>
                  </div>
                  <div className="flex gap-1">
                    {[0, 1, 2, 3, 4].map((i) => (
                      <div
                        key={i}
                        className={`h-1 flex-1 rounded-full transition-all duration-300 ${
                          i <= passphraseStrength.score
                            ? getStrengthBarColor(passphraseStrength.score)
                            : 'bg-surface-200 dark:bg-surface-700'
                        }`}
                      />
                    ))}
                  </div>
                </div>
              )}
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor={confirmPassphraseInputId}
                className="text-xs font-medium text-surface-700 dark:text-surface-300"
              >
                {t('export.passphrase.confirmLabel')}
              </label>
              <input
                id={confirmPassphraseInputId}
                type={showPassphrase ? 'text' : 'password'}
                value={confirmPassphrase}
                onChange={(e) => {
                  setConfirmPassphrase(e.target.value);
                  setPassphraseError('');
                }}
                placeholder={t('export.passphrase.confirmPlaceholder')}
                autoComplete="new-password"
                className="w-full rounded-lg border border-surface-300 bg-white px-3 py-2 text-sm text-surface-900 outline-none focus:border-accent-500 dark:border-surface-600 dark:bg-surface-800 dark:text-surface-100"
              />
            </div>

            {passphraseError && (
              <p className="text-xs text-danger-600 dark:text-danger-400" role="alert">
                {passphraseError}
              </p>
            )}

            <div className="flex justify-end gap-2">
              {lockedFormat !== 'encrypted-json' && (
                <button
                  type="button"
                  onClick={handleBackToFormat}
                  className="notion-button-ghost rounded-lg px-4 py-2 text-sm"
                >
                  {t('export.warning.cancel')}
                </button>
              )}
              <button type="submit" className="notion-button-primary rounded-lg px-4 py-2 text-sm">
                {t('export.passphrase.submit')}
              </button>
            </div>
          </form>
        )}

        {step === 'warning' && (
          <div className="space-y-4">
            <div className="border-warning-300 dark:border-warning-700 dark:bg-warning-900/20 rounded-lg border bg-warning-50 p-4">
              <div className="flex items-start gap-3">
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  className="mt-0.5 h-6 w-6 shrink-0 text-warning-500"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={2}
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"
                  />
                </svg>
                <div>
                  <h3 className="text-warning-700 dark:text-warning-300 text-sm font-semibold">
                    {t('export.warning.title')}
                  </h3>
                  <p className="mt-1 text-xs text-warning-600 dark:text-warning-400">
                    {renderRichText(
                      activeVaultName
                        ? t('export.warning.bodyWithVault', { vaultName: activeVaultName })
                        : t('export.warning.body'),
                    )}
                  </p>
                  <ul className="mt-2 list-inside list-disc text-xs text-warning-600 dark:text-warning-400">
                    <li>{t('export.warning.list.share')}</li>
                    <li>{t('export.warning.list.delete')}</li>
                    <li>{t('export.warning.list.encrypted')}</li>
                  </ul>
                </div>
              </div>
            </div>

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={handleBackToFormat}
                className="notion-button-ghost rounded-lg px-4 py-2 text-sm"
              >
                {t('export.warning.cancel')}
              </button>
              <button
                type="button"
                onClick={handleConfirmWarning}
                className="notion-button-danger rounded-lg px-4 py-2 text-sm"
              >
                {t('export.warning.confirm')}
              </button>
            </div>
          </div>
        )}

        {step === 'exporting' && (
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
            <p className="mb-3 text-sm text-surface-500 dark:text-surface-400">
              {t(`export.phase.${progress.phase}` as string) || t('export.phase.default')}
            </p>
            <div className="w-full max-w-xs">
              <div className="mb-1 flex items-center justify-between">
                <span className="text-xs text-surface-400 dark:text-surface-500">
                  {t('export.progress.label')}
                </span>
                <span className="text-xs font-medium text-accent-500">{progress.percent}%</span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-surface-200 dark:bg-surface-700">
                <div
                  className="h-full rounded-full bg-accent-500 transition-all duration-300 ease-out"
                  style={{ width: `${progress.percent}%` }}
                />
              </div>
            </div>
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
                {t('export.success.title')}
              </p>
              {exportedFilePath && (
                <p
                  className="mt-1 max-w-full truncate text-xs text-success-500"
                  title={exportedFilePath}
                >
                  {exportedFilePath.split(/[/\\]/).pop()}
                </p>
              )}
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={handleClose}
                className="notion-button-ghost rounded-lg px-4 py-2 text-sm"
              >
                {t('export.success.done')}
              </button>
              <button
                type="button"
                onClick={handleExportAnother}
                className="notion-button-primary rounded-lg px-4 py-2 text-sm"
              >
                {t('export.success.exportAnother')}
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
                {t('export.error.title')}
              </p>
              <p className="mt-1 text-xs text-danger-500">{errorMessage}</p>
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={handleClose}
                className="notion-button-ghost rounded-lg px-4 py-2 text-sm"
              >
                {t('export.error.cancel')}
              </button>
              <button
                type="button"
                onClick={handleExportAnother}
                className="notion-button-primary rounded-lg px-4 py-2 text-sm"
              >
                {t('export.error.tryAgain')}
              </button>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
