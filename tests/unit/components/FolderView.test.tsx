// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import FolderView from '../../../src/renderer/components/views/FolderView';
import { useItemStore } from '../../../src/renderer/stores/itemStore';
import type { FolderFilterState, Item } from '../../../shared/types';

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

const EMPTY_FILTER: FolderFilterState = {
  query: '',
  onlyWithOtp: false,
  onlyFavorites: false,
  onlyWithAttachments: false,
  onlyWeakOrOld: false,
};

function makeItem(id: string, overrides: Partial<Item> = {}): Item {
  const now = Date.now();
  return {
    id,
    folderId: 'folder-1',
    title: `Item ${id}`,
    username: `user-${id}`,
    passwordEncrypted: null,
    url: `https://${id}.example.com`,
    notesEncrypted: null,
    emoji: null,
    coverImage: null,
    createdAt: now,
    updatedAt: now,
    passwordUpdatedAt: now,
    isFavorite: false,
    sortOrder: 0,
    otp: null,
    otpSecretEncrypted: null,
    otpPeriod: 30,
    otpDigits: 6,
    otpAlgorithm: 'SHA1',
    ...overrides,
  };
}

const oldTs = Date.now() - 200 * 86_400_000;

const items: Record<string, Item> = {
  a: makeItem('a', {
    title: 'GitHub',
    username: 'dev@example.com',
    url: 'https://github.com',
    isFavorite: true,
    otp: { secret: '', period: 30, digits: 6, algorithm: 'SHA1' },
  }),
  b: makeItem('b', {
    title: 'Bank',
    username: 'banker',
    url: 'https://bank.example.com',
    passwordUpdatedAt: oldTs,
    updatedAt: oldTs,
  }),
  c: makeItem('c', { title: 'Email', url: 'https://mail.example.com' }),
};

function renderView(
  overrides: Partial<React.ComponentProps<typeof FolderView>> = {},
): ReturnType<typeof render> {
  return render(
    <FolderView
      items={items}
      itemIds={['a', 'b', 'c']}
      currentFolderId="folder-1"
      onSelectItem={vi.fn()}
      onDeleteItem={vi.fn()}
      onToggleFavorite={vi.fn()}
      {...overrides}
    />,
  );
}

beforeEach(() => {
  (window as unknown as { electron: unknown }).electron = {
    otp: { generate: vi.fn() },
    items: { getAttachmentItemIds: vi.fn().mockResolvedValue({ success: true, data: [] }) },
  };
  useItemStore.setState({ items: {}, itemIds: [], selectedItemId: null, currentFolderId: null });
});

describe('FolderView filtering (Fase 2)', () => {
  it('shows all items without active filters', () => {
    renderView();
    expect(screen.getByText('GitHub')).toBeDefined();
    expect(screen.getByText('Bank')).toBeDefined();
    expect(screen.getByText('Email')).toBeDefined();
  });

  it('filters by quick text query across title, username, and url', () => {
    const { rerender } = renderView({ filter: { ...EMPTY_FILTER, query: 'github' } });
    expect(screen.getByText('GitHub')).toBeDefined();
    expect(screen.queryByText('Bank')).toBeNull();

    rerender(
      <FolderView
        items={items}
        itemIds={['a', 'b', 'c']}
        currentFolderId="folder-1"
        onSelectItem={vi.fn()}
        onDeleteItem={vi.fn()}
        onToggleFavorite={vi.fn()}
        filter={{ ...EMPTY_FILTER, query: 'banker' }}
      />,
    );
    expect(screen.getByText('Bank')).toBeDefined();
    expect(screen.queryByText('GitHub')).toBeNull();
  });

  it('filters Has 2FA and Favorites', () => {
    const { rerender } = renderView({ filter: { ...EMPTY_FILTER, onlyWithOtp: true } });
    expect(screen.getByText('GitHub')).toBeDefined();
    expect(screen.queryByText('Bank')).toBeNull();

    rerender(
      <FolderView
        items={items}
        itemIds={['a', 'b', 'c']}
        currentFolderId="folder-1"
        onSelectItem={vi.fn()}
        onDeleteItem={vi.fn()}
        onToggleFavorite={vi.fn()}
        filter={{ ...EMPTY_FILTER, onlyFavorites: true }}
      />,
    );
    expect(screen.getByText('GitHub')).toBeDefined();
    expect(screen.queryByText('Email')).toBeNull();
  });

  it('filters Has Attachments using the provided attachment ID set', () => {
    renderView({
      filter: { ...EMPTY_FILTER, onlyWithAttachments: true },
      attachmentItemIds: new Set(['c']),
    });
    expect(screen.getByText('Email')).toBeDefined();
    expect(screen.queryByText('GitHub')).toBeNull();
    expect(screen.queryByText('Bank')).toBeNull();
  });

  it('filters Old Password using oldPasswordDays', () => {
    renderView({ filter: { ...EMPTY_FILTER, onlyWeakOrOld: true }, oldPasswordDays: 90 });
    expect(screen.getByText('Bank')).toBeDefined();
    expect(screen.queryByText('GitHub')).toBeNull();
  });

  it('shows an empty-filter message when nothing matches', () => {
    renderView({ filter: { ...EMPTY_FILTER, query: 'zzzz-no-match' } });
    expect(screen.getByText('No items match the active filters')).toBeDefined();
  });

  it('keeps a text input usable when no filters are applied (sort menu present)', () => {
    renderView();
    fireEvent.click(screen.getByText('Custom'));
    expect(screen.getByText('Name')).toBeDefined();
  });
});
