import React, { useState, useCallback } from 'react';
import { useTranslation } from '../../i18n/useTranslation';
import { useSecureClipboard } from '../../hooks/useSecureClipboard';
import type { GeneratedRecoveryKit } from '../../../shared/types';

interface RecoveryKitModalProps {
  isOpen: boolean;
  kit: GeneratedRecoveryKit | null;
  onClose: () => void;
  /**
   * Called when the user confirms they have stored the recovery key
   * (checkbox checked) and closes the modal. The parent uses this to
   * refresh the recovery status shown in Settings.
   */
  onSaved?: () => void;
}

/**
 * Emergency Recovery Kit modal — shows a freshly generated recovery key
 * exactly once. The key is never persisted by the renderer beyond this
 * component's state, and is a string (not a Buffer) so `secureClear()`
 * cannot wipe it; it is dropped as soon as the modal closes.
 *
 * SECURITY:
 * - Copy goes through `useSecureClipboard` (`clipboardService`), never
 *   `navigator.clipboard`.
 * - Print/Save PDF uses `window.print()` with print-only CSS (the
 *   `.recovery-kit-print-only` block in `globals.css`) so no other vault
 *   data reaches the page.
 * - The "I've stored my key safely" checkbox gates the Done button;
 *   closing without checking still shows the key again next time the
 *   user opens the modal with a fresh key, but the current key is lost.
 *   The user is warned about this in the copy above the checkbox.
 */
export default function RecoveryKitModal({
  isOpen,
  kit,
  onClose,
  onSaved,
}: RecoveryKitModalProps): React.ReactElement | null {
  const { t } = useTranslation();
  const { copySecure } = useSecureClipboard();
  const [confirmed, setConfirmed] = useState(false);

  const handleCopy = useCallback(async () => {
    if (!kit) return;
    await copySecure(kit.recoveryKey, 'other');
  }, [kit, copySecure]);

  const handlePrint = useCallback(() => {
    window.print();
  }, []);

  const handleClose = useCallback(() => {
    if (confirmed) {
      onSaved?.();
    }
    setConfirmed(false);
    onClose();
  }, [confirmed, onClose, onSaved]);

  if (!isOpen || !kit) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      {/* Backdrop */}
      <div
        className="absolute inset-0 bg-black/50 backdrop-blur-sm"
        onClick={handleClose}
        aria-hidden="true"
      />

      {/* Dialog */}
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('recoveryKit.modal.title')}
        className="relative z-10 w-full max-w-md animate-fade-in rounded-xl border border-surface-200 bg-white p-6 shadow-xl dark:border-surface-700 dark:bg-surface-800"
      >
        <h2 className="mb-1 text-base font-semibold text-surface-900 dark:text-surface-50">
          {t('recoveryKit.modal.title')}
        </h2>
        <p className="mb-4 text-xs text-surface-500 dark:text-surface-400">
          {t('recoveryKit.modal.description', { vaultName: kit.vaultName })}
        </p>

        {/* Print-only layout (visible only when printing) */}
        <div className="recovery-kit-print-only">
          <h1>{t('recoveryKit.print.title')}</h1>
          <p>{t('recoveryKit.print.vault', { vaultName: kit.vaultName })}</p>
          <p className="recovery-kit-print-key">{kit.recoveryKey}</p>
          <p>{t('recoveryKit.print.date', { date: new Date(kit.createdAt).toLocaleString() })}</p>
          <p>{t('recoveryKit.print.warning')}</p>
        </div>

        <div className="rounded-lg border border-dashed border-surface-300 bg-surface-50 p-4 dark:border-surface-600 dark:bg-surface-900/50">
          <p className="select-text break-all text-center font-mono text-sm font-semibold tracking-wider text-surface-900 dark:text-surface-50">
            {kit.recoveryKey}
          </p>
          <p className="mt-2 text-center text-xs text-surface-400 dark:text-surface-500">
            {t('recoveryKit.modal.keyHint', { keyHint: kit.keyHint })}
          </p>
        </div>

        <div className="mt-4 space-y-2">
          <button
            type="button"
            onClick={handleCopy}
            className="notion-button-ghost h-9 w-full text-sm"
          >
            {t('recoveryKit.modal.copy')}
          </button>
          <button
            type="button"
            onClick={handlePrint}
            className="notion-button-ghost h-9 w-full text-sm"
          >
            {t('recoveryKit.modal.print')}
          </button>
        </div>

        <label className="mt-4 flex cursor-pointer items-start gap-2 text-xs text-surface-600 dark:text-surface-300">
          <input
            type="checkbox"
            checked={confirmed}
            onChange={(e) => setConfirmed(e.target.checked)}
            className="mt-0.5"
          />
          <span>{t('recoveryKit.modal.confirmStored')}</span>
        </label>

        <div className="mt-5 flex items-center justify-end gap-2">
          <button type="button" onClick={handleClose} className="notion-button-ghost h-9 text-sm">
            {confirmed ? t('recoveryKit.modal.done') : t('recoveryKit.modal.closeAnyway')}
          </button>
        </div>

        <p className="mt-3 text-xs leading-relaxed text-surface-400 dark:text-surface-500">
          {t('recoveryKit.modal.warning')}
        </p>
      </div>
    </div>
  );
}
