import { useCallback } from 'react';
import { useSettingsStore } from '../stores/settingsStore';
import { useToast } from './useToast';
import { useTranslation } from '../i18n/useTranslation';

/** Kind of sensitive content being copied, forwarded to the clipboard service. */
export type SecureClipboardType = 'password' | 'username' | 'otp' | 'url' | 'other';

export interface UseSecureClipboardReturn {
  /**
   * Copy sensitive text via the secure clipboard service in the main
   * process. Resolves true on success, false on failure.
   */
  copySecure: (text: string, type?: SecureClipboardType) => Promise<boolean>;
}

/**
 * Copy sensitive content through the unified secure clipboard.
 *
 * SECURITY: the renderer MUST NOT use `navigator.clipboard` for secrets.
 * This hook always routes through `window.electron.clipboard.copy` (main
 * process `clipboardService`), applies the configured auto-clear duration
 * from settings (`0` = never, mapped to `null`), suppresses the native
 * toast, and shows an in-app toast including the auto-clear countdown.
 */
export function useSecureClipboard(): UseSecureClipboardReturn {
  const clipboardAutoClearSeconds = useSettingsStore(
    (state) => state.settings.clipboardAutoClearSeconds,
  );
  const { t } = useTranslation();
  const { showSuccess, showError } = useToast();

  const copySecure = useCallback(
    async (text: string, type: SecureClipboardType = 'other'): Promise<boolean> => {
      if (!text) {
        return false;
      }

      const clearAfterSeconds = clipboardAutoClearSeconds === 0 ? null : clipboardAutoClearSeconds;

      try {
        const result = await window.electron.clipboard.copy(text, {
          type,
          clearAfterSeconds,
          showToast: false,
        });

        if (!result.success) {
          showError(t('clipboard.copyFailed'));
          return false;
        }

        const label = t(`clipboard.type.${type}`);
        const seconds = result.clearAfterSeconds ?? clearAfterSeconds ?? 0;
        if (seconds > 0) {
          showSuccess(t('clipboard.copiedWithClear', { label, seconds }));
        } else {
          showSuccess(t('clipboard.copied', { label }));
        }
        return true;
      } catch {
        showError(t('clipboard.copyFailed'));
        return false;
      }
    },
    [clipboardAutoClearSeconds, showSuccess, showError, t],
  );

  return { copySecure };
}
