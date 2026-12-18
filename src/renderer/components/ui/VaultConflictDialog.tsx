import React from 'react';
import Modal from './Modal';
import { useTranslation } from '../../i18n/useTranslation';
import type { VaultConflictInfo, VaultConflictResolution } from '../../../shared/types';

export interface VaultConflictDialogProps {
  /** Conflict info pushed from the main process, or null when no conflict. */
  info: VaultConflictInfo | null;
  /** Called with the user's chosen resolution. */
  onResolve: (resolution: VaultConflictResolution) => void;
  /** True while a resolution request is in flight. */
  isResolving?: boolean;
  /** Error message from a failed resolution attempt. */
  error?: string | null;
}

function formatTimestamp(ms: number): string {
  if (!ms || ms <= 0) return '—';
  return new Date(ms).toLocaleString();
}

/**
 * Sync-conflict dialog shown when the vault database file changed on disk
 * (e.g. by a cloud-drive sync client) while local changes were pending.
 * The user picks one of three resolutions; nothing is overwritten silently.
 */
export default function VaultConflictDialog({
  info,
  onResolve,
  isResolving = false,
  error = null,
}: VaultConflictDialogProps): React.ReactElement {
  const { t } = useTranslation();

  const options: Array<{
    resolution: VaultConflictResolution;
    titleKey: string;
    descKey: string;
    buttonClass: string;
    recommended?: boolean;
  }> = [
    {
      resolution: 'smart_merge',
      titleKey: 'vaultConflict.smartMerge.option',
      descKey: 'vaultConflict.smartMerge.optionDesc',
      buttonClass: 'notion-button-primary',
      recommended: true,
    },
    {
      resolution: 'reload_disk',
      titleKey: 'vaultConflict.reloadDisk',
      descKey: 'vaultConflict.reloadDisk.desc',
      buttonClass: 'notion-button',
    },
    {
      resolution: 'save_as_copy',
      titleKey: 'vaultConflict.saveAsCopy',
      descKey: 'vaultConflict.saveAsCopy.desc',
      buttonClass: 'notion-button',
    },
    {
      resolution: 'overwrite_disk',
      titleKey: 'vaultConflict.overwriteDisk',
      descKey: 'vaultConflict.overwriteDisk.desc',
      buttonClass: 'notion-button-danger',
    },
  ];

  return (
    <Modal
      isOpen={info !== null}
      onClose={() => undefined}
      position="center"
      className="max-w-lg"
      ariaLabel={t('vaultConflict.title')}
      closeOnOverlayClick={false}
    >
      <div className="space-y-4 p-6">
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-warning-50 text-warning-500 dark:bg-warning-500/10">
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
                d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333.192 3 1.732 3z"
              />
            </svg>
          </div>
          <div>
            <h3 className="text-base font-semibold text-surface-900 dark:text-surface-50">
              {t('vaultConflict.title')}
            </h3>
            <p className="mt-1 text-sm text-surface-500 dark:text-surface-400">
              {t('vaultConflict.description', { vaultName: info?.vaultName ?? '' })}
            </p>
          </div>
        </div>

        {info && (
          <div className="space-y-1 rounded-lg border border-surface-200 bg-surface-50 px-4 py-3 text-xs text-surface-600 dark:border-surface-700 dark:bg-surface-800 dark:text-surface-300">
            <p>{t('vaultConflict.localSaved', { date: formatTimestamp(info.localLastSavedAt) })}</p>
            <p>{t('vaultConflict.diskModified', { date: formatTimestamp(info.diskModifiedAt) })}</p>
            <p className="truncate" title={info.databasePath}>
              {info.databasePath}
            </p>
          </div>
        )}

        <div className="space-y-3">
          {options.map((option) => (
            <div
              key={option.resolution}
              className={`rounded-lg border p-3 ${
                option.recommended
                  ? 'border-accent-300 bg-accent-50/50 dark:border-accent-700 dark:bg-accent-900/20'
                  : 'border-surface-200 dark:border-surface-700'
              }`}
            >
              <div className="flex items-center gap-2">
                <p className="text-sm font-semibold text-surface-800 dark:text-surface-200">
                  {t(option.titleKey)}
                </p>
                {option.recommended && (
                  <span className="rounded-full bg-accent-600 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-white">
                    {t('vaultConflict.smartMerge.recommended')}
                  </span>
                )}
              </div>
              <p className="mt-1 text-sm text-surface-500 dark:text-surface-400">
                {t(option.descKey)}
              </p>
              <div className="mt-2 flex justify-end">
                <button
                  type="button"
                  disabled={isResolving}
                  onClick={() => onResolve(option.resolution)}
                  className={`${option.buttonClass} h-9 px-4 text-sm disabled:opacity-50`}
                >
                  {isResolving ? t('vaultConflict.resolving') : t(option.titleKey)}
                </button>
              </div>
            </div>
          ))}
        </div>

        {error && (
          <p className="text-sm text-danger-500" role="alert">
            {error || t('vaultConflict.error')}
          </p>
        )}
      </div>
    </Modal>
  );
}
