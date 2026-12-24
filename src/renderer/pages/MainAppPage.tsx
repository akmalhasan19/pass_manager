import React, { useCallback, useEffect, useState } from 'react';
import TitleBar from '../components/layout/TitleBar';
import Sidebar from '../components/layout/Sidebar';
import MainPanel from '../components/layout/MainPanel';
import QuickFind from '../components/layout/QuickFind';
import ToastContainer from '../components/ui/ToastContainer';
import ClipboardStatusPill from '../components/ui/ClipboardStatusPill';
import VaultConflictDialog from '../components/ui/VaultConflictDialog';
import SyncMergeConflictModal from '../components/ui/SyncMergeConflictModal';
import OtpOnboardingBanner from '../components/otp/OtpOnboardingBanner';
import ExtensionSetupBanner from '../components/extension/ExtensionSetupBanner';
import ExtensionPairingModal from '../components/extension/ExtensionPairingModal';
import UpdateBanner from '../components/ui/UpdateBanner';
import PasswordGenerator from '../components/widgets/PasswordGenerator';
import { useUpdateStore } from '../stores/updateStore';
import { useAutoLock } from '../hooks/useAutoLock';
import { useSecureClipboard } from '../hooks/useSecureClipboard';
import { useToast } from '../hooks/useToast';
import { useAuthStore } from '../stores/authStore';
import { useItemStore } from '../stores/itemStore';
import { useUIStore } from '../stores/uiStore';
import { useFolderStore } from '../stores/folderStore';
import {
  useWebDavStore,
  WEBDAV_CONFLICT_EVENT,
  WEBDAV_DATA_CHANGED_EVENT,
} from '../stores/webdavStore';
import { useTranslation } from '../i18n/useTranslation';
import {
  buildPresetCustomFields,
  getCustomFieldPreset,
  getItemTemplate,
  type ItemTemplateId,
} from '../utils/customFieldPresets';
import type { Folder } from '../../shared/types';
import type {
  VaultConflictInfo,
  VaultConflictResolution,
  VaultExternalChangeInfo,
  VaultMergePreview,
  SmartMergeCommitPayload,
} from '../../shared/types';

function flattenFolders(list: Folder[]): Folder[] {
  return list.flatMap((folder) => [
    folder,
    ...(folder.children ? flattenFolders(folder.children) : []),
  ]);
}

