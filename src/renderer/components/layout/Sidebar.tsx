import React, { useState, useCallback, useRef, useEffect } from 'react';
import { useUIStore } from '../../stores/uiStore';
import { useFolderStore } from '../../stores/folderStore';
import { useItemStore } from '../../stores/itemStore';
import { MAX_FIELD_LENGTHS } from '../../../shared/constants';
import { sanitizeField, validateCharacters } from '../../../shared/validation';
import { InlineFormField } from '../ui/FormField';
import { useTranslation } from '../../i18n/useTranslation';
import { useToast } from '../../hooks/useToast';
import type { Folder, TagWithCount } from '../../../shared/types';
import TreeNode from '../ui/TreeNode';
import VaultSwitcher from './VaultSwitcher';
import ConfirmDialog from '../ui/ConfirmDialog';
import ExportDialog from '../import-export/ExportDialog';
import { useAuthStore } from '../../stores/authStore';
import { useWebDavStore } from '../../stores/webdavStore';

/** Standard tag color palette (hex only; validated by the backend). */
const TAG_COLORS = [
  '#ef4444',
  '#f97316',
  '#f59e0b',
  '#eab308',
  '#22c55e',
  '#14b8a6',
  '#06b6d4',
  '#3b82f6',
  '#6366f1',
  '#8b5cf6',
  '#ec4899',
  '#64748b',
] as const;

const HEALTH_BADGE_STYLES: Record<string, string> = {
  A: 'bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-300',
  B: 'bg-lime-100 text-lime-700 dark:bg-lime-900/40 dark:text-lime-300',
  C: 'bg-yellow-100 text-yellow-700 dark:bg-yellow-900/40 dark:text-yellow-300',
  D: 'bg-orange-100 text-orange-700 dark:bg-orange-900/40 dark:text-orange-300',
  F: 'bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300',
};

function generateAlternativeName(baseName: string, existingNames: Set<string>): string {
  let counter = 2;
  let candidate = `${baseName} (${counter})`;
  while (existingNames.has(candidate.toLowerCase())) {
    counter++;
    candidate = `${baseName} (${counter})`;
  }
  return candidate;
}

function collectFolderNames(folders: Folder[]): Set<string> {
  const names = new Set<string>();
  const walk = (list: Folder[]) => {
    for (const f of list) {
      names.add(f.name.toLowerCase());
      if (f.children) walk(f.children);
    }
  };
  walk(folders);
  return names;
}

