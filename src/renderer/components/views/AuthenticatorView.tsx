import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import type { AuthenticatorItemSummary, BatchOtpCodeEntry } from '../../../shared/types';
import { useTranslation } from '../../i18n/useTranslation';
import { useSettingsStore } from '../../stores/settingsStore';
import { useSecureClipboard } from '../../hooks/useSecureClipboard';
import { otpTimerService } from '../../services/otpTimerService';
import BulkOtpImportModal from '../otp/BulkOtpImportModal';
import BulkOtpExportModal from '../otp/BulkOtpExportModal';

interface AuthenticatorViewProps {
  onSelectItem?: (id: string) => void;
}

const CIRCLE_RADIUS = 16;
const CIRCLE_STROKE = 3;
const CIRCLE_CIRCUMFERENCE = 2 * Math.PI * CIRCLE_RADIUS;
const LOW_TIME_THRESHOLD = 5;

/** Formats a TOTP code in space-separated groups of three digits (e.g. 123 456). */
export function formatOtpCode(code: string): string {
  return code.replace(/(\d{3})(?=\d)/g, '$1 ');
}

function accountInitial(account: AuthenticatorItemSummary): string {
  const source = account.title.trim() || account.username.trim() || '?';
  return source.charAt(0).toUpperCase();
}

