import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from '../../i18n/useTranslation';

interface ClipboardStatusPayload {
  hasAutoClear: boolean;
  clearInSeconds: number | null;
  message: string | null;
  type: string | null;
}

/**
 * Floating pill shown while sensitive clipboard content is pending
 * auto-clear. Displays a live countdown (ticked locally between status
 * events from the main process) and a "Clear now" action.
 *
 * The status subscription is removed on unmount; MainAppPage unmounts on
 * vault lock, so the listener is always cleaned up on lock as well.
 */
export default function ClipboardStatusPill(): React.ReactElement | null {
  const { t } = useTranslation();
  const [status, setStatus] = useState<ClipboardStatusPayload | null>(null);
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null);

  useEffect(() => {
    const handleStatus = (next: ClipboardStatusPayload): void => {
      setStatus(next);
    };

    window.electron.clipboard.onStatusChange(handleStatus);

    let cancelled = false;
    window.electron.clipboard
      .status()
      .then((res) => {
        if (!cancelled && res.success) {
          setStatus(res.data);
        }
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
      window.electron.clipboard.clearStatusListener();
    };
  }, []);

  // Sync the local countdown whenever a fresh status arrives from main.
  useEffect(() => {
    if (!status?.hasAutoClear || status.clearInSeconds === null) {
      setSecondsLeft(null);
      return;
    }
    setSecondsLeft(status.clearInSeconds);
  }, [status]);

  // Tick locally between status events (main only emits on write/clear).
  useEffect(() => {
    if (secondsLeft === null || secondsLeft <= 0) {
      return;
    }
    const timer = setTimeout(() => {
      setSecondsLeft((current) => (current === null ? null : Math.max(0, current - 1)));
    }, 1000);
    return () => clearTimeout(timer);
  }, [secondsLeft]);

  const handleClearNow = useCallback(async () => {
    try {
      await window.electron.clipboard.clear();
    } catch {
      // The resulting status event (or lack of it) keeps the UI consistent.
    }
  }, []);

  if (!status?.hasAutoClear || secondsLeft === null || secondsLeft <= 0) {
    return null;
  }

  return (
    <div
      className="fixed bottom-4 right-4 z-50 flex items-center gap-3 rounded-xl border border-surface-600 bg-surface-800 px-4 py-2.5 text-sm text-white shadow-2xl"
      role="status"
    >
      <svg
        xmlns="http://www.w3.org/2000/svg"
        className="h-5 w-5 shrink-0 text-surface-300"
        fill="none"
        viewBox="0 0 24 24"
        stroke="currentColor"
        strokeWidth={2}
      >
        <path
          strokeLinecap="round"
          strokeLinejoin="round"
          d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2"
        />
      </svg>
      <span>{t('clipboard.clearingIn', { seconds: secondsLeft })}</span>
      <button
        className="shrink-0 rounded-md bg-white/10 px-3 py-1.5 text-sm font-medium text-white transition-colors hover:bg-white/20"
        onClick={handleClearNow}
      >
        {t('clipboard.clearNow')}
      </button>
    </div>
  );
}
