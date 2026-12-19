// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import AuthenticatorView from '../../../../src/renderer/components/views/AuthenticatorView';
import { useSettingsStore } from '../../../../src/renderer/stores/settingsStore';
import { otpTimerService } from '../../../../src/renderer/services/otpTimerService';
import type { AuthenticatorItemSummary, BatchOtpCodeEntry } from '../../../../shared/types';

// uiStore reads matchMedia at module init; jsdom does not provide it.
// AuthenticatorView now imports BulkOtpExportModal -> useAuthStore -> uiStore,
// so this polyfill is required here too (same pattern as Sidebar/FolderView).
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

// ─── Mocks ──────────────────────────────────────────────────────────────────

interface ElectronMock {
  otp: {
    listConfigured: ReturnType<typeof vi.fn>;
    generateBatch: ReturnType<typeof vi.fn>;
    checkTimeSync: ReturnType<typeof vi.fn>;
  };
  clipboard: { copy: ReturnType<typeof vi.fn> };
  settings: { set: ReturnType<typeof vi.fn> };
}

let electronMock: ElectronMock;

const ACCOUNTS: AuthenticatorItemSummary[] = [
  {
    itemId: 'item-bank',
    folderId: 'folder-finance',
    folderName: 'Finance',
    title: 'Bank Account',
    username: 'alice@example.com',
    url: 'https://bank.example.com',
    emoji: '🏦',
    isFavorite: true,
    updatedAt: 1000,
    otpPeriod: 30,
    otpDigits: 6,
    otpAlgorithm: 'SHA1',
  },
  {
    itemId: 'item-mail',
    folderId: 'folder-personal',
    folderName: 'Personal',
    title: 'Email',
    username: 'bob@example.com',
    url: 'https://mail.example.com',
    emoji: null,
    isFavorite: false,
    updatedAt: 2000,
    otpPeriod: 30,
    otpDigits: 6,
    otpAlgorithm: 'SHA1',
  },
];

const CODES_BY_ID: Record<string, BatchOtpCodeEntry> = {
  'item-bank': { itemId: 'item-bank', code: '123456', remaining: 25, period: 30 },
  'item-mail': { itemId: 'item-mail', code: '654321', remaining: 12, period: 30 },
};

beforeEach(() => {
  electronMock = {
    otp: {
      listConfigured: vi.fn().mockResolvedValue({ success: true, data: ACCOUNTS }),
      generateBatch: vi.fn().mockImplementation((ids: string[]) =>
        Promise.resolve({
          success: true,
          data: ids.map((id) => CODES_BY_ID[id]).filter(Boolean),
        }),
      ),
      checkTimeSync: vi.fn().mockResolvedValue({
        success: true,
        data: { driftDetected: false, driftMs: 0, period: 30 },
      }),
    },
    clipboard: {
      copy: vi.fn().mockResolvedValue({ success: true, clearAfterSeconds: 30 }),
    },
    settings: {
      set: vi.fn().mockResolvedValue({ success: true }),
    },
  };
  (window as unknown as { electron: ElectronMock }).electron = electronMock;

  useSettingsStore.setState((state) => ({
    settings: { ...state.settings, otpPrivacyMode: false, clipboardAutoClearSeconds: 30 },
  }));

  otpTimerService.reset();

  // Polyfill crypto.randomUUID for otpTimerService in jsdom.
  const currentCrypto = globalThis.crypto as Crypto | undefined;
  if (!currentCrypto?.randomUUID) {
    Object.defineProperty(globalThis, 'crypto', {
      value: {
        ...(currentCrypto ?? {}),
        randomUUID: () => `test-uuid-${Math.random().toString(36).slice(2)}`,
      },
      writable: true,
      configurable: true,
    });
  }
});

afterEach(() => {
  otpTimerService.reset();
});

