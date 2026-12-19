import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import qrcode from 'qrcode';
import Modal from '../ui/Modal';
import { useTranslation } from '../../i18n/useTranslation';
import { useAuthStore } from '../../stores/authStore';
import { useSecureClipboard } from '../../hooks/useSecureClipboard';
import { BULK_OTP_EXPORT_CONFIG, OTP_DEFAULTS } from '../../../shared/constants';
import type {
  AuthenticatorItemSummary,
  BulkOtpExportBatch,
  BulkOtpExportSkippedEntry,
} from '../../../shared/types';

interface BulkOtpExportModalProps {
  isOpen: boolean;
  accounts: AuthenticatorItemSummary[];
  onClose: () => void;
}

/**
 * Bulk 2FA export modal (otpauth-migration:// QR batches).
 *
 * SECURITY: `masterPassword`, `batches` (containing raw otpauth-migration
 * URIs), and `qrDataUrls` live only in local React state. They are never
 * stored in Zustand, localStorage, disk, or logs, and are wiped on close,
 * unmount, or vault lock.
 */
export default function BulkOtpExportModal({
  isOpen,
  accounts,
  onClose,
}: BulkOtpExportModalProps): React.ReactElement {
  const { t } = useTranslation();
  const { copySecure } = useSecureClipboard();
  const authStatus = useAuthStore((state) => state.status);

  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [search, setSearch] = useState('');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [masterPassword, setMasterPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [retryAfterMs, setRetryAfterMs] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [batches, setBatches] = useState<BulkOtpExportBatch[]>([]);
  const [qrDataUrls, setQrDataUrls] = useState<string[]>([]);
  const [skipped, setSkipped] = useState<BulkOtpExportSkippedEntry[]>([]);
  const [activeBatch, setActiveBatch] = useState(0);
  const [isRevealed, setIsRevealed] = useState(false);
  const [copied, setCopied] = useState(false);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const wipeAll = useCallback(() => {
    // SECURITY: drop every secret-bearing reference before leaving scope.
    setStep(1);
    setSearch('');
    setSelectedIds(new Set());
    setMasterPassword('');
    setError(null);
    setRetryAfterMs(0);
    setSubmitting(false);
    setBatches([]);
    setQrDataUrls([]);
    setSkipped([]);
    setActiveBatch(0);
    setIsRevealed(false);
    setCopied(false);
    if (copiedTimerRef.current) {
      clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = null;
    }
  }, []);

  const handleClose = useCallback(() => {
    wipeAll();
    onClose();
  }, [onClose, wipeAll]);

  // Reset + default Select All each time the modal is opened.
  useEffect(() => {
    if (!isOpen) return;
    setStep(1);
    setSearch('');
    setMasterPassword('');
    setError(null);
    setRetryAfterMs(0);
    setSubmitting(false);
    setBatches([]);
    setQrDataUrls([]);
    setSkipped([]);
    setActiveBatch(0);
    setIsRevealed(false);
    setCopied(false);
    setSelectedIds(new Set(accounts.map((account) => account.itemId)));
  }, [isOpen, accounts]);

  // Auto-close and wipe when the vault locks (or status leaves unlocked).
  useEffect(() => {
    if (isOpen && authStatus !== 'unlocked') {
      wipeAll();
      onClose();
    }
  }, [isOpen, authStatus, wipeAll, onClose]);

  // Wipe on unmount.
  useEffect(() => {
    return () => {
      setMasterPassword('');
      setBatches([]);
      setQrDataUrls([]);
    };
  }, []);

  const throttled = retryAfterMs > 0;
  useEffect(() => {
    if (!throttled) return;
    const timer = setInterval(() => {
      setRetryAfterMs((prev) => (prev <= 1000 ? 0 : prev - 1000));
    }, 1000);
    return () => clearInterval(timer);
  }, [throttled]);

  const filteredAccounts = useMemo(() => {
    const needle = search.trim().toLowerCase();
    if (needle.length === 0) return accounts;
    return accounts.filter((account) =>
      [account.title, account.username, account.url, account.folderName].some((value) =>
        value.toLowerCase().includes(needle),
      ),
    );
  }, [accounts, search]);

  const selectedAccounts = useMemo(
    () => accounts.filter((account) => selectedIds.has(account.itemId)),
    [accounts, selectedIds],
  );

  const batchEstimate = Math.max(
    1,
    Math.ceil(selectedAccounts.length / BULK_OTP_EXPORT_CONFIG.ACCOUNTS_PER_QR_BATCH),
  );

  const nonStandardPeriodAccounts = useMemo(
    () => selectedAccounts.filter((account) => account.otpPeriod !== 30),
    [selectedAccounts],
  );

  const toggleAccount = useCallback((itemId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(itemId)) {
        next.delete(itemId);
      } else {
        next.add(itemId);
      }
      return next;
    });
  }, []);

  const allFilteredSelected =
    filteredAccounts.length > 0 &&
    filteredAccounts.every((account) => selectedIds.has(account.itemId));

  const toggleSelectAll = useCallback(() => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allFilteredSelected) {
        for (const account of filteredAccounts) next.delete(account.itemId);
      } else {
        for (const account of filteredAccounts) next.add(account.itemId);
      }
      return next;
    });
  }, [allFilteredSelected, filteredAccounts]);

  const handleGenerate = useCallback(async () => {
    if (submitting || selectedAccounts.length === 0) return;
    const password = masterPassword;
    if (!password) {
      setError(t('authenticator.bulkExport.errorPasswordRequired'));
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const result = await window.electron.otp.bulkExport({
        masterPassword: password,
        itemIds: selectedAccounts.map((account) => account.itemId),
      });

      if (!result?.success || !result.data) {
        if (result?.retryAfterMs && result.retryAfterMs > 0) {
          setRetryAfterMs(result.retryAfterMs);
        }
        setError(result?.error || t('authenticator.bulkExport.errorGeneric'));
        return;
      }

      const nextBatches = result.data.batches ?? [];
      if (nextBatches.length === 0) {
        setError(t('authenticator.bulkExport.errorNoBatches'));
        return;
      }

      const dataUrls = await Promise.all(
        nextBatches.map((batch) =>
          qrcode.toDataURL(batch.uri, {
            width: 280,
            margin: 2,
            errorCorrectionLevel: 'M',
          }),
        ),
      );

      setBatches(nextBatches);
      setQrDataUrls(dataUrls);
      setSkipped(result.data.skipped ?? []);
      setActiveBatch(0);
      setIsRevealed(false);
      setStep(3);
    } catch {
      setError(t('authenticator.bulkExport.errorGeneric'));
    } finally {
      // SECURITY: Wipe sensitive material before leaving scope.
      setMasterPassword('');
      setSubmitting(false);
    }
  }, [masterPassword, selectedAccounts, submitting, t]);

  const skippedIds = useMemo(() => new Set(skipped.map((entry) => entry.itemId)), [skipped]);

  const exportedAccounts = useMemo(
    () => selectedAccounts.filter((account) => !skippedIds.has(account.itemId)),
    [selectedAccounts, skippedIds],
  );

  const activeBatchLabels = useMemo(() => {
    const start = activeBatch * BULK_OTP_EXPORT_CONFIG.ACCOUNTS_PER_QR_BATCH;
    return exportedAccounts
      .slice(start, start + BULK_OTP_EXPORT_CONFIG.ACCOUNTS_PER_QR_BATCH)
      .map((account) => account.title || account.username || account.itemId);
  }, [activeBatch, exportedAccounts]);

  const currentBatch = batches[activeBatch];
  const currentDataUrl = qrDataUrls[activeBatch];

  const handleCopyUri = useCallback(async () => {
    if (!currentBatch) return;
    const ok = await copySecure(currentBatch.uri, 'other');
    if (!ok) return;
    setCopied(true);
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = setTimeout(() => {
      setCopied(false);
      copiedTimerRef.current = null;
    }, 2000);
  }, [copySecure, currentBatch]);

  const moveBatch = useCallback(
    (delta: number) => {
      setActiveBatch((prev) =>
        Math.min(Math.max(prev + delta, 0), Math.max(0, batches.length - 1)),
      );
      setIsRevealed(false);
      setCopied(false);
    },
    [batches.length],
  );

  const skipReasonLabel = (reason: BulkOtpExportSkippedEntry['reason']): string => {
    if (reason === 'non-standard-period') {
      return t('authenticator.bulkExport.skippedNonStandard');
    }
    if (reason === 'no-otp') return t('authenticator.bulkExport.skippedNoOtp');
    return t('authenticator.bulkExport.skippedOther');
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={handleClose}
      className="max-w-2xl"
      ariaLabel={t('authenticator.bulkExport.title')}
      closeOnOverlayClick={!submitting}
    >
      <div className="max-h-[85vh] overflow-y-auto p-6">
        <div className="mb-1 flex items-start justify-between">
          <h3 className="text-lg font-semibold text-surface-900 dark:text-surface-50">
            {t('authenticator.bulkExport.title')}
          </h3>
          <button
            type="button"
            onClick={handleClose}
            disabled={submitting}
            aria-label={t('authenticator.bulkExport.close')}
            className="rounded-lg p-1.5 text-surface-500 transition-colors hover:bg-surface-100 disabled:opacity-50 dark:hover:bg-surface-700"
          >
            ×
          </button>
        </div>
        <p className="mb-4 text-sm text-surface-500 dark:text-surface-400">
          {t('authenticator.bulkExport.description')}
        </p>

        {error && (
          <div
            role="alert"
            className="border-danger-200 dark:border-danger-900/30 dark:bg-danger-900/10 mb-4 rounded-lg border bg-danger-50 p-3"
          >
            <p className="text-xs text-danger-600 dark:text-danger-400">{error}</p>
            {throttled && (
              <p className="mt-1 text-xs font-medium text-danger-600 dark:text-danger-400">
                {t('authenticator.bulkExport.throttleCountdown', {
                  seconds: Math.ceil(retryAfterMs / 1000),
                })}
              </p>
            )}
          </div>
        )}

        {/* Step 1: Select accounts */}
        {step === 1 && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="flex items-center gap-2 text-xs font-medium text-surface-600 dark:text-surface-400">
                <input
                  type="checkbox"
                  checked={allFilteredSelected}
                  onChange={toggleSelectAll}
                  className="h-4 w-4 accent-accent-600"
                />
                {t('authenticator.bulkExport.selectAll')}
              </label>
              <span className="text-xs text-surface-500 dark:text-surface-400">
                {t('authenticator.bulkExport.selectedCount', {
                  selected: selectedAccounts.length,
                  total: accounts.length,
                })}
              </span>
            </div>

            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t('authenticator.bulkExport.searchPlaceholder')}
              aria-label={t('authenticator.bulkExport.searchPlaceholder')}
              className="w-full rounded-lg border border-surface-200 bg-white px-3 py-2 text-sm text-surface-800 outline-none focus:border-accent-500 dark:border-surface-700 dark:bg-surface-800 dark:text-surface-200"
            />

            <div
              className="rounded-lg bg-accent-50 px-3 py-2 text-xs font-medium text-accent-700 dark:bg-accent-900/20 dark:text-accent-300"
              data-testid="bulk-export-estimate"
            >
              {t('authenticator.bulkExport.qrEstimate', {
                accounts: selectedAccounts.length,
                batches: batchEstimate,
              })}
            </div>

            {nonStandardPeriodAccounts.length > 0 && (
              <div
                role="alert"
                className="border-warning-200 text-warning-700 dark:border-warning-800 dark:bg-warning-900/20 dark:text-warning-300 rounded-lg border bg-warning-50 px-3 py-2 text-xs"
              >
                {t('authenticator.bulkExport.nonStandardPeriodWarning')}
              </div>
            )}

            <div className="max-h-72 space-y-1.5 overflow-y-auto">
              {filteredAccounts.map((account) => {
                const isNonStandard = account.otpPeriod !== 30;
                return (
                  <label
                    key={account.itemId}
                    className="flex cursor-pointer items-start gap-3 rounded-xl border border-surface-200 bg-surface-50 p-3 dark:border-surface-700 dark:bg-surface-800/50"
                  >
                    <input
                      type="checkbox"
                      checked={selectedIds.has(account.itemId)}
                      onChange={() => toggleAccount(account.itemId)}
                      className="mt-1 h-4 w-4 shrink-0 accent-accent-600"
                    />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-semibold text-surface-800 dark:text-surface-200">
                        {account.title}
                      </p>
                      {account.username && (
                        <p className="truncate text-xs text-surface-500 dark:text-surface-400">
                          {account.username}
                        </p>
                      )}
                    </div>
                    {isNonStandard && (
                      <span className="bg-warning-100 text-warning-700 dark:bg-warning-900/30 dark:text-warning-300 shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium">
                        {t('authenticator.bulkExport.periodBadge', {
                          period: account.otpPeriod || OTP_DEFAULTS.PERIOD,
                        })}
                      </span>
                    )}
                  </label>
                );
              })}
            </div>

            <div className="flex items-center justify-between pt-2">
              <button
                type="button"
                onClick={handleClose}
                className="rounded-lg border border-surface-200 px-4 py-2 text-sm font-medium text-surface-600 transition-colors hover:bg-surface-100 dark:border-surface-600 dark:text-surface-300 dark:hover:bg-surface-700"
              >
                {t('authenticator.bulkExport.cancel')}
              </button>
              <button
                type="button"
                disabled={selectedAccounts.length === 0}
                onClick={() => setStep(2)}
                className="rounded-lg bg-accent-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-accent-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {t('authenticator.bulkExport.continueButton')}
              </button>
            </div>
          </div>
        )}

        {/* Step 2: Re-authenticate master password */}
        {step === 2 && (
          <div className="space-y-4">
            <div
              role="alert"
              className="border-danger-200 dark:border-danger-900/30 dark:bg-danger-900/10 rounded-lg border bg-danger-50 p-3"
            >
              <p className="text-xs font-semibold text-danger-600 dark:text-danger-400">
                {t('authenticator.bulkExport.securityWarningTitle')}
              </p>
              <p className="mt-1 text-xs text-danger-600 dark:text-danger-400">
                {t('authenticator.bulkExport.securityWarning')}
              </p>
            </div>

            <div className="space-y-2">
              <label
                htmlFor="bulk-export-master-password"
                className="block text-xs font-medium text-surface-600 dark:text-surface-400"
              >
                {t('authenticator.bulkExport.masterPasswordLabel')}
              </label>
              <input
                id="bulk-export-master-password"
                type="password"
                value={masterPassword}
                onChange={(e) => setMasterPassword(e.target.value)}
                placeholder={t('authenticator.bulkExport.masterPasswordPlaceholder')}
                autoComplete="current-password"
                disabled={submitting || throttled}
                className="w-full rounded-lg border border-surface-200 bg-white px-3 py-2 text-sm text-surface-800 outline-none focus:border-accent-500 disabled:opacity-50 dark:border-surface-700 dark:bg-surface-800 dark:text-surface-200"
              />
            </div>

            <div className="flex items-center justify-between pt-2">
              <button
                type="button"
                disabled={submitting}
                onClick={() => {
                  setError(null);
                  setStep(1);
                }}
                className="rounded-lg border border-surface-200 px-4 py-2 text-sm font-medium text-surface-600 transition-colors hover:bg-surface-100 disabled:opacity-50 dark:border-surface-600 dark:text-surface-300 dark:hover:bg-surface-700"
              >
                {t('authenticator.bulkExport.back')}
              </button>
              <button
                type="button"
                disabled={submitting || throttled || masterPassword.length === 0}
                onClick={() => void handleGenerate()}
                className="rounded-lg bg-accent-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-accent-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {submitting
                  ? t('authenticator.bulkExport.generating')
                  : t('authenticator.bulkExport.generateButton')}
              </button>
            </div>
          </div>
        )}

        {/* Step 3: Scan QR batches */}
        {step === 3 && currentBatch && (
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <p className="text-sm font-semibold text-surface-800 dark:text-surface-200">
                {t('authenticator.bulkExport.batchProgress', {
                  current: activeBatch + 1,
                  total: batches.length,
                })}
              </p>
              <span className="text-xs text-surface-500 dark:text-surface-400">
                {t('authenticator.bulkExport.batchAccountCount', {
                  count: currentBatch.accountCount,
                })}
              </span>
            </div>

            <div className="relative flex items-center justify-center">
              {currentDataUrl && (
                <>
                  <img
                    src={currentDataUrl}
                    alt={t('authenticator.bulkExport.qrAlt', {
                      current: activeBatch + 1,
                      total: batches.length,
                    })}
                    className={`h-64 w-64 rounded-lg bg-white p-2 transition-all duration-300 ${
                      !isRevealed ? 'blur-md' : ''
                    }`}
                  />
                  {!isRevealed && (
                    <div className="absolute inset-0 flex items-center justify-center">
                      <button
                        type="button"
                        onClick={() => setIsRevealed(true)}
                        className="bg-primary text-on-primary flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-medium transition-colors"
                      >
                        {t('authenticator.bulkExport.revealQr')}
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>

            <div className="rounded-lg border border-surface-200 bg-surface-50 p-3 dark:border-surface-700 dark:bg-surface-800/50">
              <p className="mb-1 text-xs font-medium text-surface-600 dark:text-surface-400">
                {t('authenticator.bulkExport.accountsInBatch')}
              </p>
              <ul className="flex flex-wrap gap-1.5">
                {activeBatchLabels.map((label, index) => (
                  <li
                    key={`${label}-${index}`}
                    className="rounded bg-surface-200 px-1.5 py-0.5 text-[11px] text-surface-700 dark:bg-surface-700 dark:text-surface-300"
                  >
                    {label}
                  </li>
                ))}
              </ul>
            </div>

            {skipped.length > 0 && (
              <div
                role="alert"
                className="border-warning-200 text-warning-700 dark:border-warning-800 dark:bg-warning-900/20 dark:text-warning-300 rounded-lg border bg-warning-50 px-3 py-2 text-xs"
              >
                <p className="font-medium">
                  {t('authenticator.bulkExport.skippedTitle', { count: skipped.length })}
                </p>
                <ul className="mt-1 space-y-0.5">
                  {skipped.map((entry, index) => (
                    <li key={`${entry.itemId}-${index}`}>
                      {entry.title || entry.itemId}: {skipReasonLabel(entry.reason)}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={activeBatch === 0}
                  onClick={() => moveBatch(-1)}
                  className="rounded-lg border border-surface-200 px-3 py-2 text-xs font-medium text-surface-600 transition-colors hover:bg-surface-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-surface-600 dark:text-surface-300 dark:hover:bg-surface-700"
                >
                  {t('authenticator.bulkExport.previous')}
                </button>
                <button
                  type="button"
                  disabled={activeBatch >= batches.length - 1}
                  onClick={() => moveBatch(1)}
                  className="rounded-lg border border-surface-200 px-3 py-2 text-xs font-medium text-surface-600 transition-colors hover:bg-surface-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-surface-600 dark:text-surface-300 dark:hover:bg-surface-700"
                >
                  {t('authenticator.bulkExport.next')}
                </button>
              </div>
              <button
                type="button"
                onClick={() => void handleCopyUri()}
                className="rounded-lg border border-surface-200 px-3 py-2 text-xs font-medium text-surface-600 transition-colors hover:bg-surface-100 dark:border-surface-600 dark:text-surface-300 dark:hover:bg-surface-700"
              >
                {copied
                  ? t('authenticator.bulkExport.copiedUri')
                  : t('authenticator.bulkExport.copyUri')}
              </button>
            </div>

            <div className="flex justify-end pt-2">
              <button
                type="button"
                onClick={handleClose}
                className="rounded-lg bg-accent-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-accent-700"
              >
                {t('authenticator.bulkExport.done')}
              </button>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
