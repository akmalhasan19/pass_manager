import React from 'react';
import { useUpdateStore } from '../../stores/updateStore';
import { useTranslation } from '../../i18n/useTranslation';

/**
 * Fase 2 (v0.10.0): Non-intrusive banner shown in `MainAppPage` when an
 * update is available (not yet dismissed for that version) or downloaded.
 * The user stays in full control: nothing downloads or restarts without an
 * explicit click, matching `updater.autoDownload = false`.
 */
export default function UpdateBanner(): React.ReactElement | null {
  const { t } = useTranslation();
  const status = useUpdateStore((state) => state.status);
  const availableInfo = useUpdateStore((state) => state.availableInfo);
  const progress = useUpdateStore((state) => state.progress);
  const dismissedVersion = useUpdateStore((state) => state.dismissedVersion);
  const downloadUpdate = useUpdateStore((state) => state.downloadUpdate);
  const quitAndInstall = useUpdateStore((state) => state.quitAndInstall);
  const dismissBanner = useUpdateStore((state) => state.dismissBanner);

  const isAvailable =
    (status === 'available' || status === 'downloading') &&
    availableInfo !== null &&
    dismissedVersion !== availableInfo.version;
  const isDownloaded = status === 'downloaded';

  if (!isAvailable && !isDownloaded) {
    return null;
  }

  const version = availableInfo?.version;

  return (
    <div className="relative z-40 border-b border-accent-100 bg-accent-50 px-4 py-3 dark:border-accent-800 dark:bg-accent-900/20">
      <div className="flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-start gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-accent-100 text-accent-600 dark:bg-accent-800/50 dark:text-accent-300">
            <svg
              xmlns="http://www.w3.org/2000/svg"
              className="h-5 w-5"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M4 4v5h5M20 20v-5h-5M4.5 9a8 8 0 0113.4-3.3L20 8M20 15a8 8 0 01-13.4 3.3L4 16"
              />
            </svg>
          </div>
          <div>
            <h3 className="text-sm font-semibold text-accent-900 dark:text-accent-100">
              {isDownloaded ? t('updates.banner.downloadedTitle') : t('updates.banner.title')}
            </h3>
            <p className="mt-0.5 text-xs text-accent-700 dark:text-accent-300">
              {isDownloaded
                ? t('updates.banner.downloadedMessage')
                : version
                  ? t('updates.banner.message', { version })
                  : t('updates.banner.messageNoVersion')}
            </p>
            {status === 'downloading' && progress && (
              <p className="mt-1 text-xs text-accent-700 dark:text-accent-300">
                {t('updates.banner.downloading', { percent: Math.round(progress.percent) })}
              </p>
            )}
          </div>
        </div>

        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
          {isAvailable && (
            <button
              type="button"
              onClick={() => void downloadUpdate()}
              className="inline-flex items-center gap-1.5 rounded-md bg-accent-600 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-accent-700"
            >
              {t('updates.banner.download')}
            </button>
          )}
          {isDownloaded && (
            <button
              type="button"
              onClick={() => void quitAndInstall()}
              className="inline-flex items-center gap-1.5 rounded-md bg-accent-600 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-accent-700"
            >
              {t('updates.banner.restartInstall')}
            </button>
          )}
          <button
            type="button"
            onClick={dismissBanner}
            aria-label={t('updates.banner.dismiss')}
            className="rounded-md px-2 py-1.5 text-xs font-medium text-accent-600 hover:bg-accent-100 dark:text-accent-300 dark:hover:bg-accent-900/30"
          >
            ×
          </button>
        </div>
      </div>
    </div>
  );
}
