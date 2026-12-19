// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import HomeView from '../../../src/renderer/components/views/HomeView';
import { useFolderStore } from '../../../src/renderer/stores/folderStore';
import { useItemStore } from '../../../src/renderer/stores/itemStore';
import { useUIStore } from '../../../src/renderer/stores/uiStore';
import type {
  Item,
  HealthReport,
  RecoveryKitInfo,
  AutoBackupSnapshotInfo,
} from '../../../shared/types';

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
});

const makeItem = (
  id: string,
  title: string,
  overrides: Partial<Item> & Record<string, unknown> = {},
): Item =>
  ({
    id,
    folderId: 'folder-1',
    title,
    username: 'user@example.com',
    passwordEncrypted: null,
    url: '',
    notesEncrypted: null,
    emoji: null,
    coverImage: null,
    createdAt: 1,
    updatedAt: 100,
    passwordUpdatedAt: null,
    isFavorite: false,
    sortOrder: 0,
    otp: null,
    otpSecretEncrypted: null,
    otpPeriod: 30,
    otpDigits: 6,
    otpAlgorithm: 'SHA1',
    ...overrides,
  }) as Item;

const ALL_OK_HEALTH: HealthReport = {
  total: 1,
  weak: 0,
  reused: 0,
  old: 0,
  strong: 1,
  score: 'A',
  weakPasswords: [],
  reusedPasswords: [],
  oldPasswords: [],
  insecureUrls: [],
  duplicateLogins: [],
  twoFactorCoverage: {
    totalLoginItems: 0,
    withTwoFactor: 0,
    withoutTwoFactor: 0,
    coveragePercent: 100,
    favoritesWithoutTwoFactor: [],
  },
};

const RECENT_SNAPSHOT: AutoBackupSnapshotInfo = {
  filePath: '/backups/snap.db',
  fileName: 'snap.db',
  vaultId: 'vault-1',
  createdAt: Date.now() - 60 * 1000,
  sizeBytes: 100,
  trigger: 'scheduled',
  attachmentCount: 0,
};

interface ElectronMock {
  items: {
    getFavorites: ReturnType<typeof vi.fn>;
    getAll: ReturnType<typeof vi.fn>;
  };
  health: { analyze: ReturnType<typeof vi.fn> };
  auth: { getRecoveryStatus: ReturnType<typeof vi.fn> };
  backup: { listSnapshots: ReturnType<typeof vi.fn> };
  vaults: { getActive: ReturnType<typeof vi.fn> };
  otp: { generate: ReturnType<typeof vi.fn> };
  clipboard: { copy: ReturnType<typeof vi.fn> };
}

let electronMock: ElectronMock;

function installMock(overrides: {
  favorites?: Item[];
  allItems?: Item[];
  health?: HealthReport;
  recovery?: RecoveryKitInfo;
  snapshots?: AutoBackupSnapshotInfo[];
}): void {
  electronMock = {
    items: {
      getFavorites: vi.fn().mockResolvedValue({ success: true, data: overrides.favorites ?? [] }),
      getAll: vi.fn().mockResolvedValue({ success: true, data: overrides.allItems ?? [] }),
    },
    health: {
      analyze: vi
        .fn()
        .mockResolvedValue({ success: true, data: overrides.health ?? ALL_OK_HEALTH }),
    },
    auth: {
      getRecoveryStatus: vi.fn().mockResolvedValue({
        success: true,
        data: overrides.recovery ?? { hasRecoveryKey: true, keyHint: 'ABCD', createdAt: 1 },
      }),
    },
    backup: {
      listSnapshots: vi.fn().mockResolvedValue({
        success: true,
        data: overrides.snapshots ?? [RECENT_SNAPSHOT],
      }),
    },
    vaults: {
      getActive: vi.fn().mockResolvedValue({
        success: true,
        data: { vaultId: 'vault-1', vault: { id: 'vault-1', name: 'Personal Vault' } },
      }),
    },
    otp: {
      generate: vi
        .fn()
        .mockResolvedValue({ success: true, data: { code: '654321', remaining: 20 } }),
    },
    clipboard: {
      copy: vi.fn().mockResolvedValue({ success: true, clearAfterSeconds: 45, message: 'Copied' }),
    },
  };
  (window as unknown as { electron: ElectronMock }).electron = electronMock;
}

beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  useUIStore.setState({ activeView: 'home', selectedTagId: null, quickFindOpen: false });
  useFolderStore.setState({ folders: [], selectedFolderId: null });
  useItemStore.setState({ items: {}, itemIds: [], selectedItemId: null, currentFolderId: null });
});

afterEach(() => {
  cleanup();
});

describe('HomeView actionable overview (Fase 4)', () => {
  it('renders the security banner when recovery kit, health, or backup need attention', async () => {
    installMock({
      health: { ...ALL_OK_HEALTH, score: 'F' },
      recovery: { hasRecoveryKey: false, keyHint: null, createdAt: null },
      snapshots: [],
    });

    render(<HomeView />);

    expect(await screen.findByText('Recovery Kit not set up yet')).toBeDefined();
    expect(screen.getByText(/Password health score is low \(F\)/)).toBeDefined();
    expect(screen.getByText('No backup snapshot in the last 7 days')).toBeDefined();
  });

  it('hides the banner when all checks pass and supports per-session dismiss', async () => {
    installMock({});

    const { unmount } = render(<HomeView />);
    await screen.findByText('Personal Vault');
    expect(screen.queryByText('Recovery Kit not set up yet')).toBeNull();
    unmount();

    installMock({
      recovery: { hasRecoveryKey: false, keyHint: null, createdAt: null },
    });
    render(<HomeView />);
    expect(await screen.findByText('Recovery Kit not set up yet')).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => {
      expect(screen.queryByText('Recovery Kit not set up yet')).toBeNull();
    });
    expect(sessionStorage.getItem('home.securityBannerDismissed')).toBe('1');
  });

  it('renders favorites (max 6) and routes View all / item clicks correctly', async () => {
    const favorites = Array.from({ length: 7 }, (_, i) =>
      makeItem(`fav-${i}`, `Favorite ${i}`, { isFavorite: true, updatedAt: 100 - i }),
    );
    installMock({ favorites, allItems: [] });

    render(<HomeView />);

    expect(await screen.findByText('Favorite 0')).toBeDefined();
    expect(screen.getByText('Favorite 5')).toBeDefined();
    expect(screen.queryByText('Favorite 6')).toBeNull();

    fireEvent.click(screen.getByText('Favorite 0'));
    expect(useUIStore.getState().activeView).toBe('item');
    expect(useItemStore.getState().selectedItemId).toBe('fav-0');

    fireEvent.click(screen.getByText(/View all/));
    expect(useUIStore.getState().activeView).toBe('favorites');
  });

  it('renders recently updated items with quick copy and never renders plaintext passwords', async () => {
    const items = [
      makeItem('item-new', 'Newest Entry', {
        updatedAt: 500,
        username: 'alice@example.com',
        otp: { secret: '', period: 30, digits: 6, algorithm: 'SHA1' },
        password: 'plaintext-password-secret',
      }),
      makeItem('item-old', 'Older Entry', { updatedAt: 200, username: '' }),
    ];
    installMock({ favorites: [], allItems: items });

    render(<HomeView />);

    expect(await screen.findByText('Newest Entry')).toBeDefined();
    expect(screen.getByText('Older Entry')).toBeDefined();
    // SECURITY: renderer must never display the plaintext password.
    expect(screen.queryByText(/plaintext-password-secret/)).toBeNull();

    fireEvent.click(screen.getByText('Copy Username'));
    await waitFor(() => {
      expect(electronMock.clipboard.copy).toHaveBeenCalledWith(
        'alice@example.com',
        expect.objectContaining({ type: 'username' }),
      );
    });

    fireEvent.click(screen.getByText('Copy OTP'));
    await waitFor(() => {
      expect(electronMock.otp.generate).toHaveBeenCalledWith('item-new');
      expect(electronMock.clipboard.copy).toHaveBeenCalledWith(
        '654321',
        expect.objectContaining({ type: 'otp' }),
      );
    });
  });
});
