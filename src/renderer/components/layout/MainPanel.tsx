import React, { useState, useCallback, useMemo, useEffect, useRef } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import Breadcrumb from './Breadcrumb';
import { useUIStore, type ActiveView } from '../../stores/uiStore';
import { useAuthStore } from '../../stores/authStore';
import { useFolderStore } from '../../stores/folderStore';
import { useItemStore } from '../../stores/itemStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { logger } from '../../../shared/logger';
import { useToast } from '../../hooks/useToast';
import { useTranslation } from '../../i18n/useTranslation';
import ItemDetailView from '../views/ItemDetailView';
import HomeView from '../views/HomeView';
import FolderView, { filterItemIds } from '../views/FolderView';
import SettingsView from '../views/SettingsView';
import PasswordHealthView from '../views/PasswordHealthView';
import TrashView from '../views/TrashView';
import AuthenticatorView from '../views/AuthenticatorView';
import MoveItemModal from '../items/MoveItemModal';
import {
  ITEM_TEMPLATES,
  buildPresetCustomFields,
  getCustomFieldPreset,
  getItemTemplate,
  type ItemTemplateId,
} from '../../utils/customFieldPresets';
import type { Folder, FolderFilterState, Item, Tag, ItemDecrypted } from '../../../shared/types';

const EMPTY_FILTER: FolderFilterState = {
  query: '',
  onlyWithOtp: false,
  onlyFavorites: false,
  onlyWithAttachments: false,
  onlyWeakOrOld: false,
};

