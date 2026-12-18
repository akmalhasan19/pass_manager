import React, { useEffect, useMemo, useState } from 'react';
import Modal from './Modal';
import { useTranslation } from '../../i18n/useTranslation';
import type {
  MergeEntityChoice,
  SmartMergeCommitPayload,
  VaultMergePreview,
} from '../../../shared/types';

export interface SyncMergeConflictModalProps {
  /** Merge preview from `vault:inspectMerge`, or null when closed. */
  preview: VaultMergePreview | null;
  /** Called with the per-item choices after the user confirms. */
  onConfirm: (payload: SmartMergeCommitPayload) => void;
  /** Closes the modal without merging. */
  onCancel: () => void;
  /** True while the merge commit is in flight. */
  isCommitting?: boolean;
  /** Error message from a failed inspect/commit attempt. */
  error?: string | null;
}

function formatTimestamp(ms: number): string {
  if (!ms || ms <= 0) return '—';
  return new Date(ms).toLocaleString();
}

function newerChoice(localUpdatedAt: number, diskUpdatedAt: number): MergeEntityChoice {
  return diskUpdatedAt > localUpdatedAt ? 'disk' : 'local';
}

/**
 * Preview + per-item conflict resolution modal for the Smart Merge flow.
 * Works for both clean auto-merges (conflicts.length === 0) and conflicts.
 */
