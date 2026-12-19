import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuthStore } from '../stores/authStore';
import { useSettingsStore } from '../stores/settingsStore';
import { AUTO_LOCK_WATCHDOG_CONFIG } from '../../shared/constants';
import type { AutoLockStatus } from '../../shared/types';

export interface UseAutoLockReturn {
  timeRemaining: number;
  showWarning: boolean;
  extendTimer: () => void;
  isEnabled: boolean;
}

/**
 * Thin renderer subscriber for the Main-Process auto-lock watchdog.
 *
 * The Main Process is the single source of truth for idle detection and
 * locking (so hidden/throttled windows still lock on time). This hook only:
 * 1. Subscribes to `auth:autoLockStatus` push events and fetches the initial
 *    status once authenticated (for the 30s warning banner / countdown).
 * 2. Sends throttled `auth:activityHeartbeat` signals on DOM interaction.
 * 3. Forwards `extendTimer()` to `auth:extendAutoLock()`.
 * 4. Resets local auth state when the Main Process pushes `auth:locked`.
 */
export function useAutoLock(): UseAutoLockReturn {
  const { lock, isAuthenticated } = useAuthStore();
  const { settings, loadSettings, isLoaded } = useSettingsStore();

  const [status, setStatus] = useState<AutoLockStatus | null>(null);
  const lastHeartbeatRef = useRef<number>(0);

  const autoLockTime = settings.autoLockTime;

  useEffect(() => {
    if (!isLoaded) {
      loadSettings();
    }
  }, [isLoaded, loadSettings]);

  // Subscribe to Main-Process watchdog status pushes while authenticated.
  useEffect(() => {
    if (!isAuthenticated) {
      setStatus(null);
      return;
    }

    const auth = window.electron?.auth;
    if (!auth) return;

    let cancelled = false;
    const handleStatus = (next: AutoLockStatus) => {
      if (!cancelled) {
        setStatus(next);
      }
    };

    auth.onAutoLockStatus?.(handleStatus);
    void auth
      .getAutoLockStatus?.()
      .then((result) => {
        if (!cancelled && result?.success && result.data) {
          setStatus(result.data);
        }
      })
      .catch(() => {
        // Status fetch is best-effort; the next push will update the UI.
      });

    auth.onAuthLocked?.(() => {
      if (cancelled) return;
      setStatus(null);
      // Main Process already locked the vault; reset renderer auth state.
      void lock();
    });

    return () => {
      cancelled = true;
      auth.removeAutoLockStatusListener?.();
      auth.removeAuthLockedListener?.();
    };
  }, [isAuthenticated, lock]);

  // Send throttled activity heartbeats on renderer interaction.
  useEffect(() => {
    if (!isAuthenticated) return;

    lastHeartbeatRef.current = 0;

    const activityEvents = [
      'mousemove',
      'mousedown',
      'click',
      'keydown',
      'scroll',
      'wheel',
      'touchstart',
      'touchmove',
    ];

    const handleActivity = () => {
      const now = Date.now();
      if (
        now - lastHeartbeatRef.current <
        AUTO_LOCK_WATCHDOG_CONFIG.RENDERER_HEARTBEAT_THROTTLE_MS
      ) {
        return;
      }
      lastHeartbeatRef.current = now;
      try {
        void window.electron?.auth?.sendActivityHeartbeat?.();
      } catch {
        // Heartbeat is best-effort.
      }
    };

    for (const event of activityEvents) {
      window.addEventListener(event, handleActivity, { passive: true });
    }

    return () => {
      for (const event of activityEvents) {
        window.removeEventListener(event, handleActivity);
      }
    };
  }, [isAuthenticated]);

  const extendTimer = useCallback(() => {
    void window.electron?.auth
      ?.extendAutoLock?.()
      .then((result) => {
        if (result?.success && result.data) {
          setStatus(result.data);
        }
      })
      .catch(() => {
        // Extending is best-effort; the next status push will settle the UI.
      });
  }, []);

  const isEnabled = status ? status.isEnabled : autoLockTime > 0;
  const timeRemaining = status?.remainingMs ?? Infinity;
  const showWarning = Boolean(status?.isEnabled && status.showWarning);
  const roundedTimeRemaining =
    timeRemaining === Infinity ? Infinity : Math.ceil(timeRemaining / 1000) * 1000;

  return {
    timeRemaining: roundedTimeRemaining,
    showWarning,
    extendTimer,
    isEnabled,
  };
}
