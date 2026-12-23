import { create } from 'zustand';
import { produce } from 'immer';
import type {
  BulkOperationResult,
  CustomFieldInput,
  Item,
  ItemDecrypted,
  ItemDuplicateOptions,
  Tag,
  TotpConfig,
  UrlMatchMode,
} from '../../shared/types';

export interface ItemState {
  items: Record<string, Item | ItemDecrypted>;
  itemIds: string[];
  currentFolderId: string | null;
  selectedItemId: string | null;
  isLoading: boolean;
  error: string | null;

  loadItems: (folderId: string) => Promise<void>;
  loadItemById: (id: string) => Promise<void>;
  createItem: (
    folderId: string,
    fields: {
      title: string;
      username?: string;
      password?: string | null;
      url?: string;
      urlMatchMode?: UrlMatchMode;
      notes?: string | null;
      emoji?: string | null;
      coverImage?: string | null;
      customFields?: CustomFieldInput[];
      otpConfig?: TotpConfig | null;
    },
  ) => Promise<ItemDecrypted | null>;
  duplicateItem: (id: string, options?: ItemDuplicateOptions) => Promise<ItemDecrypted | null>;
  updateItem: (
    id: string,
    fields: {
      title?: string;
      username?: string;
      password?: string | null;
      url?: string;
      urlMatchMode?: UrlMatchMode;
      notes?: string | null;
      emoji?: string | null;
      coverImage?: string | null;
      isFavorite?: boolean;
      sortOrder?: number;
      otpConfig?: TotpConfig | null;
    },
  ) => Promise<void>;
  deleteItem: (id: string) => Promise<void>;
  toggleFavorite: (id: string) => Promise<void>;
  moveItem: (
    itemId: string,
    targetFolderId: string,
  ) => Promise<{ success: boolean; error?: string }>;
  bulkMoveItems: (
    itemIds: string[],
    targetFolderId: string,
  ) => Promise<{ success: boolean; error?: string; data?: BulkOperationResult }>;
  bulkDeleteItems: (
    itemIds: string[],
  ) => Promise<{ success: boolean; error?: string; data?: BulkOperationResult }>;
  bulkAttachTag: (
    itemIds: string[],
    tagId: string,
  ) => Promise<{ success: boolean; error?: string; data?: BulkOperationResult }>;
  bulkDetachTag: (
    itemIds: string[],
    tagId: string,
  ) => Promise<{ success: boolean; error?: string; data?: BulkOperationResult }>;
  bulkToggleFavorite: (
    itemIds: string[],
    isFavorite: boolean,
  ) => Promise<{ success: boolean; error?: string; data?: BulkOperationResult }>;
  loadFavorites: () => Promise<void>;
  loadItemsByTag: (tagId: string) => Promise<void>;
  setSelectedItem: (id: string | null) => void;
  searchItems: (query: string) => Promise<void>;
  clearSearch: () => void;
  clearSensitiveData: () => void;
  reset: () => void;
}

