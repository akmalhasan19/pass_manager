// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import PasswordHistoryDrawer from '../../../src/renderer/components/items/PasswordHistoryDrawer';
import { useSettingsStore } from '../../../src/renderer/stores/settingsStore';
import { useToastStore } from '../../../src/renderer/stores/toastStore';
import type { PasswordHistoryEntryDecrypted } from '../../../src/shared/types';

const mockGetPasswordHistory = vi.fn();
const mockRestorePasswordHistory = vi.fn();
const mockClearPasswordHistory = vi.fn();
const mockCopy = vi.fn();

const ENTRY: PasswordHistoryEntryDecrypted = {
  id: 'hist-1',
  itemId: 'item-1',
  password: 'OldPass!123',
  changedAt: Date.now() - 2 * 86400000,
};

function installElectronMock(entries: PasswordHistoryEntryDecrypted[]): void {
  mockGetPasswordHistory.mockResolvedValue({ success: true, data: entries });
  mockRestorePasswordHistory.mockResolvedValue({ success: true, data: {} });
  mockClearPasswordHistory.mockResolvedValue({ success: true });
  mockCopy.mockResolvedValue({ success: true, clearAfterSeconds: 45, message: 'Password copied' });
  Object.defineProperty(window, 'electron', {
    configurable: true,
    value: {
      items: {
        getPasswordHistory: mockGetPasswordHistory,
        restorePasswordHistory: mockRestorePasswordHistory,
        clearPasswordHistory: mockClearPasswordHistory,
      },
      clipboard: { copy: mockCopy },
    },
  });
  useSettingsStore.setState((state) => ({
    settings: { ...state.settings, clipboardAutoClearSeconds: 45 },
    isLoaded: true,
  }));
}

describe('PasswordHistoryDrawer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useToastStore.getState().clearToasts();
  });

  it('fetches on open and shows masked entries with relative timestamps', async () => {
    installElectronMock([ENTRY]);
    render(<PasswordHistoryDrawer itemId="item-1" isOpen={true} onClose={vi.fn()} />);

    expect(await screen.findByText('Show')).toBeTruthy();
    expect(mockGetPasswordHistory).toHaveBeenCalledWith('item-1');
    // Masked by default: plaintext must not be in the document.
    expect(screen.queryByText('OldPass!123')).toBeNull();
    expect(screen.getByText(/2d ago/)).toBeTruthy();
  });

  it('does not fetch while closed', () => {
    installElectronMock([ENTRY]);
    const { container } = render(
      <PasswordHistoryDrawer itemId="item-1" isOpen={false} onClose={vi.fn()} />,
    );

    expect(container.firstChild).toBeNull();
    expect(mockGetPasswordHistory).not.toHaveBeenCalled();
  });

  it('reveals on Show and copies via the secure clipboard', async () => {
    installElectronMock([ENTRY]);
    render(<PasswordHistoryDrawer itemId="item-1" isOpen={true} onClose={vi.fn()} />);

    fireEvent.click(await screen.findByText('Show'));
    expect(screen.getByText('OldPass!123')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    await waitFor(() => {
      expect(mockCopy).toHaveBeenCalledWith(
        'OldPass!123',
        expect.objectContaining({ type: 'password' }),
      );
    });
  });

  it('restores an entry after confirmation and notifies the parent', async () => {
    installElectronMock([ENTRY]);
    const onRestored = vi.fn();
    const onClose = vi.fn();
    render(
      <PasswordHistoryDrawer
        itemId="item-1"
        isOpen={true}
        onClose={onClose}
        onRestored={onRestored}
      />,
    );

    fireEvent.click(await screen.findByText('Restore'));
    expect(await screen.findByText('Restore previous password?')).toBeTruthy();

    const restoreButtons = screen.getAllByText('Restore');
    fireEvent.click(restoreButtons[restoreButtons.length - 1]);

    await waitFor(() => {
      expect(mockRestorePasswordHistory).toHaveBeenCalledWith('item-1', 'hist-1');
    });
    await waitFor(() => {
      expect(onRestored).toHaveBeenCalled();
      expect(onClose).toHaveBeenCalled();
    });
  });

  it('clears history after confirmation', async () => {
    installElectronMock([ENTRY]);
    render(<PasswordHistoryDrawer itemId="item-1" isOpen={true} onClose={vi.fn()} />);

    fireEvent.click(await screen.findByText('Clear history'));
    expect(await screen.findByText('Clear password history?')).toBeTruthy();

    const clearButtons = screen.getAllByText('Clear history');
    fireEvent.click(clearButtons[clearButtons.length - 1]);

    await waitFor(() => {
      expect(mockClearPasswordHistory).toHaveBeenCalledWith('item-1');
    });
    expect(await screen.findByText('No previous passwords saved.')).toBeTruthy();
  });

  it('shows an empty state when there is no history', async () => {
    installElectronMock([]);
    render(<PasswordHistoryDrawer itemId="item-1" isOpen={true} onClose={vi.fn()} />);

    expect(await screen.findByText('No previous passwords saved.')).toBeTruthy();
  });
});
