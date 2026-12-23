import React, { useCallback, useEffect, useState } from 'react';
import MoveItemModal from './MoveItemModal';
import ConfirmDialog from '../ui/ConfirmDialog';
import ExportDialog from '../import-export/ExportDialog';
import CrossVaultTransferModal from '../vault/CrossVaultTransferModal';
import { useItemStore } from '../../stores/itemStore';
import { useAuthStore } from '../../stores/authStore';
import { useToast } from '../../hooks/useToast';
import { useTranslation } from '../../i18n/useTranslation';
import type { Tag } from '../../../shared/types';

export interface BulkActionBarProps {
  selectedIds: string[];
  currentFolderId?: string | null;
  allSelectedFavorite?: boolean;
  onClearSelection: () => void;
  /** Called after a successful move (before selection is cleared). */
  onMoved?: () => void;
  /** Called after any successful bulk mutation to refresh the visible list. */
  onChanged?: () => void;
}

/**
 * Floating multi-select action bar rendered by FolderView while one or more
 * items are selected. Reuses MoveItemModal for batch moves and runs every
 * action through the transactional `item:bulk*` IPC channels.
 */
export default function BulkActionBar({
  selectedIds,
  currentFolderId = null,
  allSelectedFavorite = false,
  onClearSelection,
  onMoved,
  onChanged,
}: BulkActionBarProps): React.ReactElement {
  const bulkDeleteItems = useItemStore((state) => state.bulkDeleteItems);
  const bulkAttachTag = useItemStore((state) => state.bulkAttachTag);
  const bulkDetachTag = useItemStore((state) => state.bulkDetachTag);
  const bulkToggleFavorite = useItemStore((state) => state.bulkToggleFavorite);
  const activeVaultName = useAuthStore((state) => state.activeVaultName);
  const vaults = useAuthStore((state) => state.vaults);
  const loadItems = useItemStore((state) => state.loadItems);
  const hasMultipleVaults = vaults.length > 1;
  const { showSuccess, showError } = useToast();
  const { t } = useTranslation();

  const [moveOpen, setMoveOpen] = useState(false);
  const [tagMenuOpen, setTagMenuOpen] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [transferOpen, setTransferOpen] = useState(false);
  const [tags, setTags] = useState<Tag[]>([]);
  const [isWorking, setIsWorking] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const loadTags = async () => {
      try {
        if (typeof window.electron.tags?.getAll !== 'function') return;
        const result = await window.electron.tags.getAll();
        if (!cancelled && Array.isArray(result)) {
          setTags(result);
        }
      } catch {
        // Best-effort: the tag popover simply shows "No tags available."
      }
    };
    void loadTags();
    return () => {
      cancelled = true;
    };
  }, []);

  const count = selectedIds.length;

  const handleAttachTag = useCallback(
    async (tagId: string) => {
      if (isWorking || count === 0) return;
      setIsWorking(true);
      const result = await bulkAttachTag(selectedIds, tagId);
      setIsWorking(false);
      setTagMenuOpen(false);
      if (result.success) {
        showSuccess(
          t('bulk.tagAttachSuccess', { count: result.data?.succeededIds.length ?? count }),
        );
        onChanged?.();
      } else {
        showError(result.error || t('bulk.error'));
      }
    },
    [bulkAttachTag, count, isWorking, onChanged, selectedIds, showError, showSuccess, t],
  );

  const handleDetachTag = useCallback(
    async (tagId: string) => {
      if (isWorking || count === 0) return;
      setIsWorking(true);
      const result = await bulkDetachTag(selectedIds, tagId);
      setIsWorking(false);
      setTagMenuOpen(false);
      if (result.success) {
        showSuccess(
          t('bulk.tagDetachSuccess', { count: result.data?.succeededIds.length ?? count }),
        );
        onChanged?.();
      } else {
        showError(result.error || t('bulk.error'));
      }
    },
    [bulkDetachTag, count, isWorking, onChanged, selectedIds, showError, showSuccess, t],
  );

  const handleToggleFavorite = useCallback(async () => {
    if (isWorking || count === 0) return;
    setIsWorking(true);
    const nextValue = !allSelectedFavorite;
    const result = await bulkToggleFavorite(selectedIds, nextValue);
    setIsWorking(false);
    if (result.success) {
      showSuccess(t('bulk.favoriteSuccess', { count: result.data?.succeededIds.length ?? count }));
      onChanged?.();
    } else {
      showError(result.error || t('bulk.error'));
    }
  }, [
    allSelectedFavorite,
    bulkToggleFavorite,
    count,
    isWorking,
    onChanged,
    selectedIds,
    showError,
    showSuccess,
    t,
  ]);

  const handleConfirmDelete = useCallback(async () => {
    if (isWorking || count === 0) return;
    setIsWorking(true);
    const result = await bulkDeleteItems(selectedIds);
    setIsWorking(false);
    if (result.success) {
      showSuccess(t('bulk.deleteSuccess', { count: result.data?.succeededIds.length ?? count }));
      onClearSelection();
      onChanged?.();
    } else {
      showError(result.error || t('bulk.error'));
    }
  }, [
    bulkDeleteItems,
    count,
    isWorking,
    onChanged,
    onClearSelection,
    selectedIds,
    showError,
    showSuccess,
    t,
  ]);

  if (count === 0) {
    return <></>;
  }

  return (
    <>
      <div className="sticky bottom-4 z-30 mx-auto mt-2 w-fit max-w-full">
        <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-surface-200 bg-white/95 px-4 py-2.5 shadow-xl backdrop-blur dark:border-surface-700 dark:bg-surface-800/95">
          <span className="mr-1 text-sm font-medium text-surface-700 dark:text-surface-200">
            {t('bulk.selectedCount', { count })}
          </span>

          <button
            type="button"
            className="notion-button-ghost flex h-8 items-center gap-1.5 px-2.5 text-xs"
            disabled={isWorking}
            onClick={() => setMoveOpen(true)}
          >
            {t('bulk.moveToFolder')}
          </button>

          <div className="relative">
            <button
              type="button"
              className="notion-button-ghost flex h-8 items-center gap-1.5 px-2.5 text-xs"
              disabled={isWorking}
              onClick={() => setTagMenuOpen((open) => !open)}
              aria-expanded={tagMenuOpen}
            >
              {t('bulk.tag')}
            </button>
            {tagMenuOpen && (
              <div
                className="absolute bottom-full left-0 z-50 mb-2 min-w-[220px] rounded-lg border border-surface-200 bg-white py-1 shadow-lg dark:border-surface-700 dark:bg-surface-800"
                style={{ animation: 'fadeIn 0.1s ease-out' }}
              >
                {tags.length === 0 ? (
                  <p className="px-3 py-2 text-xs text-surface-400">{t('bulk.noTags')}</p>
                ) : (
                  tags.map((tag) => (
                    <div
                      key={tag.id}
                      className="flex items-center justify-between gap-2 px-3 py-1.5 text-sm"
                    >
                      <span className="flex min-w-0 items-center gap-2 text-surface-700 dark:text-surface-200">
                        <span
                          className="h-2.5 w-2.5 shrink-0 rounded-full"
                          style={{ backgroundColor: tag.color }}
                        />
                        <span className="truncate">{tag.name}</span>
                      </span>
                      <span className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          className="text-primary hover:bg-primary/10 rounded px-1.5 py-0.5 text-[11px]"
                          disabled={isWorking}
                          onClick={() => void handleAttachTag(tag.id)}
                        >
                          {t('bulk.attachTag')}
                        </button>
                        <button
                          type="button"
                          className="rounded px-1.5 py-0.5 text-[11px] text-surface-500 hover:bg-surface-100 dark:hover:bg-surface-700"
                          disabled={isWorking}
                          onClick={() => void handleDetachTag(tag.id)}
                        >
                          {t('bulk.detachTag')}
                        </button>
                      </span>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>

          <button
            type="button"
            className="notion-button-ghost flex h-8 items-center gap-1.5 px-2.5 text-xs"
            disabled={isWorking}
            onClick={() => void handleToggleFavorite()}
          >
            {allSelectedFavorite ? t('bulk.unfavorite') : t('bulk.favorite')}
          </button>

          <button
            type="button"
            className="notion-button-ghost flex h-8 items-center gap-1.5 px-2.5 text-xs"
            disabled={isWorking}
            onClick={() => setExportOpen(true)}
          >
            {t('bulk.export')}
          </button>

          {hasMultipleVaults && (
            <button
              type="button"
              className="notion-button-ghost flex h-8 items-center gap-1.5 px-2.5 text-xs"
              disabled={isWorking}
              onClick={() => setTransferOpen(true)}
            >
              {t('bulk.transferToVault')}
            </button>
          )}

          <button
            type="button"
            className="notion-button-ghost flex h-8 items-center gap-1.5 px-2.5 text-xs text-danger-600 hover:bg-danger-50 dark:text-danger-400 dark:hover:bg-danger-500/10"
            disabled={isWorking}
            onClick={() => setConfirmDeleteOpen(true)}
          >
            {t('bulk.delete')}
          </button>
        </div>
      </div>

      {moveOpen && (
        <MoveItemModal
          itemIds={selectedIds}
          currentFolderId={currentFolderId}
          onClose={() => setMoveOpen(false)}
          onMoved={() => {
            onClearSelection();
            onMoved?.();
          }}
        />
      )}

      {transferOpen && hasMultipleVaults && (
        <CrossVaultTransferModal
          itemIds={selectedIds}
          onClose={() => setTransferOpen(false)}
          onTransferred={(mode) => {
            if (mode === 'move') {
              onClearSelection();
              onChanged?.();
              onMoved?.();
              void loadItems(currentFolderId ?? '');
            } else {
              onChanged?.();
            }
          }}
        />
      )}

      <ExportDialog
        isOpen={exportOpen}
        onClose={() => setExportOpen(false)}
        lockedFormat="encrypted-json"
        scope={{ type: 'items', itemIds: selectedIds }}
        scopeLabel={t('export.scope.selectedItems', { count })}
        activeVaultName={activeVaultName}
      />

      <ConfirmDialog
        isOpen={confirmDeleteOpen}
        title={t('bulk.deleteConfirmTitle')}
        message={t('bulk.deleteConfirmMessage', { count })}
        confirmLabel={t('bulk.delete')}
        cancelLabel={t('item.cancel')}
        variant="danger"
        onConfirm={() => void handleConfirmDelete()}
        onCancel={() => setConfirmDeleteOpen(false)}
      />
    </>
  );
}
