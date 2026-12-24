import React, { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ItemRevisionDetail,
  ItemRevisionFieldKey,
  ItemRevisionMeta,
  ItemRevisionReason,
  ItemRevisionSnapshot,
  UrlMatchMode,
} from '../../../shared/types';
import { sanitizeRichText } from '../../../shared/sanitizeRichText';
import { useSecureClipboard } from '../../hooks/useSecureClipboard';
import { useTranslation } from '../../i18n/useTranslation';
import ConfirmDialog from '../ui/ConfirmDialog';
import RichTextEditor from '../editor/RichTextEditor';

export interface ItemRevisionHistoryDrawerProps {
  itemId: string;
  isOpen: boolean;
  onClose: () => void;
  /** Called after a successful restore so the parent can refresh the item. */
  onRestored?: () => void;
  /** Reports the current number of revisions (for the header badge). */
  onCountChange?: (count: number) => void;
}

type RestoreMode = 'all' | 'notes' | 'customFields';

const MASKED_VALUE = '\u2022'.repeat(12);

const FIELD_LABEL_KEYS: Record<ItemRevisionFieldKey, string> = {
  title: 'item.revisions.field.title',
  username: 'item.revisions.field.username',
  url: 'item.revisions.field.url',
  urlMatchMode: 'item.revisions.field.urlMatchMode',
  notes: 'item.revisions.field.notes',
  customFields: 'item.revisions.field.customFields',
  otp: 'item.revisions.field.otp',
};

const REASON_LABEL_KEYS: Record<ItemRevisionReason, string> = {
  edit: 'item.revisions.reason.edit',
  restore: 'item.revisions.reason.restore',
  merge: 'item.revisions.reason.merge',
  duplicate: 'item.revisions.reason.duplicate',
};

const REASON_BADGE_CLASSES: Record<ItemRevisionReason, string> = {
  edit: 'bg-surface-100 text-surface-600 dark:bg-surface-700 dark:text-surface-300',
  restore: 'bg-amber-100 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300',
  merge: 'bg-purple-100 text-purple-700 dark:bg-purple-500/20 dark:text-purple-300',
  duplicate: 'bg-sky-100 text-sky-700 dark:bg-sky-500/20 dark:text-sky-300',
};

