import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import type { TrashEntryView } from '../../../shared/types';
import { useTranslation } from '../../i18n/useTranslation';
import { useToast } from '../../hooks/useToast';
import { useSettingsStore } from '../../stores/settingsStore';

const DAY_MS = 24 * 60 * 60 * 1000;

interface TrashViewProps {
  onRestored?: () => void | Promise<void>;
}

function getDaysRemaining(deletedAt: number, retentionDays: number): number | null {
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
    return null;
  }
  const expiresAt = deletedAt + retentionDays * DAY_MS;
  return Math.max(0, Math.ceil((expiresAt - Date.now()) / DAY_MS));
}

export default function TrashView({ onRestored }: TrashViewProps): React.ReactElement {
  const { t } = useTranslation();
  const tRef = useRef(t);
  tRef.current = t;
  const { showSuccess, showError } = useToast();
  const trashAutoPurgeDays = useSettingsStore((state) => state.settings.trashAutoPurgeDays);

  const [entries, setEntries] = useState<TrashEntryView[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isRestoring, setIsRestoring] = useState<string | null>(null);
  const [isDeleting, setIsDeleting] = useState<string | null>(null);
  const [isEmptying, setIsEmptying] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [confirmEmpty, setConfirmEmpty] = useState(false);

  const formatDeletedAt = useCallback(
    (ts: number): string => {
      if (!ts) return '-';
      const diffMs = Date.now() - ts;
      const diffMinutes = Math.floor(diffMs / (1000 * 60));
      const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
      const diffDays = Math.floor(diffMs / DAY_MS);

      if (diffMinutes < 1) return t('trash.justNow');
      if (diffMinutes < 60) return t('trash.minutesAgo', { count: diffMinutes });
      if (diffHours < 24) return t('trash.hoursAgo', { count: diffHours });
      if (diffDays < 7) return t('trash.daysAgo', { count: diffDays });

      return new Date(ts).toLocaleDateString(undefined, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    },
    [t],
  );

  const loadTrash = useCallback(async () => {
    setIsLoading(true);
    try {
      const result = await window.electron.trash.get();
      if (!result.success) throw new Error(result.error || tRef.current('trash.loadFailed'));
      setEntries(result.data || []);
    } catch {
      setEntries([]);
      showError(tRef.current('trash.loadFailed'));
    } finally {
      setIsLoading(false);
    }
  }, [showError]);

  useEffect(() => {
    void loadTrash();
  }, [loadTrash]);

  const handleRestore = useCallback(
    async (entry: TrashEntryView) => {
      setIsRestoring(entry.id);
      try {
        const result = await window.electron.trash.restore(entry.originalId, entry.originalType);
        if (!result?.success) {
          throw new Error(result?.error || t('trash.restoreFailed'));
        }
        setEntries((prev) => prev.filter((e) => e.id !== entry.id));
        showSuccess(t('trash.restoredSuccess'));
        await onRestored?.();
      } catch (error) {
        showError(
          error instanceof Error && error.message ? error.message : t('trash.restoreFailed'),
        );
      } finally {
        setIsRestoring(null);
      }
    },
    [onRestored, showError, showSuccess, t],
  );

  const handlePermanentDelete = useCallback(
    async (id: string) => {
      setIsDeleting(id);
      try {
        const result = await window.electron.trash.permanentDelete(id);
        if (!result?.success) {
          throw new Error(result?.error || t('trash.deleteFailed'));
        }
        setEntries((prev) => prev.filter((e) => e.id !== id));
        setConfirmDeleteId(null);
        showSuccess(t('trash.deletedSuccess'));
        await onRestored?.();
      } catch (error) {
        showError(
          error instanceof Error && error.message ? error.message : t('trash.deleteFailed'),
        );
      } finally {
        setIsDeleting(null);
      }
    },
    [onRestored, showError, showSuccess, t],
  );

  const handleEmptyTrash = useCallback(async () => {
    setIsEmptying(true);
    try {
      const result = await window.electron.trash.empty();
      if (!result?.success) {
        throw new Error(result?.error || t('trash.emptyFailed'));
      }
      setEntries([]);
      setConfirmEmpty(false);
      showSuccess(t('trash.emptiedSuccess'));
      await onRestored?.();
    } catch (error) {
      showError(error instanceof Error && error.message ? error.message : t('trash.emptyFailed'));
    } finally {
      setIsEmptying(false);
    }
  }, [onRestored, showError, showSuccess, t]);

  const entryMeta = useMemo(
    () =>
      (entry: TrashEntryView): string[] => {
        const lines = [t('trash.deletedAt', { time: formatDeletedAt(entry.deletedAt) })];
        const daysLeft = getDaysRemaining(entry.deletedAt, trashAutoPurgeDays);
        if (daysLeft !== null) {
          lines.push(
            daysLeft <= 0 ? t('trash.autoPurgeSoon') : t('trash.autoPurgeIn', { days: daysLeft }),
          );
        }
        return lines;
      },
    [formatDeletedAt, t, trashAutoPurgeDays],
  );

  if (isLoading) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="flex flex-col items-center gap-3">
          <div className="h-8 w-8 animate-spin rounded-full border-2 border-accent-500 border-t-transparent" />
          <p className="text-sm text-surface-400">{t('trash.loading')}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      {/* Header */}
      {entries.length > 0 && (
        <div className="flex shrink-0 items-center justify-between border-b border-surface-200 bg-white px-4 py-3 dark:border-surface-700 dark:bg-surface-850">
          <p className="text-sm text-surface-500 dark:text-surface-400">
            {t('trash.itemsInTrash', { count: entries.length })}
          </p>
          {confirmEmpty ? (
            <div className="flex items-center gap-2">
              <p className="text-xs text-danger-500">{t('trash.emptyConfirm')}</p>
              <button
                className="notion-button-danger h-7 text-xs"
                onClick={handleEmptyTrash}
                disabled={isEmptying}
              >
                {isEmptying ? t('trash.emptying') : t('trash.confirmEmpty')}
              </button>
              <button
                className="notion-button-ghost h-7 text-xs"
                onClick={() => setConfirmEmpty(false)}
                disabled={isEmptying}
              >
                {t('trash.cancel')}
              </button>
            </div>
          ) : (
            <button
              className="notion-button-danger h-7 text-xs"
              onClick={() => setConfirmEmpty(true)}
            >
              <svg
                xmlns="http://www.w3.org/2000/svg"
                className="h-3.5 w-3.5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2}
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"
                />
              </svg>
              {t('trash.emptyTrash')}
            </button>
          )}
        </div>
      )}

      {/* Content */}
      <div className="notion-scrollbar flex-1 overflow-y-auto">
        {entries.length > 0 ? (
          <div className="divide-y divide-surface-200 dark:divide-surface-700">
            {entries.map((entry) => (
              <div
                key={entry.id}
                className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-surface-50 dark:hover:bg-surface-800/50"
              >
                {/* Icon */}
                <span className="shrink-0 text-xl">
                  {entry.emoji ?? (entry.originalType === 'folder' ? '📁' : '🔑')}
                </span>

                {/* Info */}
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <p className="truncate text-sm font-medium text-surface-800 dark:text-surface-200">
                      {entry.title}
                    </p>
                    {entry.isCorrupted && (
                      <span className="shrink-0 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:bg-amber-900/40 dark:text-amber-300">
                        {t('trash.corrupted')}
                      </span>
                    )}
                  </div>
                  {entry.subtitle && (
                    <p className="truncate text-xs text-surface-600 dark:text-surface-300">
                      {entry.subtitle}
                    </p>
                  )}
                  {entryMeta(entry).map((line) => (
                    <p
                      key={line}
                      className="truncate text-xs text-surface-500 dark:text-surface-400"
                    >
                      {line}
                    </p>
                  ))}
                </div>

                {/* Actions */}
                {confirmDeleteId === entry.id ? (
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      className="notion-button-danger h-7 text-xs"
                      onClick={() => handlePermanentDelete(entry.id)}
                      disabled={isDeleting === entry.id}
                    >
                      {isDeleting === entry.id ? '...' : t('trash.confirm')}
                    </button>
                    <button
                      className="notion-button-ghost h-7 text-xs"
                      onClick={() => setConfirmDeleteId(null)}
                    >
                      {t('trash.cancel')}
                    </button>
                  </div>
                ) : (
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      className="notion-button-ghost h-7 gap-1 text-xs"
                      onClick={() => handleRestore(entry)}
                      disabled={isRestoring === entry.id || entry.isCorrupted === true}
                      title={entry.isCorrupted ? t('trash.corrupted') : undefined}
                    >
                      <svg
                        xmlns="http://www.w3.org/2000/svg"
                        className="h-3.5 w-3.5"
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke="currentColor"
                        strokeWidth={2}
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          d="M4 16v-4a1 1 0 011-1h4m6 0h4a1 1 0 011 1v4m-5-5l-3-3m0 0l3-3m-3 3h12"
                        />
                      </svg>
                      {isRestoring === entry.id ? '...' : t('trash.restore')}
                    </button>
                    <button
                      className="notion-button-ghost h-7 w-7 p-0 text-danger-500 hover:bg-danger-50 dark:hover:bg-danger-500/10"
                      onClick={() => setConfirmDeleteId(entry.id)}
                      aria-label={t('trash.permanentDelete')}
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
                          d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"
                        />
                      </svg>
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        ) : (
          <div className="notion-empty-state h-full">
            <div className="notion-empty-state-icon">🗑️</div>
            <p className="notion-empty-state-title">{t('trash.emptyTitle')}</p>
            <p className="notion-empty-state-description">{t('trash.emptyDescription')}</p>
          </div>
        )}
      </div>
    </div>
  );
}
