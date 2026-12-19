import React, { useState, useMemo, useCallback, useRef, useEffect } from 'react';
import type { FolderFilterState, Item, ItemDecrypted, TotpConfig } from '../../../shared/types';
import { useSecureClipboard } from '../../hooks/useSecureClipboard';
import { useTranslation } from '../../i18n/useTranslation';
import MoveItemModal from '../items/MoveItemModal';
import BulkActionBar from '../items/BulkActionBar';
import { useItemStore } from '../../stores/itemStore';
import { ITEM_TEMPLATES, type ItemTemplateId } from '../../utils/customFieldPresets';

type SortOption = 'name' | 'createdAt' | 'updatedAt' | 'sortOrder';

interface ContextMenuState {
  itemId: string;
  x: number;
  y: number;
}

interface FolderViewProps {
  items: Record<string, Item | ItemDecrypted>;
  itemIds: string[];
  currentFolderId: string | null;
  onSelectItem: (id: string) => void;
  onDeleteItem: (id: string) => void;
  onToggleFavorite: (id: string) => void;
  onDuplicateItem?: (id: string) => void;
  onEditItem?: (id: string) => void;
  onNewItem?: () => void;
  onNewItemFromTemplate?: (templateId: ItemTemplateId) => void;
  filter?: FolderFilterState;
  attachmentItemIds?: Set<string>;
  oldPasswordDays?: number;
}

const EMPTY_FILTER_STATE: FolderFilterState = {
  query: '',
  onlyWithOtp: false,
  onlyFavorites: false,
  onlyWithAttachments: false,
  onlyWeakOrOld: false,
};

const DAY_MS = 86_400_000;

/**
 * Applies the in-folder filter state to the active item ID list. Pure helper
 * shared with MainPanel so the popover summary and the list stay in sync.
 */
