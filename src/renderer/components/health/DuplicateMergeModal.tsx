import React, { useCallback, useEffect, useState } from 'react';
import Modal from '../ui/Modal';
import { useToast } from '../../hooks/useToast';
import { useTranslation } from '../../i18n/useTranslation';
import type {
  DuplicateMergeItemSummary,
  DuplicateMergePreview,
  DuplicateNotesMergeStrategy,
} from '../../../shared/types';

export interface DuplicateMergeModalProps {
  isOpen: boolean;
  itemIds: string[];
  onClose: () => void;
  /** Invoked after a successful merge. */
  onMerged?: () => void;
}

function formatUpdatedAt(ts: number): string {
  if (!ts) return '-';
  return new Date(ts).toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function SummaryBadge({ label, tone }: { label: string; tone: string }): React.ReactElement {
  return (
    <span
      className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ${tone}`}
    >
      {label}
    </span>
  );
}

/**
 * Side-by-side duplicate login comparison & merge dialog (v0.15.0 Fase 3).
 * The preview payload contains metadata only (no plaintext secrets).
 */
export default function DuplicateMergeModal({
  isOpen,
  itemIds,
  onClose,
  onMerged,
}: DuplicateMergeModalProps): React.ReactElement {
  const { t } = useTranslation();
  const { showSuccess, showError } = useToast();

  const [preview, setPreview] = useState<DuplicateMergePreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [primaryId, setPrimaryId] = useState<string>('');
  const [keepPasswordFromId, setKeepPasswordFromId] = useState<string>('');
  const [notesStrategy, setNotesStrategy] = useState<DuplicateNotesMergeStrategy>('append_others');
  const [mergeTags, setMergeTags] = useState(true);
  const [mergeCustomFields, setMergeCustomFields] = useState(true);
  const [mergeAdditionalUrls, setMergeAdditionalUrls] = useState(true);
  const [moveAttachments, setMoveAttachments] = useState(true);
  const [preserveFavorite, setPreserveFavorite] = useState(true);
  const [merging, setMerging] = useState(false);

  const itemKey = itemIds.join(',');

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    setPreview(null);
    setError(null);
    setLoading(true);
    setNotesStrategy('append_others');
    setMergeTags(true);
    setMergeCustomFields(true);
    setMergeAdditionalUrls(true);
    setMoveAttachments(true);
    setPreserveFavorite(true);

    const request = window.electron.health.previewDuplicateMerge(itemIds);
    request
      .then((result) => {
        if (cancelled) return;
        if (!result.success || !result.data) {
          setError(result.error || t('health.duplicateMerge.loadFailed'));
          return;
        }
        setPreview(result.data);
        setPrimaryId(result.data.recommendedPrimaryId);
        setKeepPasswordFromId(result.data.recommendedPrimaryId);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : t('health.duplicateMerge.loadFailed'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, itemKey]);

  const selectPrimary = useCallback((id: string) => {
    setPrimaryId(id);
    setKeepPasswordFromId(id);
  }, []);

  const handleMerge = useCallback(async () => {
    if (!preview || !primaryId || merging) return;
    setMerging(true);
    setError(null);
    try {
      const duplicateItemIds = preview.items
        .map((item) => item.id)
        .filter((id) => id !== primaryId);
      const otpSource =
        preview.items.find((item) => item.id === primaryId && item.hasOtp) ??
        preview.items.find((item) => item.hasOtp);
      const result = await window.electron.health.mergeDuplicates({
        primaryItemId: primaryId,
        duplicateItemIds,
        options: {
          keepPasswordFromItemId: keepPasswordFromId || primaryId,
          ...(otpSource ? { keepOtpFromItemId: otpSource.id } : {}),
          notesStrategy,
          mergeTags,
          mergeCustomFields,
          mergeAdditionalUrls,
          moveAttachments,
          preserveFavorite,
        },
      });
      if (!result.success || !result.data) {
        const message = result.error || t('health.duplicateMerge.failed');
        setError(message);
        showError(message);
        return;
      }
      showSuccess(t('health.duplicateMerge.success', { count: result.data.mergedCount }), 5000);
      onMerged?.();
      onClose();
    } catch (err) {
      const message = err instanceof Error ? err.message : t('health.duplicateMerge.failed');
      setError(message);
      showError(message);
    } finally {
      setMerging(false);
    }
  }, [
    preview,
    primaryId,
    merging,
    keepPasswordFromId,
    notesStrategy,
    mergeTags,
    mergeCustomFields,
    mergeAdditionalUrls,
    moveAttachments,
    preserveFavorite,
    showSuccess,
    showError,
    onMerged,
    onClose,
    t,
  ]);

  const renderCard = (item: DuplicateMergeItemSummary): React.ReactElement => {
    const isPrimary = item.id === primaryId;
    return (
      <div
        key={item.id}
        className={`rounded-lg border p-3 transition-colors ${
          isPrimary
            ? 'border-accent-400 bg-accent-50/60 dark:border-accent-500 dark:bg-accent-900/20'
            : 'border-surface-200 dark:border-surface-700'
        }`}
      >
        <div className="mb-2 flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="shrink-0 text-base leading-none">{item.emoji || '🔑'}</span>
              <span className="truncate text-sm font-medium text-surface-900 dark:text-white">
                {item.title}
              </span>
            </div>
            <div className="mt-0.5 truncate text-xs text-surface-500 dark:text-surface-400">
              {item.folderName || '-'}
            </div>
          </div>
          <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-xs font-medium text-surface-700 dark:text-surface-300">
            <input
              type="radio"
              name="duplicate-merge-primary"
              checked={isPrimary}
              onChange={() => selectPrimary(item.id)}
              disabled={merging}
            />
            {t('health.duplicateMerge.keepAsPrimary')}
          </label>
        </div>

        <dl className="space-y-1 text-xs text-surface-600 dark:text-surface-400">
          <div className="flex gap-1.5">
            <dt className="shrink-0 text-surface-400 dark:text-surface-500">
              {t('health.duplicateMerge.username')}:
            </dt>
            <dd className="truncate">{item.username || '-'}</dd>
          </div>
          <div className="flex gap-1.5">
            <dt className="shrink-0 text-surface-400 dark:text-surface-500">
              {t('health.duplicateMerge.url')}:
            </dt>
            <dd className="truncate">{item.url || '-'}</dd>
          </div>
          <div className="flex gap-1.5">
            <dt className="shrink-0 text-surface-400 dark:text-surface-500">
              {t('health.duplicateMerge.updatedAt')}:
            </dt>
            <dd>{formatUpdatedAt(item.updatedAt)}</dd>
          </div>
        </dl>

        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {isPrimary && preview?.recommendedPrimaryId === item.id && (
            <SummaryBadge
              label={t('health.duplicateMerge.recommended')}
              tone="bg-accent-100 text-accent-700 dark:bg-accent-900/40 dark:text-accent-300"
            />
          )}
          <SummaryBadge
            label={
              item.hasPassword
                ? t('health.duplicateMerge.badgePassword')
                : t('health.duplicateMerge.badgeNoPassword')
            }
            tone={
              item.hasPassword
                ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300'
                : 'bg-surface-100 text-surface-500 dark:bg-surface-800 dark:text-surface-400'
            }
          />
          {item.hasOtp && (
            <SummaryBadge
              label={t('health.duplicateMerge.badgeOtp')}
              tone="bg-sky-100 text-sky-700 dark:bg-sky-900/40 dark:text-sky-300"
            />
          )}
          {item.hasNotes && (
            <SummaryBadge
              label={t('health.duplicateMerge.badgeNotes')}
              tone="bg-surface-100 text-surface-600 dark:bg-surface-800 dark:text-surface-300"
            />
          )}
          {item.tags.length > 0 && (
            <SummaryBadge
              label={t('health.duplicateMerge.badgeTags', { count: item.tags.length })}
              tone="bg-surface-100 text-surface-600 dark:bg-surface-800 dark:text-surface-300"
            />
          )}
          {item.customFieldLabels.length > 0 && (
            <SummaryBadge
              label={t('health.duplicateMerge.badgeFields', {
                count: item.customFieldLabels.length,
              })}
              tone="bg-surface-100 text-surface-600 dark:bg-surface-800 dark:text-surface-300"
            />
          )}
          {item.attachmentCount > 0 && (
            <SummaryBadge
              label={t('health.duplicateMerge.badgeAttachments', {
                count: item.attachmentCount,
              })}
              tone="bg-surface-100 text-surface-600 dark:bg-surface-800 dark:text-surface-300"
            />
          )}
        </div>
      </div>
    );
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      position="center"
      className="max-w-3xl"
      ariaLabel={t('health.duplicateMerge.title')}
    >
      <div className="space-y-4 p-5">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-base font-semibold text-surface-900 dark:text-surface-50">
            {t('health.duplicateMerge.title')}
          </h3>
          <button
            type="button"
            className="notion-button-ghost h-8 text-xs"
            onClick={onClose}
            disabled={merging}
          >
            {t('health.duplicateMerge.cancel')}
          </button>
        </div>

        {loading && (
          <p className="py-6 text-center text-sm text-surface-500 dark:text-surface-400">
            {t('health.duplicateMerge.loading')}
          </p>
        )}

        {!loading && error && !preview && (
          <p className="py-6 text-center text-sm text-danger-500">{error}</p>
        )}

        {!loading && preview && (
          <>
            <div className="notion-scrollbar max-h-[360px] space-y-3 overflow-y-auto pr-1">
              {preview.hasDifferingPasswords && (
                <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-800 dark:border-amber-700 dark:bg-amber-900/20 dark:text-amber-200">
                  <div className="mb-1 font-semibold">
                    {t('health.duplicateMerge.differingPasswordsTitle')}
                  </div>
                  <p className="mb-2">{t('health.duplicateMerge.differingPasswordsDescription')}</p>
                  <label className="flex items-center gap-2">
                    <span className="shrink-0 font-medium">
                      {t('health.duplicateMerge.keepPasswordFrom')}:
                    </span>
                    <select
                      className="notion-input h-8 flex-1 text-xs"
                      value={keepPasswordFromId}
                      onChange={(e) => setKeepPasswordFromId(e.target.value)}
                      disabled={merging}
                    >
                      {preview.items
                        .filter((item) => item.hasPassword)
                        .map((item) => (
                          <option key={item.id} value={item.id}>
                            {item.title} {item.username ? `(${item.username})` : ''}
                          </option>
                        ))}
                    </select>
                  </label>
                </div>
              )}

              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {preview.items.map(renderCard)}
              </div>

              <div className="rounded-lg border border-surface-200 p-3 dark:border-surface-700">
                <h4 className="mb-2 text-xs font-semibold uppercase tracking-wide text-surface-500 dark:text-surface-400">
                  {t('health.duplicateMerge.mergeOptions')}
                </h4>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <label className="flex cursor-pointer items-center gap-2 text-xs text-surface-700 dark:text-surface-300">
                    <input
                      type="checkbox"
                      checked={mergeTags}
                      onChange={(e) => setMergeTags(e.target.checked)}
                      disabled={merging}
                    />
                    {t('health.duplicateMerge.mergeTags')}
                  </label>
                  <label className="flex cursor-pointer items-center gap-2 text-xs text-surface-700 dark:text-surface-300">
                    <input
                      type="checkbox"
                      checked={mergeCustomFields}
                      onChange={(e) => setMergeCustomFields(e.target.checked)}
                      disabled={merging}
                    />
                    {t('health.duplicateMerge.mergeCustomFields')}
                  </label>
                  <label className="flex cursor-pointer items-center gap-2 text-xs text-surface-700 dark:text-surface-300">
                    <input
                      type="checkbox"
                      checked={mergeAdditionalUrls}
                      onChange={(e) => setMergeAdditionalUrls(e.target.checked)}
                      disabled={merging}
                    />
                    {t('health.duplicateMerge.mergeAdditionalUrls')}
                  </label>
                  <label className="flex cursor-pointer items-center gap-2 text-xs text-surface-700 dark:text-surface-300">
                    <input
                      type="checkbox"
                      checked={moveAttachments}
                      onChange={(e) => setMoveAttachments(e.target.checked)}
                      disabled={merging}
                    />
                    {t('health.duplicateMerge.moveAttachments')}
                  </label>
                  <label className="flex cursor-pointer items-center gap-2 text-xs text-surface-700 dark:text-surface-300">
                    <input
                      type="checkbox"
                      checked={preserveFavorite}
                      onChange={(e) => setPreserveFavorite(e.target.checked)}
                      disabled={merging}
                    />
                    {t('health.duplicateMerge.preserveFavorite')}
                  </label>
                  <label className="flex items-center gap-2 text-xs text-surface-700 dark:text-surface-300">
                    <span className="shrink-0">{t('health.duplicateMerge.notesStrategy')}:</span>
                    <select
                      className="notion-input h-8 flex-1 text-xs"
                      value={notesStrategy}
                      onChange={(e) =>
                        setNotesStrategy(e.target.value as DuplicateNotesMergeStrategy)
                      }
                      disabled={merging}
                    >
                      <option value="keep_primary">
                        {t('health.duplicateMerge.notesKeepPrimary')}
                      </option>
                      <option value="append_others">
                        {t('health.duplicateMerge.notesAppendOthers')}
                      </option>
                    </select>
                  </label>
                </div>
              </div>

              <p className="text-xs text-surface-500 dark:text-surface-400">
                {t('health.duplicateMerge.trashNotice')}
              </p>

              {error && <p className="text-xs text-danger-500">{error}</p>}
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-surface-200 pt-3 dark:border-surface-700">
              <button
                type="button"
                className="notion-button-ghost h-9 text-sm"
                onClick={onClose}
                disabled={merging}
              >
                {t('health.duplicateMerge.cancel')}
              </button>
              <button
                type="button"
                className="notion-button notion-button-primary h-9 text-sm"
                onClick={() => void handleMerge()}
                disabled={merging || !primaryId}
              >
                {merging
                  ? t('health.duplicateMerge.merging')
                  : t('health.duplicateMerge.mergeButton')}
              </button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
