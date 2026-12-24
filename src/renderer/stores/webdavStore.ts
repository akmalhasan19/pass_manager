import { create } from 'zustand';
import type {
  VaultMergePreview,
  WebDavConflictResolution,
  WebDavStatusEvent,
  WebDavSyncConfigInput,
  WebDavSyncConfigView,
  WebDavSyncResult,
  WebDavSyncStatus,
} from '../../shared/types';

export const WEBDAV_CONFLICT_EVENT = 'webdav-conflict';
export const WEBDAV_DATA_CHANGED_EVENT = 'webdav-data-changed';

function emitWebDavConflict(preview: VaultMergePreview): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent<{ preview: VaultMergePreview }>(WEBDAV_CONFLICT_EVENT, {
      detail: { preview },
    }),
  );
}

function emitWebDavDataChanged(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(WEBDAV_DATA_CHANGED_EVENT));
}

/**
 * Fase 3 (v0.17.0): RAM-only Zustand store for Built-in Zero-Knowledge WebDAV
 * Sync UI. Credentials never live here; the plaintext password is read from a
 * DOM ref only at submit time and wiped immediately afterwards.
 */
interface WebDavStoreState {
  config: WebDavSyncConfigView | null;
  configLoading: boolean;
  status: WebDavSyncStatus;
  lastSyncedAt: number | null;
  lastError: string | null;
  pendingUpload: boolean;
  nextRetryAt: number | null;
  isSaving: boolean;
  isTesting: boolean;
  isSyncing: boolean;
  isResolving: boolean;

  initListeners: () => () => void;
  loadConfig: () => Promise<void>;
  saveConfig: (config: WebDavSyncConfigInput) => Promise<{ success: boolean; error?: string }>;
  clearConfig: () => Promise<{ success: boolean; error?: string }>;
  testConnection: (config: WebDavSyncConfigInput) => Promise<{ ok: boolean; message?: string }>;
  syncNow: () => Promise<{
    success: boolean;
    outcome?: WebDavSyncResult['outcome'];
    error?: string;
    mergePreview?: VaultMergePreview;
  }>;
  resolveConflict: (
    resolution: WebDavConflictResolution,
  ) => Promise<{ success: boolean; error?: string }>;
  reset: () => void;
}

const INITIAL_STATE = {
  config: null as WebDavSyncConfigView | null,
  configLoading: false,
  status: 'idle' as WebDavSyncStatus,
  lastSyncedAt: null as number | null,
  lastError: null as string | null,
  pendingUpload: false,
  nextRetryAt: null as number | null,
  isSaving: false,
  isTesting: false,
  isSyncing: false,
  isResolving: false,
};