export default function MainAppPage(): React.ReactElement {
  const { timeRemaining, showWarning, extendTimer, isEnabled } = useAutoLock();
  const { t } = useTranslation();
  const [conflictInfo, setConflictInfo] = useState<VaultConflictInfo | null>(null);
  const [isResolvingConflict, setIsResolvingConflict] = useState(false);
  const [conflictError, setConflictError] = useState<string | null>(null);
  const [mergePreview, setMergePreview] = useState<VaultMergePreview | null>(null);
  const [mergeSource, setMergeSource] = useState<'vault' | 'webdav'>('vault');
  const [externalChange, setExternalChange] = useState<VaultExternalChangeInfo | null>(null);
  const [isReloadingExternal, setIsReloadingExternal] = useState(false);
  const [externalReloadError, setExternalReloadError] = useState<string | null>(null);
  const [passwordGeneratorOpen, setPasswordGeneratorOpen] = useState(false);
  const { copySecure } = useSecureClipboard();
  const { showError } = useToast();

  // Listen for cloud-drive sync conflicts pushed from the main process.
  useEffect(() => {
    window.electron.vaults.onConflictDetected((info) => {
      setConflictInfo(info);
      setMergePreview(null);
      setMergeSource('vault');
      setConflictError(null);
    });
    return () => {
      window.electron.vaults.removeConflictDetectedListener();
    };
  }, []);

  // Listen for live external changes on a portable vault's database file.
  useEffect(() => {
    window.electron.vaults.onExternalChangeDetected((info) => {
      setExternalChange(info);
      setExternalReloadError(null);
    });
    return () => {
      window.electron.vaults.removeExternalChangeDetectedListener();
    };
  }, []);

  const refreshVisibleData = useCallback(() => {
    const itemState = useItemStore.getState();
    const { activeView, selectedTagId } = useUIStore.getState();
    if (activeView === 'favorites') {
      void itemState.loadFavorites();
    } else if (activeView === 'tag' && selectedTagId) {
      void itemState.loadItemsByTag(selectedTagId);
    } else if (itemState.currentFolderId) {
      void itemState.loadItems(itemState.currentFolderId);
    }
    void useFolderStore.getState().loadTree();
  }, []);

  // Fase 3 (v0.17.0): WebDAV status stream, conflict events, and pull refresh.
  useEffect(() => {
    const cleanup = useWebDavStore.getState().initListeners();
    void useWebDavStore.getState().loadConfig();
    const onWebDavConflict = (event: Event) => {
      const detail = (event as CustomEvent<{ preview?: VaultMergePreview }>).detail;
      if (!detail?.preview) return;
      setMergePreview(detail.preview);
      setMergeSource('webdav');
      setConflictError(null);
    };
    const onWebDavDataChanged = () => {
      refreshVisibleData();
      void useWebDavStore.getState().loadConfig();
    };
    // Fase 3 (v0.18.0): hint the main process when connectivity returns so any
    // pending offline upload can be retried immediately.
    const onOnline = () => {
      void window.electron?.webdav?.notifyOnline?.();
    };
    window.addEventListener(WEBDAV_CONFLICT_EVENT, onWebDavConflict);
    window.addEventListener(WEBDAV_DATA_CHANGED_EVENT, onWebDavDataChanged);
    window.addEventListener('online', onOnline);
    return () => {
      window.removeEventListener(WEBDAV_CONFLICT_EVENT, onWebDavConflict);
      window.removeEventListener(WEBDAV_DATA_CHANGED_EVENT, onWebDavDataChanged);
      window.removeEventListener('online', onOnline);
      cleanup();
    };
  }, [refreshVisibleData]);

  const handleReloadFromDisk = useCallback(async () => {
    setIsReloadingExternal(true);
    setExternalReloadError(null);
    try {
      const result = await window.electron.vaults.reloadFromDisk();
      if (result.success) {
        setExternalChange(null);
        refreshVisibleData();
      } else {
        setExternalReloadError(result.error || t('vault.externalChange.reloadFailed'));
      }
    } catch {
      setExternalReloadError(t('vault.externalChange.reloadFailed'));
    } finally {
      setIsReloadingExternal(false);
    }
  }, [refreshVisibleData, t]);

  // Fase 2 (v0.10.0): subscribe to auto-updater events once for the whole
  // session; the returned cleanup removes every update listener on unmount.
  useEffect(() => {
    const cleanup = useUpdateStore.getState().initListeners();
    return cleanup;
  }, []);

  // Fase 1 (FOCUS_APP): receive deep-link navigation pushed from the main
  // process when the browser extension asks to open/focus the desktop app.
  useEffect(() => {
    const electron = window.electron;
    if (!electron?.app?.onNavigate) return;
    electron.app.onNavigate((event) => {
      useUIStore.getState().setPendingDeepLink(event);
    });
    return () => {
      electron.app.removeNavigateListener?.();
    };
  }, []);

  // Refresh visible lists when the browser extension creates/updates an
  // item (main process pushes `vault:itemsChanged`).
  useEffect(() => {
    window.electron.items.onItemsChanged(() => {
      const itemState = useItemStore.getState();
      const { activeView, selectedTagId } = useUIStore.getState();
      if (activeView === 'favorites') {
        void itemState.loadFavorites();
      } else if (activeView === 'tag' && selectedTagId) {
        void itemState.loadItemsByTag(selectedTagId);
      } else if (itemState.currentFolderId) {
        void itemState.loadItems(itemState.currentFolderId);
      }
      void useFolderStore.getState().loadTree();
    });
    return () => {
      window.electron.items.removeItemsChangedListener();
    };
  }, []);

  const handleResolveConflict = useCallback(
    async (resolution: VaultConflictResolution) => {
      if (!conflictInfo) return;
      setIsResolvingConflict(true);
      setConflictError(null);
      try {
        if (resolution === 'smart_merge') {
          // Inspect first; the merge preview modal handles per-item choices.
          const previewResult = await window.electron.vaults.inspectMerge(conflictInfo.vaultId);
          if (previewResult.success && previewResult.data) {
            setMergeSource('vault');
            setMergePreview(previewResult.data);
          } else {
            setConflictError(previewResult.error || t('vaultConflict.smartMerge.inspectFailed'));
          }
          return;
        }

        const result = await window.electron.vaults.resolveConflict({
          vaultId: conflictInfo.vaultId,
          resolution,
        });
        if (result.success) {
          setConflictInfo(null);
          if (resolution !== 'overwrite_disk') {
            // The main process reloaded the on-disk database; refresh the
            // visible data to match what is now in memory there.
            const currentFolderId = useItemStore.getState().currentFolderId ?? '';
            void useFolderStore.getState().loadTree();
            void useItemStore.getState().loadItems(currentFolderId);
          }
        } else {
          setConflictError(result.error || t('vaultConflict.error'));
        }
      } catch {
        setConflictError(
          resolution === 'smart_merge'
            ? t('vaultConflict.smartMerge.inspectFailed')
            : t('vaultConflict.error'),
        );
      } finally {
        setIsResolvingConflict(false);
      }
    },
    [conflictInfo, t],
  );

  const handleConfirmSmartMerge = useCallback(
    async (payload: SmartMergeCommitPayload) => {
      if (mergeSource === 'webdav') {
        setIsResolvingConflict(true);
        setConflictError(null);
        try {
          const result = await useWebDavStore.getState().resolveConflict({
            strategy: 'smart_merge',
            mergeChoices: payload,
          });
          if (result.success) {
            setMergePreview(null);
            setConflictInfo(null);
            setMergeSource('vault');
            refreshVisibleData();
          } else {
            setConflictError(result.error || t('settings.sync.webdav.errors.resolveFailed'));
          }
        } catch {
          setConflictError(t('settings.sync.webdav.errors.resolveFailed'));
        } finally {
          setIsResolvingConflict(false);
        }
        return;
      }
      if (!conflictInfo) return;
      setIsResolvingConflict(true);
      setConflictError(null);
      try {
        const result = await window.electron.vaults.resolveConflict({
          vaultId: conflictInfo.vaultId,
          resolution: 'smart_merge',
          mergeChoices: payload,
        });
        if (result.success) {
          setMergePreview(null);
          setConflictInfo(null);
          // Reflect the merged database immediately in both stores.
          refreshVisibleData();
        } else {
          setConflictError(result.error || t('vaultConflict.error'));
        }
      } catch {
        setConflictError(t('vaultConflict.error'));
      } finally {
        setIsResolvingConflict(false);
      }
    },
    [conflictInfo, mergeSource, refreshVisibleData, t],
  );

  const handleCancelSmartMerge = useCallback(() => {
    setMergePreview(null);
    setMergeSource('vault');
    setConflictError(null);
  }, []);

  const handleCreateItemFromTemplate = useCallback(
    async (templateId: ItemTemplateId) => {
      const template = getItemTemplate(templateId);
      if (!template) return;

      const folderState = useFolderStore.getState();
      const targetFolderId =
        useItemStore.getState().currentFolderId ??
        folderState.selectedFolderId ??
        flattenFolders(folderState.folders)[0]?.id ??
        null;
      if (!targetFolderId) return;

      try {
        const baseTitle = t(template.defaultTitleKey);
        const customFields = template.presetId
          ? buildPresetCustomFields(getCustomFieldPreset(template.presetId)!, 0)
          : undefined;
        const itemState = useItemStore.getState();

        let title = baseTitle;
        let newItem = await itemState.createItem(targetFolderId, {
          title,
          emoji: template.emoji,
          ...(customFields ? { customFields } : {}),
        });
        if (!newItem) {
          let counter = 2;
          while (counter <= 100) {
            title = `${baseTitle} (${counter})`;
            newItem = await itemState.createItem(targetFolderId, {
              title,
              emoji: template.emoji,
              ...(customFields ? { customFields } : {}),
            });
            if (newItem) break;
            counter++;
          }
        }

        if (newItem) {
          folderState.setSelectedFolder(targetFolderId);
          useItemStore.getState().setSelectedItem(newItem.id);
          useUIStore.getState().setActiveView('item');
          await useItemStore.getState().loadItems(targetFolderId);
        } else {
          showError(t('item.createFromTemplateFailed'));
        }
      } catch {
        showError(t('item.createFromTemplateFailed'));
      }
    },
    [showError, t],
  );

  const handleSwitchVault = useCallback(async (vaultId: string) => {
    useAuthStore.getState().setSelectedVaultId(vaultId);
    await useAuthStore.getState().lock();
  }, []);

  const handleUseGeneratedPassword = useCallback(
    async (password: string) => {
      await copySecure(password, 'password');
      setPasswordGeneratorOpen(false);
    },
    [copySecure],
  );

  const formatTime = (ms: number): string => {
    if (ms === Infinity) return '';
    const seconds = Math.ceil(ms / 1000);
    if (seconds >= 60) {
      const min = Math.floor(seconds / 60);
      const sec = seconds % 60;
      return `${min}m ${sec}s`;
    }
    return `${seconds}s`;
  };

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-white dark:bg-surface-900">
      <TitleBar />
      <OtpOnboardingBanner />
      <ExtensionSetupBanner />
      <UpdateBanner />
      {externalChange && (
        <div className="flex items-center justify-between gap-3 border-b border-accent-200 bg-accent-50 px-4 py-2 text-xs text-accent-800 dark:border-accent-800/50 dark:bg-accent-900/30 dark:text-accent-200">
          <span>{t('vault.externalChange.banner')}</span>
          {externalReloadError && (
            <span className="text-danger-600 dark:text-danger-400">{externalReloadError}</span>
          )}
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              className="notion-button h-7 text-xs"
              onClick={() => void handleReloadFromDisk()}
              disabled={isReloadingExternal}
            >
              {t('vault.externalChange.reloadNow')}
            </button>
            <button
              type="button"
              className="notion-button-ghost h-7 text-xs"
              onClick={() => {
                setExternalChange(null);
                setExternalReloadError(null);
              }}
              disabled={isReloadingExternal}
            >
              {t('vault.externalChange.dismiss')}
            </button>
          </div>
        </div>
      )}
      <div className="flex flex-1 overflow-hidden">
        <Sidebar />
        <MainPanel />
      </div>
      <QuickFind
        onOpenPasswordGenerator={() => setPasswordGeneratorOpen(true)}
        onCreateItemFromTemplate={handleCreateItemFromTemplate}
        onSwitchVault={handleSwitchVault}
      />
      {passwordGeneratorOpen && (
        <PasswordGenerator
          onUsePassword={(password) => void handleUseGeneratedPassword(password)}
          onClose={() => setPasswordGeneratorOpen(false)}
        />
      )}
      <VaultConflictDialog
        info={mergePreview ? null : conflictInfo}
        onResolve={handleResolveConflict}
        isResolving={isResolvingConflict}
        error={mergePreview ? null : conflictError}
      />
      <SyncMergeConflictModal
        preview={mergePreview}
        onConfirm={(payload) => void handleConfirmSmartMerge(payload)}
        onCancel={handleCancelSmartMerge}
        isCommitting={isResolvingConflict}
        error={mergePreview ? conflictError : null}
      />
      <ToastContainer />
      <ClipboardStatusPill />
      <ExtensionPairingModal />

      {/* Auto-lock idle warning */}
      {isEnabled && showWarning && (
        <div className="fixed bottom-6 left-1/2 z-50 -translate-x-1/2 animate-slide-up">
          <div className="flex items-center gap-4 rounded-xl border border-surface-600 bg-surface-800 px-5 py-3 text-white shadow-2xl dark:bg-surface-700">
            <div className="flex items-center gap-2">
              <svg
                xmlns="http://www.w3.org/2000/svg"
                className="h-5 w-5 shrink-0 text-warning-400"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2}
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"
                />
              </svg>
              <div>
                <p className="text-sm font-medium">Session expiring</p>
                <p className="text-xs text-surface-300">Auto-lock in {formatTime(timeRemaining)}</p>
              </div>
            </div>
            <button
              className="shrink-0 rounded-md bg-white/10 px-3 py-1.5 text-sm font-medium text-white transition-colors hover:bg-white/20"
              onClick={extendTimer}
            >
              Extend session
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