export default function Sidebar(): React.ReactElement {
  const {
    toggleQuickFind,
    setActiveView,
    activeView,
    selectedTagId,
    setSelectedTagId,
    toggleCenterPanel,
    setCenterPanelVisible,
    centerPanelVisible,
  } = useUIStore();
  const {
    folders,
    selectedFolderId,
    expandedFolderIds,
    setSelectedFolder,
    toggleExpandFolder,
    createFolder,
    updateFolder,
    deleteFolder,
    moveFolder,
    loadTree,
  } = useFolderStore();
  const {
    loadItems,
    items,
    selectedItemId,
    setSelectedItem,
    moveItem,
    loadFavorites,
    loadItemsByTag,
  } = useItemStore();
  const activeVaultName = useAuthStore((state) => state.activeVaultName);
  const { t } = useTranslation();
  const { showSuccess, showError } = useToast();
  const webDavEnabled = useWebDavStore((state) => state.config?.enabled ?? false);
  const webDavStatus = useWebDavStore((state) => state.status);
  const isSyncingWebDav = useWebDavStore((state) => state.isSyncing);
  const syncWebDavNow = useWebDavStore((state) => state.syncNow);

  const handleQuickWebDavSync = useCallback(async () => {
    const result = await syncWebDavNow();
    if (result.success) {
      if (result.outcome === 'conflict') {
        showError(t('settings.sync.webdav.syncConflict'));
      } else {
        showSuccess(t('settings.sync.webdav.syncCompleted'));
      }
    } else {
      showError(result.error || t('settings.sync.webdav.errors.syncFailed'));
    }
  }, [showError, showSuccess, syncWebDavNow, t]);

  const webDavDotClass =
    webDavStatus === 'synced'
      ? 'bg-green-500'
      : webDavStatus === 'syncing'
        ? 'bg-accent-500 animate-pulse'
        : webDavStatus === 'conflict'
          ? 'bg-amber-500'
          : webDavStatus === 'pending_retry'
            ? 'bg-amber-500 animate-pulse'
            : webDavStatus === 'error'
              ? 'bg-danger-500'
              : 'bg-surface-400';

  const [exportFolderTarget, setExportFolderTarget] = useState<{
    id: string;
    name: string;
  } | null>(null);
  const [newFolderName, setNewFolderName] = useState('');
  const [isCreatingFolder, setIsCreatingFolder] = useState(false);
  const [newFolderParentId, setNewFolderParentId] = useState<string | null>(null);
  const [createFolderError, setCreateFolderError] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const [tags, setTags] = useState<TagWithCount[]>([]);
  const [tagsOpen, setTagsOpen] = useState(true);
  const [favoritesCount, setFavoritesCount] = useState(0);
  const [trashCount, setTrashCount] = useState(0);
  const [authenticatorCount, setAuthenticatorCount] = useState(0);
  const [healthScore, setHealthScore] = useState<'A' | 'B' | 'C' | 'D' | 'F' | null>(null);
  const [tagMenu, setTagMenu] = useState<{ tagId: string; x: number; y: number } | null>(null);
  const [editingTag, setEditingTag] = useState<TagWithCount | null>(null);
  const [editTagName, setEditTagName] = useState('');
  const [editTagColor, setEditTagColor] = useState<string>('#6366f1');
  const [editTagError, setEditTagError] = useState<string | null>(null);
  const [deleteTagTarget, setDeleteTagTarget] = useState<TagWithCount | null>(null);
  const tagMenuRef = useRef<HTMLDivElement>(null);
  const newFolderInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    loadTree();
  }, [loadTree]);

  // Favorites counter, tag counts, and live health badge. Best-effort:
  // failures leave the last known values in place.
  const refreshSidebarData = useCallback(async () => {
    const [tagsResult, favoritesResult, healthResult, trashResult, authenticatorResult] =
      await Promise.allSettled([
        window.electron.tags.getAllWithCounts(),
        window.electron.items.getFavorites(),
        window.electron.health.analyze(),
        Promise.resolve().then(() => window.electron.trash.get()),
        Promise.resolve().then(() => window.electron.otp?.listConfigured?.()),
      ]);
    if (tagsResult.status === 'fulfilled') {
      setTags(tagsResult.value);
    }
    if (favoritesResult.status === 'fulfilled' && favoritesResult.value.success) {
      setFavoritesCount(favoritesResult.value.data.length);
    }
    if (healthResult.status === 'fulfilled' && healthResult.value.success) {
      setHealthScore(healthResult.value.data.score);
    }
    if (trashResult.status === 'fulfilled' && trashResult.value.success) {
      setTrashCount((trashResult.value.data ?? []).length);
    }
    if (authenticatorResult.status === 'fulfilled' && authenticatorResult.value?.success) {
      setAuthenticatorCount((authenticatorResult.value.data ?? []).length);
    }
  }, []);

  useEffect(() => {
    void refreshSidebarData();
  }, [refreshSidebarData]);

  // Refresh badges (debounced) whenever items change.
  useEffect(() => {
    const timer = setTimeout(() => {
      void refreshSidebarData();
    }, 500);
    return () => clearTimeout(timer);
  }, [items, refreshSidebarData]);

  const handleSelectFavorites = useCallback(() => {
    setSelectedItem(null);
    setSelectedFolder(null);
    setSelectedTagId(null);
    loadFavorites();
    setActiveView('favorites');
    if (!centerPanelVisible) {
      toggleCenterPanel();
    }
  }, [
    centerPanelVisible,
    loadFavorites,
    setActiveView,
    setSelectedFolder,
    setSelectedItem,
    setSelectedTagId,
    toggleCenterPanel,
  ]);

  const handleSelectTag = useCallback(
    (tagId: string) => {
      setSelectedItem(null);
      setSelectedFolder(null);
      setSelectedTagId(tagId);
      loadItemsByTag(tagId);
      setActiveView('tag');
      if (!centerPanelVisible) {
        toggleCenterPanel();
      }
    },
    [
      centerPanelVisible,
      loadItemsByTag,
      setActiveView,
      setSelectedFolder,
      setSelectedItem,
      setSelectedTagId,
      toggleCenterPanel,
    ],
  );

  useEffect(() => {
    if (isCreatingFolder && newFolderInputRef.current) {
      newFolderInputRef.current.focus();
    }
  }, [isCreatingFolder]);

  // Close the tag action menu on outside click or Escape.
  useEffect(() => {
    if (!tagMenu) return;
    const handleClick = (e: MouseEvent) => {
      if (tagMenuRef.current && !tagMenuRef.current.contains(e.target as Node)) {
        setTagMenu(null);
      }
    };
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setTagMenu(null);
    };
    document.addEventListener('mousedown', handleClick);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleClick);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [tagMenu]);

  const openTagMenuAtButton = useCallback((tagId: string, button: HTMLElement) => {
    const rect = button.getBoundingClientRect();
    setTagMenu({
      tagId,
      x: Math.max(8, rect.left - 150),
      y: rect.bottom + 4,
    });
  }, []);

  const openTagMenuAtPoint = useCallback((tagId: string, x: number, y: number) => {
    setTagMenu({ tagId, x: Math.max(8, x), y: Math.max(8, y) });
  }, []);

  const openTagEditor = useCallback((tag: TagWithCount) => {
    setEditingTag(tag);
    setEditTagName(tag.name);
    setEditTagColor(tag.color || '#6366f1');
    setEditTagError(null);
    setTagMenu(null);
  }, []);

  const handleSaveTagEdit = useCallback(async () => {
    if (!editingTag) return;
    const trimmed = editTagName.trim();
    if (trimmed.length === 0) {
      setEditTagError(t('tags.manage.nameRequired'));
      return;
    }
    if (trimmed.length > MAX_FIELD_LENGTHS.TAG_NAME) {
      setEditTagError(t('tags.manage.nameTooLong'));
      return;
    }
    const charError = validateCharacters('tagName', trimmed);
    if (charError) {
      setEditTagError(t(charError));
      return;
    }
    const duplicate = tags.some(
      (tag) => tag.id !== editingTag.id && tag.name.toLowerCase() === trimmed.toLowerCase(),
    );
    if (duplicate) {
      setEditTagError(t('tags.manage.duplicateError'));
      return;
    }

    try {
      const result = await window.electron.tags.update(editingTag.id, {
        name: trimmed,
        color: editTagColor,
      });
      const failed =
        result && typeof result === 'object' && 'success' in result && result.success === false;
      if (failed) {
        throw new Error(t('tags.manage.updateFailed'));
      }
      setEditingTag(null);
      await refreshSidebarData();
      window.dispatchEvent(new Event('sp-tags-changed'));
      showSuccess(t('tags.manage.updated'));
    } catch (err) {
      setEditTagError(err instanceof Error ? err.message : t('tags.manage.updateFailed'));
    }
  }, [editingTag, editTagName, editTagColor, tags, t, refreshSidebarData, showSuccess]);

  const handleConfirmDeleteTag = useCallback(async () => {
    if (!deleteTagTarget) return;
    const target = deleteTagTarget;
    setDeleteTagTarget(null);
    try {
      await window.electron.tags.delete(target.id);
      if (editingTag?.id === target.id) {
        setEditingTag(null);
      }
      if (activeView === 'tag' && selectedTagId === target.id) {
        setSelectedItem(null);
        setSelectedTagId(null);
        setActiveView('home');
      }
      await refreshSidebarData();
      window.dispatchEvent(new Event('sp-tags-changed'));
      showSuccess(t('tags.manage.deleted'));
    } catch {
      showError(t('tags.manage.deleteFailed'));
    }
  }, [
    deleteTagTarget,
    editingTag,
    activeView,
    selectedTagId,
    setSelectedItem,
    setSelectedTagId,
    setActiveView,
    refreshSidebarData,
    showSuccess,
    showError,
    t,
  ]);

  const handleSelectFolder = useCallback(
    (id: string) => {
      if (selectedFolderId === id) {
        setCenterPanelVisible(false);
        setTimeout(() => {
          setSelectedFolder(null);
          setActiveView('home');
        }, 320);
      } else {
        const isItemOpen = selectedItemId !== null;
        if (isItemOpen) {
          setSelectedItem(null);
          setCenterPanelVisible(false);
          setTimeout(() => {
            setSelectedFolder(id);
            loadItems(id);
            setActiveView('folder');
            setCenterPanelVisible(true);
          }, 320);
        } else {
          setSelectedFolder(id);
          loadItems(id);
          setActiveView('folder');
          if (!centerPanelVisible) {
            toggleCenterPanel();
          }
        }
      }
    },
    [
      selectedFolderId,
      selectedItemId,
      setSelectedFolder,
      loadItems,
      setActiveView,
      toggleCenterPanel,
      centerPanelVisible,
      setSelectedItem,
      setCenterPanelVisible,
    ],
  );

  const handleNewFolder = useCallback((parentId: string | null = null) => {
    setNewFolderParentId(parentId);
    setNewFolderName('');
    setCreateFolderError(null);
    setIsCreatingFolder(true);
  }, []);

  const handleCreateFolderSubmit = useCallback(async () => {
    const sanitized = sanitizeField('folderName', newFolderName);
    const name = sanitized.trim();
    if (sanitized !== newFolderName) {
      setNewFolderName(sanitized);
    }
    if (!name) {
      setIsCreatingFolder(false);
      setCreateFolderError(null);
      return;
    }

    const charError = validateCharacters('folderName', name);
    if (charError) {
      setCreateFolderError(t(charError));
      return;
    }

    const folder = await createFolder(newFolderParentId, name);
    if (folder) {
      setSelectedFolder(folder.id);
      loadItems(folder.id);
      setActiveView('folder');
      setIsCreatingFolder(false);
      setNewFolderName('');
      setNewFolderParentId(null);
      setCreateFolderError(null);
    } else {
      const existingNames = collectFolderNames(folders);
      if (existingNames.has(name.toLowerCase())) {
        const suggestion = generateAlternativeName(name, existingNames);
        setNewFolderName(suggestion);
        setCreateFolderError(t('validation.folderAlreadyExistsSuggestion', { suggestion }));
      }
    }
  }, [
    newFolderName,
    newFolderParentId,
    createFolder,
    setSelectedFolder,
    loadItems,
    setActiveView,
    folders,
    t,
  ]);

  const handleNewFolderNameChange = useCallback((value: string) => {
    const sanitized = sanitizeField('folderName', value);
    setNewFolderName(sanitized);
    setCreateFolderError(null);
  }, []);

  const handleCreateFolderKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Enter') {
        handleCreateFolderSubmit();
      } else if (e.key === 'Escape') {
        setIsCreatingFolder(false);
        setNewFolderName('');
        setNewFolderParentId(null);
        setCreateFolderError(null);
      }
    },
    [handleCreateFolderSubmit],
  );

  const handleRename = useCallback(
    async (id: string, newName: string): Promise<boolean> => {
      try {
        const result = await window.electron.folders.update(id, { name: newName });
        if (!result.success) {
          return false;
        }
        await loadTree();
        return true;
      } catch {
        return false;
      }
    },
    [loadTree],
  );

  const handleEmojiChange = useCallback(
    async (id: string, emoji: string) => {
      await updateFolder(id, { emoji });
    },
    [updateFolder],
  );

  const handleDelete = useCallback(
    async (id: string) => {
      await deleteFolder(id);
    },
    [deleteFolder],
  );

  const handleNewSubfolder = useCallback(
    (parentId: string) => {
      handleNewFolder(parentId);
    },
    [handleNewFolder],
  );

  const handleExportFolder = useCallback((folderId: string, folderName: string) => {
    setExportFolderTarget({ id: folderId, name: folderName });
  }, []);

  const handleDragStart = useCallback((e: React.DragEvent, folderId: string) => {
    e.dataTransfer.setData(
      'application/x-securepass-drag',
      JSON.stringify({ type: 'folder', id: folderId }),
    );
    e.dataTransfer.setData('text/plain', folderId);
    e.dataTransfer.effectAllowed = 'move';
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent, folderId: string) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    setDragOverId(folderId);
  }, []);

  const handleDrop = useCallback(
    async (e: React.DragEvent, targetFolderId: string) => {
      e.preventDefault();
      setDragOverId(null);

      let folderSourceId: string | null = e.dataTransfer.getData('text/plain') || null;
      let itemSourceId: string | null = null;

      const rawPayload = e.dataTransfer.getData('application/x-securepass-drag');
      if (rawPayload) {
        try {
          const payload = JSON.parse(rawPayload) as { type?: unknown; id?: unknown };
          if (payload.type === 'folder' && typeof payload.id === 'string') {
            folderSourceId = payload.id;
          } else if (payload.type === 'item' && typeof payload.id === 'string') {
            itemSourceId = payload.id;
          }
        } catch {
          // Malformed payload: fall back to the legacy text/plain folder drag.
        }
      }

      if (itemSourceId && itemSourceId !== targetFolderId) {
        const result = await moveItem(itemSourceId, targetFolderId);
        if (result.success) {
          const findFolderName = (list: Folder[]): string | null => {
            for (const folder of list) {
              if (folder.id === targetFolderId) return folder.name;
              if (folder.children) {
                const found = findFolderName(folder.children);
                if (found) return found;
              }
            }
            return null;
          };
          showSuccess(
            t('item.move.success', {
              folderName: findFolderName(folders) ?? targetFolderId,
            }),
          );
        } else {
          showError(
            result.error && /already exists/i.test(result.error)
              ? t('item.move.duplicateTitle')
              : t('item.move.error'),
          );
        }
        return;
      }

      if (folderSourceId && folderSourceId !== targetFolderId) {
        await moveFolder(folderSourceId, targetFolderId);
      }
    },
    [folders, moveFolder, moveItem, showError, showSuccess, t],
  );

  const handleDragLeave = useCallback(() => {
    setDragOverId(null);
  }, []);

  return (
    <aside className="flex h-full w-[220px] shrink-0 flex-col bg-[#f5f5f7] dark:bg-surface-850">
      {/* Vault Switcher */}
      <div className="shrink-0 pt-3">
        <VaultSwitcher />
      </div>

      {/* Quick Find */}
      <div className="px-3 pb-2">
        <button
          onClick={toggleQuickFind}
          className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm text-surface-500 transition-colors hover:bg-surface-200/60 dark:text-surface-400 dark:hover:bg-surface-700/60"
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            className="h-4 w-4 shrink-0"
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
          <span>Quick Find</span>
        </button>
      </div>

      {/* Content area */}
      <div className="relative flex-1 overflow-y-auto px-3 pb-2">
        {/* VAULTS Section */}
        <div className="mb-1">
          <div className="flex items-center justify-between px-2 py-1.5">
            <p className="text-[10px] font-semibold uppercase tracking-wider text-surface-400 dark:text-surface-500">
              Vaults
            </p>
            <button
              type="button"
              onClick={() => handleNewFolder(null)}
              className="flex items-center gap-0.5 rounded px-1 text-[10px] font-medium normal-case text-surface-500 transition-colors hover:bg-surface-200/60 hover:text-surface-700 dark:text-surface-400 dark:hover:bg-surface-700/60 dark:hover:text-surface-200"
              aria-label="New Folder"
            >
              <svg
                xmlns="http://www.w3.org/2000/svg"
                className="h-3 w-3"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2}
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
              </svg>
              New Folder
            </button>
          </div>
          <div className="space-y-0.5" role="tree">
            {folders.map((folder) => (
              <TreeNode
                key={folder.id}
                folder={folder}
                depth={0}
                selectedFolderId={selectedFolderId}
                expandedFolderIds={expandedFolderIds}
                onSelect={handleSelectFolder}
                onToggleExpand={toggleExpandFolder}
                onRename={handleRename}
                onDelete={handleDelete}
                onNewSubfolder={handleNewSubfolder}
                onExportFolder={handleExportFolder}
                onEmojiChange={handleEmojiChange}
                onDragStart={handleDragStart}
                onDragOver={handleDragOver}
                onDrop={handleDrop}
                onDragLeave={handleDragLeave}
                dragOverId={dragOverId}
              />
            ))}

            {folders.length === 0 && !isCreatingFolder && (
              <p className="px-2 py-2 text-xs italic text-surface-400 dark:text-surface-500">
                No vaults yet
              </p>
            )}

            {/* Inline new folder creation */}
            {isCreatingFolder && (
              <div
                className="rounded-md px-2 py-1.5 text-sm"
                style={{ paddingLeft: `${(newFolderParentId ? 20 : 0) + 8}px` }}
              >
                <div className="flex items-center gap-1.5">
                  <span className="shrink-0 text-base leading-none">📁</span>
                  <input
                    ref={newFolderInputRef}
                    className={`min-w-0 flex-1 rounded border bg-white px-1 py-0 text-sm outline-none ring-1 dark:bg-surface-800 ${
                      createFolderError
                        ? 'border-danger-400 ring-danger-400/50'
                        : 'border-accent-400 ring-accent-400/50'
                    }`}
                    placeholder="Vault name..."
                    value={newFolderName}
                    maxLength={MAX_FIELD_LENGTHS.FOLDER_NAME}
                    onChange={(e) => {
                      handleNewFolderNameChange(e.target.value);
                    }}
                    onBlur={handleCreateFolderSubmit}
                    onKeyDown={handleCreateFolderKeyDown}
                  />
                </div>
                <InlineFormField
                  error={createFolderError}
                  showCharCount={!createFolderError && newFolderName.length > 0}
                  charCount={{ current: newFolderName.length, max: MAX_FIELD_LENGTHS.FOLDER_NAME }}
                />
              </div>
            )}
          </div>
        </div>

        {/* Favorites shortcut */}
        <div className="mb-1 mt-2">
          <button
            className={`flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-sm transition-colors hover:bg-surface-200/60 dark:hover:bg-surface-700/60 ${
              activeView === 'favorites'
                ? 'bg-surface-200/70 text-surface-800 dark:bg-surface-700/60 dark:text-surface-100'
                : 'text-surface-700 dark:text-surface-300'
            }`}
            onClick={handleSelectFavorites}
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              className="h-4 w-4 shrink-0 text-amber-500"
              fill={activeView === 'favorites' ? 'currentColor' : 'none'}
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
            <span className="flex-1 truncate text-left">{t('sidebar.favorites')}</span>
            <span className="rounded bg-surface-200 px-1.5 py-0.5 text-[10px] font-semibold text-surface-600 dark:bg-surface-700 dark:text-surface-300">
              {favoritesCount}
            </span>
          </button>
        </div>

        {/* Tags (collapsible, with per-tag item counts) */}
        <div className="mb-1">
          <button
            className="flex w-full items-center gap-1 rounded-lg px-2 py-1.5 transition-colors hover:bg-surface-200/60 dark:hover:bg-surface-700/60"
            onClick={() => setTagsOpen((open) => !open)}
            aria-expanded={tagsOpen}
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              className={`h-3 w-3 shrink-0 text-surface-400 transition-transform ${tagsOpen ? 'rotate-90' : ''}`}
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2.5}
            >
              <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
            </svg>
            <span className="text-[10px] font-semibold uppercase tracking-wider text-surface-400">
              {t('sidebar.tags')}
            </span>
          </button>
          {tagsOpen &&
            (tags.length === 0 ? (
              <p className="px-2 py-1 text-xs italic text-surface-400">{t('sidebar.noTags')}</p>
            ) : (
              <div className="space-y-0.5">
                {tags.map((tag) => {
                  const isActiveTag = activeView === 'tag' && selectedTagId === tag.id;
                  return (
                    <div
                      key={tag.id}
                      className={`group flex items-center rounded-lg transition-colors hover:bg-surface-200/60 dark:hover:bg-surface-700/60 ${
                        isActiveTag ? 'bg-surface-200/70 dark:bg-surface-700/60' : ''
                      }`}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        openTagMenuAtPoint(tag.id, e.clientX, e.clientY);
                      }}
                    >
                      <button
                        className={`flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2 py-1.5 text-sm transition-colors ${
                          isActiveTag
                            ? 'text-surface-800 dark:text-surface-100'
                            : 'text-surface-700 dark:text-surface-300'
                        }`}
                        onClick={() => handleSelectTag(tag.id)}
                      >
                        <span
                          className="h-2 w-2 shrink-0 rounded-full"
                          style={{ backgroundColor: tag.color }}
                        />
                        <span className="flex-1 truncate text-left">{tag.name}</span>
                        <span className="text-[10px] text-surface-400">
                          {t('sidebar.tagItemCount', { count: tag.itemCount })}
                        </span>
                      </button>
                      <button
                        type="button"
                        aria-label={t('tags.manage.menu')}
                        className="mr-1 flex h-6 w-6 shrink-0 items-center justify-center rounded text-surface-400 opacity-0 transition-opacity hover:bg-surface-300/60 hover:text-surface-600 focus:opacity-100 group-hover:opacity-100 dark:hover:bg-surface-600/60"
                        onClick={(e) => {
                          e.stopPropagation();
                          openTagMenuAtButton(tag.id, e.currentTarget);
                        }}
                      >
                        <span aria-hidden="true" className="text-base leading-none">
                          ⋮
                        </span>
                      </button>
                    </div>
                  );
                })}
              </div>
            ))}
          {editingTag && (
            <div className="mx-1 mt-1.5 rounded-lg border border-surface-200 bg-white p-2.5 shadow-sm dark:border-surface-700 dark:bg-surface-800">
              <label
                className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-surface-400"
                htmlFor="tag-edit-name"
              >
                {t('tags.manage.nameLabel')}
              </label>
              <input
                id="tag-edit-name"
                type="text"
                value={editTagName}
                maxLength={MAX_FIELD_LENGTHS.TAG_NAME}
                onChange={(e) => {
                  setEditTagName(e.target.value);
                  setEditTagError(null);
                }}
                placeholder={t('tags.manage.namePlaceholder')}
                className="mb-2 w-full rounded-md border border-surface-200 bg-white px-2 py-1 text-sm text-surface-800 outline-none focus:border-accent-500 dark:border-surface-600 dark:bg-surface-850 dark:text-surface-200"
              />
              <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-surface-400">
                {t('tags.manage.colorLabel')}
              </div>
              <div className="mb-2 flex flex-wrap gap-1.5">
                {TAG_COLORS.map((color) => (
                  <button
                    key={color}
                    type="button"
                    aria-label={t('tags.manage.colorAria', { color })}
                    aria-pressed={editTagColor.toLowerCase() === color.toLowerCase()}
                    className={`h-5 w-5 rounded-full border-2 ${
                      editTagColor.toLowerCase() === color.toLowerCase()
                        ? 'border-surface-800 dark:border-white'
                        : 'border-transparent'
                    }`}
                    style={{ backgroundColor: color }}
                    onClick={() => setEditTagColor(color)}
                  />
                ))}
              </div>
              {editTagError && (
                <p className="mb-2 text-[11px] text-danger-600 dark:text-danger-400" role="alert">
                  {editTagError}
                </p>
              )}
              <div className="flex items-center justify-end gap-1.5">
                <button
                  type="button"
                  className="rounded-md px-2 py-1 text-xs text-surface-600 hover:bg-surface-100 dark:text-surface-300 dark:hover:bg-surface-700"
                  onClick={() => setEditingTag(null)}
                >
                  {t('tags.manage.cancel')}
                </button>
                <button
                  type="button"
                  className="rounded-md bg-accent-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-accent-700"
                  onClick={() => void handleSaveTagEdit()}
                >
                  {t('tags.manage.save')}
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Authenticator (2FA Hub) */}
        <button
          className={`flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-sm transition-colors hover:bg-surface-200/60 dark:hover:bg-surface-700/60 ${
            activeView === 'authenticator'
              ? 'bg-surface-200/70 text-surface-800 dark:bg-surface-700/60 dark:text-surface-100'
              : 'text-surface-700 dark:text-surface-300'
          }`}
          onClick={() => setActiveView('authenticator')}
          aria-label={t('sidebar.authenticator')}
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            className="h-4 w-4 shrink-0 text-emerald-500"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
            strokeWidth={2}
            aria-hidden="true"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              d="M12 11c0 3.517-1.009 6.799-2.753 9.571m-3.44-2.04l.054-.09A13.916 13.916 0 008 11a4 4 0 118 0c0 1.017-.07 2.019-.203 3m-2.118 6.844A21.88 21.88 0 0015.171 17m3.839 1.132c.645-2.266.99-4.659.99-7.132A8 8 0 008 4.07M3 15.364c.64-1.319 1-2.8 1-4.364 0-1.457.39-2.823 1.07-4"
            />
          </svg>
          <span className="flex-1 truncate text-left">{t('sidebar.authenticator')}</span>
          <span
            data-testid="authenticator-badge"
            className="rounded bg-surface-200 px-1.5 py-0.5 text-[10px] font-semibold text-surface-600 dark:bg-surface-700 dark:text-surface-300"
          >
            {authenticatorCount}
          </span>
        </button>

        {/* Password Health */}
        <button
          className="flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-sm text-surface-700 transition-colors hover:bg-surface-200/60 dark:text-surface-300 dark:hover:bg-surface-700/60"
          onClick={() => setActiveView('health')}
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            className="h-4 w-4 shrink-0 text-blue-500"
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
          <span className="flex-1 truncate text-left">Password Health</span>
          <span
            className={`rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase ${
              healthScore
                ? HEALTH_BADGE_STYLES[healthScore]
                : 'bg-surface-200 text-surface-500 dark:bg-surface-700 dark:text-surface-400'
            }`}
          >
            {healthScore ?? '—'}
          </span>
        </button>

        {/* Trash */}
        <button
          className="flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-sm text-surface-700 transition-colors hover:bg-surface-200/60 dark:text-surface-300 dark:hover:bg-surface-700/60"
          onClick={() => setActiveView('trash')}
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            className="h-4 w-4 shrink-0 text-surface-500 dark:text-surface-400"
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
          <span className="flex-1 truncate text-left">Trash</span>
          {trashCount > 0 && (
            <span className="rounded-full bg-surface-200 px-1.5 py-0.5 text-[10px] font-semibold text-surface-600 dark:bg-surface-700 dark:text-surface-300">
              {trashCount}
            </span>
          )}
        </button>
      </div>

      {/* Footer */}
      <div className="shrink-0 space-y-0.5 border-t border-surface-200/80 px-3 py-2 dark:border-surface-700/80">
        {webDavEnabled && (
          <button
            type="button"
            className={`flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-sm transition-colors hover:bg-surface-200/60 disabled:opacity-60 dark:hover:bg-surface-700/60 ${
              webDavStatus === 'pending_retry'
                ? 'text-amber-600 dark:text-amber-400'
                : 'text-surface-700 dark:text-surface-300'
            }`}
            disabled={isSyncingWebDav}
            onClick={() => void handleQuickWebDavSync()}
            title={
              webDavStatus === 'pending_retry'
                ? `${t('settings.sync.webdav.status.pending_retry')} — ${t('settings.sync.webdav.retry.pendingBadge')}`
                : t(`settings.sync.webdav.status.${webDavStatus}`)
            }
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              className="h-4 w-4 shrink-0 text-surface-500 dark:text-surface-400"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12"
              />
            </svg>
            <span className="flex-1 truncate text-left">
              {isSyncingWebDav
                ? t('settings.sync.webdav.syncing')
                : webDavStatus === 'pending_retry'
                  ? t('settings.sync.webdav.retry.pendingBadge')
                  : t('settings.sync.webdav.syncNow')}
            </span>
            <span className={`h-2 w-2 shrink-0 rounded-full ${webDavDotClass}`} />
          </button>
        )}
        <button
          className="flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-sm text-surface-700 transition-colors hover:bg-surface-200/60 dark:text-surface-300 dark:hover:bg-surface-700/60"
          onClick={() => setActiveView('settings')}
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            className="h-4 w-4 shrink-0 text-surface-500 dark:text-surface-400"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
            strokeWidth={2}
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"
            />
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
            />
          </svg>
          <span className="truncate">Settings</span>
        </button>
      </div>

      {/* Tag action menu (opened from ⋮ button or right-click) */}
      {tagMenu && (
        <div
          ref={tagMenuRef}
          className="fixed z-50 min-w-[160px] rounded-lg border border-surface-200 bg-white py-1 shadow-lg dark:border-surface-700 dark:bg-surface-800"
          style={{ top: tagMenu.y, left: tagMenu.x, animation: 'fadeIn 0.1s ease-out' }}
          role="menu"
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-2 px-3 py-1.5 text-sm text-surface-700 transition-colors hover:bg-surface-100 dark:text-surface-300 dark:hover:bg-surface-700"
            onClick={() => {
              const tag = tags.find((item) => item.id === tagMenu.tagId);
              if (tag) openTagEditor(tag);
              setTagMenu(null);
            }}
          >
            {t('tags.manage.edit')}
          </button>
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-2 px-3 py-1.5 text-sm text-danger-600 transition-colors hover:bg-danger-50 dark:text-danger-400 dark:hover:bg-danger-500/10"
            onClick={() => {
              const tag = tags.find((item) => item.id === tagMenu.tagId);
              if (tag) setDeleteTagTarget(tag);
              setTagMenu(null);
            }}
          >
            {t('tags.manage.delete')}
          </button>
        </div>
      )}

      {exportFolderTarget && (
        <ExportDialog
          isOpen={true}
          onClose={() => setExportFolderTarget(null)}
          lockedFormat="encrypted-json"
          scope={{
            type: 'folder',
            folderId: exportFolderTarget.id,
            includeSubfolders: true,
          }}
          scopeLabel={t('export.scope.folder', { name: exportFolderTarget.name })}
          activeVaultName={activeVaultName}
        />
      )}

      <ConfirmDialog
        isOpen={deleteTagTarget !== null}
        title={t('tags.manage.deleteTitle')}
        message={t('tags.manage.deleteMessage', { name: deleteTagTarget?.name ?? '' })}
        confirmLabel={t('tags.manage.deleteConfirm')}
        cancelLabel={t('tags.manage.cancel')}
        variant="danger"
        onConfirm={() => void handleConfirmDeleteTag()}
        onCancel={() => setDeleteTagTarget(null)}
      />
    </aside>
  );
}