export default function SyncMergeConflictModal({
  preview,
  onConfirm,
  onCancel,
  isCommitting = false,
  error = null,
}: SyncMergeConflictModalProps): React.ReactElement {
  const { t } = useTranslation();
  const [choices, setChoices] = useState<Record<string, MergeEntityChoice>>({});

  // Reset per-item choices whenever a new preview is shown.
  useEffect(() => {
    if (!preview) {
      setChoices({});
      return;
    }
    const initial: Record<string, MergeEntityChoice> = {};
    for (const conflict of preview.conflicts) {
      initial[conflict.itemId] = newerChoice(conflict.local.updatedAt, conflict.disk.updatedAt);
    }
    setChoices(initial);
  }, [preview]);

  const summaryRows = useMemo(() => {
    if (!preview) return [];
    const a = preview.autoMergeable;
    return [
      { key: 'foldersAdded', count: a.foldersAddedFromDisk },
      { key: 'foldersUpdated', count: a.foldersUpdatedFromDisk },
      { key: 'itemsAddedFromDisk', count: a.itemsAddedFromDisk },
      { key: 'itemsUpdatedFromDisk', count: a.itemsUpdatedFromDisk },
      { key: 'itemsAddedLocally', count: a.itemsAddedLocally },
      { key: 'itemsUpdatedLocally', count: a.itemsUpdatedLocally },
      { key: 'tagsMerged', count: a.tagsMerged },
    ];
  }, [preview]);

  const handleChooseNewerForAll = (): void => {
    if (!preview) return;
    const next: Record<string, MergeEntityChoice> = {};
    for (const conflict of preview.conflicts) {
      next[conflict.itemId] = newerChoice(conflict.local.updatedAt, conflict.disk.updatedAt);
    }
    setChoices(next);
  };

  const handleConfirm = (): void => {
    if (!preview) return;
    const itemChoices: Record<string, MergeEntityChoice> = {};
    for (const conflict of preview.conflicts) {
      itemChoices[conflict.itemId] =
        choices[conflict.itemId] ?? newerChoice(conflict.local.updatedAt, conflict.disk.updatedAt);
    }
    onConfirm({ itemChoices });
  };

  const choiceButtonClass = (active: boolean): string =>
    `flex-1 rounded-md border px-2 py-1.5 text-xs font-medium transition-colors ${
      active
        ? 'border-accent-500 bg-accent-50 text-accent-700 dark:bg-accent-900/30 dark:text-accent-300'
        : 'border-surface-200 text-surface-600 hover:bg-surface-100 dark:border-surface-600 dark:text-surface-300 dark:hover:bg-surface-700'
    }`;

  const conflictCount = preview?.conflicts.length ?? 0;

  return (
    <Modal
      isOpen={preview !== null}
      onClose={onCancel}
      position="center"
      className="max-w-2xl"
      ariaLabel={t('vaultConflict.smartMerge.title')}
      closeOnOverlayClick={false}
    >
      {preview && (
        <div className="flex max-h-[85vh] flex-col">
          <div className="shrink-0 border-b border-surface-200 px-6 py-4 dark:border-surface-700">
            <h3 className="text-base font-semibold text-surface-900 dark:text-surface-50">
              {t('vaultConflict.smartMerge.title')}
            </h3>
            <p className="mt-1 text-sm text-surface-500 dark:text-surface-400">
              {t('vaultConflict.smartMerge.description')}
            </p>
          </div>

          <div className="notion-scrollbar flex-1 space-y-4 overflow-y-auto px-6 py-4">
            {summaryRows.length > 0 && (
              <div className="rounded-lg border border-surface-200 bg-surface-50 p-3 dark:border-surface-700 dark:bg-surface-800/60">
                <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-surface-500 dark:text-surface-400">
                  {t('vaultConflict.smartMerge.summaryTitle')}
                </p>
                <ul className="space-y-1 text-sm text-surface-700 dark:text-surface-300">
                  {summaryRows.map((row) => (
                    <li key={row.key} className="flex items-center justify-between gap-3">
                      <span>{t(`vaultConflict.smartMerge.${row.key}`)}</span>
                      <span className="font-mono text-xs font-semibold">{row.count}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {conflictCount === 0 ? (
              <p className="rounded-lg border border-accent-200 bg-accent-50 px-4 py-3 text-sm text-accent-800 dark:border-accent-800/50 dark:bg-accent-900/30 dark:text-accent-200">
                {t('vaultConflict.smartMerge.noConflicts')}
              </p>
            ) : (
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-3">
                  <p className="text-sm font-semibold text-surface-800 dark:text-surface-200">
                    {t('vaultConflict.smartMerge.conflictsTitle', { count: conflictCount })}
                  </p>
                  <button
                    type="button"
                    className="notion-button-ghost h-8 text-xs"
                    onClick={handleChooseNewerForAll}
                    disabled={isCommitting}
                  >
                    {t('vaultConflict.smartMerge.chooseNewerForAll')}
                  </button>
                </div>

                {preview.conflicts.map((conflict) => {
                  const current = choices[conflict.itemId] ?? 'local';
                  const fields = conflict.differingFields.map((field) => {
                    const key = `vaultConflict.smartMerge.field.${field}`;
                    const label = t(key);
                    return label === key ? field : label;
                  });
                  return (
                    <div
                      key={conflict.itemId}
                      data-testid={`merge-conflict-${conflict.itemId}`}
                      className="rounded-lg border border-surface-200 p-3 dark:border-surface-700"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="truncate text-sm font-semibold text-surface-900 dark:text-surface-50">
                            {conflict.local.title || conflict.disk.title}
                          </p>
                          <p className="truncate text-xs text-surface-500 dark:text-surface-400">
                            {conflict.local.username || conflict.disk.username}
                          </p>
                        </div>
                        <div className="flex flex-wrap gap-1">
                          {fields.map((label) => (
                            <span
                              key={label}
                              className="text-warning-700 dark:bg-warning-900/30 dark:text-warning-300 rounded-full bg-warning-50 px-2 py-0.5 text-[10px] font-medium"
                            >
                              {label}
                            </span>
                          ))}
                        </div>
                      </div>

                      <div className="mt-2 grid grid-cols-1 gap-1 text-[11px] text-surface-500 dark:text-surface-400 sm:grid-cols-2">
                        <p>
                          {t('vaultConflict.smartMerge.localVersion')}:{' '}
                          {formatTimestamp(conflict.local.updatedAt)}
                        </p>
                        <p>
                          {t('vaultConflict.smartMerge.diskVersion')}:{' '}
                          {formatTimestamp(conflict.disk.updatedAt)}
                        </p>
                      </div>

                      <div
                        className="mt-2 flex gap-1.5"
                        role="radiogroup"
                        aria-label={conflict.local.title || conflict.disk.title}
                      >
                        {(
                          [
                            ['local', 'keepLocal'],
                            ['disk', 'useDisk'],
                            ['both', 'keepBoth'],
                          ] as const
                        ).map(([value, labelKey]) => (
                          <button
                            key={value}
                            type="button"
                            role="radio"
                            aria-checked={current === value}
                            disabled={isCommitting}
                            onClick={() =>
                              setChoices((prev) => ({ ...prev, [conflict.itemId]: value }))
                            }
                            className={choiceButtonClass(current === value)}
                          >
                            {t(`vaultConflict.smartMerge.${labelKey}`)}
                          </button>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {error && (
              <p className="text-sm text-danger-500" role="alert">
                {error}
              </p>
            )}
          </div>

          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-surface-200 px-6 py-4 dark:border-surface-700">
            <button
              type="button"
              className="notion-button h-9 px-4 text-sm"
              onClick={onCancel}
              disabled={isCommitting}
            >
              {t('vaultConflict.smartMerge.cancel')}
            </button>
            <button
              type="button"
              className="notion-button-primary h-9 px-4 text-sm disabled:opacity-50"
              onClick={handleConfirm}
              disabled={isCommitting}
            >
              {isCommitting
                ? t('vaultConflict.smartMerge.merging')
                : t('vaultConflict.smartMerge.mergeAndSave')}
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}
