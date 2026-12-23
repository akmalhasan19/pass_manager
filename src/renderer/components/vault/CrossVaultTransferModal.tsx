import React, { useCallback, useEffect, useRef, useState } from 'react';
import Modal from '../ui/Modal';
import { useToast } from '../../hooks/useToast';
import { useTranslation } from '../../i18n/useTranslation';
import { useAuthStore } from '../../stores/authStore';
import type { CrossVaultTargetFolder, CrossVaultTransferMode } from '../../../shared/types';

export interface CrossVaultTransferModalProps {
  itemIds: string[];
  itemTitles?: string[];
  onClose: () => void;
  /** Invoked after a successful transfer (especially mode=move so callers refresh lists). */
  onTransferred?: (mode: CrossVaultTransferMode) => void;
}

export default function CrossVaultTransferModal({
  itemIds,
  itemTitles = [],
  onClose,
  onTransferred,
}: CrossVaultTransferModalProps): React.ReactElement {
  const vaults = useAuthStore((s) => s.vaults);
  const activeVaultId = useAuthStore((s) => s.activeVaultId);
  const status = useAuthStore((s) => s.status);
  const { showSuccess } = useToast();
  const { t } = useTranslation();

  const otherVaults = vaults.filter((v) => v.id !== activeVaultId);

  const [step, setStep] = useState<1 | 2>(1);
  const [targetVaultId, setTargetVaultId] = useState<string>(otherVaults[0]?.id ?? '');
  const [masterPassword, setMasterPassword] = useState('');
  const [keyfilePath, setKeyfilePath] = useState('');
  const [keyfileName, setKeyfileName] = useState<string | null>(null);
  const [keyfileRequired, setKeyfileRequired] = useState(false);
  const [folders, setFolders] = useState<CrossVaultTargetFolder[]>([]);
  const [targetVaultName, setTargetVaultName] = useState('');
  const [mode, setMode] = useState<CrossVaultTransferMode>('copy');
  const [targetFolderId, setTargetFolderId] = useState<string | null>(null);
  const [includeAttachments, setIncludeAttachments] = useState(true);
  const [includePasswordHistory, setIncludePasswordHistory] = useState(true);
  const [isWorking, setIsWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [throttleRetryAfterMs, setThrottleRetryAfterMs] = useState(0);

  const passwordRef = useRef('');
  const keyfileRef = useRef('');
  passwordRef.current = masterPassword;
  keyfileRef.current = keyfilePath;

  const wipeSecrets = useCallback(() => {
    setMasterPassword('');
    setKeyfilePath('');
    setKeyfileName(null);
    passwordRef.current = '';
    keyfileRef.current = '';
  }, []);

  // Wipe on unmount.
  useEffect(() => {
    return () => {
      passwordRef.current = '';
      keyfileRef.current = '';
    };
  }, []);

  // Wipe + close when vault locks (status leaves 'unlocked').
  useEffect(() => {
    if (status !== 'unlocked') {
      wipeSecrets();
      onClose();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);

  // Reset inspect state when target changes.
  useEffect(() => {
    setStep(1);
    setFolders([]);
    setError(null);
    setKeyfileRequired(false);
    setKeyfilePath('');
    setKeyfileName(null);
    if (!targetVaultId || !window.electron?.auth?.getKeyfileStatus) return;
    let cancelled = false;
    (async () => {
      try {
        const [kf, thr] = await Promise.all([
          window.electron.auth.getKeyfileStatus(targetVaultId),
          window.electron.auth.getThrottleStatus(targetVaultId),
        ]);
        if (cancelled) return;
        if (kf.success && kf.data?.enabled) setKeyfileRequired(true);
        if (thr.success && thr.data?.isThrottled) {
          setThrottleRetryAfterMs(thr.data.retryAfterMs);
        } else {
          setThrottleRetryAfterMs(0);
        }
      } catch {
        // best-effort
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [targetVaultId]);

  // Throttle countdown tick.
  const isThrottled = throttleRetryAfterMs > 0;
  useEffect(() => {
    if (!isThrottled) return;
    const id = window.setInterval(() => {
      setThrottleRetryAfterMs((v) => Math.max(0, v - 1000));
    }, 1000);
    return () => window.clearInterval(id);
  }, [isThrottled]);

  const handleSelectKeyfile = useCallback(async () => {
    if (!window.electron?.auth?.selectKeyfileDialog) return;
    const result = await window.electron.auth.selectKeyfileDialog();
    if (result.success && result.data) {
      setKeyfilePath(result.data.filePath);
      setKeyfileName(result.data.fileName);
    }
  }, []);

  const handleUnlockTarget = useCallback(async () => {
    if (isWorking || !targetVaultId || !masterPassword) return;
    setIsWorking(true);
    setError(null);
    try {
      const result = await window.electron.vaults.inspectTransferTarget({
        targetVaultId,
        masterPassword,
        ...(keyfilePath ? { keyfilePath } : {}),
      });
      if (result.success && result.data) {
        setFolders(result.data.folders);
        setTargetVaultName(result.data.targetVaultName);
        setStep(2);
        return;
      }
      const code = (result as { code?: string }).code;
      if (code === 'KEYFILE_REQUIRED') {
        setKeyfileRequired(true);
        setError(t('vault.transfer.keyfileRequired'));
      } else if (result.retryAfterMs && result.retryAfterMs > 0) {
        setThrottleRetryAfterMs(result.retryAfterMs);
        setError(t('vault.transfer.throttled', { seconds: Math.ceil(result.retryAfterMs / 1000) }));
      } else {
        setError(result.error || t('vault.transfer.unlockFailed'));
      }
    } catch {
      setError(t('vault.transfer.unlockFailed'));
    } finally {
      setIsWorking(false);
    }
  }, [isWorking, keyfilePath, masterPassword, t, targetVaultId]);

  const handleExecute = useCallback(async () => {
    if (isWorking || !targetVaultId) return;
    setIsWorking(true);
    setError(null);
    const pw = masterPassword;
    const kf = keyfilePath;
    // Deterministic wipe of local credential state on submit (copy kept only in locals for this call).
    wipeSecrets();
    try {
      const result = await window.electron.vaults.transferItems({
        itemIds,
        targetVaultId,
        targetFolderId,
        mode,
        masterPassword: pw,
        ...(kf ? { keyfilePath: kf } : {}),
        includeAttachments,
        includePasswordHistory,
      });
      if (result.success && result.data) {
        showSuccess(
          mode === 'move'
            ? t('vault.transfer.moveSuccess', { count: result.data.transferredCount })
            : t('vault.transfer.copySuccess', { count: result.data.transferredCount }),
        );
        onTransferred?.(result.data.mode);
        onClose();
        return;
      }
      const code = (result as { code?: string }).code;
      if (code === 'KEYFILE_REQUIRED') {
        setKeyfileRequired(true);
        setStep(1);
        setError(t('vault.transfer.keyfileRequired'));
      } else if (result.retryAfterMs && result.retryAfterMs > 0) {
        setThrottleRetryAfterMs(result.retryAfterMs);
        setError(t('vault.transfer.throttled', { seconds: Math.ceil(result.retryAfterMs / 1000) }));
      } else {
        setError(result.error || t('vault.transfer.failed'));
      }
    } catch {
      setError(t('vault.transfer.failed'));
    } finally {
      setIsWorking(false);
    }
  }, [
    includeAttachments,
    includePasswordHistory,
    isWorking,
    itemIds,
    keyfilePath,
    masterPassword,
    mode,
    onClose,
    onTransferred,
    showSuccess,
    t,
    targetFolderId,
    targetVaultId,
    wipeSecrets,
  ]);

  const handleClose = useCallback(() => {
    wipeSecrets();
    onClose();
  }, [onClose, wipeSecrets]);

  const folderOptions = folders;

  return (
    <Modal
      isOpen
      onClose={handleClose}
      position="center"
      className="max-w-md"
      ariaLabel={t('vault.transfer.title')}
      closeOnOverlayClick={!isWorking}
    >
      <div className="space-y-4 p-5">
        <h3 className="text-base font-semibold text-surface-900 dark:text-surface-50">
          {t('vault.transfer.title')}
        </h3>

        {itemTitles.length > 0 && (
          <p className="text-xs text-surface-500">
            {t('vault.transfer.summaryItems', { count: itemIds.length })}
          </p>
        )}

        {step === 1 && (
          <>
            <label className="block text-xs font-medium text-surface-600 dark:text-surface-300">
              {t('vault.transfer.targetVault')}
              <select
                className="notion-input mt-1 h-9 w-full"
                value={targetVaultId}
                disabled={isWorking}
                onChange={(e) => setTargetVaultId(e.target.value)}
              >
                {otherVaults.length === 0 && (
                  <option value="">{t('vault.transfer.noOtherVaults')}</option>
                )}
                {otherVaults.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name}
                  </option>
                ))}
              </select>
            </label>

            <label className="block text-xs font-medium text-surface-600 dark:text-surface-300">
              {t('vault.transfer.masterPassword')}
              <input
                type="password"
                autoComplete="off"
                className="notion-input mt-1 h-9 w-full"
                value={masterPassword}
                disabled={isWorking || throttleRetryAfterMs > 0}
                onChange={(e) => setMasterPassword(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleUnlockTarget();
                }}
              />
            </label>

            {(keyfileRequired || throttleRetryAfterMs > 0) && (
              <div className="space-y-2">
                {keyfileRequired && (
                  <div>
                    <p className="text-xs text-surface-500">{t('vault.transfer.keyfileHint')}</p>
                    <button
                      type="button"
                      className="notion-button-ghost mt-1 h-8 px-3 text-xs"
                      disabled={isWorking}
                      onClick={() => void handleSelectKeyfile()}
                    >
                      {keyfileName ?? t('vault.transfer.selectKeyfile')}
                    </button>
                  </div>
                )}
                {throttleRetryAfterMs > 0 && (
                  <p className="text-xs text-danger-500">
                    {t('vault.transfer.throttleCountdown', {
                      seconds: Math.ceil(throttleRetryAfterMs / 1000),
                    })}
                  </p>
                )}
              </div>
            )}

            {error && <p className="text-xs text-danger-500">{error}</p>}

            <div className="flex justify-end gap-2">
              <button
                type="button"
                className="notion-button-ghost h-9 px-4 text-sm"
                disabled={isWorking}
                onClick={handleClose}
              >
                {t('item.cancel')}
              </button>
              <button
                type="button"
                className="bg-primary text-on-primary h-9 rounded-lg px-4 text-sm font-medium disabled:opacity-50"
                disabled={
                  isWorking || !targetVaultId || !masterPassword || throttleRetryAfterMs > 0
                }
                onClick={() => void handleUnlockTarget()}
              >
                {t('vault.transfer.unlockTarget')}
              </button>
            </div>
          </>
        )}

        {step === 2 && (
          <>
            <p className="text-sm text-surface-700 dark:text-surface-200">
              {t('vault.transfer.unlockedTarget', { vaultName: targetVaultName })}
            </p>

            <div className="space-y-2">
              <p className="text-xs font-medium text-surface-600 dark:text-surface-300">
                {t('vault.transfer.mode')}
              </p>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  name="transfer-mode"
                  checked={mode === 'copy'}
                  disabled={isWorking}
                  onChange={() => setMode('copy')}
                />
                <span>{t('vault.transfer.modeCopy')}</span>
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  name="transfer-mode"
                  checked={mode === 'move'}
                  disabled={isWorking}
                  onChange={() => setMode('move')}
                />
                <span>{t('vault.transfer.modeMove')}</span>
              </label>
            </div>

            <label className="block text-xs font-medium text-surface-600 dark:text-surface-300">
              {t('vault.transfer.targetFolder')}
              <select
                className="notion-input mt-1 h-9 w-full"
                value={targetFolderId ?? ''}
                disabled={isWorking}
                onChange={(e) => setTargetFolderId(e.target.value === '' ? null : e.target.value)}
              >
                <option value="">{t('vault.transfer.defaultFolder')}</option>
                {folderOptions.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.emoji ? `${f.emoji} ` : ''}
                    {f.name}
                  </option>
                ))}
              </select>
            </label>

            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={includeAttachments}
                disabled={isWorking}
                onChange={(e) => setIncludeAttachments(e.target.checked)}
              />
              <span>{t('vault.transfer.includeAttachments')}</span>
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={includePasswordHistory}
                disabled={isWorking}
                onChange={(e) => setIncludePasswordHistory(e.target.checked)}
              />
              <span>{t('vault.transfer.includePasswordHistory')}</span>
            </label>

            <p className="text-xs text-surface-500">
              {t('vault.transfer.summaryItems', { count: itemIds.length })}
            </p>

            {error && <p className="text-xs text-danger-500">{error}</p>}

            <div className="flex justify-end gap-2">
              <button
                type="button"
                className="notion-button-ghost h-9 px-4 text-sm"
                disabled={isWorking}
                onClick={() => {
                  setStep(1);
                  setError(null);
                }}
              >
                {t('vault.transfer.back')}
              </button>
              <button
                type="button"
                className="notion-button-ghost h-9 px-4 text-sm"
                disabled={isWorking}
                onClick={handleClose}
              >
                {t('item.cancel')}
              </button>
              <button
                type="button"
                className="bg-primary text-on-primary h-9 rounded-lg px-4 text-sm font-medium disabled:opacity-50"
                disabled={isWorking}
                onClick={() => void handleExecute()}
              >
                {mode === 'move' ? t('vault.transfer.moveItems') : t('vault.transfer.copyItems')}
              </button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