export const useItemStore = create<ItemState>((set, get) => ({
  items: {},
  itemIds: [],
  currentFolderId: null,
  selectedItemId: null,
  isLoading: false,
  error: null,

  loadItems: async (folderId) => {
    set({ isLoading: true, error: null, currentFolderId: folderId });
    try {
      const result = await window.electron.items.getByFolder(folderId);
      if (!result.success) throw new Error(result.error || 'Failed to load items');
      set(
        produce((state: ItemState) => {
          state.items = {};
          state.itemIds = [];
          for (const item of result.data) {
            state.items[item.id] = item;
            state.itemIds.push(item.id);
          }
          state.isLoading = false;
        }),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to load items';
      set({ isLoading: false, error: message });
    }
  },

  loadItemById: async (id) => {
    try {
      const result = await window.electron.items.getById(id);
      if (!result.success) throw new Error(result.error || 'Failed to load item');
      const item = result.data;
      if (item) {
        set(
          produce((state: ItemState) => {
            state.items[item.id] = item;
            if (!state.itemIds.includes(item.id)) {
              state.itemIds.push(item.id);
            }
          }),
        );
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to load item';
      set({ error: message });
    }
  },

  createItem: async (folderId, fields) => {
    set({ error: null });
    try {
      const result = await window.electron.items.create(folderId, fields);
      if (!result.success) throw new Error(result.error || 'Failed to create item');
      const item = result.data;
      set(
        produce((state: ItemState) => {
          state.items[item.id] = item;
          if (state.currentFolderId === folderId) {
            state.itemIds.push(item.id);
          }
        }),
      );
      return item;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to create item';
      set({ error: message });
      return null;
    }
  },

  duplicateItem: async (id, options) => {
    set({ error: null });
    try {
      const result = await window.electron.items.duplicate(id, options);
      if (!result.success) throw new Error(result.error || 'Failed to duplicate item');
      const item = result.data;
      set(
        produce((state: ItemState) => {
          state.items[item.id] = item;
          if (state.currentFolderId === item.folderId) {
            state.itemIds.push(item.id);
          }
        }),
      );
      return item;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to duplicate item';
      set({ error: message });
      return null;
    }
  },

  updateItem: async (id, fields) => {
    set({ error: null });
    try {
      const result = await window.electron.items.update(id, fields);
      if (!result.success) throw new Error(result.error || 'Failed to update item');
      const updated = result.data;
      if (updated) {
        set(
          produce((state: ItemState) => {
            state.items[id] = updated;
          }),
        );
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to update item';
      set({ error: message });
    }
  },

  deleteItem: async (id) => {
    set({ error: null });
    try {
      await window.electron.items.delete(id);
      set(
        produce((state: ItemState) => {
          delete state.items[id];
          state.itemIds = state.itemIds.filter((itemId) => itemId !== id);
          if (state.selectedItemId === id) {
            state.selectedItemId = null;
          }
        }),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to delete item';
      set({ error: message });
    }
  },

  toggleFavorite: async (id) => {
    try {
      const result = await window.electron.items.toggleFavorite(id);
      if (!result.success) throw new Error(result.error || 'Failed to toggle favorite');
      const updated = result.data;
      if (updated) {
        set(
          produce((state: ItemState) => {
            state.items[id] = updated;
          }),
        );
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to toggle favorite';
      set({ error: message });
    }
  },

  moveItem: async (itemId, targetFolderId) => {
    set({ error: null });
    try {
      const result = await window.electron.items.move(itemId, targetFolderId);
      if (!result.success) {
        const message = result.error || 'Failed to move item';
        set({ error: message });
        return { success: false, error: message };
      }
      const moved = result.data;
      if (moved) {
        set(
          produce((state: ItemState) => {
            state.items[moved.id] = moved;
            // In a folder-scoped list, an item moved elsewhere leaves the list.
            // In favorites/tag views (currentFolderId === null) it stays.
            if (state.currentFolderId && moved.folderId !== state.currentFolderId) {
              state.itemIds = state.itemIds.filter((id) => id !== moved.id);
              if (state.selectedItemId === moved.id) {
                state.selectedItemId = null;
              }
            }
          }),
        );
      }
      return { success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to move item';
      set({ error: message });
      return { success: false, error: message };
    }
  },

  bulkMoveItems: async (itemIds, targetFolderId) => {
    set({ error: null });
    try {
      const result = await window.electron.items.bulkMove(itemIds, targetFolderId);
      if (!result.success) {
        const message = result.error || 'Failed to move items';
        set({ error: message });
        return { success: false, error: message };
      }
      const bulk = result.data ?? { succeededIds: [], failed: [] };
      const succeeded = new Set(bulk.succeededIds);
      set(
        produce((state: ItemState) => {
          for (const id of succeeded) {
            const item = state.items[id];
            if (!item) continue;
            state.items[id] = { ...item, folderId: targetFolderId };
            if (state.currentFolderId && targetFolderId !== state.currentFolderId) {
              state.itemIds = state.itemIds.filter((itemId) => itemId !== id);
              if (state.selectedItemId === id) {
                state.selectedItemId = null;
              }
            }
          }
        }),
      );
      return { success: true, data: bulk };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to move items';
      set({ error: message });
      return { success: false, error: message };
    }
  },

  bulkDeleteItems: async (itemIds) => {
    set({ error: null });
    try {
      const result = await window.electron.items.bulkDelete(itemIds);
      if (!result.success) {
        const message = result.error || 'Failed to delete items';
        set({ error: message });
        return { success: false, error: message };
      }
      const bulk = result.data ?? { succeededIds: [], failed: [] };
      const succeeded = new Set(bulk.succeededIds);
      set(
        produce((state: ItemState) => {
          for (const id of succeeded) {
            delete state.items[id];
          }
          state.itemIds = state.itemIds.filter((itemId) => !succeeded.has(itemId));
          if (state.selectedItemId && succeeded.has(state.selectedItemId)) {
            state.selectedItemId = null;
          }
        }),
      );
      return { success: true, data: bulk };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to delete items';
      set({ error: message });
      return { success: false, error: message };
    }
  },

  bulkAttachTag: async (itemIds, tagId) => {
    set({ error: null });
    try {
      const result = await window.electron.items.bulkAttachTag(itemIds, tagId);
      if (!result.success) {
        const message = result.error || 'Failed to attach tag';
        set({ error: message });
        return { success: false, error: message };
      }
      const bulk = result.data ?? { succeededIds: [], failed: [] };
      const succeeded = new Set(bulk.succeededIds);

      // Best-effort local tag metadata lookup so the cached item list stays
      // consistent without an extra full reload. Skipped when unavailable.
      let tag: Tag | null = null;
      try {
        if (typeof window.electron.tags?.getAll === 'function') {
          const allTags = await window.electron.tags.getAll();
          if (Array.isArray(allTags)) {
            tag = allTags.find((candidate) => candidate.id === tagId) ?? null;
          }
        }
      } catch {
        tag = null;
      }

      if (tag) {
        const resolvedTag = tag;
        set(
          produce((state: ItemState) => {
            for (const id of succeeded) {
              const item = state.items[id];
              if (!item) continue;
              const tags = item.tags ?? [];
              if (!tags.some((existing) => existing.id === resolvedTag.id)) {
                state.items[id] = { ...item, tags: [...tags, resolvedTag] };
              }
            }
          }),
        );
      }
      return { success: true, data: bulk };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to attach tag';
      set({ error: message });
      return { success: false, error: message };
    }
  },

  bulkDetachTag: async (itemIds, tagId) => {
    set({ error: null });
    try {
      const result = await window.electron.items.bulkDetachTag(itemIds, tagId);
      if (!result.success) {
        const message = result.error || 'Failed to detach tag';
        set({ error: message });
        return { success: false, error: message };
      }
      const bulk = result.data ?? { succeededIds: [], failed: [] };
      const succeeded = new Set(bulk.succeededIds);
      set(
        produce((state: ItemState) => {
          for (const id of succeeded) {
            const item = state.items[id];
            if (!item || !item.tags) continue;
            const remaining = item.tags.filter((tag) => tag.id !== tagId);
            state.items[id] = { ...item, tags: remaining.length > 0 ? remaining : undefined };
          }
        }),
      );
      return { success: true, data: bulk };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to detach tag';
      set({ error: message });
      return { success: false, error: message };
    }
  },

  bulkToggleFavorite: async (itemIds, isFavorite) => {
    set({ error: null });
    try {
      const result = await window.electron.items.bulkToggleFavorite(itemIds, isFavorite);
      if (!result.success) {
        const message = result.error || 'Failed to update favorites';
        set({ error: message });
        return { success: false, error: message };
      }
      const bulk = result.data ?? { succeededIds: [], failed: [] };
      const succeeded = new Set(bulk.succeededIds);
      set(
        produce((state: ItemState) => {
          for (const id of succeeded) {
            const item = state.items[id];
            if (!item) continue;
            state.items[id] = { ...item, isFavorite };
          }
        }),
      );
      return { success: true, data: bulk };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to update favorites';
      set({ error: message });
      return { success: false, error: message };
    }
  },

  loadFavorites: async () => {
    set({ isLoading: true, error: null, currentFolderId: null });
    try {
      const result = await window.electron.items.getFavorites();
      if (!result.success) throw new Error(result.error || 'Failed to load favorites');
      set(
        produce((state: ItemState) => {
          state.items = {};
          state.itemIds = [];
          for (const item of result.data) {
            state.items[item.id] = item;
            state.itemIds.push(item.id);
          }
          state.isLoading = false;
        }),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to load favorites';
      set({ isLoading: false, error: message });
    }
  },

  loadItemsByTag: async (tagId) => {
    set({ isLoading: true, error: null, currentFolderId: null });
    try {
      const result = await window.electron.items.searchByTag(tagId);
      if (!result.success) throw new Error(result.error || 'Failed to load items by tag');
      set(
        produce((state: ItemState) => {
          state.items = {};
          state.itemIds = [];
          for (const item of result.data) {
            state.items[item.id] = item;
            state.itemIds.push(item.id);
          }
          state.isLoading = false;
        }),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to load items by tag';
      set({ isLoading: false, error: message });
    }
  },

  setSelectedItem: (id) => set({ selectedItemId: id }),

  searchItems: async (query) => {
    if (!query.trim()) {
      get().loadItems(get().currentFolderId || '');
      return;
    }
    set({ isLoading: true, error: null });
    try {
      const result = await window.electron.items.search(query);
      if (!result.success) throw new Error(result.error || 'Search failed');
      set(
        produce((state: ItemState) => {
          state.items = {};
          state.itemIds = [];
          for (const item of result.data) {
            state.items[item.id] = item;
            state.itemIds.push(item.id);
          }
          state.isLoading = false;
        }),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to search items';
      set({ isLoading: false, error: message });
    }
  },

  clearSearch: () => {
    const { currentFolderId } = get();
    if (currentFolderId) {
      get().loadItems(currentFolderId);
    }
  },

  clearSensitiveData: () => {
    // SECURITY: Overwrite decrypted passwords and notes in all cached items
    // before releasing references. V8 strings are immutable, but overwriting
    // the property ensures the old value becomes unreachable for GC.
    //
    // OTP secrets are NEVER stored in the renderer — the `otp.secret` field
    // is always an empty string. OTP codes are generated in the main process
    // via IPC (OTP_GENERATE channel), so the plaintext secret never persists
    // in Zustand or any renderer state.
    const { items } = get();
    for (const id of Object.keys(items)) {
      const item = items[id];
      try {
        if ('password' in item && typeof item.password === 'string') {
          (item as ItemDecrypted).password = '';
        }
        if ('notes' in item && typeof item.notes === 'string') {
          (item as ItemDecrypted).notes = null;
        }
        // SECURITY: Ensure OTP secret is wiped even if somehow present
        if ('otp' in item && item.otp && typeof item.otp.secret === 'string' && item.otp.secret) {
          item.otp.secret = '';
        }
      } catch {
        // Immer-frozen state snapshots are immutable; reset() below drops
        // every reference so the plaintext is still released for GC.
      }
    }
    get().reset();
  },

  reset: () =>
    set({
      items: {},
      itemIds: [],
      currentFolderId: null,
      selectedItemId: null,
      isLoading: false,
      error: null,
    }),
}));
