// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, act } from '@testing-library/react';
import PasswordHealthView from '../../../src/renderer/components/views/PasswordHealthView';

const analyzeMock = vi.fn();
const checkBreachesMock = vi.fn();
const onBreachProgressMock = vi.fn();
const removeBreachProgressListenerMock = vi.fn();
let progressCallback: ((progress: { completed: number; total: number }) => void) | null = null;

const ANALYZE_REPORT = {
  total: 2,
  weak: 0,
  reused: 0,
  old: 0,
  strong: 2,
  score: 'A' as const,
  weakPasswords: [],
  reusedPasswords: [],
  oldPasswords: [],
};

beforeEach(() => {
  vi.clearAllMocks();
  progressCallback = null;
  analyzeMock.mockResolvedValue({ success: true, data: ANALYZE_REPORT });
  checkBreachesMock.mockResolvedValue({
    success: true,
    data: {
      checkedAt: Date.now(),
      totalChecked: 2,
      breachedCount: 1,
      breachedItems: [{ itemId: 'i1', title: 'Bank', breachCount: 42 }],
      failedCount: 0,
    },
  });
  onBreachProgressMock.mockImplementation(
    (callback: (progress: { completed: number; total: number }) => void) => {
      progressCallback = callback;
    },
  );
  Object.defineProperty(window, 'electron', {
    configurable: true,
    value: {
      health: {
        analyze: analyzeMock,
        checkBreaches: checkBreachesMock,
        onBreachProgress: onBreachProgressMock,
        removeBreachProgressListener: removeBreachProgressListenerMock,
      },
    },
  });
});

afterEach(() => {
  cleanup();
});

async function renderReadyView() {
  const utils = render(<PasswordHealthView onSelectItem={vi.fn()} />);
  await screen.findByText('Check Compromised Passwords');
  return utils;
}

describe('PasswordHealthView breach audit (opt-in)', () => {
  it('does not trigger any breach-check request when the view opens', async () => {
    await renderReadyView();

    await act(async () => {});
    expect(analyzeMock).toHaveBeenCalled();
    expect(checkBreachesMock).not.toHaveBeenCalled();
    expect(onBreachProgressMock).not.toHaveBeenCalled();
  });

  it('requires explicit opt-in confirmation, streams progress, then shows compromised items and adjusts grade', async () => {
    let resolveCheck: ((value: unknown) => void) | null = null;
    checkBreachesMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCheck = resolve;
        }),
    );

    await renderReadyView();

    fireEvent.click(screen.getByText('Check Compromised Passwords'));
    expect(screen.getByText(/Only the first 5 characters/)).toBeDefined();
    expect(checkBreachesMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('Start check'));
    expect(checkBreachesMock).toHaveBeenCalledTimes(1);
    expect(onBreachProgressMock).toHaveBeenCalled();

    act(() => {
      progressCallback?.({ completed: 1, total: 2 });
    });
    expect(screen.getByText('Checking 1 / 2 prefixes...')).toBeDefined();

    await act(async () => {
      resolveCheck?.({
        success: true,
        data: {
          checkedAt: Date.now(),
          totalChecked: 2,
          breachedCount: 1,
          breachedItems: [{ itemId: 'i1', title: 'Bank', breachCount: 42 }],
          failedCount: 1,
        },
      });
    });

    expect(await screen.findByText('Bank')).toBeDefined();
    expect(screen.getByText(/Found in 42 breaches/)).toBeDefined();
    expect(screen.getByText('Compromised')).toBeDefined();
    expect(screen.getByText(/Some prefixes could not be checked \(1 failed\)/)).toBeDefined();
    // 1 of 2 passwords breached (>20%) -> effective grade F with adjustment note.
    expect(screen.getByText('F')).toBeDefined();
    expect(
      screen.getByText(/Grade lowered because compromised passwords were found/),
    ).toBeDefined();
  });

  it('shows a network-unavailable message when the main process reports NETWORK_UNAVAILABLE', async () => {
    checkBreachesMock.mockResolvedValue({ success: false, error: 'NETWORK_UNAVAILABLE' });

    await renderReadyView();
    fireEvent.click(screen.getByText('Check Compromised Passwords'));
    fireEvent.click(screen.getByText('Start check'));

    expect(await screen.findByText(/Network unavailable/)).toBeDefined();
    expect(screen.queryByText('Compromised')).toBeNull();
  });

  it('clears breach results on vault lock event and removes the progress listener on unmount', async () => {
    const { unmount } = await renderReadyView();

    fireEvent.click(screen.getByText('Check Compromised Passwords'));
    fireEvent.click(screen.getByText('Start check'));
    expect(await screen.findByText('Bank')).toBeDefined();

    act(() => {
      window.dispatchEvent(new Event('power-monitor-lock-screen'));
    });
    expect(screen.queryByText('Bank')).toBeNull();

    removeBreachProgressListenerMock.mockClear();
    unmount();
    expect(removeBreachProgressListenerMock).toHaveBeenCalled();
  });
});