export default function AuthenticatorView({
  onSelectItem,
}: AuthenticatorViewProps): React.ReactElement {
  const { t } = useTranslation();
  const { copySecure } = useSecureClipboard();
  const otpPrivacyMode = useSettingsStore((state) => state.settings.otpPrivacyMode);
  const updateSetting = useSettingsStore((state) => state.updateSetting);

  const [accounts, setAccounts] = useState<AuthenticatorItemSummary[]>([]);
  const [codes, setCodes] = useState<Record<string, BatchOtpCodeEntry>>({});
  const [isLoading, setIsLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [query, setQuery] = useState('');
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [revealedIds, setRevealedIds] = useState<Set<string>>(new Set());
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [clockDriftDetected, setClockDriftDetected] = useState(false);
  const [bulkImportOpen, setBulkImportOpen] = useState(false);
  const [bulkExportOpen, setBulkExportOpen] = useState(false);

  const codesRef = useRef<Record<string, BatchOtpCodeEntry>>({});
  const isRefreshingRef = useRef(false);
  const mountedRef = useRef(true);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  /**
   * Fetch TOTP codes for a subset of item IDs in a single IPC call.
   * The main process never returns the underlying secrets.
   */
  const fetchBatch = useCallback(async (itemIds: string[]) => {
    if (itemIds.length === 0) return;
    try {
      const result = await window.electron.otp.generateBatch(itemIds);
      if (!mountedRef.current) return;
      if (result?.success && Array.isArray(result.data)) {
        const next = { ...codesRef.current };
        for (const entry of result.data) {
          next[entry.itemId] = entry;
        }
        codesRef.current = next;
        setCodes(next);
      }
    } catch {
      // Best-effort refresh; the next timer tick retries expired accounts.
    }
  }, []);

  const loadAccounts = useCallback(async () => {
    setIsLoading(true);
    setLoadFailed(false);
    try {
      const result = await window.electron.otp.listConfigured();
      if (!mountedRef.current) return;
      if (!result?.success) {
        throw new Error(result?.error || 'Failed to load 2FA accounts');
      }
      const list = result.data ?? [];
      setAccounts(list);
      if (list.length > 0) {
        await fetchBatch(list.map((account) => account.itemId));
      }
    } catch {
      if (mountedRef.current) {
        setLoadFailed(true);
        setAccounts([]);
      }
    } finally {
      if (mountedRef.current) {
        setIsLoading(false);
      }
    }
  }, [fetchBatch]);

  useEffect(() => {
    mountedRef.current = true;
    void loadAccounts();
    return () => {
      mountedRef.current = false;
      if (copiedTimerRef.current) {
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    };
  }, [loadAccounts]);

  // Clock-drift check once on mount (non-blocking, best-effort).
  useEffect(() => {
    let cancelled = false;
    const check = window.electron.otp?.checkTimeSync;
    if (typeof check !== 'function') return;
    check()
      .then((result) => {
        if (!cancelled && result?.success && result.data?.driftDetected) {
          setClockDriftDetected(true);
        }
      })
      .catch(() => {
        // Clock drift check is non-critical.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Subscribe to the single global OTP timer. Decrement countdowns locally and
  // only call otp:generateBatch for accounts whose period has just expired.
  useEffect(() => {
    const handleTick = () => {
      const current = codesRef.current;
      const ids = Object.keys(current);
      if (ids.length === 0) return;

      const next: Record<string, BatchOtpCodeEntry> = {};
      const expired: string[] = [];
      for (const id of ids) {
        const entry = current[id];
        const remaining = Math.max(0, entry.remaining - 1);
        next[id] = { ...entry, remaining };
        if (remaining === 0) {
          expired.push(id);
        }
      }
      codesRef.current = next;
      setCodes(next);

      if (expired.length > 0 && !isRefreshingRef.current) {
        isRefreshingRef.current = true;
        void fetchBatch(expired).finally(() => {
          isRefreshingRef.current = false;
        });
      }
    };

    const unsubscribe = otpTimerService.subscribe(handleTick);
    return () => unsubscribe();
  }, [fetchBatch]);

  const filteredAccounts = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return accounts.filter((account) => {
      if (favoritesOnly && !account.isFavorite) return false;
      if (needle.length === 0) return true;
      return [account.title, account.username, account.url, account.folderName].some((value) =>
        value.toLowerCase().includes(needle),
      );
    });
  }, [accounts, query, favoritesOnly]);

  const handleToggleReveal = useCallback((itemId: string) => {
    setRevealedIds((prev) => {
      const next = new Set(prev);
      if (next.has(itemId)) {
        next.delete(itemId);
      } else {
        next.add(itemId);
      }
      return next;
    });
  }, []);

  const handleCopy = useCallback(
    async (itemId: string, code: string | undefined) => {
      if (!code) return;
      // SECURITY: copy through the secure clipboard service (auto-clear enforced).
      const copied = await copySecure(code, 'otp');
      if (!copied) return;
      setCopiedId(itemId);
      if (copiedTimerRef.current) {
        clearTimeout(copiedTimerRef.current);
      }
      copiedTimerRef.current = setTimeout(() => {
        setCopiedId((prev) => (prev === itemId ? null : prev));
        copiedTimerRef.current = null;
      }, 2000);
    },
    [copySecure],
  );

  const handlePrivacyToggle = useCallback(() => {
    void updateSetting('otpPrivacyMode', !otpPrivacyMode);
  }, [otpPrivacyMode, updateSetting]);

  if (isLoading) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="flex flex-col items-center gap-3">
          <div className="h-8 w-8 animate-spin rounded-full border-2 border-accent-500 border-t-transparent" />
          <p className="text-sm text-surface-400">{t('authenticator.loading')}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      {/* Header */}
      <div className="shrink-0 border-b border-surface-200 bg-white px-4 py-3 dark:border-surface-700 dark:bg-surface-850">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h1 className="text-base font-semibold text-surface-800 dark:text-surface-200">
              {t('authenticator.title')}
            </h1>
            <p className="text-xs text-surface-500 dark:text-surface-400">
              {t('authenticator.subtitle')}
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              aria-pressed={favoritesOnly}
              className={`rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ${
                favoritesOnly
                  ? 'border-accent-500 bg-accent-50 text-accent-700 dark:bg-accent-900/30 dark:text-accent-300'
                  : 'border-surface-200 text-surface-600 hover:bg-surface-100 dark:border-surface-600 dark:text-surface-300 dark:hover:bg-surface-700'
              }`}
              onClick={() => setFavoritesOnly((prev) => !prev)}
            >
              {t('authenticator.favoritesOnly')}
            </button>
            <button
              type="button"
              aria-pressed={otpPrivacyMode}
              className={`rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ${
                otpPrivacyMode
                  ? 'border-accent-500 bg-accent-50 text-accent-700 dark:bg-accent-900/30 dark:text-accent-300'
                  : 'border-surface-200 text-surface-600 hover:bg-surface-100 dark:border-surface-600 dark:text-surface-300 dark:hover:bg-surface-700'
              }`}
              onClick={handlePrivacyToggle}
            >
              {t('authenticator.privacyMode')}
            </button>
            <button
              type="button"
              onClick={() => setBulkImportOpen(true)}
              className="rounded-full border border-accent-500 bg-accent-50 px-2.5 py-1 text-xs font-medium text-accent-700 transition-colors hover:bg-accent-100 dark:bg-accent-900/30 dark:text-accent-300 dark:hover:bg-accent-900/50"
            >
              {t('otp.bulkImport.openButton')}
            </button>
            <button
              type="button"
              disabled={accounts.length === 0}
              onClick={() => setBulkExportOpen(true)}
              className="rounded-full border border-accent-500 bg-accent-50 px-2.5 py-1 text-xs font-medium text-accent-700 transition-colors hover:bg-accent-100 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-accent-900/30 dark:text-accent-300 dark:hover:bg-accent-900/50"
            >
              {t('authenticator.bulkExport.openButton')}
            </button>
          </div>
        </div>

        <div className="relative">
          <svg
            xmlns="http://www.w3.org/2000/svg"
            className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-surface-400"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
            strokeWidth={2}
            aria-hidden="true"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"
            />
          </svg>
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('authenticator.searchPlaceholder')}
            aria-label={t('authenticator.searchPlaceholder')}
            className="w-full rounded-lg border border-surface-200 bg-white py-1.5 pl-8 pr-3 text-sm text-surface-800 outline-none focus:border-accent-500 dark:border-surface-700 dark:bg-surface-850 dark:text-surface-200"
          />
        </div>

        {clockDriftDetected && (
          <div
            role="alert"
            className="border-warning-200 text-warning-700 dark:border-warning-800 dark:bg-warning-900/20 dark:text-warning-300 mt-3 flex items-start gap-2 rounded-lg border bg-warning-50 px-3 py-2 text-xs"
          >
            <div>
              <p className="font-medium">{t('otp.clockDriftTitle')}</p>
              <p className="mt-0.5">{t('otp.clockDriftWarning')}</p>
            </div>
          </div>
        )}
      </div>

      {/* Content */}
      <div className="notion-scrollbar flex-1 overflow-y-auto">
        {loadFailed ? (
          <div className="notion-empty-state h-full">
            <div className="notion-empty-state-icon">⚠️</div>
            <p className="notion-empty-state-title">{t('authenticator.loadFailed')}</p>
          </div>
        ) : accounts.length === 0 ? (
          <div className="notion-empty-state h-full" data-testid="authenticator-empty-state">
            <div className="notion-empty-state-icon">🛡️</div>
            <p className="notion-empty-state-title">{t('authenticator.emptyTitle')}</p>
            <p className="notion-empty-state-description">{t('authenticator.emptyDescription')}</p>
          </div>
        ) : filteredAccounts.length === 0 ? (
          <div className="notion-empty-state h-full">
            <div className="notion-empty-state-icon">🔍</div>
            <p className="notion-empty-state-title">{t('authenticator.noResults')}</p>
          </div>
        ) : (
          <div className="space-y-2 p-4">
            <p className="text-xs text-surface-500 dark:text-surface-400">
              {t('authenticator.showingCount', {
                shown: filteredAccounts.length,
                total: accounts.length,
              })}
            </p>
            {filteredAccounts.map((account) => {
              const entry = codes[account.itemId];
              const remaining = entry ? entry.remaining : account.otpPeriod;
              const period = entry?.period ?? account.otpPeriod;
              const progress = period > 0 ? Math.min(1, Math.max(0, remaining / period)) : 0;
              const dashOffset = CIRCLE_CIRCUMFERENCE * (1 - progress);
              const isLowTime = entry !== undefined && remaining <= LOW_TIME_THRESHOLD;
              const isRevealed = revealedIds.has(account.itemId);
              const shouldBlur = otpPrivacyMode && !isRevealed;
              const formattedCode = entry ? formatOtpCode(entry.code) : '······';
              const displayCode = shouldBlur ? '••••••' : formattedCode;
              const isCopied = copiedId === account.itemId;

              return (
                <div
                  key={account.itemId}
                  data-testid={`authenticator-card-${account.itemId}`}
                  className="flex items-center gap-4 rounded-2xl border border-surface-200/60 bg-surface-50 p-4 dark:border-surface-700 dark:bg-surface-800/50"
                >
                  {/* Circular countdown ring */}
                  <div className="relative h-12 w-12 shrink-0">
                    <svg
                      className="h-12 w-12 -rotate-90"
                      viewBox={`0 0 ${CIRCLE_RADIUS * 2 + CIRCLE_STROKE * 2} ${CIRCLE_RADIUS * 2 + CIRCLE_STROKE * 2}`}
                      aria-hidden="true"
                    >
                      <circle
                        cx={CIRCLE_RADIUS + CIRCLE_STROKE}
                        cy={CIRCLE_RADIUS + CIRCLE_STROKE}
                        r={CIRCLE_RADIUS}
                        fill="none"
                        stroke="currentColor"
                        strokeWidth={CIRCLE_STROKE}
                        className="text-surface-200 dark:text-surface-700"
                      />
                      <circle
                        cx={CIRCLE_RADIUS + CIRCLE_STROKE}
                        cy={CIRCLE_RADIUS + CIRCLE_STROKE}
                        r={CIRCLE_RADIUS}
                        fill="none"
                        stroke="currentColor"
                        strokeWidth={CIRCLE_STROKE}
                        strokeLinecap="round"
                        strokeDasharray={CIRCLE_CIRCUMFERENCE}
                        strokeDashoffset={dashOffset}
                        className={`transition-none ${
                          isLowTime ? 'text-danger-500' : 'text-accent-500'
                        }`}
                      />
                    </svg>
                    <span
                      role="timer"
                      aria-live={isLowTime ? 'polite' : 'off'}
                      aria-atomic="true"
                      className={`absolute inset-0 flex items-center justify-center text-[10px] font-bold ${
                        isLowTime ? 'text-danger-500' : 'text-surface-500 dark:text-surface-400'
                      }`}
                    >
                      {entry ? remaining : '--'}
                    </span>
                  </div>

                  {/* Account info + code */}
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="shrink-0 text-base leading-none" aria-hidden="true">
                        {account.emoji ?? accountInitial(account)}
                      </span>
                      <p className="truncate text-sm font-semibold text-surface-800 dark:text-surface-200">
                        {account.title}
                      </p>
                      {account.isFavorite && (
                        <span
                          className="shrink-0 text-amber-500"
                          aria-label={t('sidebar.favorites')}
                        >
                          ★
                        </span>
                      )}
                    </div>
                    {(account.username || account.folderName) && (
                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-surface-500 dark:text-surface-400">
                        {account.username && <span className="truncate">{account.username}</span>}
                        {account.folderName && (
                          <span className="rounded bg-surface-200 px-1.5 py-0.5 text-[10px] font-medium text-surface-600 dark:bg-surface-700 dark:text-surface-300">
                            {account.folderName}
                          </span>
                        )}
                      </div>
                    )}
                    <button
                      type="button"
                      onClick={() => handleToggleReveal(account.itemId)}
                      disabled={!otpPrivacyMode}
                      aria-label={
                        otpPrivacyMode
                          ? isRevealed
                            ? t('authenticator.hide')
                            : t('authenticator.reveal')
                          : t('authenticator.codeAreaAria', { title: account.title })
                      }
                      className={`mt-2 font-mono text-2xl font-semibold tracking-widest text-surface-900 transition-all duration-300 dark:text-surface-50 ${
                        shouldBlur ? 'select-none blur-sm' : ''
                      } ${otpPrivacyMode ? 'cursor-pointer' : 'cursor-default'}`}
                    >
                      {displayCode}
                    </button>
                    {shouldBlur && (
                      <p className="text-[11px] text-surface-400">{t('authenticator.blurHint')}</p>
                    )}
                  </div>

                  {/* Actions */}
                  <div className="flex shrink-0 flex-col items-stretch gap-1.5">
                    <button
                      type="button"
                      onClick={() => void handleCopy(account.itemId, entry?.code)}
                      disabled={shouldBlur || !entry?.code}
                      aria-label={t('authenticator.copyAria', { title: account.title })}
                      className="rounded-lg bg-accent-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-accent-700 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {isCopied ? t('authenticator.copied') : t('authenticator.copy')}
                    </button>
                    <button
                      type="button"
                      onClick={() => onSelectItem?.(account.itemId)}
                      className="rounded-lg border border-surface-200 px-3 py-1.5 text-xs font-medium text-surface-600 transition-colors hover:bg-surface-100 dark:border-surface-600 dark:text-surface-300 dark:hover:bg-surface-700"
                    >
                      {t('authenticator.openItem')}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <BulkOtpImportModal
        isOpen={bulkImportOpen}
        onClose={() => setBulkImportOpen(false)}
        onImported={() => void loadAccounts()}
      />

      <BulkOtpExportModal
        isOpen={bulkExportOpen}
        accounts={accounts}
        onClose={() => setBulkExportOpen(false)}
      />
    </div>
  );
}
