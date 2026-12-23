import React, { useState, useCallback, useRef, useEffect, useMemo } from 'react';
import { useFolderStore } from '../../stores/folderStore';
import { useItemStore } from '../../stores/itemStore';
import { useUIStore } from '../../stores/uiStore';
import { useAuthStore } from '../../stores/authStore';
import { MAX_FIELD_LENGTHS } from '../../../shared/constants';
import { sanitizeField, validateField } from '../../../shared/validation';
import { useTranslation } from '../../i18n/useTranslation';
import { useSecureClipboard } from '../../hooks/useSecureClipboard';
import { InlineFormField } from '../ui/FormField';
import type {
  AutoBackupSnapshotInfo,
  BreachCheckReport,
  Folder,
  HealthReport,
  Item,
  RecoveryKitInfo,
  VaultRegistryEntry,
} from '../../../shared/types';

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const BANNER_DISMISS_KEY = 'home.securityBannerDismissed';

function flattenFolders(folders: Folder[]): Folder[] {
  const result: Folder[] = [];
  for (const folder of folders) {
    result.push(folder);
    if (folder.children) {
      result.push(...flattenFolders(folder.children));
    }
  }
  return result;
}

function readBannerDismissed(): boolean {
  try {
    return sessionStorage.getItem(BANNER_DISMISS_KEY) === '1';
  } catch {
    return false;
  }
}

