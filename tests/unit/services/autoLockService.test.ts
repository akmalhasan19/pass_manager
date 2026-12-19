import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { sendMock, getAllWindowsMock, windowsRef } = vi.hoisted(() => {
  const sendMock = vi.fn();
  const windowsRef: Array<{ destroyed: boolean }> = [{ destroyed: false }];
  const getAllWindowsMock = vi.fn(() =>
    windowsRef.map((w) => ({
      isDestroyed: () => w.destroyed,
      webContents: { send: sendMock },
    })),
  );
  return { sendMock, getAllWindowsMock, windowsRef };
});

vi.mock('electron', () => ({
  powerMonitor: {
    getSystemIdleTime: vi.fn(() => 0),
  },
  BrowserWindow: {
    getAllWindows: getAllWindowsMock,
  },
}));

import {
  computeEffectiveIdleMs,
  extendAutoLock,
  getAutoLockStatus,
  handleOsLockTrigger,
  recordVaultActivity,
  resetAutoLockServiceForTests,
  startAutoLockWatchdog,
  stopAutoLockWatchdog,
  updateAutoLockDuration,
} from '../../../src/main/services/autoLockService';
import { IPC_CHANNELS } from '../../../src/shared/ipcChannels';
import type { AutoLockStatus } from '../../../src/shared/types';

