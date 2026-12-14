// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import ClipboardStatusPill from '../../../src/renderer/components/ui/ClipboardStatusPill';

type StatusCallback = (status: {
  hasAutoClear: boolean;
  clearInSeconds: number | null;
  message: string | null;
  type: string | null;
}) => void;

const mockClear = vi.fn();
const mockClearStatusListener = vi.fn();
const mockStatus = vi.fn();
let statusCallback: StatusCallback | null = null;

describe('ClipboardStatusPill', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    statusCallback = null;
    mockClear.mockResolvedValue({ success: true });
    mockStatus.mockResolvedValue({
      success: true,
      data: { hasAutoClear: false, clearInSeconds: null, message: null, type: null },
    });
    Object.defineProperty(window, 'electron', {
      configurable: true,
      value: {
        clipboard: {
          onStatusChange: vi.fn((callback: StatusCallback) => {
            statusCallback = callback;
          }),
          status: mockStatus,
          clear: mockClear,
          clearStatusListener: mockClearStatusListener,
        },
      },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows the countdown from status events and ticks locally', async () => {
    render(<ClipboardStatusPill />);

    // Flush the initial status() promise (no auto-clear yet).
    await act(async () => {});
    expect(screen.queryByText(/Clearing in/)).toBeNull();

    act(() => {
      statusCallback?.({
        hasAutoClear: true,
        clearInSeconds: 30,
        message: 'Password copied - will clear in 30s',
        type: 'password',
      });
    });

    expect(screen.getByText('Clearing in 30s')).toBeDefined();

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByText('Clearing in 29s')).toBeDefined();
  });

  it('clears the clipboard when Clear now is clicked and hides when the clear status arrives', async () => {
    render(<ClipboardStatusPill />);
    await act(async () => {});

    act(() => {
      statusCallback?.({
        hasAutoClear: true,
        clearInSeconds: 45,
        message: 'Password copied - will clear in 45s',
        type: 'password',
      });
    });

    fireEvent.click(screen.getByText('Clear now'));
    expect(mockClear).toHaveBeenCalledTimes(1);

    act(() => {
      statusCallback?.({ hasAutoClear: false, clearInSeconds: null, message: null, type: null });
    });
    expect(screen.queryByText(/Clearing in/)).toBeNull();
  });

  it('unsubscribes the status listener on unmount', async () => {
    const { unmount } = render(<ClipboardStatusPill />);
    await act(async () => {});

    unmount();
    expect(mockClearStatusListener).toHaveBeenCalledTimes(1);
  });
});
