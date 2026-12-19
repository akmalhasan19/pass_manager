// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, cleanup } from '@testing-library/react';
import { useAutoLock } from '@renderer/hooks/useAutoLock';
import type { AutoLockStatus } from '@shared/types';

// Mock stores
const mockLock = vi.fn();

let mockIsAuthenticated = true;
let mockIsLoaded = true;
let mockSettings = { autoLockTime: 60000 };
let mockActiveVaultId: string | null = 'vault-1';

vi.mock('@renderer/stores/authStore', () => ({
  useAuthStore: (
    selector?: (s: {
      isAuthenticated: boolean;
      lock: () => Promise<void>;
      activeVaultId: string | null;
    }) => unknown,
  ) => {
    const state = {
      isAuthenticated: mockIsAuthenticated,
      lock: mockLock,
      activeVaultId: mockActiveVaultId,
    };
    return selector ? selector(state) : state;
  },
}));

vi.mock('@renderer/stores/settingsStore', () => ({
  useSettingsStore: (
    selector?: (s: {
      settings: { autoLockTime: number };
      loadSettings: () => void;
      isLoaded: boolean;
    }) => unknown,
  ) => {
    const state = {
      settings: mockSettings,
      loadSettings: mockLoadSettings,
      isLoaded: mockIsLoaded,
    };
    return selector ? selector(state) : state;
  },
}));

const mockLoadSettings = vi.fn();

// Captured Main → Renderer callbacks
let autoLockStatusCallback: ((status: AutoLockStatus) => void) | null = null;
let authLockedCallback: ((payload: { vaultId: string | null; reason: string }) => void) | null =
  null;

const initialStatus: AutoLockStatus = {
  isEnabled: true,
  remainingMs: 42000,
  showWarning: false,
  autoLockTimeMs: 60000,
};

const mockGetAutoLockStatus = vi.fn();
const mockExtendAutoLock = vi.fn();
const mockSendActivityHeartbeat = vi.fn();
const mockOnAutoLockStatus = vi.fn((cb: (status: AutoLockStatus) => void) => {
  autoLockStatusCallback = cb;
});
const mockRemoveAutoLockStatusListener = vi.fn();
const mockOnAuthLocked = vi.fn(
  (cb: (payload: { vaultId: string | null; reason: string }) => void) => {
    authLockedCallback = cb;
  },
);
const mockRemoveAuthLockedListener = vi.fn();

function installElectronMock(): void {
  (window as unknown as { electron: unknown }).electron = {
    auth: {
      lock: mockLock,
      getAutoLockStatus: mockGetAutoLockStatus,
      extendAutoLock: mockExtendAutoLock,
      sendActivityHeartbeat: mockSendActivityHeartbeat,
      onAutoLockStatus: mockOnAutoLockStatus,
      removeAutoLockStatusListener: mockRemoveAutoLockStatusListener,
      onAuthLocked: mockOnAuthLocked,
      removeAuthLockedListener: mockRemoveAuthLockedListener,
    },
  };
}

// Minimal test component
function TestComp({ onResult }: { onResult: (r: ReturnType<typeof useAutoLock>) => void }) {
  const r = useAutoLock();
  React.useEffect(() => {
    onResult(r);
  });
  return React.createElement('div');
}

