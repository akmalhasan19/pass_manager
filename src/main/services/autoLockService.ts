import { BrowserWindow, powerMonitor } from 'electron';
import { AUTO_LOCK_WATCHDOG_CONFIG } from '../../shared/constants';
import { IPC_CHANNELS } from '../../shared/ipcChannels';
import { logger } from '../../shared/logger';
import type { AutoLockStatus, VaultLockReason } from '../../shared/types';

/** OS-driven lock triggers handled by `handleOsLockTrigger`. */
export type OsLockTriggerReason = Extract<VaultLockReason, 'os_lock_screen' | 'os_suspend'>;
export type AutoLockActivitySource =
  | 'renderer'
  | 'extension'
  | 'quick_picker'
  | 'extend'
  | 'desktop';

/**
 * Compute the effective idle duration used by the watchdog.
 *
 * The user is considered active if the OS was used recently OR an explicit
 * activity signal arrived (renderer heartbeat, extension request, quick
 * picker, or "stay unlocked"). Taking the minimum keeps both signals
 * authoritative: a hidden/throttled renderer can never keep the vault alive
 * past the OS idle threshold, and a fresh extension/quick-picker request
 * prevents locking while the user is actively working outside the main window.
 */
export function computeEffectiveIdleMs(params: {
  nowMs: number;
  lastExplicitActivityMs: number;
  osIdleSeconds: number;
}): number {
  const osIdleMs = Math.max(0, params.osIdleSeconds * 1000);
  const sinceExplicitActivityMs = Math.max(0, params.nowMs - params.lastExplicitActivityMs);
  return Math.min(osIdleMs, sinceExplicitActivityMs);
}

/**
 * Injectable dependencies (used by unit tests to simulate long idle periods
 * without sleeping). All fields are optional.
 */
export interface AutoLockWatchdogDependencies {
  /** Returns OS idle time in seconds. Defaults to `powerMonitor.getSystemIdleTime()`. */
  getSystemIdleTime?: () => number;
  /** Current timestamp in ms. Defaults to `Date.now`. */
  now?: () => number;
  /** Called when the vault must be locked (idle timeout or direct OS lock). */
  onLock?: (reason: VaultLockReason) => void;
  /** Optional status delivery hook. Defaults to pushing over IPC to all windows. */
  sendStatus?: (status: AutoLockStatus) => void;
}

let timer: ReturnType<typeof setTimeout> | null = null;
let isRunning = false;
let autoLockTimeMs = 0;
let lastExplicitActivityMs = 0;
let lastBroadcastStatus: AutoLockStatus | null = null;

let getSystemIdleTimeImpl: (() => number) | null = null;
let nowImpl: () => number = () => Date.now();
let onLockImpl: ((reason: VaultLockReason) => void) | null = null;
let sendStatusImpl: ((status: AutoLockStatus) => void) | null = null;

function clearTimer(): void {
  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }
}

function createDisabledStatus(): AutoLockStatus {
  return {
    isEnabled: false,
    remainingMs: null,
    showWarning: false,
    autoLockTimeMs: Math.max(0, autoLockTimeMs),
  };
}

function readOsIdleSeconds(): number | null {
  try {
    const fn = getSystemIdleTimeImpl ?? (() => powerMonitor.getSystemIdleTime());
    const raw = fn();
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      return raw;
    }
    return null;
  } catch {
    // Headless / certain Wayland compositors may not expose system idle time.
    return null;
  }
}

function computeStatus(): AutoLockStatus {
  if (!isRunning || autoLockTimeMs <= 0) {
    return createDisabledStatus();
  }

  const nowMs = nowImpl();
  const sinceExplicitActivityMs = Math.max(0, nowMs - lastExplicitActivityMs);
  const osIdleSeconds = readOsIdleSeconds();
  const effectiveIdleMs =
    osIdleSeconds !== null
      ? computeEffectiveIdleMs({
          nowMs,
          lastExplicitActivityMs: lastExplicitActivityMs,
          osIdleSeconds,
        })
      : sinceExplicitActivityMs;

  const remainingMs = Math.max(0, autoLockTimeMs - effectiveIdleMs);

  return {
    isEnabled: true,
    remainingMs,
    showWarning: remainingMs <= AUTO_LOCK_WATCHDOG_CONFIG.WARNING_BEFORE_LOCK_MS,
    autoLockTimeMs,
  };
}

function broadcastStatus(status: AutoLockStatus, force = false): void {
  const prev = lastBroadcastStatus;
  lastBroadcastStatus = status;

  if (
    !force &&
    prev &&
    prev.isEnabled === status.isEnabled &&
    prev.remainingMs === status.remainingMs &&
    prev.showWarning === status.showWarning &&
    prev.autoLockTimeMs === status.autoLockTimeMs
  ) {
    return;
  }

  try {
    if (sendStatusImpl) {
      sendStatusImpl(status);
      return;
    }
    const windows = BrowserWindow?.getAllWindows?.() ?? [];
    for (const win of windows) {
      if (!win.isDestroyed()) {
        win.webContents.send(IPC_CHANNELS.AUTH_AUTO_LOCK_STATUS, status);
      }
    }
  } catch {
    // Status delivery is best-effort; never break the watchdog loop.
  }
}

