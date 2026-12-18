// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import QuickFind from '../../../src/renderer/components/layout/QuickFind';
import { useUIStore } from '../../../src/renderer/stores/uiStore';
import { useFolderStore } from '../../../src/renderer/stores/folderStore';
import { useItemStore } from '../../../src/renderer/stores/itemStore';

vi.mock('framer-motion', () => ({
  motion: {
    div: React.forwardRef((props: Record<string, unknown>, ref: React.Ref<HTMLDivElement>) => {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { initial, animate, exit, transition, variants, layout, ...rest } = props;
      return <div ref={ref} {...rest} />;
    }),
  },
  AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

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
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(window, 'electron', {
    configurable: true,
    value: {
      items: {
        search: vi.fn().mockResolvedValue({ success: true, data: [] }),
        searchByTag: vi.fn().mockResolvedValue({ success: true, data: [] }),
      },
      tags: {
        getAll: vi.fn().mockResolvedValue([{ id: 'tag-work', name: 'work', color: '#ef4444' }]),
      },
    },
  });
  useUIStore.setState({
    quickFindOpen: true,
    activeView: 'home',
    selectedTagId: null,
    selectedFolderId: null,
  });
  useFolderStore.setState({ folders: [], selectedFolderId: null });
  useItemStore.setState({ items: {}, itemIds: [], selectedItemId: null, currentFolderId: null });
});

afterEach(() => {
  cleanup();
});

describe('QuickFind tag routing (Fase 4)', () => {
  it('opens the tag view filtered by the selected tag result', async () => {
    render(<QuickFind />);

    const input = screen.getByPlaceholderText('Search folders, items, tags...');
    fireEvent.change(input, { target: { value: 'work' } });

    // Tag title is rendered with fuzzy-match highlight spans, so click the
    // tag result row through its subtitle text.
    const tagResult = await screen.findByText('Tag', {}, { timeout: 2000 });
    fireEvent.click(tagResult);

    await waitFor(() => {
      expect(useUIStore.getState().activeView).toBe('tag');
      expect(useUIStore.getState().selectedTagId).toBe('tag-work');
    });
    expect(window.electron.items.searchByTag).toHaveBeenCalledWith('tag-work');
  });
});
