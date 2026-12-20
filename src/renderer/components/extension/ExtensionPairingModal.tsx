import React, { useCallback, useEffect, useMemo, useState } from 'react';
import Modal from '../ui/Modal';
import { useTranslation } from '../../i18n/useTranslation';
import { EXTENSION_PAIRING_CONFIG } from '../../../shared/constants';
import type { PairingResolvedEvent, PendingExtensionPairing } from '../../../shared/types';

const MAX_LABEL_LENGTH = EXTENSION_PAIRING_CONFIG.MAX_LABEL_LENGTH;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_REGEX = /[\u0000-\u001f\u007f]/;

/**
 * Modal persetujuan pairing browser extension.
 *
 * Mendengarkan push `extension:pairingRequest` dan `extension:pairingResolved`
 * dari main process. User mencocokkan kode SAS 6 karakter dengan yang tampil
 * di popup extension, memberi label, lalu Approve/Reject. Permintaan yang
 * kedaluwarsa otomatis diselesaikan oleh host (timeout).
 */
export default function ExtensionPairingModal(): React.ReactElement {
  const { t } = useTranslation();
  const [request, setRequest] = useState<PendingExtensionPairing | null>(null);
  const [label, setLabel] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const extensionApi = window.electron?.extension;
    if (
      !extensionApi ||
      typeof extensionApi.onPairingRequest !== 'function' ||
      typeof extensionApi.onPairingResolved !== 'function'
    ) {
      return;
    }

    const cleanupRequest = extensionApi.onPairingRequest((incoming) => {
      if (!incoming || typeof incoming.pairingId !== 'string') return;
      setRequest(incoming);
      setLabel(incoming.suggestedLabel ?? '');
      setError('');
      setBusy(false);
      setNow(Date.now());
    });

    const cleanupResolved = extensionApi.onPairingResolved((resolved: PairingResolvedEvent) => {
      if (!resolved || typeof resolved.pairingId !== 'string') return;
      setRequest((current) =>
        current && current.pairingId === resolved.pairingId ? null : current,
      );
    });

    return () => {
      if (typeof cleanupRequest === 'function') cleanupRequest();
      if (typeof cleanupResolved === 'function') cleanupResolved();
    };
  }, []);

  useEffect(() => {
    if (!request) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [request]);

  const remainingSeconds = useMemo(() => {
    if (!request) return 0;
    return Math.max(0, Math.ceil((request.expiresAt - now) / 1000));
  }, [request, now]);

  const handleApprove = useCallback(async () => {
    if (!request || busy) return;
    const extensionApi = window.electron?.extension;
    if (!extensionApi || typeof extensionApi.approvePairing !== 'function') {
      setError(t('extension.pairing.errorApprovalFailed'));
      return;
    }

    const trimmed = label.trim();
    if (trimmed.length === 0) {
      setError(t('extension.pairing.errorLabelRequired'));
      return;
    }
    if (trimmed.length > MAX_LABEL_LENGTH) {
      setError(t('extension.pairing.errorLabelTooLong'));
      return;
    }
    if (CONTROL_CHARS_REGEX.test(trimmed)) {
      setError(t('extension.pairing.errorLabelInvalid'));
      return;
    }

    setBusy(true);
    setError('');
    try {
      const result = await extensionApi.approvePairing({
        pairingId: request.pairingId,
        label: trimmed,
      });
      if (result?.success) {
        setRequest(null);
      } else {
        setError(result?.error || t('extension.pairing.errorApprovalFailed'));
      }
    } catch {
      setError(t('extension.pairing.errorApprovalFailed'));
    } finally {
      setBusy(false);
    }
  }, [request, busy, label, t]);

  const handleReject = useCallback(async () => {
    if (!request || busy) return;
    const extensionApi = window.electron?.extension;
    if (!extensionApi || typeof extensionApi.rejectPairing !== 'function') {
      setRequest(null);
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await extensionApi.rejectPairing(request.pairingId);
      if (result?.success || result?.error?.toLowerCase().includes('not found')) {
        setRequest(null);
      } else {
        setError(result?.error || t('extension.pairing.errorRejectFailed'));
      }
    } catch {
      setError(t('extension.pairing.errorRejectFailed'));
    } finally {
      setBusy(false);
    }
  }, [request, busy, t]);

  const browserLabel = request ? t(`extension.pairing.browser.${request.browser}`) : '';

  return (
    <Modal
      isOpen={request !== null}
      onClose={() => {}}
      closeOnOverlayClick={false}
      position="center"
      className="max-w-md"
      ariaLabel={t('extension.pairing.title')}
    >
      {request && (
        <div className="space-y-4 p-5">
          <div>
            <h3 className="text-base font-semibold text-surface-900 dark:text-surface-50">
              {t('extension.pairing.title')}
            </h3>
            <p className="mt-1 text-xs leading-relaxed text-surface-500 dark:text-surface-400">
              {t('extension.pairing.description')}
            </p>
          </div>

          <div className="rounded-lg border border-accent-200 bg-accent-50/60 p-4 text-center dark:border-accent-800/60 dark:bg-accent-900/20">
            <p className="text-[11px] font-medium uppercase tracking-wide text-surface-500 dark:text-surface-400">
              {t('extension.pairing.sasLabel')}
            </p>
            <p
              className="mt-1 select-all font-mono text-3xl font-bold tracking-[0.3em] text-accent-700 dark:text-accent-300"
              data-testid="pairing-sas-code"
            >
              {request.sasCode}
            </p>
            <p
              className={`mt-2 text-xs ${
                remainingSeconds > 0
                  ? 'text-surface-500 dark:text-surface-400'
                  : 'text-danger-600 dark:text-danger-400'
              }`}
            >
              {remainingSeconds > 0
                ? t('extension.pairing.expiresIn', { seconds: remainingSeconds })
                : t('extension.pairing.expired')}
            </p>
          </div>

          <dl className="space-y-2 rounded-lg border border-surface-200 p-3 text-xs dark:border-surface-700">
            <div className="flex items-start justify-between gap-3">
              <dt className="text-surface-500 dark:text-surface-400">
                {t('extension.pairing.browserLabel')}
              </dt>
              <dd className="font-medium text-surface-900 dark:text-surface-50">{browserLabel}</dd>
            </div>
            <div className="flex items-start justify-between gap-3">
              <dt className="shrink-0 text-surface-500 dark:text-surface-400">
                {t('extension.pairing.originLabel')}
              </dt>
              <dd className="break-all text-right font-mono text-[11px] text-surface-700 dark:text-surface-300">
                {request.origin}
              </dd>
            </div>
            <div className="flex items-start justify-between gap-3">
              <dt className="text-surface-500 dark:text-surface-400">
                {t('extension.pairing.fingerprintLabel')}
              </dt>
              <dd className="font-mono text-[11px] text-surface-700 dark:text-surface-300">
                {request.keyFingerprint}
              </dd>
            </div>
          </dl>

          <div className="space-y-1">
            <label
              htmlFor="extension-pairing-label"
              className="block text-xs font-medium text-surface-700 dark:text-surface-300"
            >
              {t('extension.pairing.labelLabel')}
            </label>
            <input
              id="extension-pairing-label"
              type="text"
              value={label}
              onChange={(e) => {
                setLabel(e.target.value);
                if (error) setError('');
              }}
              maxLength={MAX_LABEL_LENGTH}
              placeholder={t('extension.pairing.labelPlaceholder')}
              disabled={busy}
              className="w-full rounded-md border border-surface-300 bg-white px-3 py-2 text-sm text-surface-900 outline-none focus:border-accent-500 focus:ring-2 focus:ring-accent-500/20 disabled:opacity-60 dark:border-surface-600 dark:bg-surface-900 dark:text-surface-50"
            />
            <p className="text-[11px] text-surface-400 dark:text-surface-500">
              {t('extension.pairing.labelHint', { max: MAX_LABEL_LENGTH })}
            </p>
          </div>

          {error && (
            <p className="text-xs text-danger-600 dark:text-danger-400" role="alert">
              {error}
            </p>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              className="notion-button-ghost h-9 text-sm"
              onClick={() => void handleReject()}
              disabled={busy}
            >
              {t('extension.pairing.reject')}
            </button>
            <button
              type="button"
              className="notion-button notion-button-primary h-9 text-sm"
              onClick={() => void handleApprove()}
              disabled={busy || remainingSeconds <= 0}
            >
              {busy ? t('extension.pairing.approving') : t('extension.pairing.approve')}
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}