function scheduleNext(status: AutoLockStatus): void {
  clearTimer();
  if (!isRunning) return;
  const delay =
    status.isEnabled && status.showWarning
      ? AUTO_LOCK_WATCHDOG_CONFIG.WARNING_POLL_INTERVAL_MS
      : AUTO_LOCK_WATCHDOG_CONFIG.POLL_INTERVAL_MS;
  timer = setTimeout(tick, delay);
}

function tick(): void {
  timer = null;
  if (!isRunning) return;

  const status = computeStatus();

  if (status.isEnabled && status.remainingMs <= 0) {
    isRunning = false;
    broadcastStatus(createDisabledStatus(), true);
    try {
      onLockImpl?.('auto_lock_idle');
    } catch (error) {
      logger.warn('Auto-lock watchdog failed to lock vault', {
        cause: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }

  broadcastStatus(status);
  scheduleNext(status);
}

/**
 * Start (or restart) the Main-Process auto-lock watchdog for an unlocked vault.
 *
 * When `autoLockTimeMs <= 0` the watchdog is disabled, but the lock callback
 * is still retained so direct OS lock/suspend events keep locking the vault.
 */
export function startAutoLockWatchdog(
  durationMs: number,
  deps: AutoLockWatchdogDependencies = {},
): void {
  clearTimer();

  autoLockTimeMs = Number.isFinite(durationMs) && durationMs > 0 ? Math.trunc(durationMs) : 0;
  getSystemIdleTimeImpl = deps.getSystemIdleTime ?? null;
  nowImpl = deps.now ?? (() => Date.now());
  onLockImpl = deps.onLock ?? null;
  sendStatusImpl = deps.sendStatus ?? null;
  lastExplicitActivityMs = nowImpl();
  lastBroadcastStatus = null;

  if (autoLockTimeMs <= 0) {
    isRunning = false;
    broadcastStatus(createDisabledStatus(), true);
    return;
  }

  isRunning = true;
  const status = computeStatus();
  broadcastStatus(status, true);
  scheduleNext(status);
}

/**
 * Stop the watchdog timer (called on vault lock and app quit).
 */
export function stopAutoLockWatchdog(): void {
  const wasRunning = isRunning;
  clearTimer();
  isRunning = false;
  if (wasRunning) {
    broadcastStatus(createDisabledStatus(), true);
  }
}

/**
 * Reconfigure the auto-lock duration while a vault is unlocked. Passing
 * `<= 0` disables the watchdog and pushes a disabled status.
 */
export function updateAutoLockDuration(durationMs: number): void {
  const next = Number.isFinite(durationMs) && durationMs > 0 ? Math.trunc(durationMs) : 0;
  autoLockTimeMs = next;

  if (!isRunning) {
    return;
  }

  if (next <= 0) {
    stopAutoLockWatchdog();
    return;
  }

  clearTimer();
  const status = computeStatus();
  broadcastStatus(status, true);
  scheduleNext(status);
}

/**
 * Record explicit vault activity (renderer heartbeat, extension request,
 * quick picker, or an explicit "stay unlocked"). Resets the idle countdown.
 */
export function recordVaultActivity(source?: AutoLockActivitySource): void {
  lastExplicitActivityMs = nowImpl();

  if (!isRunning || autoLockTimeMs <= 0) {
    return;
  }

  clearTimer();
  const status = computeStatus();
  broadcastStatus(status);
  scheduleNext(status);

  if (source) {
    logger.debug('Auto-lock activity recorded', { source });
  }
}

/**
 * Reset the watchdog countdown on explicit user request ("Stay Unlocked")
 * and return the refreshed status.
 */
export function extendAutoLock(): AutoLockStatus {
  recordVaultActivity('extend');
  return computeStatus();
}

/**
 * Snapshot of the current auto-lock status without mutating the timer.
 */
export function getAutoLockStatus(): AutoLockStatus {
  return computeStatus();
}

/**
 * Direct OS lock/suspend trigger. Stops the watchdog and invokes the
 * registered lock callback (which performs `lockCurrentVault(reason)` in
 * the Main Process) deterministically, without waiting for the renderer.
 */
export function handleOsLockTrigger(reason: OsLockTriggerReason): void {
  clearTimer();
  const wasRunning = isRunning;
  isRunning = false;
  if (wasRunning) {
    broadcastStatus(createDisabledStatus(), true);
  }
  try {
    onLockImpl?.(reason);
  } catch (error) {
    logger.warn('Failed to lock vault on OS lock/suspend event', {
      reason,
      cause: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Reset module state. Intended for tests only.
 */
export function resetAutoLockServiceForTests(): void {
  clearTimer();
  isRunning = false;
  autoLockTimeMs = 0;
  lastExplicitActivityMs = 0;
  lastBroadcastStatus = null;
  getSystemIdleTimeImpl = null;
  nowImpl = () => Date.now();
  onLockImpl = null;
  sendStatusImpl = null;
}
