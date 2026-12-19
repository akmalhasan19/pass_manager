import { create } from 'zustand';
import type { AppUpdateInfo, AppUpdateProgress, AppUpdateStatus } from '../../shared/types';

/**
 * Fase 2 (v0.10.0): RAM-only Zustand store for the in-app auto-updater UI.
 *
 * The store is intentionally NOT persisted: update status is ephemeral
 * runtime state and must never be written to disk. It subscribes to the
 * `window.electron.updates` preload bridge once (from `MainAppPage`) and
 * tears every listener down via the cleanup returned by `initListeners()`.
 */
interface UpdateStoreState {
  status: AppUpdateStatus;
  availableInfo: AppUpdateInfo | null;
  progress: AppUpdateProgress | null;
  error: string | null;
  lastCheckedAt: number | null;
  dismissedVersion: string | null;

  initListeners: () => () => void;
  checkForUpdates: () => Promise<void>;
  downloadUpdate: () => Promise<void>;
  quitAndInstall: () => Promise<void>;
  /** Dismiss the banner for the currently available version (per-version). */
  dismissBanner: () => void;
  reset: () => void;
}

export const useUpdateStore = create<UpdateStoreState>((set, get) => ({
  status: 'idle',
  availableInfo: null,
  progress: null,
  error: null,
  lastCheckedAt: null,
  dismissedVersion: null,

  initListeners: () => {
    const updates = window.electron?.updates;
    if (!updates) return () => undefined;

    updates.onAvailable((info) => {
      set({ status: 'available', availableInfo: info, error: null, progress: null });
    });
    updates.onNotAvailable(() => {
      set({ status: 'not-available', availableInfo: null, progress: null, error: null });
    });
    updates.onDownloadProgress((progress) => {
      set({ status: 'downloading', progress, error: null });
    });
    updates.onDownloaded(() => {
      set({ status: 'downloaded', progress: null });
    });
    updates.onError(({ message }) => {
      set({ status: 'error', error: message ?? null });
    });

    return () => {
      updates.removeAllListeners();
    };
  },

  checkForUpdates: async () => {
    const updates = window.electron?.updates;
    if (!updates) {
      set({ status: 'error', error: 'updateUnavailable' });
      return;
    }
    set({ status: 'checking', error: null, lastCheckedAt: Date.now() });
    try {
      const started = await updates.check();
      if (!started) {
        // Already checking, or the updater is unavailable (dev mode / no feed).
        // The `error` / `update-available` events drive the final state; if
        // nothing arrived, surface the friendly unavailable state.
        const current = get().status;
        if (current === 'checking') {
          set({ status: 'error', error: 'updateUnavailable' });
        }
      }
    } catch {
      set({ status: 'error', error: 'updateUnavailable' });
    } finally {
      set({ lastCheckedAt: Date.now() });
    }
  },

  downloadUpdate: async () => {
    const updates = window.electron?.updates;
    if (!updates) {
      set({ status: 'error', error: 'updateUnavailable' });
      return;
    }
    set({
      status: 'downloading',
      progress: { percent: 0, transferred: 0, total: 0, bytesPerSecond: 0 },
      error: null,
    });
    try {
      await updates.download();
    } catch {
      set({ status: 'error', error: 'updateUnavailable' });
    }
  },

  quitAndInstall: async () => {
    const updates = window.electron?.updates;
    if (!updates) return;
    try {
      await updates.quitAndInstall();
    } catch {
      set({ status: 'error', error: 'updateUnavailable' });
    }
  },

  dismissBanner: () => {
    const { availableInfo } = get();
    if (availableInfo) {
      set({ dismissedVersion: availableInfo.version });
    }
  },

  reset: () =>
    set({
      status: 'idle',
      availableInfo: null,
      progress: null,
      error: null,
      lastCheckedAt: null,
      dismissedVersion: null,
    }),
}));
