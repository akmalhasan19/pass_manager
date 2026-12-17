// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import Sidebar from '../../../src/renderer/components/layout/Sidebar';
import { useUIStore } from '../../../src/renderer/stores/uiStore';
import { useFolderStore } from '../../../src/renderer/stores/folderStore';
import { useItemStore } from '../../../src/renderer/stores/itemStore';
import type { Item } from '../../../shared/types';

vi.mock('../../../src/renderer/components/layout/VaultSwitcher', () => ({
  default: () => null,
}));

// uiStore reads matchMedia at module init; jsdom does not provide it.
vi.hoisted(() => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });
});

const favoriteItem = (id: string, title: string): Item =>
  ({
    id,
    folderId: 'folder-1',
    title,
    username: '',
    passwordEncrypted: null,
    url: '',
    notesEncrypted: null,
    emoji: null,
    coverImage: null,
    createdAt: 1,
    updatedAt: 1,
    passwordUpdatedAt: null,
    isFavorite: true,
    sortOrder: 0,
    otp: null,
    otpSecretEncrypted: null,
    otpPeriod: 30,
    otpDigits: 6,
    otpAlgorithm: 'SHA1',
  }) as Item;

interface ElectronMock {
  folders: { getTree: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> };
  tags: { getAllWithCounts: ReturnType<typeof vi.fn> };
  items: {
    getFavorites: ReturnType<typeof vi.fn>;
    searchByTag: ReturnType<typeof vi.fn>;
    move: ReturnType<typeof vi.fn>;
  };
  health: { analyze: ReturnType<typeof vi.fn> };
}

let electronMock: ElectronMock;

beforeEach(() => {
  electronMock = {
    folders: {
      getTree: vi.fn().mockResolvedValue({ success: true, data: [] }),
      update: vi.fn().mockResolvedValue({ success: true, data: null }),
    },
    tags: {
      getAllWithCounts: vi.fn().mockResolvedValue([
        { id: 'tag-work', name: 'work', color: '#ef4444', itemCount: 3 },
        { id: 'tag-empty', name: 'empty', color: '#6366f1', itemCount: 0 },
      ]),
    },
    items: {
      getFavorites: vi.fn().mockResolvedValue({
        success: true,
        data: [favoriteItem('fav-1', 'Fav One'), favoriteItem('fav-2', 'Fav Two')],
      }),
      searchByTag: vi.fn().mockResolvedValue({ success: true, data: [] }),
      move: vi.fn().mockResolvedValue({ success: true, data: null }),
    },
    health: {
      analyze: vi.fn().mockResolvedValue({
        success: true,
        data: {
          total: 2,
          weak: 0,
          reused: 0,
          old: 0,
          strong: 2,
          score: 'B',
          weakPasswords: [],
          reusedPasswords: [],
          oldPasswords: [],
        },
      }),
    },
  };
  (window as unknown as { electron: ElectronMock }).electron = electronMock;

  useUIStore.setState({ activeView: 'home', selectedTagId: null, centerPanelVisible: true });
  useFolderStore.setState({ folders: [], selectedFolderId: null });
  useItemStore.setState({ items: {}, itemIds: [], selectedItemId: null, currentFolderId: null });
});

describe('Sidebar favorites / tags / health (Fase 3)', () => {
  it('renders favorites with counter, tags with counts, and the live health grade', async () => {
    render(<Sidebar />);

    // Favorites shortcut with counter badge.
    expect(await screen.findByText('Favorites')).toBeDefined();
    expect(await screen.findByText('2')).toBeDefined();

    // Tags section with per-tag counts.
    expect(await screen.findByText('work')).toBeDefined();
    expect(await screen.findByText('3 item(s)')).toBeDefined();
    expect(await screen.findByText('empty')).toBeDefined();

    // Live health grade replaces the hardcoded "Good" badge.
    expect(await screen.findByText('B')).toBeDefined();
    expect(screen.queryByText('Good')).toBeNull();

    // Dummy placeholders are gone.
    expect(screen.queryByText('Marketing Team')).toBeNull();
    expect(screen.queryByText('Help Center')).toBeNull();
  });

  it('clicking a tag activates the tag view filtered by that tag', async () => {
    render(<Sidebar />);

    fireEvent.click(await screen.findByText('work'));

    await waitFor(() => {
      expect(useUIStore.getState().activeView).toBe('tag');
      expect(useUIStore.getState().selectedTagId).toBe('tag-work');
    });
    expect(electronMock.items.searchByTag).toHaveBeenCalledWith('tag-work');
  });

  it('clicking Favorites activates the favorites view', async () => {
    render(<Sidebar />);

    fireEvent.click(await screen.findByText('Favorites'));

    await waitFor(() => {
      expect(useUIStore.getState().activeView).toBe('favorites');
      expect(useUIStore.getState().selectedTagId).toBeNull();
    });
  });
});