describe('autoLockService', () => {
  let osActiveAt = 0;
  const getSystemIdleTime = () => Math.max(0, (Date.now() - osActiveAt) / 1000);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    vi.clearAllMocks();
    windowsRef[0].destroyed = false;
    osActiveAt = Date.now();
    resetAutoLockServiceForTests();
  });

  afterEach(() => {
    resetAutoLockServiceForTests();
    vi.useRealTimers();
  });

  describe('computeEffectiveIdleMs', () => {
    it('returns the minimum of OS idle and time since explicit activity', () => {
      expect(
        computeEffectiveIdleMs({ nowMs: 10_000, lastExplicitActivityMs: 4_000, osIdleSeconds: 3 }),
      ).toBe(3_000);
      expect(
        computeEffectiveIdleMs({ nowMs: 10_000, lastExplicitActivityMs: 4_000, osIdleSeconds: 30 }),
      ).toBe(6_000);
    });

    it('guards against negative values', () => {
      expect(
        computeEffectiveIdleMs({
          nowMs: 1_000,
          lastExplicitActivityMs: 5_000,
          osIdleSeconds: -10,
        }),
      ).toBe(0);
    });
  });

  it('reports disabled status when no watchdog is running', () => {
    const status = getAutoLockStatus();
    expect(status.isEnabled).toBe(false);
    expect(status.remainingMs).toBeNull();
    expect(status.showWarning).toBe(false);
  });

  it('locks in the Main Process when OS idle exceeds the threshold (window hidden)', () => {
    const onLock = vi.fn();
    const sendStatus = vi.fn();

    startAutoLockWatchdog(60_000, { onLock, getSystemIdleTime, sendStatus });
    expect(onLock).not.toHaveBeenCalled();

    vi.advanceTimersByTime(65_000);
    expect(onLock).toHaveBeenCalledTimes(1);
    expect(onLock).toHaveBeenCalledWith('auto_lock_idle');
  });

  it('does not lock while extension or quick picker activity keeps arriving', () => {
    const onLock = vi.fn();
    const sendStatus = vi.fn();

    startAutoLockWatchdog(60_000, { onLock, getSystemIdleTime, sendStatus });

    // 50s pass: warning phase begins but vault is still open.
    vi.advanceTimersByTime(50_000);
    expect(onLock).not.toHaveBeenCalled();

    // Extension request resets both explicit activity and OS idle.
    osActiveAt = Date.now();
    recordVaultActivity('extension');
    const status = getAutoLockStatus();
    expect(status.remainingMs).toBe(60_000);
    expect(status.showWarning).toBe(false);

    vi.advanceTimersByTime(55_000);
    expect(onLock).not.toHaveBeenCalled();

    osActiveAt = Date.now();
    recordVaultActivity('quick_picker');
    vi.advanceTimersByTime(55_000);
    expect(onLock).not.toHaveBeenCalled();

    vi.advanceTimersByTime(5_001);
    expect(onLock).toHaveBeenCalledWith('auto_lock_idle');
  });

  it('enters the 30s warning window and polls every second while warning', () => {
    const sendStatus = vi.fn();
    startAutoLockWatchdog(60_000, {
      onLock: vi.fn(),
      getSystemIdleTime,
      sendStatus,
    });

    vi.advanceTimersByTime(30_000);
    const warningStatus = sendStatus.mock.calls.at(-1)?.[0] as AutoLockStatus;
    expect(warningStatus.showWarning).toBe(true);
    expect(warningStatus.remainingMs).toBe(30_000);
    expect(warningStatus.isEnabled).toBe(true);

    const callsAtWarning = sendStatus.mock.calls.length;
    vi.advanceTimersByTime(1_000);
    expect(sendStatus.mock.calls.length).toBe(callsAtWarning + 1);
    const nextStatus = sendStatus.mock.calls.at(-1)?.[0] as AutoLockStatus;
    expect(nextStatus.remainingMs).toBe(29_000);
    expect(nextStatus.showWarning).toBe(true);
  });

  it('extendAutoLock resets the countdown and clears the warning', () => {
    const onLock = vi.fn();
    const sendStatus = vi.fn();
    startAutoLockWatchdog(60_000, { onLock, getSystemIdleTime, sendStatus });

    vi.advanceTimersByTime(45_000);
    expect(getAutoLockStatus().showWarning).toBe(true);

    osActiveAt = Date.now();
    const extended = extendAutoLock();
    expect(extended.isEnabled).toBe(true);
    expect(extended.remainingMs).toBe(60_000);
    expect(extended.showWarning).toBe(false);

    vi.advanceTimersByTime(55_000);
    expect(onLock).not.toHaveBeenCalled();
    vi.advanceTimersByTime(5_001);
    expect(onLock).toHaveBeenCalledTimes(1);
  });

  it('falls back to explicit activity time when getSystemIdleTime throws', () => {
    const onLock = vi.fn();
    const sendStatus = vi.fn();
    const throwingIdle = () => {
      throw new Error('getSystemIdleTime unavailable');
    };

    expect(() =>
      startAutoLockWatchdog(30_000, { onLock, getSystemIdleTime: throwingIdle, sendStatus }),
    ).not.toThrow();

    vi.advanceTimersByTime(35_000);
    expect(onLock).toHaveBeenCalledTimes(1);
    expect(onLock).toHaveBeenCalledWith('auto_lock_idle');
  });

  it('handles direct OS lock and suspend triggers in the Main Process', () => {
    const onLock = vi.fn();
    startAutoLockWatchdog(600_000, { onLock, getSystemIdleTime, sendStatus: vi.fn() });

    handleOsLockTrigger('os_lock_screen');
    expect(onLock).toHaveBeenCalledWith('os_lock_screen');
    expect(getAutoLockStatus().isEnabled).toBe(false);

    // Watchdog timer is stopped after the OS trigger.
    vi.advanceTimersByTime(700_000);
    expect(onLock).toHaveBeenCalledTimes(1);

    handleOsLockTrigger('os_suspend');
    expect(onLock).toHaveBeenLastCalledWith('os_suspend');
    expect(onLock).toHaveBeenCalledTimes(2);
  });

  it('updateAutoLockDuration disables the watchdog when set to <= 0', () => {
    const onLock = vi.fn();
    const sendStatus = vi.fn();
    startAutoLockWatchdog(60_000, { onLock, getSystemIdleTime, sendStatus });

    vi.advanceTimersByTime(10_000);
    updateAutoLockDuration(0);
    const status = getAutoLockStatus();
    expect(status.isEnabled).toBe(false);
    expect(status.remainingMs).toBeNull();

    vi.advanceTimersByTime(120_000);
    expect(onLock).not.toHaveBeenCalled();
  });

  it('updateAutoLockDuration applies a shorter duration immediately', () => {
    const onLock = vi.fn();
    const sendStatus = vi.fn();
    startAutoLockWatchdog(60_000, { onLock, getSystemIdleTime, sendStatus });

    vi.advanceTimersByTime(20_000);
    updateAutoLockDuration(10_000);
    // 20s already elapsed against the new 10s limit → locks on next tick.
    vi.advanceTimersByTime(1_000);
    expect(onLock).toHaveBeenCalledWith('auto_lock_idle');
  });

  it('pushes status to live windows only and stops on request', () => {
    const windowsRefLocal = windowsRef;
    windowsRefLocal[0].destroyed = false;
    const sendStatusSpy = sendMock;

    startAutoLockWatchdog(60_000, { onLock: vi.fn(), getSystemIdleTime });
    expect(sendStatusSpy).toHaveBeenCalled();
    expect(sendStatusSpy.mock.calls.at(-1)?.[0]).toBe(IPC_CHANNELS.AUTH_AUTO_LOCK_STATUS);

    // Advance so the next status differs from the previous broadcast, then
    // clear the mock before simulating activity.
    vi.advanceTimersByTime(5_000);
    sendMock.mockClear();
    windowsRefLocal.push({ destroyed: true });
    recordVaultActivity('renderer');
    // Only the non-destroyed window receives the push.
    expect(sendMock).toHaveBeenCalledTimes(1);
    windowsRefLocal.pop();

    stopAutoLockWatchdog();
    expect(getAutoLockStatus().isEnabled).toBe(false);
  });
});