export function filterItemIds(
  items: Record<string, Item | ItemDecrypted>,
  itemIds: string[],
  filter: FolderFilterState,
  attachmentItemIds: Set<string> = new Set(),
  oldPasswordDays = 90,
  now = Date.now(),
): string[] {
  const query = filter.query.trim().toLowerCase();
  const oldThresholdMs = Math.max(0, oldPasswordDays) * DAY_MS;

  return itemIds.filter((id) => {
    const item = items[id];
    if (!item) return false;

    if (query.length > 0) {
      const haystack = `${item.title ?? ''} ${item.username ?? ''} ${item.url ?? ''}`.toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    if (filter.onlyWithOtp) {
      const hasOtp = Boolean(item.otp) || Boolean((item as Item).otpSecretEncrypted);
      if (!hasOtp) return false;
    }
    if (filter.onlyFavorites && item.isFavorite !== true) {
      return false;
    }
    if (filter.onlyWithAttachments && !attachmentItemIds.has(id)) {
      return false;
    }
    if (filter.onlyWeakOrOld) {
      const referenceTs = item.passwordUpdatedAt ?? item.updatedAt ?? 0;
      if (now - referenceTs <= oldThresholdMs) return false;
    }
    return true;
  });
}

function formatDateShort(ts: number): string {
  if (!ts) return '';
  const now = Date.now();
  const diff = now - ts;
  const minutes = Math.floor(diff / 60000);
  const hours = Math.floor(diff / 3600000);
  const days = Math.floor(diff / 86400000);
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${minutes}m ago`;
  if (hours < 24) return `${hours}h ago`;
  if (days < 7) return `${days}d ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

const SORT_LABELS: Record<SortOption, string> = {
  name: 'Name',
  createdAt: 'Date Created',
  updatedAt: 'Date Modified',
  sortOrder: 'Custom',
};

export default function FolderView({
  items,
  itemIds,
  currentFolderId,
  onSelectItem,
  onDeleteItem,
  onToggleFavorite,
  onDuplicateItem,
  onEditItem,
  onNewItem,
  onNewItemFromTemplate,
  filter = EMPTY_FILTER_STATE,
  attachmentItemIds,
  oldPasswordDays = 90,
}: FolderViewProps): React.ReactElement {
  const [sortBy, setSortBy] = useState<SortOption>('sortOrder');
  const [sortMenuOpen, setSortMenuOpen] = useState(false);
  const [templateMenuOpen, setTemplateMenuOpen] = useState(false);
  const templateMenuRef = useRef<HTMLDivElement>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [moveItemId, setMoveItemId] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [lastClickedId, setLastClickedId] = useState<string | null>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const [copiedOtpItemId, setCopiedOtpItemId] = useState<string | null>(null);
  const copiedOtpTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { copySecure } = useSecureClipboard();
  const { t } = useTranslation();

  const filteredItemIds = useMemo(
    () =>
      filterItemIds(
        items,
        itemIds,
        filter,
        attachmentItemIds ?? new Set<string>(),
        oldPasswordDays,
      ),
    [itemIds, items, filter, attachmentItemIds, oldPasswordDays],
  );

  const sortedItemIds = useMemo(() => {
    const ids = [...filteredItemIds];
    switch (sortBy) {
      case 'name':
        return ids.sort((a, b) => {
          const itemA = items[a];
          const itemB = items[b];
          return (itemA?.title || '').localeCompare(itemB?.title || '');
        });
      case 'createdAt':
        return ids.sort((a, b) => {
          const itemA = items[a];
          const itemB = items[b];
          return (itemB?.createdAt || 0) - (itemA?.createdAt || 0);
        });
      case 'updatedAt':
        return ids.sort((a, b) => {
          const itemA = items[a];
          const itemB = items[b];
          return (itemB?.updatedAt || 0) - (itemA?.updatedAt || 0);
        });
      case 'sortOrder':
      default:
        return ids.sort((a, b) => {
          const itemA = items[a];
          const itemB = items[b];
          return (itemA?.sortOrder || 0) - (itemB?.sortOrder || 0);
        });
    }
  }, [filteredItemIds, items, sortBy]);

  // Selection resets whenever the folder changes (or the vault is locked and
  // the view remounts) and prunes IDs that no longer exist in the list.
  useEffect(() => {
    setSelectedIds(new Set());
    setLastClickedId(null);
  }, [currentFolderId]);

  useEffect(() => {
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      const valid = new Set(itemIds);
      const next = new Set<string>();
      let changed = false;
      for (const id of prev) {
        if (valid.has(id)) {
          next.add(id);
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [itemIds]);

  useEffect(() => {
    if (selectedIds.size === 0) return;
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSelectedIds(new Set());
        setLastClickedId(null);
      }
    };
    document.addEventListener('keydown', handleEscape);
    return () => document.removeEventListener('keydown', handleEscape);
  }, [selectedIds.size]);

  const toggleSelect = useCallback((itemId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(itemId)) {
        next.delete(itemId);
      } else {
        next.add(itemId);
      }
      return next;
    });
  }, []);

  const handleClearSelection = useCallback(() => {
    setSelectedIds(new Set());
    setLastClickedId(null);
  }, []);

  const allSelected = sortedItemIds.length > 0 && selectedIds.size === sortedItemIds.length;

  const handleToggleSelectAll = useCallback(() => {
    if (allSelected) {
      setSelectedIds(new Set());
      setLastClickedId(null);
    } else {
      setSelectedIds(new Set(sortedItemIds));
    }
  }, [allSelected, sortedItemIds]);

  const handleRowClick = useCallback(
    (e: React.MouseEvent, itemId: string) => {
      if (e.shiftKey) {
        e.preventDefault();
        const anchor = lastClickedId ?? itemId;
        const startIndex = sortedItemIds.indexOf(anchor);
        const endIndex = sortedItemIds.indexOf(itemId);
        if (startIndex !== -1 && endIndex !== -1) {
          const [from, to] =
            startIndex <= endIndex ? [startIndex, endIndex] : [endIndex, startIndex];
          setSelectedIds((prev) => {
            const next = new Set(prev);
            for (const id of sortedItemIds.slice(from, to + 1)) {
              next.add(id);
            }
            return next;
          });
        }
        setLastClickedId(itemId);
        return;
      }
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        toggleSelect(itemId);
        setLastClickedId(itemId);
        return;
      }
      onSelectItem(itemId);
    },
    [lastClickedId, onSelectItem, sortedItemIds, toggleSelect],
  );

  const allSelectedFavorite =
    selectedIds.size > 0 && [...selectedIds].every((id) => items[id]?.isFavorite === true);

  const handleBulkChanged = useCallback(() => {
    if (currentFolderId) {
      void useItemStore.getState().loadItems(currentFolderId);
    }
  }, [currentFolderId]);

  const handleContextMenu = useCallback((e: React.MouseEvent, itemId: string) => {
    e.preventDefault();
    e.stopPropagation();
    setContextMenu({ itemId, x: e.clientX, y: e.clientY });
  }, []);

  const closeContextMenu = useCallback(() => {
    setContextMenu(null);
  }, []);

  const handleCopyOtp = useCallback(
    async (e: React.MouseEvent, itemId: string, _otpConfig: TotpConfig) => {
      e.stopPropagation();
      try {
        // SECURITY: OTP code is generated in the main process.
        // The plaintext secret is never sent to the renderer.
        const result = await window.electron.otp.generate(itemId);
        if (!result.success || !result.data) return;
        // SECURITY: copy via the secure clipboard service (auto-clear enforced).
        const copied = await copySecure(result.data.code, 'otp');
        if (!copied) return;
        if (copiedOtpTimerRef.current) clearTimeout(copiedOtpTimerRef.current);
        setCopiedOtpItemId(itemId);
        copiedOtpTimerRef.current = setTimeout(() => setCopiedOtpItemId(null), 2000);
      } catch {
        // Silently ignore clipboard failures
      }
    },
    [copySecure],
  );

  useEffect(() => {
    if (!templateMenuOpen) return;
    const handleClick = (e: MouseEvent) => {
      if (templateMenuRef.current && !templateMenuRef.current.contains(e.target as Node)) {
        setTemplateMenuOpen(false);
      }
    };
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setTemplateMenuOpen(false);
    };
    document.addEventListener('mousedown', handleClick);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleClick);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [templateMenuOpen]);

  useEffect(() => {
    if (!contextMenu) return;
    const handleClick = (e: MouseEvent) => {
      if (contextMenuRef.current && !contextMenuRef.current.contains(e.target as Node)) {
        closeContextMenu();
      }
    };
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeContextMenu();
    };
    document.addEventListener('mousedown', handleClick);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleClick);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [contextMenu, closeContextMenu]);

  useEffect(() => {
    return () => {
      if (copiedOtpTimerRef.current) {
        clearTimeout(copiedOtpTimerRef.current);
      }
    };
  }, []);

  return (
    <div className="flex h-full flex-col">
      {/* Sort controls */}
      <div className="flex shrink-0 items-center gap-2 border-b border-surface-200 bg-white px-4 py-2 dark:border-surface-700 dark:bg-surface-850">
        <div className="relative">
          <button
            className="flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium text-surface-500 transition-colors hover:bg-surface-100 dark:text-surface-400 dark:hover:bg-surface-800"
            onClick={() => setSortMenuOpen(!sortMenuOpen)}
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
                d="M3 4h13M3 8h9m-9 4h6m4 0l4-4m0 0l4 4m-4-4v12"
              />
            </svg>
            <span>{SORT_LABELS[sortBy]}</span>
          </button>
          {sortMenuOpen && (
            <div
              className="absolute left-0 top-full z-50 mt-1 min-w-[160px] rounded-lg border border-surface-200 bg-white py-1 shadow-lg dark:border-surface-700 dark:bg-surface-800"
              style={{ animation: 'fadeIn 0.1s ease-out' }}
            >
              {(Object.keys(SORT_LABELS) as SortOption[]).map((option) => (
                <button
                  key={option}
                  className={`flex w-full items-center gap-2 px-3 py-1.5 text-sm transition-colors ${
                    sortBy === option
                      ? 'bg-primary/5 text-primary dark:bg-primary/10'
                      : 'text-surface-700 hover:bg-surface-100 dark:text-surface-300 dark:hover:bg-surface-700'
                  }`}
                  onClick={() => {
                    setSortBy(option);
                    setSortMenuOpen(false);
                  }}
                >
                  {sortBy === option && (
                    <svg
                      xmlns="http://www.w3.org/2000/svg"
                      className="h-3.5 w-3.5"
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                      strokeWidth={2}
                    >
                      <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                    </svg>
                  )}
                  {SORT_LABELS[option]}
                </button>
              ))}
            </div>
          )}
        </div>
        {selectedIds.size > 0 && (
          <div className="flex items-center gap-2">
            <label className="flex cursor-pointer items-center gap-1.5 text-xs text-surface-600 dark:text-surface-300">
              <input
                type="checkbox"
                checked={allSelected}
                onChange={handleToggleSelectAll}
                aria-label={t('bulk.selectAll', { count: sortedItemIds.length })}
                className="accent-primary h-4 w-4 cursor-pointer"
              />
              <span>{t('bulk.selectAll', { count: sortedItemIds.length })}</span>
            </label>
            <button
              type="button"
              className="rounded-lg px-2 py-1 text-xs font-medium text-surface-500 transition-colors hover:bg-surface-100 dark:text-surface-400 dark:hover:bg-surface-800"
              onClick={handleClearSelection}
            >
              {t('bulk.clear')}
            </button>
          </div>
        )}
      </div>

      {/* Content */}
      <div className="notion-scrollbar flex-1 overflow-y-auto">
        {sortedItemIds.length > 0 ? (
          <div className="space-y-0.5 p-2">
            {sortedItemIds.map((itemId) => {
              const item = items[itemId];
              if (!item) return null;
              return (
                <div
                  key={item.id}
                  className={`group flex w-full items-center rounded-xl transition-all duration-200 ${
                    selectedIds.has(item.id)
                      ? 'bg-primary/5 dark:bg-primary/10'
                      : 'hover:bg-surface-50 dark:hover:bg-surface-800/50'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={selectedIds.has(item.id)}
                    onClick={(e) => e.stopPropagation()}
                    onChange={() => toggleSelect(item.id)}
                    aria-label={`Select ${item.title || 'item'}`}
                    className={`accent-primary ml-3 h-4 w-4 shrink-0 cursor-pointer transition-opacity ${
                      selectedIds.size > 0 ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
                    }`}
                  />
                  <button
                    type="button"
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.setData(
                        'application/x-securepass-drag',
                        JSON.stringify({ type: 'item', id: item.id }),
                      );
                      e.dataTransfer.effectAllowed = 'move';
                    }}
                    className="flex min-w-0 flex-1 items-center gap-4 rounded-xl p-4 text-left"
                    onClick={(e) => handleRowClick(e, item.id)}
                    onContextMenu={(e) => handleContextMenu(e, item.id)}
                  >
                    <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-surface-100 text-xl shadow-sm dark:bg-surface-800">
                      {item.emoji || '🔑'}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-start justify-between">
                        <h3 className="truncate text-sm font-semibold text-surface-800 dark:text-surface-200">
                          {item.title || 'Untitled'}
                        </h3>
                        <div className="ml-2 flex items-center gap-1.5">
                          {item.otp && (
                            <span
                              role="button"
                              tabIndex={0}
                              className="group/otp relative flex shrink-0 items-center"
                              onClick={(e) => handleCopyOtp(e, item.id, item.otp!)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  handleCopyOtp(
                                    e as unknown as React.MouseEvent,
                                    item.id,
                                    item.otp!,
                                  );
                                }
                              }}
                              aria-label={t('item.otpBadge.tooltip')}
                              title={t('item.otpBadge.tooltip')}
                            >
                              <svg
                                xmlns="http://www.w3.org/2000/svg"
                                className={`h-4 w-4 transition-colors ${
                                  copiedOtpItemId === item.id
                                    ? 'text-success-500'
                                    : 'text-primary/60 hover:text-primary'
                                }`}
                                fill="none"
                                viewBox="0 0 24 24"
                                stroke="currentColor"
                                strokeWidth={2}
                              >
                                <path
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                  d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z"
                                />
                              </svg>
                              <span className="absolute -bottom-6 left-1/2 z-50 -translate-x-1/2 whitespace-nowrap rounded bg-surface-800 px-1.5 py-0.5 text-[10px] text-white opacity-0 shadow-lg transition-opacity group-hover/otp:opacity-100 dark:bg-surface-200 dark:text-surface-800">
                                {copiedOtpItemId === item.id
                                  ? t('item.otpBadge.copied')
                                  : t('item.otpBadge.tooltip')}
                              </span>
                            </span>
                          )}
                          {item.updatedAt && (
                            <span className="whitespace-nowrap text-[10px] text-surface-400">
                              {formatDateShort(item.updatedAt)}
                            </span>
                          )}
                        </div>
                      </div>
                      <p className="truncate text-sm text-surface-500 dark:text-surface-400">
                        {item.username || ''}
                      </p>
                    </div>
                  </button>
                </div>
              );
            })}
          </div>
        ) : itemIds.length > 0 ? (
          <div className="flex flex-col items-center justify-center py-12 text-center">
            <div className="mb-3 text-4xl">🔍</div>
            <p className="text-sm font-medium text-surface-600 dark:text-surface-400">
              {t('filter.noMatches')}
            </p>
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center py-12 text-center">
            <div className="mb-3 text-4xl">📂</div>
            <p className="text-sm font-medium text-surface-600 dark:text-surface-400">
              No items yet
            </p>
            <p className="mt-1 text-xs text-surface-400 dark:text-surface-500">
              {currentFolderId
                ? 'Click "+ New Item" to add your first password entry.'
                : 'Select a folder from the sidebar to view its items.'}
            </p>
            {currentFolderId && onNewItem && (
              <div className="relative mt-4 flex" ref={templateMenuRef}>
                <button
                  className="bg-primary text-on-primary hover:bg-primary-container flex items-center gap-1.5 rounded-l-lg px-3 py-2 text-sm font-medium transition-colors"
                  onClick={onNewItem}
                >
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    className="h-4 w-4"
                    fill="none"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                    strokeWidth={2}
                  >
                    <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
                  </svg>
                  New Item
                </button>
                {onNewItemFromTemplate && (
                  <button
                    type="button"
                    className="bg-primary text-on-primary hover:bg-primary-container flex items-center justify-center rounded-r-lg border-l border-white/30 px-2 transition-colors"
                    onClick={() => setTemplateMenuOpen((open) => !open)}
                    aria-label={t('item.newItemFromTemplate')}
                    aria-haspopup="menu"
                    aria-expanded={templateMenuOpen}
                  >
                    <span aria-hidden="true">▾</span>
                  </button>
                )}
                {templateMenuOpen && onNewItemFromTemplate && (
                  <div
                    role="menu"
                    aria-label={t('item.chooseTemplate')}
                    className="absolute left-1/2 top-full z-50 mt-2 min-w-[200px] -translate-x-1/2 rounded-lg border border-surface-200 bg-white py-1 shadow-lg dark:border-surface-700 dark:bg-surface-800"
                    style={{ animation: 'fadeIn 0.1s ease-out' }}
                  >
                    {ITEM_TEMPLATES.map((template) => (
                      <button
                        key={template.id}
                        type="button"
                        role="menuitem"
                        className="flex w-full items-center gap-2 px-3 py-1.5 text-sm text-surface-700 transition-colors hover:bg-surface-100 dark:text-surface-300 dark:hover:bg-surface-700"
                        onClick={() => {
                          setTemplateMenuOpen(false);
                          onNewItemFromTemplate(template.id);
                        }}
                      >
                        <span aria-hidden="true">{template.emoji}</span>
                        {t(template.nameKey)}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {selectedIds.size > 0 && (
        <BulkActionBar
          selectedIds={[...selectedIds]}
          currentFolderId={currentFolderId}
          allSelectedFavorite={allSelectedFavorite}
          onClearSelection={handleClearSelection}
          onChanged={handleBulkChanged}
        />
      )}

      {/* Context menu */}
      {contextMenu && (
        <div
          ref={contextMenuRef}
          className="fixed z-50 min-w-[180px] rounded-lg border border-surface-200 bg-white py-1 shadow-lg dark:border-surface-700 dark:bg-surface-800"
          style={{ top: contextMenu.y, left: contextMenu.x, animation: 'fadeIn 0.1s ease-out' }}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            className="flex w-full items-center gap-2 px-3 py-1.5 text-sm text-surface-700 transition-colors hover:bg-surface-100 dark:text-surface-300 dark:hover:bg-surface-700"
            onClick={() => {
              onSelectItem(contextMenu.itemId);
              closeContextMenu();
            }}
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
                d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
              />
            </svg>
            Open
          </button>
          {onEditItem && (
            <button
              className="flex w-full items-center gap-2 px-3 py-1.5 text-sm text-surface-700 transition-colors hover:bg-surface-100 dark:text-surface-300 dark:hover:bg-surface-700"
              onClick={() => {
                onEditItem(contextMenu.itemId);
                closeContextMenu();
              }}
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
                  d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z"
                />
              </svg>
              Edit
            </button>
          )}
          <button
            className="flex w-full items-center gap-2 px-3 py-1.5 text-sm text-surface-700 transition-colors hover:bg-surface-100 dark:text-surface-300 dark:hover:bg-surface-700"
            onClick={() => {
              onToggleFavorite(contextMenu.itemId);
              closeContextMenu();
            }}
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
                d="M11.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.197-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.784-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z"
              />
            </svg>
            {items[contextMenu.itemId]?.isFavorite ? 'Remove Favorite' : 'Add to Favorites'}
          </button>
          {onDuplicateItem && (
            <button
              className="flex w-full items-center gap-2 px-3 py-1.5 text-sm text-surface-700 transition-colors hover:bg-surface-100 dark:text-surface-300 dark:hover:bg-surface-700"
              onClick={() => {
                onDuplicateItem(contextMenu.itemId);
                closeContextMenu();
              }}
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
              Duplicate
            </button>
          )}
          <div className="my-1 h-px bg-surface-200 dark:bg-surface-700" />
          <button
            className="flex w-full items-center gap-2 px-3 py-1.5 text-sm text-surface-700 transition-colors hover:bg-surface-100 dark:text-surface-300 dark:hover:bg-surface-700"
            onClick={() => {
              setMoveItemId(contextMenu.itemId);
              closeContextMenu();
            }}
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
                d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z"
              />
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 11v6m0 0l-2-2m2 2l2-2" />
            </svg>
            {t('item.moveToFolder')}
          </button>
          <button
            className="flex w-full items-center gap-2 px-3 py-1.5 text-sm text-danger-600 transition-colors hover:bg-danger-50 dark:text-danger-400 dark:hover:bg-danger-500/10"
            onClick={() => {
              onDeleteItem(contextMenu.itemId);
              closeContextMenu();
            }}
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
            Delete
          </button>
        </div>
      )}

      {moveItemId && (
        <MoveItemModal
          itemId={moveItemId}
          currentFolderId={items[moveItemId]?.folderId ?? null}
          onClose={() => setMoveItemId(null)}
        />
      )}
    </div>
  );
}