const URL_MATCH_MODE_LABEL_KEYS: Record<UrlMatchMode, string> = {
  base_domain: 'item.urlMatchMode.baseDomain',
  host: 'item.urlMatchMode.host',
  host_port: 'item.urlMatchMode.hostPort',
  exact: 'item.urlMatchMode.exact',
  never: 'item.urlMatchMode.never',
};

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
  if (minutes < 1) return t('item.revisions.justNow');
  if (minutes < 60) return t('item.revisions.minutesAgo', { minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t('item.revisions.hoursAgo', { hours });
  const days = Math.floor(hours / 24);
  return t('item.revisions.daysAgo', { days });
}

function hiddenFieldKey(index: number): string {
  return `field-${index}`;
}

/**
 * Inline collapsible drawer showing an item's encrypted revision timeline.
 *
 * - The list is 100% metadata-only (`item:getRevisions`); the encrypted
 *   snapshot is decrypted only when a single revision is selected.
 * - Notes are rendered through `sanitizeRichText`, so `/secret` spans stay
 *   blurred by default via the `.notion-secret-span` CSS.
 * - Hidden custom fields stay masked with an explicit reveal toggle and
 *   1-click Secure Copy; OTP metadata is shown without the secret.
 * - All decrypted snapshot data is dropped from state when the drawer
 *   closes, the item changes, or the component unmounts.
 */
export default function ItemRevisionHistoryDrawer({
  itemId,
  isOpen,
  onClose,
  onRestored,
  onCountChange,
}: ItemRevisionHistoryDrawerProps): React.ReactElement | null {
  const [revisions, setRevisions] = useState<ItemRevisionMeta[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ItemRevisionDetail | null>(null);
  const [detailLoadingId, setDetailLoadingId] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [revealedHidden, setRevealedHidden] = useState<Set<string>>(new Set());
  const [restoreTarget, setRestoreTarget] = useState<{
    revisionId: string;
    mode: RestoreMode;
  } | null>(null);
  const [showClearConfirm, setShowClearConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);

  const { copySecure } = useSecureClipboard();
  const { t } = useTranslation();
  // Keep callbacks/translator in refs so effects do not re-run per render.
  const tRef = useRef(t);
  tRef.current = t;
  const onCountChangeRef = useRef(onCountChange);
  onCountChangeRef.current = onCountChange;
  const detailRequestIdRef = useRef<string | null>(null);

  const currentRevisionId = detail?.id ?? selectedId ?? '';

  useEffect(() => {
    if (!isOpen) return;

    let cancelled = false;
    setIsLoading(true);
    setListError(null);

    window.electron.items
      .getRevisions(itemId)
      .then((result) => {
        if (cancelled) return;
        if (result.success) {
          const list = result.data ?? [];
          setRevisions(list);
          onCountChangeRef.current?.(list.length);
        } else {
          setListError(tRef.current('item.revisions.loadFailed'));
        }
      })
      .catch(() => {
        if (!cancelled) {
          setListError(tRef.current('item.revisions.loadFailed'));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoading(false);
        }
      });

    return () => {
      cancelled = true;
      detailRequestIdRef.current = null;
      // SECURITY: Drop all decrypted revision data when the drawer closes,
      // the item changes, or the component unmounts.
      setRevisions([]);
      setSelectedId(null);
      setDetail(null);
      setDetailLoadingId(null);
      setDetailError(null);
      setListError(null);
      setActionError(null);
      setRevealedHidden(new Set());
      setRestoreTarget(null);
      setShowClearConfirm(false);
    };
  }, [isOpen, itemId, reloadToken]);

  const handleSelectRevision = useCallback(
    async (revisionId: string): Promise<void> => {
      detailRequestIdRef.current = revisionId;
      setSelectedId(revisionId);
      setDetail(null);
      setDetailError(null);
      setActionError(null);
      setRevealedHidden(new Set());
      setDetailLoadingId(revisionId);

      try {
        const result = await window.electron.items.getRevisionDetail(itemId, revisionId);
        if (detailRequestIdRef.current !== revisionId) return;
        if (result.success && result.data) {
          setDetail(result.data);
        } else {
          setDetailError(tRef.current('item.revisions.detailLoadFailed'));
        }
      } catch {
        if (detailRequestIdRef.current === revisionId) {
          setDetailError(tRef.current('item.revisions.detailLoadFailed'));
        }
      } finally {
        if (detailRequestIdRef.current === revisionId) {
          setDetailLoadingId(null);
        }
      }
    },
    [itemId],
  );

  const toggleHiddenVisibility = useCallback((index: number): void => {
    const key = hiddenFieldKey(index);
    setRevealedHidden((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  }, []);

  const handleRestoreConfirm = useCallback(async (): Promise<void> => {
    if (!restoreTarget || busy) return;
    const { revisionId, mode } = restoreTarget;
    setBusy(true);
    setActionError(null);
    try {
      const fields: ItemRevisionFieldKey[] | undefined =
        mode === 'notes' ? ['notes'] : mode === 'customFields' ? ['customFields'] : undefined;
      const result = await window.electron.items.restoreRevision(itemId, revisionId, fields);
      setRestoreTarget(null);
      if (!result.success) {
        setActionError(tRef.current('item.revisions.restoreFailed'));
        return;
      }
      detailRequestIdRef.current = null;
      setSelectedId(null);
      setDetail(null);
      setRevealedHidden(new Set());
      onRestored?.();
      // Reload the list so the newly archived "restore" revision appears.
      setReloadToken((prev) => prev + 1);
    } catch {
      setRestoreTarget(null);
      setActionError(tRef.current('item.revisions.restoreFailed'));
    } finally {
      setBusy(false);
    }
  }, [itemId, restoreTarget, busy, onRestored]);

  const handleClearConfirm = useCallback(async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    try {
      const result = await window.electron.items.clearRevisions(itemId);
      setShowClearConfirm(false);
      if (!result.success) {
        setActionError(tRef.current('item.revisions.clearFailed'));
        return;
      }
      detailRequestIdRef.current = null;
      setSelectedId(null);
      setDetail(null);
      setRevealedHidden(new Set());
      onCountChangeRef.current?.(0);
      setReloadToken((prev) => prev + 1);
    } catch {
      setShowClearConfirm(false);
      setActionError(tRef.current('item.revisions.clearFailed'));
    } finally {
      setBusy(false);
    }
  }, [itemId, busy]);

  if (!isOpen) {
    return null;
  }

  const renderSnapshot = (snapshot: ItemRevisionSnapshot): React.ReactElement => {
    const sanitizedNotes = snapshot.notes ? sanitizeRichText(snapshot.notes) : '';
    const hasNotes = sanitizedNotes.replace(/<[^>]*>/g, '').trim().length > 0;

    return (
      <div className="mt-3 space-y-3 border-t border-surface-200 pt-3 dark:border-surface-700">
        <h5 className="text-xs font-semibold uppercase tracking-wider text-surface-400">
          {t('item.revisions.preview.metadata')}
        </h5>
        <dl className="grid grid-cols-1 gap-1 text-xs sm:grid-cols-2">
          <div className="min-w-0">
            <dt className="text-surface-400">{t('item.revisions.field.title')}</dt>
            <dd className="truncate text-surface-800 dark:text-surface-200">
              {snapshot.title || '—'}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-surface-400">{t('item.revisions.field.username')}</dt>
            <dd className="truncate text-surface-800 dark:text-surface-200">
              {snapshot.username || '—'}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-surface-400">{t('item.revisions.field.url')}</dt>
            <dd className="truncate text-surface-800 dark:text-surface-200">
              {snapshot.url || '—'}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-surface-400">{t('item.revisions.field.urlMatchMode')}</dt>
            <dd className="text-surface-800 dark:text-surface-200">
              {t(
                URL_MATCH_MODE_LABEL_KEYS[snapshot.urlMatchMode] ?? 'item.urlMatchMode.baseDomain',
              )}
            </dd>
          </div>
        </dl>

        {/* Notes — /secret spans stay blurred via sanitizeRichText + CSS */}
        <div>
          <h5 className="mb-1 text-xs font-semibold uppercase tracking-wider text-surface-400">
            {t('item.revisions.field.notes')}
          </h5>
          {hasNotes ? (
            <RichTextEditor content={sanitizedNotes} onChange={() => {}} editable={false} />
          ) : (
            <p className="text-xs italic text-surface-400">{t('item.revisions.preview.noNotes')}</p>
          )}
        </div>

        {/* Custom fields — hidden values masked with reveal + secure copy */}
        <div>
          <h5 className="mb-1 text-xs font-semibold uppercase tracking-wider text-surface-400">
            {t('item.revisions.field.customFields')}
          </h5>
          {snapshot.customFields.length > 0 ? (
            <ul className="space-y-1.5">
              {snapshot.customFields.map((field, index) => {
                const isHidden = field.fieldType === 'hidden';
                const isRevealed = revealedHidden.has(hiddenFieldKey(index));
                return (
                  <li
                    key={`${field.sortOrder}-${field.label}-${index}`}
                    className="flex flex-wrap items-center gap-2 rounded-lg border border-surface-200/60 bg-white px-3 py-2 dark:border-surface-700 dark:bg-surface-800"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="flex items-center gap-1.5 text-xs font-medium text-surface-700 dark:text-surface-300">
                        <span className="truncate">{field.label}</span>
                        <span className="rounded bg-surface-100 px-1.5 py-0.5 text-[10px] font-normal text-surface-500 dark:bg-surface-700 dark:text-surface-400">
                          {t(`customFields.type.${field.fieldType}`)}
                        </span>
                      </p>
                      <p
                        className={`mt-0.5 break-all text-sm text-surface-800 dark:text-surface-200 ${
                          isHidden && !isRevealed ? 'font-mono tracking-widest' : ''
                        }`}
                      >
                        {isHidden && !isRevealed
                          ? field.value
                            ? MASKED_VALUE
                            : '—'
                          : field.value || '—'}
                      </p>
                    </div>
                    {isHidden && field.value && (
                      <>
                        <button
                          type="button"
                          className="text-primary text-xs font-medium hover:underline"
                          onClick={() => toggleHiddenVisibility(index)}
                        >
                          {isRevealed
                            ? t('item.revisions.preview.hide')
                            : t('item.revisions.preview.show')}
                        </button>
                        <button
                          type="button"
                          className="text-primary text-xs font-medium hover:underline"
                          onClick={() => {
                            void copySecure(field.value, 'other');
                          }}
                        >
                          {t('item.revisions.preview.copy')}
                        </button>
                      </>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="text-xs italic text-surface-400">
              {t('item.revisions.preview.noCustomFields')}
            </p>
          )}
        </div>

        {/* OTP — metadata only, never the secret */}
        <div>
          <h5 className="mb-1 text-xs font-semibold uppercase tracking-wider text-surface-400">
            {t('item.revisions.field.otp')}
          </h5>
          {snapshot.otp ? (
            <span className="inline-flex items-center rounded-full bg-emerald-100 px-2.5 py-0.5 text-xs font-medium text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300">
              {t('item.revisions.preview.otpConfigured', {
                algorithm: snapshot.otp.algorithm,
                digits: snapshot.otp.digits,
                period: snapshot.otp.period,
              })}
            </span>
          ) : (
            <span className="text-xs italic text-surface-400">
              {t('item.revisions.preview.otpNotConfigured')}
            </span>
          )}
        </div>

        <p className="text-[11px] text-surface-400">{t('item.revisions.restoredHint')}</p>

        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="notion-button-primary h-8 text-xs"
            disabled={busy}
            onClick={() => setRestoreTarget({ revisionId: currentRevisionId, mode: 'all' })}
          >
            {t('item.revisions.restoreAll')}
          </button>
          <button
            type="button"
            className="notion-button-ghost h-8 text-xs"
            disabled={busy}
            onClick={() => setRestoreTarget({ revisionId: currentRevisionId, mode: 'notes' })}
          >
            {t('item.revisions.restoreNotesOnly')}
          </button>
          <button
            type="button"
            className="notion-button-ghost h-8 text-xs"
            disabled={busy}
            onClick={() =>
              setRestoreTarget({ revisionId: currentRevisionId, mode: 'customFields' })
            }
          >
            {t('item.revisions.restoreCustomFieldsOnly')}
          </button>
        </div>
      </div>
    );
  };

  const confirmTitle =
    restoreTarget?.mode === 'notes'
      ? t('item.revisions.restoreNotesConfirmTitle')
      : restoreTarget?.mode === 'customFields'
        ? t('item.revisions.restoreCustomFieldsConfirmTitle')
        : t('item.revisions.restoreAllConfirmTitle');
  const confirmMessage =
    restoreTarget?.mode === 'notes'
      ? t('item.revisions.restoreNotesConfirmMessage')
      : restoreTarget?.mode === 'customFields'
        ? t('item.revisions.restoreCustomFieldsConfirmMessage')
        : t('item.revisions.restoreAllConfirmMessage');
  const confirmLabel =
    restoreTarget?.mode === 'notes'
      ? t('item.revisions.restoreNotesOnly')
      : restoreTarget?.mode === 'customFields'
        ? t('item.revisions.restoreCustomFieldsOnly')
        : t('item.revisions.restoreAll');

  return (
    <div className="mt-3 rounded-xl border border-surface-200 bg-surface-50 p-4 dark:border-surface-700 dark:bg-surface-800/50">
      <div className="mb-3 flex items-center justify-between">
        <h4 className="text-sm font-semibold text-surface-800 dark:text-surface-200">
          {t('item.revisions.title')}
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

      {actionError && (
        <p className="mb-2 text-sm text-danger-500" role="alert">
          {actionError}
        </p>
      )}

      {isLoading ? (
        <p className="text-sm text-surface-400">{t('item.revisions.loading')}</p>
      ) : listError ? (
        <p className="text-sm text-danger-500">{listError}</p>
      ) : revisions.length === 0 ? (
        <p className="text-sm text-surface-400">{t('item.revisions.empty')}</p>
      ) : (
        <>
          <ul className="max-h-64 space-y-2 overflow-y-auto pr-1">
            {revisions.map((revision) => {
              const isSelected = selectedId === revision.id;
              return (
                <li key={revision.id}>
                  <button
                    type="button"
                    className={`w-full rounded-lg border px-3 py-2 text-left transition-colors ${
                      isSelected
                        ? 'border-accent-400 bg-accent-50/60 dark:border-accent-500 dark:bg-accent-900/20'
                        : 'border-surface-200/60 bg-white hover:border-surface-300 dark:border-surface-700 dark:bg-surface-800 dark:hover:border-surface-600'
                    }`}
                    onClick={() => {
                      void handleSelectRevision(revision.id);
                    }}
                    aria-expanded={isSelected}
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${REASON_BADGE_CLASSES[revision.reason]}`}
                      >
                        {t(REASON_LABEL_KEYS[revision.reason])}
                      </span>
                      <span className="text-xs text-surface-500 dark:text-surface-400">
                        {formatRelativeDate(revision.createdAt, t)} •{' '}
                        {formatAbsoluteDate(revision.createdAt)}
                      </span>
                    </div>
                    {revision.changedFields.length > 0 && (
                      <div className="mt-1.5 flex flex-wrap gap-1">
                        {revision.changedFields.map((fieldKey) => (
                          <span
                            key={fieldKey}
                            className="rounded bg-surface-100 px-1.5 py-0.5 text-[10px] font-medium text-surface-600 dark:bg-surface-700 dark:text-surface-300"
                          >
                            {t(FIELD_LABEL_KEYS[fieldKey])}
                          </span>
                        ))}
                      </div>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>

          {selectedId && detailLoadingId === selectedId && (
            <p className="mt-3 text-sm text-surface-400">{t('item.revisions.detailLoading')}</p>
          )}
          {selectedId && detailLoadingId !== selectedId && detailError && (
            <p className="mt-3 text-sm text-danger-500">{detailError}</p>
          )}
          {detail && detail.id === selectedId ? (
            renderSnapshot(detail.snapshot)
          ) : !selectedId ? (
            <p className="mt-3 text-xs text-surface-400">{t('item.revisions.selectHint')}</p>
          ) : null}

          <div className="mt-3 flex justify-end">
            <button
              type="button"
              className="text-xs font-medium text-danger-500 hover:underline"
              disabled={busy}
              onClick={() => setShowClearConfirm(true)}
            >
              {t('item.revisions.clearRevisions')}
            </button>
          </div>
        </>
      )}

      <ConfirmDialog
        isOpen={restoreTarget !== null}
        title={confirmTitle}
        message={confirmMessage}
        confirmLabel={confirmLabel}
        cancelLabel={t('item.cancel')}
        variant="primary"
        onConfirm={() => {
          void handleRestoreConfirm();
        }}
        onCancel={() => setRestoreTarget(null)}
      />

      <ConfirmDialog
        isOpen={showClearConfirm}
        title={t('item.revisions.clearConfirmTitle')}
        message={t('item.revisions.clearConfirmMessage')}
        confirmLabel={t('item.revisions.clearRevisions')}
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