function formatDateShort(ts: number): string {
  if (!ts) return '';
  const diff = Date.now() - ts;
  const minutes = Math.floor(diff / 60000);
  const hours = Math.floor(diff / 3600000);
  const days = Math.floor(diff / 86400000);
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${minutes}m ago`;
  if (hours < 24) return `${hours}h ago`;
  if (days < 7) return `${days}d ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export default function HomeView(): React.ReactElement {
  const { folders, createFolder, setSelectedFolder } = useFolderStore();
  const { loadItems, loadFavorites, setSelectedItem, items: storeItems } = useItemStore();
  const { setActiveView, toggleQuickFind } = useUIStore();
  const { lock } = useAuthStore();
  const { t } = useTranslation();
  const { copySecure } = useSecureClipboard();

  const [isCreating, setIsCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [nameError, setNameError] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  const [favorites, setFavorites] = useState<Item[]>([]);
  const [allItems, setAllItems] = useState<Item[]>([]);
  const [health, setHealth] = useState<HealthReport | null>(null);
  const [breachReport, setBreachReport] = useState<BreachCheckReport | null>(null);
  const [recovery, setRecovery] = useState<RecoveryKitInfo | null>(null);
  const [snapshots, setSnapshots] = useState<AutoBackupSnapshotInfo[]>([]);
  const [snapshotsLoaded, setSnapshotsLoaded] = useState(false);
  const [activeVault, setActiveVault] = useState<VaultRegistryEntry | null>(null);
  const [bannerDismissed, setBannerDismissed] = useState(readBannerDismissed);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (isCreating && inputRef.current) {
      inputRef.current.focus();
    }
  }, [isCreating]);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) {
        clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  // Load overview data in parallel. Every source is best-effort and
  // independent: one failed IPC call never blocks the rest of the dashboard.
  useEffect(() => {
    let cancelled = false;

    const loadOverview = async () => {
      try {
        const results = await Promise.allSettled([
          window.electron.items.getFavorites(),
          window.electron.items.getAll(),
          window.electron.health.analyze(),
          window.electron.health.getCachedBreaches?.() ??
            Promise.resolve({ success: true, data: null }),
          window.electron.auth.getRecoveryStatus(),
          window.electron.backup.listSnapshots(),
          window.electron.vaults.getActive(),
        ]);
        if (cancelled) return;

        const [favoritesRes, allRes, healthRes, breachRes, recoveryRes, snapshotsRes, activeRes] =
          results;

        if (favoritesRes.status === 'fulfilled' && favoritesRes.value?.success) {
          setFavorites(favoritesRes.value.data ?? []);
        }
        if (allRes.status === 'fulfilled' && allRes.value?.success) {
          setAllItems(allRes.value.data ?? []);
        }
        if (healthRes.status === 'fulfilled' && healthRes.value?.success) {
          setHealth(healthRes.value.data ?? null);
        }
        if (breachRes.status === 'fulfilled' && breachRes.value?.success) {
          setBreachReport(breachRes.value.data ?? null);
        }
        if (recoveryRes.status === 'fulfilled' && recoveryRes.value?.success) {
          setRecovery(recoveryRes.value.data ?? null);
        }
        if (snapshotsRes.status === 'fulfilled' && snapshotsRes.value?.success) {
          setSnapshots(snapshotsRes.value.data ?? []);
          setSnapshotsLoaded(true);
        }
        if (activeRes.status === 'fulfilled' && activeRes.value?.success) {
          setActiveVault(activeRes.value.data?.vault ?? null);
        }
      } catch {
        // Non-fatal: keep the last known overview data.
      }
    };

    void loadOverview();
    return () => {
      cancelled = true;
    };
  }, [storeItems]);

  const allFolders = useMemo(() => flattenFolders(folders), [folders]);

  const recentItems = useMemo(
    () =>
      [...allItems]
        .sort(
          (a, b) =>
            Math.max(b.lastUsedAt ?? 0, b.updatedAt) - Math.max(a.lastUsedAt ?? 0, a.updatedAt),
        )
        .slice(0, 6),
    [allItems],
  );
  const favoriteCards = useMemo(() => favorites.slice(0, 6), [favorites]);

  const recoveryMissing = recovery !== null && recovery.hasRecoveryKey === false;
  const healthLow = health !== null && (health.score === 'D' || health.score === 'F');
  const backupStale =
    snapshotsLoaded &&
    !snapshots.some((snapshot) => Date.now() - snapshot.createdAt <= SEVEN_DAYS_MS);
  // v0.9.0 Fase 2: peringatan kedaluwarsa dari state health yang dimuat paralel.
  const expiredCount = health?.expiringCredentials?.expiredCount ?? 0;
  const expiringSoonCount = health?.expiringCredentials?.expiringSoonCount ?? 0;
  const hasExpiringCredentials = expiredCount > 0 || expiringSoonCount > 0;
  const hasBannerAlerts =
    !bannerDismissed && (recoveryMissing || healthLow || backupStale || hasExpiringCredentials);

  const handleDismissBanner = useCallback(() => {
    setBannerDismissed(true);
    try {
      sessionStorage.setItem(BANNER_DISMISS_KEY, '1');
    } catch {
      // Session storage unavailable: the component state still dismisses it.
    }
  }, []);

  const handleOpenItem = useCallback(
    (id: string) => {
      setSelectedItem(id);
      setActiveView('item');
    },
    [setSelectedItem, setActiveView],
  );

  const handleViewFavorites = useCallback(() => {
    setSelectedItem(null);
    setSelectedFolder(null);
    void loadFavorites();
    setActiveView('favorites');
  }, [loadFavorites, setActiveView, setSelectedFolder, setSelectedItem]);

  const markCopied = useCallback((key: string) => {
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    setCopiedKey(key);
    copiedTimerRef.current = setTimeout(() => setCopiedKey(null), 2000);
  }, []);

  const handleCopyUsername = useCallback(
    async (e: React.MouseEvent, item: Item) => {
      e.stopPropagation();
      if (!item.username) return;
      const copied = await copySecure(item.username, 'username');
      if (copied) {
        markCopied(`${item.id}:username`);
        void window.electron?.items?.recordUsage?.(item.id);
      }
    },
    [copySecure, markCopied],
  );

  const handleCopyOtp = useCallback(
    async (e: React.MouseEvent, item: Item) => {
      e.stopPropagation();
      try {
        // SECURITY: OTP code is generated in the main process; the secret
        // never reaches the renderer state.
        const result = await window.electron.otp.generate(item.id);
        if (!result.success || !result.data) return;
        const copied = await copySecure(result.data.code, 'otp');
        if (copied) {
          markCopied(`${item.id}:otp`);
          void window.electron?.items?.recordUsage?.(item.id);
        }
      } catch {
        // Silently ignore clipboard/OTP failures.
      }
    },
    [copySecure, markCopied],
  );

  const handleFolderClick = useCallback(
    (id: string) => {
      setSelectedFolder(id);
      loadItems(id);
      setActiveView('folder');
    },
    [setSelectedFolder, loadItems, setActiveView],
  );

  const handleCreateFolder = useCallback(async () => {
    const sanitized = sanitizeField('folderName', newName);
    const name = sanitized.trim();
    if (!name) {
      if (sanitized.length > 0) {
        setNameError(t('validation.whitespaceOnly'));
        return;
      }
      setIsCreating(false);
      return;
    }
    const folder = await createFolder(null, name);
    if (folder) {
      setSelectedFolder(folder.id);
      loadItems(folder.id);
      setActiveView('folder');
    }
    setIsCreating(false);
    setNewName('');
    setNameError('');
  }, [newName, createFolder, setSelectedFolder, loadItems, setActiveView, t]);

  const handleNameChange = useCallback(
    (raw: string) => {
      const sanitized = sanitizeField('folderName', raw);
      setNewName(sanitized);
      setNameError('');
      if (sanitized.length > MAX_FIELD_LENGTHS.FOLDER_NAME) {
        setNameError(t('validation.maxLength', { max: MAX_FIELD_LENGTHS.FOLDER_NAME }));
      }
      const err = validateField('folderName', sanitized);
      if (err && err !== 'validation.maxLength') {
        setNameError(t(err));
      }
    },
    [t],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Enter') {
        handleCreateFolder();
      } else if (e.key === 'Escape') {
        setIsCreating(false);
        setNewName('');
      }
    },
    [handleCreateFolder],
  );

  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 items-center justify-between border-b border-surface-200 px-6 py-4 dark:border-surface-700">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold text-surface-800 dark:text-surface-200">Home</h1>
          {activeVault?.name && (
            <p className="truncate text-xs text-surface-400 dark:text-surface-500">
              {activeVault.name}
            </p>
          )}
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            className="notion-button-ghost flex h-8 items-center gap-1.5 text-xs"
            onClick={toggleQuickFind}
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
                d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"
              />
            </svg>
            <span>{t('home.quickFind')}</span>
            <kbd className="rounded bg-surface-100 px-1.5 py-0.5 font-mono text-[10px] text-surface-500 dark:bg-surface-800 dark:text-surface-400">
              Ctrl+K
            </kbd>
          </button>
          <button
            type="button"
            className="notion-button-ghost flex h-8 w-8 items-center justify-center"
            onClick={() => lock()}
            aria-label="Lock vault"
            title="Lock vault"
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
          <button
            className="notion-button-primary flex h-8 items-center gap-1.5 text-xs"
            onClick={() => {
              setIsCreating(true);
              setNewName('');
            }}
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              className="h-3.5 w-3.5"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
            </svg>
            + New Folder
          </button>
        </div>
      </div>

      <div className="notion-scrollbar flex-1 overflow-y-auto p-6">
        {/* Security & Resilience Banner */}
        {hasBannerAlerts && (
          <section className="mb-6 rounded-xl border border-amber-200 bg-amber-50/70 p-4 dark:border-amber-500/30 dark:bg-amber-500/10">
            <div className="flex items-start justify-between gap-3">
              <div className="flex flex-1 flex-wrap items-center gap-x-5 gap-y-2">
                {recoveryMissing && (
                  <div className="flex items-center gap-2 text-sm text-surface-700 dark:text-surface-200">
                    <span aria-hidden="true">🛡️</span>
                    <span>{t('home.banner.recoveryTitle')}</span>
                    <button
                      type="button"
                      className="notion-button-primary h-7 px-2.5 text-xs"
                      onClick={() => setActiveView('settings')}
                    >
                      {t('home.banner.recoveryAction')}
                    </button>
                  </div>
                )}
                {healthLow && health && (
                  <div className="flex items-center gap-2 text-sm text-surface-700 dark:text-surface-200">
                    <span aria-hidden="true">⚠️</span>
                    <span>{t('home.banner.healthTitle', { score: health.score })}</span>
                    <button
                      type="button"
                      className="notion-button-primary h-7 px-2.5 text-xs"
                      onClick={() => setActiveView('health')}
                    >
                      {t('home.banner.healthAction')}
                    </button>
                  </div>
                )}
                {hasExpiringCredentials && (
                  <div className="flex items-center gap-2 text-sm text-surface-700 dark:text-surface-200">
                    <span aria-hidden="true">⏰</span>
                    <span>
                      {t('home.banner.expiringCredentials', {
                        expired: expiredCount,
                        expiringSoon: expiringSoonCount,
                      })}
                    </span>
                    <button
                      type="button"
                      className="notion-button-primary h-7 px-2.5 text-xs"
                      onClick={() => setActiveView('health')}
                    >
                      {t('home.banner.expiringCredentialsAction')}
                    </button>
                  </div>
                )}
                {backupStale && (
                  <div className="flex items-center gap-2 text-sm text-surface-700 dark:text-surface-200">
                    <span aria-hidden="true">💾</span>
                    <span>{t('home.banner.backupTitle')}</span>
                    <button
                      type="button"
                      className="notion-button-primary h-7 px-2.5 text-xs"
                      onClick={() => setActiveView('settings')}
                    >
                      {t('home.banner.backupAction')}
                    </button>
                  </div>
                )}
              </div>
              <button
                type="button"
                className="shrink-0 rounded-lg px-2 py-1 text-xs text-surface-500 transition-colors hover:bg-surface-100 dark:text-surface-400 dark:hover:bg-surface-800"
                onClick={handleDismissBanner}
                aria-label={t('home.banner.dismiss')}
                title={t('home.banner.dismiss')}
              >
                ✕
              </button>
            </div>
          </section>
        )}

        {/* Persistent breached-password warning from cached HIBP results (v0.13.0) */}
        {breachReport && breachReport.breachedCount > 0 && (
          <section className="mb-6 rounded-xl border border-red-200 bg-red-50/80 p-4 dark:border-red-500/30 dark:bg-red-500/10">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-sm text-red-800 dark:text-red-200">
                <span aria-hidden="true">🚨</span>
                <span>
                  {t('home.breachBanner.title', {
                    count: breachReport.breachedCount.toLocaleString(),
                  })}
                </span>
              </div>
              <button
                type="button"
                className="notion-button-primary h-7 px-2.5 text-xs"
                onClick={() => setActiveView('health')}
              >
                {t('home.breachBanner.action')}
              </button>
            </div>
          </section>
        )}

        {/* Favorites */}
        <section className="mb-8">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-surface-800 dark:text-surface-200">
              ⭐ {t('home.favorites.title')}
            </h2>
            <button
              type="button"
              className="text-primary text-xs font-medium hover:underline"
              onClick={handleViewFavorites}
            >
              {t('home.favorites.viewAll')} →
            </button>
          </div>
          {favoriteCards.length === 0 ? (
            <p className="text-sm text-surface-400 dark:text-surface-500">
              {t('home.favorites.empty')}
            </p>
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {favoriteCards.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className="notion-card flex items-center gap-3 p-4 text-left"
                  onClick={() => handleOpenItem(item.id)}
                >
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-surface-100 text-lg dark:bg-surface-800">
                    {item.emoji || '🔑'}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-surface-800 dark:text-surface-200">
                      {item.title || 'Untitled'}
                    </p>
                    <p className="truncate text-xs text-surface-500 dark:text-surface-400">
                      {item.username || ''}
                    </p>
                  </div>
                </button>
              ))}
            </div>
          )}
        </section>

        {/* Recently Updated */}
        <section className="mb-8">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-surface-800 dark:text-surface-200">
              🕒 {t('home.recent.title')}
            </h2>
          </div>
          {recentItems.length === 0 ? (
            <p className="text-sm text-surface-400 dark:text-surface-500">
              {t('home.recent.empty')}
            </p>
          ) : (
            <div className="overflow-hidden rounded-xl border border-surface-200 dark:border-surface-700">
              {recentItems.map((item) => (
                <div
                  key={item.id}
                  role="button"
                  tabIndex={0}
                  className="flex cursor-pointer items-center gap-3 border-b border-surface-100 px-4 py-3 transition-colors last:border-b-0 hover:bg-surface-50 dark:border-surface-700/60 dark:hover:bg-surface-800/50"
                  onClick={() => handleOpenItem(item.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      handleOpenItem(item.id);
                    }
                  }}
                >
                  <span className="shrink-0 text-lg">{item.emoji || '🔑'}</span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-surface-800 dark:text-surface-200">
                      {item.title || 'Untitled'}
                    </p>
                    <p className="truncate text-xs text-surface-500 dark:text-surface-400">
                      {item.username || ''}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {item.username && (
                      <button
                        type="button"
                        className="notion-button-ghost h-7 px-2 text-xs"
                        onClick={(e) => void handleCopyUsername(e, item)}
                      >
                        {copiedKey === `${item.id}:username`
                          ? t('home.recent.copied')
                          : t('home.recent.copyUsername')}
                      </button>
                    )}
                    {item.otp !== null && (
                      <button
                        type="button"
                        className="notion-button-ghost h-7 px-2 text-xs"
                        onClick={(e) => void handleCopyOtp(e, item)}
                      >
                        {copiedKey === `${item.id}:otp`
                          ? t('home.recent.copied')
                          : t('home.recent.copyOtp')}
                      </button>
                    )}
                    <span className="whitespace-nowrap text-[10px] text-surface-400">
                      {item.lastUsedAt && item.lastUsedAt >= item.updatedAt
                        ? t('home.usedAgo', { date: formatDateShort(item.lastUsedAt) })
                        : formatDateShort(item.updatedAt)}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Folders */}
        <section>
          <h2 className="mb-3 text-sm font-semibold text-surface-800 dark:text-surface-200">
            📁 {t('home.folders.title')}
          </h2>

          {isCreating && (
            <div className="mb-6 flex items-start gap-2">
              <span className="mt-1 text-base leading-none">📁</span>
              <div className="flex-1">
                <div className="flex items-center gap-2">
                  <input
                    ref={inputRef}
                    className={`notion-input h-8 w-56 text-xs ${
                      nameError ? 'border-danger-400 ring-danger-400/50' : ''
                    }`}
                    placeholder="Folder name..."
                    value={newName}
                    maxLength={MAX_FIELD_LENGTHS.FOLDER_NAME}
                    onChange={(e) => handleNameChange(e.target.value)}
                    onBlur={() => {
                      if (!newName.trim()) {
                        setIsCreating(false);
                      }
                    }}
                    onKeyDown={handleKeyDown}
                  />
                  <button
                    className="notion-button-primary h-8 text-xs"
                    onClick={handleCreateFolder}
                    disabled={!newName.trim() || Boolean(nameError)}
                  >
                    Create
                  </button>
                  <button
                    className="notion-button-ghost h-8 text-xs"
                    onClick={() => {
                      setIsCreating(false);
                      setNewName('');
                      setNameError('');
                    }}
                  >
                    Cancel
                  </button>
                </div>
                <InlineFormField
                  error={nameError}
                  showCharCount={!nameError && newName.length > 0}
                  charCount={{ current: newName.length, max: MAX_FIELD_LENGTHS.FOLDER_NAME }}
                />
              </div>
            </div>
          )}

          {allFolders.length === 0 && !isCreating ? (
            <div className="notion-empty-state h-full">
              <div className="notion-empty-state-icon">📂</div>
              <p className="notion-empty-state-title">No folders yet</p>
              <p className="notion-empty-state-description">
                Click "+ New Folder" to create your first folder.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {allFolders.map((folder) => (
                <button
                  key={folder.id}
                  className="notion-card group flex flex-col items-center gap-3 p-6 text-center"
                  onClick={() => handleFolderClick(folder.id)}
                >
                  <span className="text-4xl">{folder.emoji || '📁'}</span>
                  <span className="text-sm font-medium text-surface-800 dark:text-surface-200">
                    {folder.name}
                  </span>
                </button>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