export const useWebDavStore = create<WebDavStoreState>((set) => ({
  ...INITIAL_STATE,

  initListeners: () => {
    const webdav = window.electron?.webdav;
    if (!webdav) return () => undefined;

    webdav.onStatusChanged((event: WebDavStatusEvent) => {
      set((state) => ({
        status: event.status,
        lastSyncedAt: event.lastSyncedAt,
        lastError: event.lastError,
        pendingUpload: event.pendingUpload,
        nextRetryAt: event.nextRetryAt,
        config: state.config
          ? {
              ...state.config,
              periodicSyncIntervalMinutes: event.periodicSyncIntervalMinutes,
              pendingUpload: event.pendingUpload,
              nextRetryAt: event.nextRetryAt,
            }
          : state.config,
      }));

      if (event.status === 'conflict' && event.mergePreview) {
        emitWebDavConflict(event.mergePreview);
      } else if (event.status === 'synced') {
        emitWebDavDataChanged();
      }
    });

    return () => {
      webdav.removeStatusChangedListener();
    };
  },

  loadConfig: async () => {
    const webdav = window.electron?.webdav;
    if (!webdav) return;
    set({ configLoading: true });
    try {
      const result = await webdav.getConfig();
      if (result.success && result.data) {
        const cfg = result.data;
        set({
          config: cfg,
          status: cfg.pendingUpload
            ? cfg.nextRetryAt
              ? 'pending_retry'
              : 'error'
            : cfg.lastError
              ? 'error'
              : cfg.lastSyncedAt
                ? 'synced'
                : 'idle',
          lastSyncedAt: cfg.lastSyncedAt ?? null,
          lastError: cfg.lastError ?? null,
          pendingUpload: cfg.pendingUpload ?? false,
          nextRetryAt: cfg.nextRetryAt ?? null,
        });
      } else if (result.success) {
        set({
          config: null,
          status: 'idle',
          lastSyncedAt: null,
          lastError: null,
          pendingUpload: false,
          nextRetryAt: null,
        });
      }
    } catch {
      // Keep existing state; the form remains usable.
    } finally {
      set({ configLoading: false });
    }
  },

  saveConfig: async (config) => {
    const webdav = window.electron?.webdav;
    if (!webdav) return { success: false };
    set({ isSaving: true });
    try {
      const result = await webdav.saveConfig(config);
      if (result.success && result.data) {
        const saved = result.data;
        set((state) => ({
          config: saved,
          pendingUpload: saved.pendingUpload,
          nextRetryAt: saved.nextRetryAt,
          status: state.status === 'pending_retry' && !saved.pendingUpload ? 'idle' : state.status,
        }));
        return { success: true };
      }
      return { success: false, error: result.error };
    } catch {
      return { success: false };
    } finally {
      set({ isSaving: false });
    }
  },

  clearConfig: async () => {
    const webdav = window.electron?.webdav;
    if (!webdav) return { success: false };
    try {
      const result = await webdav.clearConfig();
      if (result.success) {
        set({
          config: null,
          status: 'idle',
          lastSyncedAt: null,
          lastError: null,
          pendingUpload: false,
          nextRetryAt: null,
        });
        return { success: true };
      }
      return { success: false, error: result.error };
    } catch {
      return { success: false };
    }
  },

  testConnection: async (config) => {
    const webdav = window.electron?.webdav;
    if (!webdav) return { ok: false };
    set({ isTesting: true });
    try {
      const result = await webdav.testConnection(config);
      if (result.success && result.data) {
        return { ok: result.data.ok, message: result.data.message };
      }
      return { ok: false, message: result.error };
    } catch {
      return { ok: false };
    } finally {
      set({ isTesting: false });
    }
  },

  syncNow: async () => {
    const webdav = window.electron?.webdav;
    if (!webdav) return { success: false };
    set({ isSyncing: true });
    try {
      const result = await webdav.syncNow();
      if (result.success && result.data) {
        const data = result.data;
        set((state) => ({
          status: data.outcome === 'conflict' ? 'conflict' : 'synced',
          lastSyncedAt: data.syncedAt,
          lastError: null,
          pendingUpload: false,
          nextRetryAt: null,
          config: state.config
            ? { ...state.config, pendingUpload: false, nextRetryAt: null, lastError: null }
            : state.config,
        }));
        if (data.outcome === 'conflict' && data.mergePreview) {
          emitWebDavConflict(data.mergePreview);
        } else {
          emitWebDavDataChanged();
        }
        return {
          success: true,
          outcome: data.outcome,
          mergePreview: data.mergePreview,
        };
      }
      set((state) => ({
        status: state.status === 'pending_retry' ? 'pending_retry' : 'error',
        lastError: result.error ?? null,
      }));
      return { success: false, error: result.error };
    } catch {
      set((state) => ({
        status: state.status === 'pending_retry' ? 'pending_retry' : 'error',
      }));
      return { success: false };
    } finally {
      set({ isSyncing: false });
    }
  },

  resolveConflict: async (resolution) => {
    const webdav = window.electron?.webdav;
    if (!webdav) return { success: false };
    set({ isResolving: true });
    try {
      const result = await webdav.resolveConflict(resolution);
      if (result.success) {
        const syncedAt = result.data?.syncedAt ?? Date.now();
        set((state) => ({
          status: 'synced',
          lastSyncedAt: syncedAt,
          lastError: null,
          pendingUpload: false,
          nextRetryAt: null,
          config: state.config
            ? { ...state.config, pendingUpload: false, nextRetryAt: null, lastError: null }
            : state.config,
        }));
        emitWebDavDataChanged();
        return { success: true };
      }
      set({ status: 'error', lastError: result.error ?? null });
      return { success: false, error: result.error };
    } catch {
      set({ status: 'error' });
      return { success: false };
    } finally {
      set({ isResolving: false });
    }
  },

  reset: () => set({ ...INITIAL_STATE }),
}));
