import React, { useCallback, useEffect, useState } from 'react';
import Modal from '../ui/Modal';
import { useTranslation } from '../../i18n/useTranslation';
import type {
  AutoBackupSnapshotInfo,
  SnapshotRestoreMode,
  SnapshotRestoreResult,
  SnapshotVerificationResult,
} from '../../../shared/types';

export interface SnapshotRestoreDialogProps {
  isOpen: boolean;
  snapshot: AutoBackupSnapshotInfo | null;
  activeVaultName: string | null;
  onClose: () => void;
  onRestored: (result: SnapshotRestoreResult) => void;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

export default function SnapshotRestoreDialog({
  isOpen,
  snapshot,
  activeVaultName,
  onClose,
  onRestored,
}: SnapshotRestoreDialogProps): React.ReactElement {
  const { t } = useTranslation();
  const [verifying, setVerifying] = useState(false);
  const [verification, setVerification] = useState<SnapshotVerificationResult | null>(null);
  const [verifyError, setVerifyError] = useState('');
  const [mode, setMode] = useState<SnapshotRestoreMode>('new_vault');
  const [newVaultName, setNewVaultName] = useState('');
  const [masterPassword, setMasterPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');

  useEffect(() => {
    if (!isOpen || !snapshot) return;
    let cancelled = false;

    const defaultName = `${activeVaultName ?? 'Vault'} (${new Date(snapshot.createdAt).toLocaleDateString()})`;
    setMode('new_vault');
    setNewVaultName(defaultName);
    setMasterPassword('');
    setSubmitError('');
    setVerification(null);
    setVerifyError('');
    setVerifying(true);

    window.electron.backup
      .verifySnapshot(snapshot.filePath)
      .then((result) => {
        if (cancelled) return;
        if (result.success && result.data) {
          setVerification(result.data);
        } else {
          setVerifyError(result.error || t('settings.autoBackup.verify.failed'));
        }
      })
      .catch(() => {
        if (!cancelled) {
          setVerifyError(t('settings.autoBackup.verify.failed'));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setVerifying(false);
        }
      });

    return () => {
      cancelled = true;
      // Wipe the Master Password from component state on close/unmount.
      setMasterPassword('');
    };
  }, [isOpen, snapshot, activeVaultName, t]);

  const handleClose = useCallback(() => {
    if (submitting) return;
    setMasterPassword('');
    setSubmitError('');
    onClose();
  }, [onClose, submitting]);

  const canRestore =
    !!snapshot &&
    !verifying &&
    !submitting &&
    verification !== null &&
    verification.valid &&
    (mode === 'new_vault'
      ? newVaultName.trim().length > 0 && newVaultName.trim().length <= 100
      : masterPassword.length > 0);

  const handleSubmit = useCallback(
    async (event: React.FormEvent) => {
      event.preventDefault();
      if (!snapshot || !verification?.valid || submitting) return;
      setSubmitError('');

      if (mode === 'new_vault') {
        const trimmedName = newVaultName.trim();
        if (trimmedName.length === 0 || trimmedName.length > 100) {
          setSubmitError(t('settings.autoBackup.restore.errorNewVaultName'));
          return;
        }
      } else if (masterPassword.length === 0) {
        setSubmitError(t('settings.autoBackup.restore.errorMasterPassword'));
        return;
      }

      setSubmitting(true);
      try {
        const result =
          mode === 'new_vault'
            ? await window.electron.backup.restoreSnapshot({
                filePath: snapshot.filePath,
                mode,
                newVaultName: newVaultName.trim(),
              })
            : await window.electron.backup.restoreSnapshot({
                filePath: snapshot.filePath,
                mode,
                masterPassword,
              });
        if (!result.success || !result.data) {
          setSubmitError(result.error || t('settings.autoBackup.restoreFailed'));
          return;
        }
        onRestored(result.data);
        onClose();
      } catch {
        setSubmitError(t('settings.autoBackup.restoreFailed'));
      } finally {
        // Always wipe the Master Password from component state after submit.
        setMasterPassword('');
        setSubmitting(false);
      }
    },
    [
      mode,
      masterPassword,
      newVaultName,
      onClose,
      onRestored,
      snapshot,
      submitting,
      t,
      verification,
    ],
  );

  const exportedAtLabel =
    verification?.exportedAt != null
      ? new Date(verification.exportedAt).toLocaleString()
      : t('settings.autoBackup.verify.unknown');

  return (
    <Modal
      isOpen={isOpen}
      onClose={handleClose}
      position="center"
      className="max-w-lg"
      ariaLabel={t('settings.autoBackup.restore.title')}
    >
      <form onSubmit={handleSubmit}>
        <div className="space-y-4 p-5">
          <div>
            <h3 className="text-base font-semibold text-surface-900 dark:text-surface-50">
              {t('settings.autoBackup.restore.title')}
            </h3>
            <p className="mt-1 text-sm text-surface-500 dark:text-surface-400">
              {t('settings.autoBackup.restore.description', {
                fileName: snapshot?.fileName ?? '',
              })}
            </p>
          </div>

          {/* Integrity verification summary */}
          <div className="rounded-lg border border-surface-200 p-3 dark:border-surface-700">
            {verifying ? (
              <p className="text-xs text-surface-500 dark:text-surface-400">
                {t('settings.autoBackup.verify.verifying')}
              </p>
            ) : verifyError ? (
              <p className="text-xs text-danger-500" role="alert">
                {verifyError}
              </p>
            ) : verification ? (
              <div className="space-y-2">
                <div className="flex items-center gap-2">
                  <span
                    className={`inline-flex h-2 w-2 shrink-0 rounded-full ${
                      verification.valid ? 'bg-emerald-500' : 'bg-danger-500'
                    }`}
                  />
                  <p
                    className={`text-xs font-medium ${
                      verification.valid
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : 'text-danger-500'
                    }`}
                  >
                    {verification.valid
                      ? t('settings.autoBackup.verify.valid')
                      : t('settings.autoBackup.verify.invalid')}
                  </p>
                </div>
                <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px]">
                  <dt className="text-surface-500 dark:text-surface-400">
                    {t('settings.autoBackup.verify.databaseChecksum')}
                  </dt>
                  <dd
                    className={
                      verification.databaseChecksumValid
                        ? 'text-surface-700 dark:text-surface-300'
                        : 'text-danger-500'
                    }
                  >
                    {verification.formatVersion === 1
                      ? t('settings.autoBackup.verify.checksumNotAvailable')
                      : verification.databaseChecksumValid
                        ? t('settings.autoBackup.verify.checksumValid')
                        : t('settings.autoBackup.verify.checksumInvalid')}
                  </dd>
                  <dt className="text-surface-500 dark:text-surface-400">
                    {t('settings.autoBackup.verify.formatVersion')}
                  </dt>
                  <dd className="text-surface-700 dark:text-surface-300">
                    {verification.formatVersion != null
                      ? `v${verification.formatVersion}`
                      : t('settings.autoBackup.verify.unknown')}
                  </dd>
                  <dt className="text-surface-500 dark:text-surface-400">
                    {t('settings.autoBackup.verify.databaseSize')}
                  </dt>
                  <dd className="text-surface-700 dark:text-surface-300">
                    {formatBytes(verification.databaseBytes)}
                  </dd>
                  <dt className="text-surface-500 dark:text-surface-400">
                    {t('settings.autoBackup.verify.attachments')}
                  </dt>
                  <dd className="text-surface-700 dark:text-surface-300">
                    {verification.attachmentCount}
                  </dd>
                  <dt className="text-surface-500 dark:text-surface-400">
                    {t('settings.autoBackup.verify.exportedAt')}
                  </dt>
                  <dd className="text-surface-700 dark:text-surface-300">{exportedAtLabel}</dd>
                </dl>
                {verification.corruptedAttachments.length > 0 && (
                  <div>
                    <p className="text-[11px] font-medium text-danger-500">
                      {t('settings.autoBackup.verify.corruptedAttachments')}
                    </p>
                    <ul className="mt-1 list-inside list-disc text-[11px] text-danger-500">
                      {verification.corruptedAttachments.map((name) => (
                        <li key={name}>{name}</li>
                      ))}
                    </ul>
                  </div>
                )}
                {verification.errors.length > 0 && (
                  <div>
                    <p className="text-[11px] font-medium text-danger-500">
                      {t('settings.autoBackup.verify.errors')}
                    </p>
                    <ul className="mt-1 list-inside list-disc break-words text-[11px] text-danger-500">
                      {verification.errors.map((message, index) => (
                        <li key={`${index}-${message}`}>{message}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            ) : null}
          </div>

          {/* Restore mode selection */}
          <fieldset className="space-y-2">
            <legend className="sr-only">{t('settings.autoBackup.restore.modeLegend')}</legend>
            <label
              className={`flex cursor-pointer items-start gap-2 rounded-lg border p-3 text-sm ${
                mode === 'new_vault'
                  ? 'border-accent-500 bg-accent-50/50 dark:bg-accent-900/10'
                  : 'border-surface-200 dark:border-surface-700'
              }`}
            >
              <input
                type="radio"
                name="snapshot-restore-mode"
                value="new_vault"
                checked={mode === 'new_vault'}
                onChange={() => setMode('new_vault')}
                disabled={submitting}
                className="mt-0.5 h-4 w-4 accent-accent-500"
              />
              <span>
                <span className="block text-xs font-medium text-surface-800 dark:text-surface-200">
                  {t('settings.autoBackup.restore.modeNewVault')}
                </span>
                <span className="mt-0.5 block text-[11px] text-surface-500 dark:text-surface-400">
                  {t('settings.autoBackup.restore.modeNewVaultDesc')}
                </span>
              </span>
            </label>
            <label
              className={`flex cursor-pointer items-start gap-2 rounded-lg border p-3 text-sm ${
                mode === 'overwrite_active'
                  ? 'border-danger-500 bg-danger-50/40 dark:bg-danger-500/10'
                  : 'border-surface-200 dark:border-surface-700'
              }`}
            >
              <input
                type="radio"
                name="snapshot-restore-mode"
                value="overwrite_active"
                checked={mode === 'overwrite_active'}
                onChange={() => setMode('overwrite_active')}
                disabled={submitting}
                className="mt-0.5 h-4 w-4 accent-danger-500"
              />
              <span>
                <span className="block text-xs font-medium text-surface-800 dark:text-surface-200">
                  {t('settings.autoBackup.restore.modeOverwrite')}
                </span>
                <span className="mt-0.5 block text-[11px] text-surface-500 dark:text-surface-400">
                  {t('settings.autoBackup.restore.modeOverwriteDesc')}
                </span>
              </span>
            </label>
          </fieldset>

          {mode === 'new_vault' ? (
            <label className="block text-xs text-surface-600 dark:text-surface-400">
              {t('settings.autoBackup.restore.newVaultName')}
              <input
                type="text"
                value={newVaultName}
                onChange={(event) => setNewVaultName(event.target.value)}
                maxLength={100}
                disabled={submitting}
                className="notion-input mt-1 h-9 w-full text-sm"
              />
            </label>
          ) : (
            <div className="space-y-2">
              <div
                className="rounded-md border border-danger-500/30 bg-danger-50 px-3 py-2 text-[11px] text-danger-600 dark:bg-danger-500/10 dark:text-danger-400"
                role="alert"
              >
                <p className="font-medium">{t('settings.autoBackup.restore.overwriteWarning')}</p>
                <p className="mt-1">{t('settings.autoBackup.restore.preRestoreInfo')}</p>
              </div>
              <label className="block text-xs text-surface-600 dark:text-surface-400">
                {t('settings.autoBackup.restore.masterPassword')}
                <input
                  type="password"
                  value={masterPassword}
                  onChange={(event) => setMasterPassword(event.target.value)}
                  autoComplete="current-password"
                  disabled={submitting}
                  className="notion-input mt-1 h-9 w-full text-sm"
                />
                <span className="mt-1 block text-[11px] text-surface-400">
                  {t('settings.autoBackup.restore.masterPasswordHint')}
                </span>
              </label>
            </div>
          )}

          {submitError && (
            <p className="text-xs text-danger-500" role="alert">
              {submitError}
            </p>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              className="notion-button-ghost h-9 text-sm"
              onClick={handleClose}
              disabled={submitting}
            >
              {t('settings.autoBackup.restore.cancel')}
            </button>
            <button
              type="submit"
              className={`notion-button h-9 text-sm disabled:opacity-50 ${
                mode === 'overwrite_active' ? 'notion-button-danger' : 'notion-button-primary'
              }`}
              disabled={!canRestore}
            >
              {submitting
                ? t('settings.autoBackup.restore.restoring')
                : t('settings.autoBackup.restore.confirm')}
            </button>
          </div>
        </div>
      </form>
    </Modal>
  );
}
