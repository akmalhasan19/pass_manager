// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import MoveItemModal from '../../../src/renderer/components/items/MoveItemModal';
import { useFolderStore } from '../../../src/renderer/stores/folderStore';
import { useItemStore } from '../../../src/renderer/stores/itemStore';
import type { Folder } from '../../../shared/types';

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

const folderTree: Folder[] = [
  {
    id: 'folder-personal',
    parentId: null,
    name: 'Personal',
    emoji: null,
    coverImage: null,
    createdAt: 1,
    updatedAt: 1,
    sortOrder: 0,
    children: [
      {
        id: 'folder-work',
        parentId: 'folder-personal',
        name: 'Work',
        emoji: null,
        coverImage: null,
        createdAt: 1,
        updatedAt: 1,
        sortOrder: 0,
        children: [],
      },
    ],
  },
  {
    id: 'folder-archive',
    parentId: null,
    name: 'Archive',
    emoji: null,
    coverImage: null,
    createdAt: 1,
    updatedAt: 1,
    sortOrder: 1,
    children: [],
  },
];

let moveItemMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  moveItemMock = vi.fn().mockResolvedValue({ success: true });
  useFolderStore.setState({
    folders: folderTree,
    loadTree: vi.fn().mockResolvedValue(undefined),
  });
  useItemStore.setState({ moveItem: moveItemMock });
});

describe('MoveItemModal', () => {
  it('renders the hierarchical folder list', () => {
    render(<MoveItemModal itemId="item-1" onClose={vi.fn()} />);

    expect(screen.getByText('Personal')).toBeDefined();
    expect(screen.getByText('Work')).toBeDefined();
    expect(screen.getByText('Archive')).toBeDefined();
  });

  it('filters folders by the quick-search query', () => {
    render(<MoveItemModal itemId="item-1" onClose={vi.fn()} />);

    fireEvent.change(screen.getByPlaceholderText(/Search folders/i), {
      target: { value: 'wor' },
    });

    expect(screen.getByText('Work')).toBeDefined();
    expect(screen.queryByText('Personal')).toBeNull();
    expect(screen.queryByText('Archive')).toBeNull();
  });

  it('moves the item when a folder is clicked and closes', async () => {
    const onClose = vi.fn();
    render(<MoveItemModal itemId="item-1" onClose={onClose} />);

    fireEvent.click(screen.getByText('Work'));

    await waitFor(() => {
      expect(moveItemMock).toHaveBeenCalledWith('item-1', 'folder-work');
    });
    expect(onClose).toHaveBeenCalled();
  });

  it('supports keyboard navigation (ArrowDown + Enter)', async () => {
    const onClose = vi.fn();
    render(<MoveItemModal itemId="item-1" onClose={onClose} />);

    const input = screen.getByPlaceholderText(/Search folders/i);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      expect(moveItemMock).toHaveBeenCalledWith('item-1', 'folder-work');
    });
    expect(onClose).toHaveBeenCalled();
  });

  it('shows a duplicate-title error and stays open on conflict', async () => {
    moveItemMock.mockResolvedValue({
      success: false,
      error: 'An item with this title already exists in the destination folder.',
    });
    const onClose = vi.fn();
    render(<MoveItemModal itemId="item-1" onClose={onClose} />);

    fireEvent.click(screen.getByText('Archive'));

    expect(await screen.findByText(/already exists/i)).toBeDefined();
    expect(onClose).not.toHaveBeenCalled();
  });
});
