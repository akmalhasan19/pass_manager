import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { PasswordHistoryEntryDecrypted } from '../../../shared/types';
import { useSecureClipboard } from '../../hooks/useSecureClipboard';
import { useTranslation } from '../../i18n/useTranslation';
import ConfirmDialog from '../ui/ConfirmDialog';

export interface PasswordHistoryDrawerProps {
  itemId: string;
  isOpen: boolean;
  onClose: () => void;
  /** Called after a successful restore so the parent can refresh the item. */
  onRestored?: () => void;
}

const MASKED_PASSWORD = '\u2022'.repeat(12);

function formatAbsoluteDate(ts: number): string {
  if (!ts) return '-';
  const d = new Date(ts);
  return d.toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatRelativeDate(
  ts: number,
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  const diffMs = Math.max(0, Date.now() - ts);
  const minutes = Math.floor(diffMs / 60000);
  if (minutes < 1) return t('passwordHistory.justNow');
  if (minutes < 60) return t('passwordHistory.minutesAgo', { minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t('passwordHistory.hoursAgo', { hours });
  const days = Math.floor(hours / 24);
  return t('passwordHistory.daysAgo', { days });
}

/**
 * Inline collapsible drawer listing an item's previous (encrypted-at-rest)
 * passwords. History is fetched on demand when the drawer opens — never
 * during normal item loads — and all decrypted entries are cleared from
 * state when the drawer closes, the item changes, or the component unmounts.
 */
export default function PasswordHistoryDrawer({
  itemId,
  isOpen,
  onClose,
  onRestored,
}: PasswordHistoryDrawerProps): React.ReactElement | null {
  const [entries, setEntries] = useState<PasswordHistoryEntryDecrypted[]>([]);
  const [visibleIds, setVisibleIds] = useState<Set<string>>(new Set());
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [restoreEntryId, setRestoreEntryId] = useState<string | null>(null);
  const [showClearConfirm, setShowClearConfirm] = useState(false);

  const { copySecure } = useSecureClipboard();
  const { t } = useTranslation();
  // Keep the latest translate function in a ref so the fetch effect does not
  // re-run on every render (useTranslation returns a new function per render).
  const tRef = useRef(t);
  tRef.current = t;

  useEffect(() => {
    if (!isOpen) return;

    let cancelled = false;
    setIsLoading(true);
    setError(null);

    window.electron.items
      .getPasswordHistory(itemId)
      .then((result) => {
        if (cancelled) return;
        if (result.success) {
          setEntries(result.data ?? []);
        } else {
          setError(tRef.current('passwordHistory.loadFailed'));
        }
      })
      .catch(() => {
        if (!cancelled) {
          setError(tRef.current('passwordHistory.loadFailed'));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoading(false);
        }
      });

    return () => {
      cancelled = true;
      // SECURITY: Clear decrypted history from state when the drawer closes,
      // the item changes, or the component unmounts.
      setEntries([]);
      setVisibleIds(new Set());
      setError(null);
    };
  }, [isOpen, itemId]);

  const toggleVisibility = useCallback((entryId: string) => {
    setVisibleIds((prev) => {
      const next = new Set(prev);
      if (next.has(entryId)) {
        next.delete(entryId);
      } else {
        next.add(entryId);
      }
      return next;
    });
  }, []);

  const handleRestoreConfirm = useCallback(async () => {
    if (!restoreEntryId) return;
    try {
      const result = await window.electron.items.restorePasswordHistory(itemId, restoreEntryId);
      if (!result.success) {
        setError(tRef.current('passwordHistory.restoreFailed'));
        return;
      }
      // SECURITY: Drop all decrypted history before closing/refreshing.
      setEntries([]);
      setVisibleIds(new Set());
      onRestored?.();
      onClose();
    } catch {
      setError(tRef.current('passwordHistory.restoreFailed'));
    }
  }, [itemId, restoreEntryId, onClose, onRestored]);

  const handleClearConfirm = useCallback(async () => {
    try {
      const result = await window.electron.items.clearPasswordHistory(itemId);
      if (!result.success) {
        setError(tRef.current('passwordHistory.clearFailed'));
        return;
      }
      setEntries([]);
      setVisibleIds(new Set());
    } catch {
      setError(tRef.current('passwordHistory.clearFailed'));
    }
  }, [itemId]);

  if (!isOpen) {
    return null;
  }

  return (
    <div className="mt-3 rounded-xl border border-surface-200 bg-surface-50 p-4 dark:border-surface-700 dark:bg-surface-800/50">
      <div className="mb-3 flex items-center justify-between">
        <h4 className="text-sm font-semibold text-surface-800 dark:text-surface-200">
          {t('passwordHistory.title')}
        </h4>
        <button
          type="button"
          className="text-xs text-surface-400 transition-colors hover:text-surface-600 dark:hover:text-surface-300"
          onClick={onClose}
          aria-label={t('item.cancel')}
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            className="h-4 w-4"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
            strokeWidth={2}
          >
            <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>
      </div>

      {isLoading ? (
        <p className="text-sm text-surface-400">{t('passwordHistory.loading')}</p>
      ) : error ? (
        <p className="text-sm text-danger-500">{error}</p>
      ) : entries.length === 0 ? (
        <p className="text-sm text-surface-400">{t('passwordHistory.empty')}</p>
      ) : (
        <>
          <ul className="space-y-2">
            {entries.map((entry) => {
              const isVisible = visibleIds.has(entry.id);
              return (
                <li
                  key={entry.id}
                  className="flex flex-wrap items-center gap-2 rounded-lg border border-surface-200/60 bg-white px-3 py-2 dark:border-surface-700 dark:bg-surface-800"
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-mono text-sm tracking-widest text-surface-800 dark:text-surface-200">
                      {isVisible ? entry.password : MASKED_PASSWORD}
                    </p>
                    <p className="mt-0.5 text-xs text-surface-400">
                      {formatRelativeDate(entry.changedAt, t)} •{' '}
                      {formatAbsoluteDate(entry.changedAt)}
                    </p>
                  </div>
                  <button
                    type="button"
                    className="text-primary text-xs font-medium hover:underline"
                    onClick={() => toggleVisibility(entry.id)}
                  >
                    {isVisible ? t('passwordHistory.hide') : t('passwordHistory.show')}
                  </button>
                  <button
                    type="button"
                    className="hover:text-primary p-1 text-surface-500 transition-colors dark:text-surface-400"
                    onClick={() => {
                      void copySecure(entry.password, 'password');
                    }}
                    aria-label={t('passwordHistory.copy')}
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
                        d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"
                      />
                    </svg>
                  </button>
                  <button
                    type="button"
                    className="text-primary text-xs font-medium hover:underline"
                    onClick={() => setRestoreEntryId(entry.id)}
                  >
                    {t('passwordHistory.restore')}
                  </button>
                </li>
              );
            })}
          </ul>

          <div className="mt-3 flex justify-end">
            <button
              type="button"
              className="text-xs font-medium text-danger-500 hover:underline"
              onClick={() => setShowClearConfirm(true)}
            >
              {t('passwordHistory.clearHistory')}
            </button>
          </div>
        </>
      )}

      <ConfirmDialog
        isOpen={restoreEntryId !== null}
        title={t('passwordHistory.restoreConfirmTitle')}
        message={t('passwordHistory.restoreConfirmMessage')}
        confirmLabel={t('passwordHistory.restore')}
        cancelLabel={t('item.cancel')}
        variant="primary"
        onConfirm={() => {
          void handleRestoreConfirm();
        }}
        onCancel={() => setRestoreEntryId(null)}
      />

      <ConfirmDialog
        isOpen={showClearConfirm}
        title={t('passwordHistory.clearConfirmTitle')}
        message={t('passwordHistory.clearConfirmMessage')}
        confirmLabel={t('passwordHistory.clearHistory')}
        cancelLabel={t('item.cancel')}
        variant="danger"
        onConfirm={() => {
          void handleClearConfirm();
        }}
        onCancel={() => setShowClearConfirm(false)}
      />
    </div>
  );
}
