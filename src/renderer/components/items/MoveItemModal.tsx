import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Modal from '../ui/Modal';
import { useFolderStore } from '../../stores/folderStore';
import { useItemStore } from '../../stores/itemStore';
import { useToast } from '../../hooks/useToast';
import { useTranslation } from '../../i18n/useTranslation';
import type { Folder } from '../../../shared/types';

export interface MoveItemModalProps {
  /** Single-item move (backward-compatible). */
  itemId?: string;
  /** Batch move target IDs. Takes precedence over `itemId` when non-empty. */
  itemIds?: string[];
  currentFolderId?: string | null;
  onClose: () => void;
  /** Invoked after a successful move (single or batch). */
  onMoved?: () => void;
}

interface FlatFolder {
  id: string;
  name: string;
  emoji: string | null;
  depth: number;
}

function flattenFolders(folders: Folder[], depth = 0, out: FlatFolder[] = []): FlatFolder[] {
  for (const folder of folders) {
    out.push({ id: folder.id, name: folder.name, emoji: folder.emoji, depth });
    if (folder.children && folder.children.length > 0) {
      flattenFolders(folder.children, depth + 1, out);
    }
  }
  return out;
}

/**
 * Move-to-folder picker: hierarchical folder list with quick search
 * filtering and keyboard navigation (↑/↓ + Enter). Selecting a folder
 * moves the item via `itemStore.moveItem` and toasts the result.
 */
export default function MoveItemModal({
  itemId,
  itemIds,
  currentFolderId = null,
  onClose,
  onMoved,
}: MoveItemModalProps): React.ReactElement {
  const { folders, loadTree } = useFolderStore();
  const moveItem = useItemStore((state) => state.moveItem);
  const bulkMoveItems = useItemStore((state) => state.bulkMoveItems);
  const { showSuccess, showError } = useToast();
  const { t } = useTranslation();

  const targetIds = useMemo(() => {
    if (itemIds && itemIds.length > 0) return itemIds;
    return itemId ? [itemId] : [];
  }, [itemId, itemIds]);
  const isBulk = targetIds.length > 1;

  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [isMoving, setIsMoving] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void loadTree();
    inputRef.current?.focus();
  }, [loadTree]);

  const flatFolders = useMemo(() => flattenFolders(folders), [folders]);
  const visibleFolders = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    if (!normalized) return flatFolders;
    return flatFolders.filter((folder) => folder.name.toLowerCase().includes(normalized));
  }, [flatFolders, query]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    const activeElement = listRef.current?.querySelector(`[data-index="${activeIndex}"]`);
    if (activeElement && typeof activeElement.scrollIntoView === 'function') {
      activeElement.scrollIntoView({ block: 'nearest' });
    }
  }, [activeIndex]);

  const confirmMove = useCallback(
    async (folder: FlatFolder) => {
      if (isMoving || targetIds.length === 0) return;
      setIsMoving(true);
      setError(null);

      if (isBulk) {
        const result = await bulkMoveItems(targetIds, folder.id);
        setIsMoving(false);
        if (result.success) {
          const failedCount = result.data?.failed.length ?? 0;
          if (failedCount > 0) {
            showError(
              t('bulk.movePartial', {
                count: result.data?.succeededIds.length ?? 0,
                failed: failedCount,
              }),
            );
          } else {
            showSuccess(
              t('bulk.moveSuccess', { count: targetIds.length, folderName: folder.name }),
            );
          }
          onMoved?.();
          onClose();
          return;
        }
        setError(t('bulk.error'));
        return;
      }

      const result = await moveItem(targetIds[0], folder.id);
      setIsMoving(false);
      if (result.success) {
        showSuccess(t('item.move.success', { folderName: folder.name }));
        onMoved?.();
        onClose();
        return;
      }
      setError(
        result.error && /already exists/i.test(result.error)
          ? t('item.move.duplicateTitle')
          : t('item.move.error'),
      );
    },
    [
      bulkMoveItems,
      isBulk,
      isMoving,
      moveItem,
      onClose,
      onMoved,
      showError,
      showSuccess,
      t,
      targetIds,
    ],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveIndex((idx) => Math.min(idx + 1, Math.max(visibleFolders.length - 1, 0)));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveIndex((idx) => Math.max(idx - 1, 0));
      } else if (e.key === 'Enter') {
        const folder = visibleFolders[activeIndex];
        if (folder) {
          void confirmMove(folder);
        }
      }
    },
    [activeIndex, confirmMove, visibleFolders],
  );

  return (
    <Modal
      isOpen
      onClose={onClose}
      position="center"
      className="max-w-md"
      ariaLabel={isBulk ? t('bulk.moveToFolder') : t('item.move.title')}
    >
      <div className="space-y-3 p-5">
        <h3 className="text-base font-semibold text-surface-900 dark:text-surface-50">
          {isBulk ? t('bulk.moveToFolder') : t('item.move.title')}
        </h3>
        <input
          ref={inputRef}
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={t('item.move.searchPlaceholder')}
          aria-label={t('item.move.searchPlaceholder')}
          className="notion-input h-9"
        />
        <div
          ref={listRef}
          className="notion-scrollbar max-h-[320px] overflow-y-auto rounded-lg border border-surface-200 dark:border-surface-700"
          role="listbox"
          aria-label={t('item.move.title')}
        >
          {visibleFolders.length === 0 ? (
            <p className="px-3 py-4 text-center text-sm text-surface-400">
              {t('item.move.noFolders')}
            </p>
          ) : (
            visibleFolders.map((folder, index) => (
              <button
                key={folder.id}
                type="button"
                data-index={index}
                role="option"
                aria-selected={index === activeIndex}
                disabled={isMoving}
                className={`flex w-full items-center gap-2 py-1.5 pr-3 text-left text-sm transition-colors ${
                  index === activeIndex
                    ? 'bg-accent-50 text-accent-700 dark:bg-accent-900/20 dark:text-accent-300'
                    : 'text-surface-700 hover:bg-surface-100 dark:text-surface-300 dark:hover:bg-surface-800'
                }`}
                style={{ paddingLeft: `${12 + folder.depth * 16}px` }}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => void confirmMove(folder)}
              >
                <span className="shrink-0 text-base leading-none">{folder.emoji || '📁'}</span>
                <span className="min-w-0 flex-1 truncate">{folder.name}</span>
                {folder.id === currentFolderId && (
                  <span className="shrink-0 text-xs text-surface-400">✓</span>
                )}
              </button>
            ))
          )}
        </div>
        {error && <p className="text-xs text-danger-500">{error}</p>}
      </div>
    </Modal>
  );
}