describe('AuthenticatorView (Fase 3)', () => {
  it('renders accounts with formatted live codes and filters by search', async () => {
    render(<AuthenticatorView />);

    expect(await screen.findByText('123 456')).toBeDefined();
    expect(await screen.findByText('654 321')).toBeDefined();
    expect(electronMock.otp.generateBatch).toHaveBeenCalledWith(['item-bank', 'item-mail']);

    // Folder badge + username metadata are shown.
    expect(screen.getByText('Finance')).toBeDefined();
    expect(screen.getByText('alice@example.com')).toBeDefined();

    const search = screen.getByLabelText('Search accounts, usernames, URLs, or folders');
    fireEvent.change(search, { target: { value: 'bank' } });
    expect(screen.getByText('Bank Account')).toBeDefined();
    expect(screen.queryByText('Email')).toBeNull();

    // Search also matches folderName.
    fireEvent.change(search, { target: { value: 'personal' } });
    expect(screen.getByText('Email')).toBeDefined();
    expect(screen.queryByText('Bank Account')).toBeNull();

    // No matches message.
    fireEvent.change(search, { target: { value: 'zzz-no-match' } });
    expect(screen.getByText('No accounts match your search')).toBeDefined();
  });

  it('filters favorites only and opens an item', async () => {
    const onSelectItem = vi.fn();
    render(<AuthenticatorView onSelectItem={onSelectItem} />);
    await screen.findByText('123 456');

    const favToggle = screen.getByRole('button', { name: 'Favorites Only' });
    fireEvent.click(favToggle);
    expect(screen.getByText('Bank Account')).toBeDefined();
    expect(screen.queryByText('Email')).toBeNull();

    fireEvent.click(
      within(screen.getByTestId('authenticator-card-item-bank')).getByRole('button', {
        name: 'Open Item',
      }),
    );
    expect(onSelectItem).toHaveBeenCalledWith('item-bank');
  });

  it('blurs codes when privacy mode is on and reveals on click', async () => {
    useSettingsStore.setState((state) => ({
      settings: { ...state.settings, otpPrivacyMode: true },
    }));
    render(<AuthenticatorView />);

    await waitFor(() => {
      expect(electronMock.otp.generateBatch).toHaveBeenCalled();
    });
    // Codes are hidden (blurred placeholder) for both cards.
    expect(screen.getAllByText('••••••')).toHaveLength(2);
    expect(screen.queryByText('123 456')).toBeNull();

    const bankCard = screen.getByTestId('authenticator-card-item-bank');
    // Copy is disabled while the code is hidden.
    const copyButton = within(bankCard).getByLabelText('Copy code for Bank Account');
    expect(copyButton).toHaveProperty('disabled', true);

    fireEvent.click(within(bankCard).getByRole('button', { name: 'Reveal' }));
    expect(within(bankCard).getByText('123 456')).toBeDefined();

    // Toggling the header Privacy Mode button persists the setting.
    fireEvent.click(screen.getByRole('button', { name: 'Privacy Mode' }));
    await waitFor(() => {
      expect(electronMock.settings.set).toHaveBeenCalledWith('otpPrivacyMode', 'false');
    });
  });

  it('copies codes through the secure clipboard service with type otp', async () => {
    render(<AuthenticatorView />);
    await screen.findByText('123 456');

    const bankCard = screen.getByTestId('authenticator-card-item-bank');
    fireEvent.click(within(bankCard).getByLabelText('Copy code for Bank Account'));

    await waitFor(() => {
      expect(electronMock.clipboard.copy).toHaveBeenCalledWith(
        '123456',
        expect.objectContaining({ type: 'otp', showToast: false }),
      );
    });
    expect(await within(bankCard).findByText('Copied!')).toBeDefined();
  });

  it('shows an informative empty state when no 2FA accounts are configured', async () => {
    electronMock.otp.listConfigured.mockResolvedValue({ success: true, data: [] });
    render(<AuthenticatorView />);

    expect(await screen.findByText('No 2FA accounts yet')).toBeDefined();
    expect(screen.getByTestId('authenticator-empty-state')).toBeDefined();
    expect(electronMock.otp.generateBatch).not.toHaveBeenCalled();
  });

  it('shows the clock drift warning banner when drift is detected', async () => {
    electronMock.otp.checkTimeSync.mockResolvedValue({
      success: true,
      data: { driftDetected: true, driftMs: 20000, period: 30 },
    });
    render(<AuthenticatorView />);

    expect(await screen.findByText('Clock Drift Detected')).toBeDefined();
    expect(screen.getByRole('alert')).toBeDefined();
  });
});