export default function MainPanel(): React.ReactElement {
  const {
    activeView,
    setActiveView,
    selectedTagId,
    toggleQuickFind,
    centerPanelVisible,
    pendingDeepLink,
    clearPendingDeepLink,
  } = useUIStore();
  const { lock } = useAuthStore();
  const { showSuccess, showError, showInfo } = useToast();
  const { t } = useTranslation();
  const { folders, selectedFolderId, setSelectedFolder, loadTree } = useFolderStore();
  const { settings } = useSettingsStore();
  const {
    items,
    itemIds,
    currentFolderId,
    selectedItemId,
    loadItems,
    loadItemById,
    createItem,
    duplicateItem,
    updateItem,
    deleteItem,
    toggleFavorite,
    setSelectedItem,
  } = useItemStore();

  const [selectedItemDecrypted, setSelectedItemDecrypted] = useState<ItemDecrypted | null>(null);
  const [allTags, setAllTags] = useState<Tag[]>([]);
  const [isItemLoading, setIsItemLoading] = useState(false);
  const [isNewItem, setIsNewItem] = useState(false);
  const [listContextMenu, setListContextMenu] = useState<{
    itemId: string;
    x: number;
    y: number;
  } | null>(null);
  const [moveItemId, setMoveItemId] = useState<string | null>(null);
  const [filter, setFilter] = useState<FolderFilterState>(EMPTY_FILTER);
  const [templateMenuOpen, setTemplateMenuOpen] = useState(false);
  const templateMenuRef = useRef<HTMLDivElement>(null);
  const [filterPopoverOpen, setFilterPopoverOpen] = useState(false);
  const [attachmentItemIds, setAttachmentItemIds] = useState<Set<string>>(new Set());
  const filterPopoverRef = useRef<HTMLDivElement>(null);
  const listContextMenuRef = useRef<HTMLDivElement>(null);
  /** List view to return to after closing an item opened from favorites/tag. */
  const returnViewRef = useRef<ActiveView>('folder');

  const currentFolder = useMemo(() => {
    if (!selectedFolderId) return null;
    const findFolder = (list: Folder[]): Folder | null => {
      for (const f of list) {
        if (f.id === selectedFolderId) return f;
        if (f.children) {
          const found = findFolder(f.children);
          if (found) return found;
        }
      }
      return null;
    };
    return findFolder(folders);
  }, [folders, selectedFolderId]);

  const handleHomeClick = useCallback(() => {
    setActiveView('home');
    setSelectedFolder(null);
    setSelectedItem(null);
  }, [setActiveView, setSelectedFolder, setSelectedItem]);

  const handleBreadcrumbClick = useCallback(
    (folderId: string) => {
      setSelectedFolder(folderId);
      setSelectedItem(null);
      setActiveView('folder');
      loadItems(folderId);
    },
    [setSelectedFolder, setSelectedItem, setActiveView, loadItems],
  );

  // Fase 1 (FOCUS_APP): consume a deep-link pushed from the browser extension
  // via app:navigate. Cleared immediately after consumption.
  useEffect(() => {
    if (!pendingDeepLink) return;
    const deepLink = pendingDeepLink;
    clearPendingDeepLink();

    if (deepLink.route === 'settings') {
      setActiveView('settings');
      return;
    }
    if (deepLink.route === 'home') {
      setActiveView('home');
      return;
    }
    if (deepLink.route === 'newItem') {
      void (async () => {
        const flatten = (list: Folder[]): Folder[] =>
          list.flatMap((folder) => [folder, ...(folder.children ? flatten(folder.children) : [])]);
        const allFolders = flatten(folders);
        const targetFolderId = currentFolderId ?? selectedFolderId ?? allFolders[0]?.id ?? null;
        if (!targetFolderId) return;
        if (selectedFolderId !== targetFolderId) {
          setSelectedFolder(targetFolderId);
        }
        const title = deepLink.prefillTitle?.trim() ? deepLink.prefillTitle : 'Untitled';
        let newItem = await createItem(targetFolderId, {
          title,
          ...(deepLink.prefillUrl ? { url: deepLink.prefillUrl } : {}),
        });
        if (!newItem) {
          let counter = 2;
          while (counter <= 100) {
            newItem = await createItem(targetFolderId, {
              title: `${title} (${counter})`,
              ...(deepLink.prefillUrl ? { url: deepLink.prefillUrl } : {}),
            });
            if (newItem) break;
            counter++;
          }
        }
        if (newItem) {
          setIsNewItem(true);
          setSelectedItem(newItem.id);
          setActiveView('item');
          await loadItems(targetFolderId);
        }
      })();
    }
    // 'unlock' routes need no renderer action: focusing the window surfaces
    // the Lock Screen because the renderer derives it from auth state.
  }, [
    pendingDeepLink,
    clearPendingDeepLink,
    setActiveView,
    folders,
    currentFolderId,
    selectedFolderId,
    setSelectedFolder,
    createItem,
    setSelectedItem,
    loadItems,
  ]);

  const handleNewItem = useCallback(async () => {
    if (!currentFolderId) return;
    try {
      let title = 'Untitled';
      let newItem = await createItem(currentFolderId, { title });
      if (!newItem) {
        let counter = 2;
        while (counter <= 100) {
          title = `Untitled (${counter})`;
          newItem = await createItem(currentFolderId, { title });
          if (newItem) break;
          counter++;
        }
      }
      if (newItem) {
        setIsNewItem(true);
        setSelectedItem(newItem.id);
        setActiveView('item');
        await loadItems(currentFolderId);
      }
    } catch (err) {
      // SECURITY: Use centralized logger — sanitization prevents key/password leakage
      logger.error('Failed to create new item:', err);
    }
  }, [currentFolderId, createItem, setSelectedItem, setActiveView, loadItems]);

  const handleNewItemFromTemplate = useCallback(
    async (templateId: ItemTemplateId) => {
      if (!currentFolderId) return;
      const template = getItemTemplate(templateId);
      if (!template) return;

      try {
        const baseTitle = t(template.defaultTitleKey);
        const customFields = template.presetId
          ? buildPresetCustomFields(getCustomFieldPreset(template.presetId)!, 0)
          : undefined;

        let title = baseTitle;
        let newItem = await createItem(currentFolderId, {
          title,
          emoji: template.emoji,
          ...(customFields ? { customFields } : {}),
        });
        if (!newItem) {
          let counter = 2;
          while (counter <= 100) {
            title = `${baseTitle} (${counter})`;
            newItem = await createItem(currentFolderId, {
              title,
              emoji: template.emoji,
              ...(customFields ? { customFields } : {}),
            });
            if (newItem) break;
            counter++;
          }
        }

        if (newItem) {
          setIsNewItem(true);
          setSelectedItem(newItem.id);
          setActiveView('item');
          await loadItems(currentFolderId);
        } else {
          showError(t('item.createFromTemplateFailed'));
        }
      } catch (err) {
        // SECURITY: Use centralized logger — sanitization prevents key/password leakage
        logger.error('Failed to create item from template:', err);
        showError(t('item.createFromTemplateFailed'));
      }
    },
    [currentFolderId, createItem, loadItems, setActiveView, setSelectedItem, showError, t],
  );

  const handleDuplicateItem = useCallback(
    async (id: string) => {
      try {
        const duplicated = await duplicateItem(id);
        if (!duplicated) {
          showError(t('item.duplicateFailed'));
          return;
        }
        showSuccess(t('item.duplicateSuccess'));
        if (currentFolderId) {
          await loadItems(currentFolderId);
        }
        setIsNewItem(true);
        setSelectedItem(duplicated.id);
        setActiveView('item');
      } catch (err) {
        // SECURITY: Use centralized logger — sanitization prevents key/password leakage
        logger.error('Failed to duplicate item:', err);
        showError(t('item.duplicateFailed'));
      }
    },
    [
      currentFolderId,
      duplicateItem,
      loadItems,
      setActiveView,
      setSelectedItem,
      showError,
      showSuccess,
      t,
    ],
  );

  const handleSelectItem = useCallback(
    (id: string) => {
      if (id === selectedItemId) {
        setSelectedItem(null);
        setActiveView(returnViewRef.current);
        return;
      }
      returnViewRef.current =
        activeView === 'favorites' || activeView === 'tag'
          ? activeView
          : activeView === 'authenticator'
            ? 'authenticator'
            : 'folder';
      setIsNewItem(false);
      setSelectedItem(id);
      setActiveView('item');
    },
    [activeView, selectedItemId, setSelectedItem, setActiveView],
  );

  const handleBackToFolder = useCallback(() => {
    setActiveView(returnViewRef.current);
    setSelectedItem(null);
  }, [setActiveView, setSelectedItem]);

  const refreshAfterTrashRestore = useCallback(() => {
    void loadTree();
    const { currentFolderId: folderId, loadItems: loadFolderItems } = useItemStore.getState();
    if (folderId) {
      void loadFolderItems(folderId);
    }
  }, [loadTree]);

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
    if (!listContextMenu) return;
    const handleClick = (e: MouseEvent) => {
      if (listContextMenuRef.current && !listContextMenuRef.current.contains(e.target as Node)) {
        setListContextMenu(null);
      }
    };
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setListContextMenu(null);
    };
    document.addEventListener('mousedown', handleClick);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleClick);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [listContextMenu]);

  useEffect(() => {
    if (activeView === 'item' && selectedItemId) {
      setIsItemLoading(true);
      loadItemById(selectedItemId)
        .then(() => {
          setIsItemLoading(false);
        })
        .catch(() => {
          setIsItemLoading(false);
        });
    }
  }, [selectedItemId, activeView, loadItemById]);

  useEffect(() => {
    const currentItem = selectedItemId ? items[selectedItemId] : null;
    if (currentItem && 'password' in currentItem) {
      setSelectedItemDecrypted(currentItem as ItemDecrypted);
    } else {
      setSelectedItemDecrypted(null);
    }
  }, [items, selectedItemId]);

  useEffect(() => {
    window.electron.tags
      .getAll()
      .then((tags) => {
        setAllTags(tags);
      })
      .catch(() => {
        setAllTags([]);
      });
  }, []);

  // Refresh tags whenever the tag view opens (e.g. via QuickFind) so the
  // header resolves the selected tag name even if tags were created elsewhere.
  useEffect(() => {
    if (activeView !== 'tag') return;
    let cancelled = false;
    window.electron.tags
      .getAll()
      .then((tags) => {
        if (!cancelled) setAllTags(tags);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeView, selectedTagId]);

  // Keep tag state in sync when the Sidebar renames, recolors, or deletes a tag.
  useEffect(() => {
    const handleTagsChanged = () => {
      window.electron.tags
        .getAll()
        .then((tags) => setAllTags(tags))
        .catch(() => {});
    };
    window.addEventListener('sp-tags-changed', handleTagsChanged);
    return () => window.removeEventListener('sp-tags-changed', handleTagsChanged);
  }, []);

  // Reset active filters when switching folder, tag, favorites, or list view.
  const listContextKey =
    activeView === 'favorites'
      ? 'favorites'
      : activeView === 'tag'
        ? `tag:${selectedTagId ?? ''}`
        : activeView === 'folder' || activeView === 'item'
          ? `folder:${currentFolderId ?? ''}`
          : activeView;
  useEffect(() => {
    setFilter(EMPTY_FILTER);
    setFilterPopoverOpen(false);
  }, [listContextKey]);

  // Load attachment metadata lazily when the filter popover opens or the
  // Has Attachments toggle is active (single IPC call, no N+1 queries).
  useEffect(() => {
    if (!filterPopoverOpen && !filter.onlyWithAttachments) return;
    let cancelled = false;
    const api = window.electron.items?.getAttachmentItemIds;
    if (typeof api !== 'function') return;
    api()
      .then((result) => {
        if (!cancelled && result?.success && Array.isArray(result.data)) {
          setAttachmentItemIds(new Set(result.data));
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [filterPopoverOpen, filter.onlyWithAttachments]);

  useEffect(() => {
    if (!filterPopoverOpen) return;
    const handleClick = (e: MouseEvent) => {
      if (filterPopoverRef.current && !filterPopoverRef.current.contains(e.target as Node)) {
        setFilterPopoverOpen(false);
      }
    };
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setFilterPopoverOpen(false);
    };
    document.addEventListener('mousedown', handleClick);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleClick);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [filterPopoverOpen]);

  const handleItemUpdate = useCallback(
    async (id: string, fields: Record<string, unknown>): Promise<boolean> => {
      try {
        await updateItem(id, fields);
        return true;
      } catch {
        return false;
      }
    },
    [updateItem],
  );

  const handleItemDelete = useCallback(
    (id: string) => {
      deleteItem(id)
        .then(() => {
          handleBackToFolder();
        })
        .catch(() => {});
    },
    [deleteItem, handleBackToFolder],
  );

  const handleCreateTag = useCallback(async (name: string, color?: string): Promise<Tag | null> => {
    try {
      const tag = await window.electron.tags.create(name, color);
      setAllTags((prev) => [...prev, tag]);
      return tag;
    } catch {
      return null;
    }
  }, []);

  const handleAttachTag = useCallback(
    async (itemId: string, tagId: string) => {
      await window.electron.tags.attach(itemId, tagId);
      if (selectedItemId) {
        await loadItemById(selectedItemId);
      }
    },
    [selectedItemId, loadItemById],
  );

  const handleDetachTag = useCallback(
    async (itemId: string, tagId: string) => {
      await window.electron.tags.detach(itemId, tagId);
      if (selectedItemId) {
        await loadItemById(selectedItemId);
      }
    },
    [selectedItemId, loadItemById],
  );

  const handleFileAttach = useCallback(async (itemId: string) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      try {
        await window.electron.files.attach(itemId, (file as File & { path: string }).path);
      } catch (err) {
        logger.error('Failed to attach file:', err);
      }
    };
    input.click();
  }, []);

  const handleFileSaveAs = useCallback(
    async (attachmentId: string) => {
      try {
        const result = await window.electron.files.saveAs(attachmentId);
        if (!result.success) {
          showError(t('item.attachments.saveAsFailed'));
          return;
        }
        if (result.data) {
          showSuccess(t('item.attachments.savedTo', { path: result.data.filePath }));
          showInfo(t('item.attachments.saveAsWarning'));
        }
      } catch (err) {
        logger.error('Failed to save file:', err);
        showError(t('item.attachments.saveAsFailed'));
      }
    },
    [showError, showInfo, showSuccess, t],
  );

  const handleFileDelete = useCallback(async (attachmentId: string) => {
    try {
      await window.electron.files.delete(attachmentId);
    } catch (err) {
      logger.error('Failed to delete file:', err);
    }
  }, []);

  const showDetailPanel = activeView === 'item' && selectedItemId;
  const showFolderList = activeView !== 'home';
  const selectedTag = selectedTagId ? allTags.find((tag) => tag.id === selectedTagId) : undefined;
  const listTitle =
    activeView === 'favorites'
      ? t('sidebar.favorites')
      : activeView === 'tag'
        ? `#${selectedTag?.name ?? ''}`
        : currentFolder?.name || 'All Items';
  const currentItem = selectedItemId
    ? (items[selectedItemId] as Item | ItemDecrypted | undefined)
    : null;
  const breadcrumbFolderId = showDetailPanel
    ? selectedFolderId || currentItem?.folderId || null
    : centerPanelVisible
      ? selectedFolderId
      : null;
  const breadcrumbSelectedItem = showDetailPanel
    ? selectedItemDecrypted || currentItem || null
    : null;
  const activeFilterCount =
    (filter.query.trim().length > 0 ? 1 : 0) +
    (filter.onlyWithOtp ? 1 : 0) +
    (filter.onlyFavorites ? 1 : 0) +
    (filter.onlyWithAttachments ? 1 : 0) +
    (filter.onlyWeakOrOld ? 1 : 0);
  const filteredCount = filterItemIds(
    items,
    itemIds,
    filter,
    attachmentItemIds,
    settings.passwordHealthOldDays,
  ).length;

  if (activeView === 'home') {
    return (
      <div className="relative flex flex-1 overflow-hidden">
        <div className="flex h-full min-w-0 flex-1 flex-col">
          <HomeView />
        </div>
      </div>
    );
  }

  const standaloneToolbar = (
    <div className="flex h-12 shrink-0 items-center justify-end border-b border-surface-200 bg-white/50 px-4 backdrop-blur-sm dark:border-surface-700 dark:bg-surface-850/50">
      <button
        className="flex h-8 items-center rounded-lg px-2 transition-colors hover:bg-surface-100 dark:hover:bg-surface-800"
        onClick={() => lock()}
        aria-label="Lock vault"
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
            d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z"
          />
        </svg>
      </button>
    </div>
  );

  if (activeView === 'settings') {
    return (
      <div className="relative flex flex-1 overflow-hidden">
        <div className="flex h-full min-w-0 flex-1 flex-col">
          {standaloneToolbar}
          <div className="min-h-0 flex-1 overflow-hidden">
            <SettingsView />
          </div>
        </div>
      </div>
    );
  }

  if (activeView === 'health') {
    return (
      <div className="relative flex flex-1 overflow-hidden">
        <div className="flex h-full min-w-0 flex-1 flex-col">
          {standaloneToolbar}
          <div className="min-h-0 flex-1 overflow-hidden">
            <PasswordHealthView onSelectItem={handleSelectItem} />
          </div>
        </div>
      </div>
    );
  }

  if (activeView === 'trash') {
    return (
      <div className="relative flex flex-1 overflow-hidden">
        <div className="flex h-full min-w-0 flex-1 flex-col">
          {standaloneToolbar}
          <div className="min-h-0 flex-1 overflow-hidden">
            <TrashView onRestored={refreshAfterTrashRestore} />
          </div>
        </div>
      </div>
    );
  }

  if (activeView === 'authenticator') {
    return (
      <div className="relative flex flex-1 overflow-hidden">
        <div className="flex h-full min-w-0 flex-1 flex-col">
          {standaloneToolbar}
          <div className="min-h-0 flex-1 overflow-hidden">
            <AuthenticatorView onSelectItem={handleSelectItem} />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="relative flex flex-1 overflow-hidden">
      {/* Center Panel - Folder List */}
      <AnimatePresence>
        {showFolderList && (
          <motion.div
            key="center-panel"
            className="flex h-full shrink-0 flex-col border-r border-surface-200 bg-white dark:border-surface-700 dark:bg-surface-850"
            initial={{ x: '-100%', opacity: 0 }}
            animate={{
              x: centerPanelVisible ? 0 : '-100%',
              opacity: centerPanelVisible ? 1 : 0,
              width: centerPanelVisible ? (showDetailPanel ? 320 : '100%') : 0,
            }}
            exit={{ x: '-100%', opacity: 0 }}
            transition={{ duration: 0.32, ease: [0.16, 1, 0.3, 1] }}
          >
            {/* Header */}
            <div className="flex shrink-0 flex-col">
              {/* Breadcrumb */}
              <div className="flex h-12 shrink-0 items-center px-4">
                <Breadcrumb
                  folders={folders}
                  selectedFolderId={selectedFolderId}
                  selectedItem={null}
                  onHomeClick={handleHomeClick}
                  onFolderClick={handleBreadcrumbClick}
                />
              </div>
              {/* Divider */}
              <div className="border-t border-surface-200 dark:border-surface-700" />
              {/* Title Row */}
              <div className="flex h-14 shrink-0 items-center justify-between border-b border-surface-200 px-4 dark:border-surface-700">
                <h1 className="truncate text-lg font-semibold text-surface-800 dark:text-surface-200">
                  {listTitle}
                </h1>
                <div className="flex items-center gap-1">
                  <div className="relative" ref={filterPopoverRef}>
                    <button
                      className={`relative flex h-8 w-8 items-center justify-center rounded-lg transition-colors hover:bg-surface-100 dark:hover:bg-surface-800 ${
                        activeFilterCount > 0
                          ? 'text-accent-600 dark:text-accent-400'
                          : 'text-surface-500'
                      }`}
                      aria-label="Filter"
                      aria-expanded={filterPopoverOpen}
                      onClick={() => setFilterPopoverOpen((open) => !open)}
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
                          d="M3 4a1 1 0 011-1h16a1 1 0 011 1v2.586a1 1 0 01-.293.707l-6.414 6.414a1 1 0 00-.293.707V17l-4 4v-6.586a1 1 0 00-.293-.707L3.293 7.293A1 1 0 013 6.586V4z"
                        />
                      </svg>
                      {activeFilterCount > 0 && (
                        <span
                          className="absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-accent-600 px-1 text-[10px] font-semibold text-white"
                          data-testid="filter-active-count"
                        >
                          {activeFilterCount}
                        </span>
                      )}
                    </button>
                    {filterPopoverOpen && (
                      <div
                        className="absolute right-0 top-full z-50 mt-1 w-72 rounded-xl border border-surface-200 bg-white p-3 shadow-lg dark:border-surface-700 dark:bg-surface-800"
                        style={{ animation: 'fadeIn 0.1s ease-out' }}
                      >
                        <div className="mb-2 text-xs font-semibold uppercase tracking-wider text-surface-400">
                          {t('filter.title')}
                        </div>
                        <input
                          type="text"
                          value={filter.query}
                          onChange={(e) =>
                            setFilter((prev) => ({ ...prev, query: e.target.value }))
                          }
                          placeholder={t('filter.searchPlaceholder')}
                          aria-label={t('filter.searchPlaceholder')}
                          className="mb-2 w-full rounded-lg border border-surface-200 bg-white px-2.5 py-1.5 text-sm text-surface-800 outline-none focus:border-accent-500 dark:border-surface-700 dark:bg-surface-850 dark:text-surface-200"
                        />
                        <div className="mb-2 flex flex-wrap gap-1.5">
                          {(
                            [
                              ['onlyWithOtp', 'filter.has2fa'],
                              ['onlyFavorites', 'filter.favorites'],
                              ['onlyWithAttachments', 'filter.hasAttachments'],
                              ['onlyWeakOrOld', 'filter.oldPassword'],
                            ] as const
                          ).map(([key, labelKey]) => {
                            const active = filter[key];
                            return (
                              <button
                                key={key}
                                type="button"
                                aria-pressed={active}
                                className={`rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ${
                                  active
                                    ? 'border-accent-500 bg-accent-50 text-accent-700 dark:bg-accent-900/30 dark:text-accent-300'
                                    : 'border-surface-200 text-surface-600 hover:bg-surface-100 dark:border-surface-600 dark:text-surface-300 dark:hover:bg-surface-700'
                                }`}
                                onClick={() =>
                                  setFilter((prev) => ({ ...prev, [key]: !prev[key] }))
                                }
                              >
                                {t(labelKey)}
                              </button>
                            );
                          })}
                        </div>
                        <div className="flex items-center justify-between gap-2 border-t border-surface-200 pt-2 dark:border-surface-700">
                          <span className="text-[11px] text-surface-500 dark:text-surface-400">
                            {t('filter.showing', { shown: filteredCount, total: itemIds.length })}
                          </span>
                          <button
                            type="button"
                            className="text-xs font-medium text-accent-600 hover:underline dark:text-accent-400"
                            onClick={() => setFilter(EMPTY_FILTER)}
                          >
                            {t('filter.clear')}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                  <button
                    className="flex h-8 w-8 items-center justify-center rounded-lg text-accent-600 transition-colors hover:bg-accent-50 dark:text-accent-400 dark:hover:bg-accent-900/20"
                    onClick={handleNewItem}
                    aria-label="New Item"
                  >
                    <svg
                      xmlns="http://www.w3.org/2000/svg"
                      className="h-4 w-4"
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                      strokeWidth={2.5}
                    >
                      <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
                    </svg>
                  </button>
                </div>
              </div>
            </div>

            {/* Content */}
            <div className="flex min-h-0 flex-1 flex-col">
              <FolderView
                key={`${activeView}-${currentFolderId ?? selectedTagId ?? 'root'}`}
                items={items}
                itemIds={itemIds}
                currentFolderId={currentFolderId}
                onSelectItem={handleSelectItem}
                onDeleteItem={handleItemDelete}
                onToggleFavorite={(id) => void toggleFavorite(id)}
                onDuplicateItem={handleDuplicateItem}
                onNewItem={handleNewItem}
                onNewItemFromTemplate={handleNewItemFromTemplate}
                filter={filter}
                attachmentItemIds={attachmentItemIds}
                oldPasswordDays={settings.passwordHealthOldDays}
              />
            </div>

            {/* New Item Button (split button — v0.8.0 Fase 3) */}
            <div className="border-t border-surface-200 p-3 dark:border-surface-700">
              <div className="relative flex" ref={templateMenuRef}>
                <button
                  className="flex flex-1 items-center justify-center gap-2 rounded-l-xl py-3 text-sm font-medium text-white shadow-lg transition-all active:scale-[0.98]"
                  style={{ backgroundColor: '#5E5CE6' }}
                  onClick={handleNewItem}
                >
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    className="h-4 w-4"
                    fill="none"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                    strokeWidth={2.5}
                  >
                    <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
                  </svg>
                  <span>New Item</span>
                </button>
                <button
                  type="button"
                  className="flex items-center justify-center rounded-r-xl border-l border-white/30 px-2 text-white shadow-lg transition-all active:scale-[0.98]"
                  style={{ backgroundColor: '#5E5CE6' }}
                  onClick={() => setTemplateMenuOpen((open) => !open)}
                  aria-label={t('item.newItemFromTemplate')}
                  aria-haspopup="menu"
                  aria-expanded={templateMenuOpen}
                >
                  <span aria-hidden="true">▾</span>
                </button>
                {templateMenuOpen && (
                  <div
                    role="menu"
                    aria-label={t('item.chooseTemplate')}
                    className="absolute bottom-full right-0 z-50 mb-2 min-w-[200px] rounded-lg border border-surface-200 bg-white py-1 shadow-lg dark:border-surface-700 dark:bg-surface-800"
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
                          void handleNewItemFromTemplate(template.id);
                        }}
                      >
                        <span aria-hidden="true">{template.emoji}</span>
                        {t(template.nameKey)}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Right Panel - Detail View (slides in from right) */}
      <AnimatePresence>
        {showDetailPanel && (
          <motion.div
            key="detail-panel"
            initial={{ x: '100%', opacity: 0 }}
            animate={{ x: 0, opacity: 1 }}
            exit={{ x: '100%', opacity: 0 }}
            transition={{ duration: 0.32, ease: [0.16, 1, 0.3, 1] }}
            className="absolute right-0 top-0 flex h-full flex-col overflow-hidden bg-white dark:bg-surface-900"
            style={{ width: centerPanelVisible ? 'calc(100% - 320px)' : '100%' }}
          >
            {/* Toolbar */}
            <div className="flex h-12 shrink-0 items-center justify-between border-b border-surface-200 bg-white/50 px-4 backdrop-blur-sm dark:border-surface-700 dark:bg-surface-850/50">
              <Breadcrumb
                folders={folders}
                selectedFolderId={breadcrumbFolderId}
                selectedItem={breadcrumbSelectedItem}
                onHomeClick={handleHomeClick}
                onFolderClick={handleBreadcrumbClick}
              />

              <div className="flex shrink-0 items-center gap-1">
                <button
                  className="flex h-8 items-center gap-1.5 rounded-lg px-2 text-xs transition-colors hover:bg-surface-100 dark:hover:bg-surface-800"
                  onClick={toggleQuickFind}
                  aria-label="Quick Find"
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
                      d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"
                    />
                  </svg>
                  <span className="hidden text-xs text-surface-400 sm:inline">K</span>
                </button>
                <button
                  className="flex h-8 items-center rounded-lg px-2 transition-colors hover:bg-surface-100 dark:hover:bg-surface-800"
                  onClick={() => lock()}
                  aria-label="Lock vault"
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
                      d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z"
                    />
                  </svg>
                </button>
              </div>
            </div>

            {/* Content area */}
            <div className="notion-scrollbar relative flex-1 overflow-y-auto">
              <ItemDetailView
                item={selectedItemDecrypted}
                isLoading={isItemLoading}
                isNewItem={isNewItem}
                onUpdate={handleItemUpdate}
                onDelete={handleItemDelete}
                onBack={handleBackToFolder}
                allTags={allTags}
                onCreateTag={handleCreateTag}
                onAttachTag={handleAttachTag}
                onDetachTag={handleDetachTag}
                onFileAttach={handleFileAttach}
                onFileSaveAs={handleFileSaveAs}
                onFileDelete={handleFileDelete}
                onDuplicate={handleDuplicateItem}
              />
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Right Panel - Empty State (shown when no detail item is selected) */}
      <AnimatePresence>
        {!showDetailPanel && (
          <motion.div
            key="empty-panel"
            initial={{ opacity: 1 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.32, ease: [0.16, 1, 0.3, 1] }}
            className="flex flex-1 flex-col overflow-hidden bg-white dark:bg-surface-900"
          >
            {/* Toolbar */}
            <div className="flex h-12 shrink-0 items-center justify-between border-b border-surface-200 bg-white/50 px-4 backdrop-blur-sm dark:border-surface-700 dark:bg-surface-850/50">
              <Breadcrumb
                folders={folders}
                selectedFolderId={breadcrumbFolderId}
                selectedItem={breadcrumbSelectedItem}
                onHomeClick={handleHomeClick}
                onFolderClick={handleBreadcrumbClick}
              />

              <div className="flex shrink-0 items-center gap-1">
                <button
                  className="flex h-8 items-center gap-1.5 rounded-lg px-2 text-xs transition-colors hover:bg-surface-100 dark:hover:bg-surface-800"
                  onClick={toggleQuickFind}
                  aria-label="Quick Find"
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
                      d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"
                    />
                  </svg>
                  <span className="hidden text-xs text-surface-400 sm:inline">K</span>
                </button>
                <button
                  className="flex h-8 items-center rounded-lg px-2 transition-colors hover:bg-surface-100 dark:hover:bg-surface-800"
                  onClick={() => lock()}
                  aria-label="Lock vault"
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
                      d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z"
                    />
                  </svg>
                </button>
              </div>
            </div>

            {/* Content area */}
            <div className="notion-scrollbar relative flex-1 overflow-y-auto">
              <div className="flex h-full flex-col items-center justify-center px-6 text-center">
                <div className="mb-6 flex h-20 w-20 items-center justify-center rounded-2xl bg-surface-100 dark:bg-surface-800">
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    className="h-10 w-10 text-surface-400 dark:text-surface-500"
                    fill="none"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                    strokeWidth={1.5}
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      d="M19.5 14.25v-2.625a3.375 3.375 0 00-3.375-3.375h-1.5A1.125 1.125 0 0113.5 7.125v-1.5a3.375 3.375 0 00-3.375-3.375H8.25m0 12.75h7.5m-7.5 3H12M10.5 2.25H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 00-9-9z"
                    />
                  </svg>
                </div>
                <h2 className="mb-2 text-xl font-semibold text-surface-800 dark:text-surface-200">
                  Select an item to view details
                </h2>
                <p className="max-w-xs text-sm text-surface-500 dark:text-surface-400">
                  Choose a password or secure note from the list to see its full information here.
                </p>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Item list context menu (Move to Folder) */}
      {listContextMenu && (
        <div
          ref={listContextMenuRef}
          className="fixed z-50 min-w-[180px] rounded-lg border border-surface-200 bg-white py-1 shadow-lg dark:border-surface-700 dark:bg-surface-800"
          style={{
            top: listContextMenu.y,
            left: listContextMenu.x,
            animation: 'fadeIn 0.1s ease-out',
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            className="flex w-full items-center gap-2 px-3 py-1.5 text-sm text-surface-700 transition-colors hover:bg-surface-100 dark:text-surface-300 dark:hover:bg-surface-700"
            onClick={() => {
              setMoveItemId(listContextMenu.itemId);
              setListContextMenu(null);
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
            className="flex w-full items-center gap-2 px-3 py-1.5 text-sm text-surface-700 transition-colors hover:bg-surface-100 dark:text-surface-300 dark:hover:bg-surface-700"
            onClick={() => {
              void handleDuplicateItem(listContextMenu.itemId);
              setListContextMenu(null);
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
            {t('item.duplicate')}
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
