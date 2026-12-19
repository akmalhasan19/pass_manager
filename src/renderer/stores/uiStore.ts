import { create } from 'zustand';
import type { AppNavigateEvent } from '../../shared/types';

export type ActiveView =
  | 'home'
  | 'folder'
  | 'item'
  | 'health'
  | 'trash'
  | 'authenticator'
  | 'settings'
  | 'favorites'
  | 'tag';

interface UIState {
  sidebarOpen: boolean;
  /** Reflects the effective dark mode currently applied to the UI. */
  darkMode: boolean;
  quickFindOpen: boolean;
  activeView: ActiveView;
  /** Tag being browsed when `activeView === 'tag'` (Fase 3). */
  selectedTagId: string | null;
  centerPanelVisible: boolean;
  /** Transient deep-link event from the browser extension (Fase 1 FOCUS_APP), consumed by MainPanel. */
  pendingDeepLink: AppNavigateEvent | null;
  toggleSidebar: () => void;
  setSidebarOpen: (open: boolean) => void;
  /** @deprecated Use the Theme setting in settingsStore instead. */
  toggleDarkMode: () => void;
  setDarkMode: (dark: boolean) => void;
  toggleQuickFind: () => void;
  setQuickFindOpen: (open: boolean) => void;
  setActiveView: (view: ActiveView) => void;
  setSelectedTagId: (tagId: string | null) => void;
  toggleCenterPanel: () => void;
  setCenterPanelVisible: (visible: boolean) => void;
  setPendingDeepLink: (event: AppNavigateEvent | null) => void;
  clearPendingDeepLink: () => void;
  reset: () => void;
}

function getInitialDarkMode(): boolean {
  if (typeof window === 'undefined') return false;
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

export const useUIStore = create<UIState>((set) => ({
  sidebarOpen: true,
  darkMode: getInitialDarkMode(),
  quickFindOpen: false,
  activeView: 'home',
  selectedTagId: null,
  centerPanelVisible: true,
  pendingDeepLink: null,

  toggleSidebar: () => set((state) => ({ sidebarOpen: !state.sidebarOpen })),

  setSidebarOpen: (open: boolean) => set({ sidebarOpen: open }),

  toggleDarkMode: () => set((state) => ({ darkMode: !state.darkMode })),

  setDarkMode: (dark: boolean) => set({ darkMode: dark }),

  toggleQuickFind: () => set((state) => ({ quickFindOpen: !state.quickFindOpen })),

  setQuickFindOpen: (open: boolean) => set({ quickFindOpen: open }),

  setActiveView: (view: ActiveView) => set({ activeView: view }),

  setSelectedTagId: (tagId: string | null) => set({ selectedTagId: tagId }),

  toggleCenterPanel: () => set((state) => ({ centerPanelVisible: !state.centerPanelVisible })),

  setCenterPanelVisible: (visible: boolean) => set({ centerPanelVisible: visible }),

  setPendingDeepLink: (event: AppNavigateEvent | null) => set({ pendingDeepLink: event }),

  clearPendingDeepLink: () => set({ pendingDeepLink: null }),

  reset: () =>
    set({
      activeView: 'home',
      selectedTagId: null,
      centerPanelVisible: true,
      quickFindOpen: false,
      pendingDeepLink: null,
    }),
}));