async function flushPromises(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('Auto-Lock Thin Subscriber Integration', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockIsAuthenticated = true;
    mockIsLoaded = true;
    mockSettings = { autoLockTime: 60000 };
    mockActiveVaultId = 'vault-1';
    mockLock.mockClear();
    mockLoadSettings.mockClear();
    autoLockStatusCallback = null;
    authLockedCallback = null;

    mockGetAutoLockStatus.mockReset().mockResolvedValue({ success: true, data: initialStatus });
    mockExtendAutoLock.mockReset().mockResolvedValue({
      success: true,
      data: {
        isEnabled: true,
        remainingMs: 60000,
        showWarning: false,
        autoLockTimeMs: 60000,
      },
    });
    mockSendActivityHeartbeat.mockReset().mockResolvedValue({ success: true });
    mockOnAutoLockStatus.mockClear();
    mockRemoveAutoLockStatusListener.mockClear();
    mockOnAuthLocked.mockClear();
    mockRemoveAuthLockedListener.mockClear();
    installElectronMock();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    delete (window as unknown as { electron?: unknown }).electron;
  });

  it('fetches the initial Main-Process status when authenticated', async () => {
    let result: ReturnType<typeof useAutoLock> | null = null;
    render(
      React.createElement(TestComp, {
        onResult: (r) => {
          result = r;
        },
      }),
    );
    await flushPromises();

    expect(mockGetAutoLockStatus).toHaveBeenCalledTimes(1);
    expect(mockOnAutoLockStatus).toHaveBeenCalledTimes(1);
    expect(mockOnAuthLocked).toHaveBeenCalledTimes(1);
    expect(result!.isEnabled).toBe(true);
    expect(result!.showWarning).toBe(false);
    expect(result!.timeRemaining).toBe(42000);
  });

  it('disables the timer when autoLockTime is 0 and does not fetch when locked', () => {
    mockSettings = { autoLockTime: 0 };
    mockIsAuthenticated = false;
    let result: ReturnType<typeof useAutoLock> | null = null;
    render(
      React.createElement(TestComp, {
        onResult: (r) => {
          result = r;
        },
      }),
    );
    expect(result!.isEnabled).toBe(false);
    expect(mockGetAutoLockStatus).not.toHaveBeenCalled();
  });

  it('shows the 30s warning banner when Main pushes showWarning status', async () => {
    let result: ReturnType<typeof useAutoLock> | null = null;
    render(
      React.createElement(TestComp, {
        onResult: (r) => {
          result = r;
        },
      }),
    );
    await flushPromises();

    act(() => {
      autoLockStatusCallback?.({
        isEnabled: true,
        remainingMs: 15000,
        showWarning: true,
        autoLockTimeMs: 60000,
      });
    });

    expect(result!.showWarning).toBe(true);
    expect(result!.timeRemaining).toBe(15000);
  });

  it('extendTimer forwards to auth.extendAutoLock and applies the returned status', async () => {
    let result: ReturnType<typeof useAutoLock> | null = null;
    render(
      React.createElement(TestComp, {
        onResult: (r) => {
          result = r;
        },
      }),
    );
    await flushPromises();

    act(() => {
      autoLockStatusCallback?.({
        isEnabled: true,
        remainingMs: 10000,
        showWarning: true,
        autoLockTimeMs: 60000,
      });
    });
    expect(result!.showWarning).toBe(true);

    act(() => {
      result!.extendTimer();
    });
    await flushPromises();

    expect(mockExtendAutoLock).toHaveBeenCalledTimes(1);
    expect(result!.showWarning).toBe(false);
    expect(result!.timeRemaining).toBe(60000);
  });

  it('sends throttled activity heartbeats on DOM interaction', async () => {
    render(React.createElement(TestComp, { onResult: () => {} }));
    await flushPromises();

    act(() => {
      window.dispatchEvent(new MouseEvent('mousemove'));
    });
    expect(mockSendActivityHeartbeat).toHaveBeenCalledTimes(1);

    // Inside the 10s throttle window: ignored.
    vi.advanceTimersByTime(4000);
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }));
    });
    expect(mockSendActivityHeartbeat).toHaveBeenCalledTimes(1);

    // After the 10s throttle window: sent again.
    vi.advanceTimersByTime(6000);
    act(() => {
      window.dispatchEvent(new MouseEvent('mousemove'));
    });
    expect(mockSendActivityHeartbeat).toHaveBeenCalledTimes(2);
  });

  it('does not run a local lock timer (Main Process is the single source of truth)', async () => {
    render(React.createElement(TestComp, { onResult: () => {} }));
    await flushPromises();

    act(() => {
      vi.advanceTimersByTime(10 * 60 * 1000);
    });

    expect(mockLock).not.toHaveBeenCalled();
  });

  it('resets local auth state when Main pushes auth:locked', async () => {
    render(React.createElement(TestComp, { onResult: () => {} }));
    await flushPromises();

    act(() => {
      authLockedCallback?.({ vaultId: 'vault-1', reason: 'auto_lock_idle' });
    });

    expect(mockLock).toHaveBeenCalledTimes(1);
  });

  it('removes status and lock listeners on unmount', async () => {
    const { unmount } = render(React.createElement(TestComp, { onResult: () => {} }));
    await flushPromises();
    unmount();

    expect(mockRemoveAutoLockStatusListener).toHaveBeenCalled();
    expect(mockRemoveAuthLockedListener).toHaveBeenCalled();
  });

  it('does not subscribe or heartbeat when not authenticated', async () => {
    mockIsAuthenticated = false;
    render(React.createElement(TestComp, { onResult: () => {} }));
    await flushPromises();

    expect(mockOnAutoLockStatus).not.toHaveBeenCalled();
    act(() => {
      window.dispatchEvent(new MouseEvent('mousemove'));
    });
    expect(mockSendActivityHeartbeat).not.toHaveBeenCalled();
  });
});
