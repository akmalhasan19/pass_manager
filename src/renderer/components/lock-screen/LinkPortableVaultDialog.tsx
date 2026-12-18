import React, { useState, useCallback, useEffect } from 'react';
import { useTranslation } from '../../i18n/useTranslation';

interface LinkPortableVaultDialogProps {
  isOpen: boolean;
  onClose: () => void;
  onLink: (directoryPath: string, displayName?: string) => Promise<boolean>;
  isLinking: boolean;
}

interface InspectState {
  valid: boolean;
  name?: string;
  reason?: string;
  alreadyLinked?: boolean;
  directoryPath?: string;
}

/**
 * Dialog for linking an existing portable vault folder to this PC.
 * Files in the folder are never copied or modified.
 */
export default function LinkPortableVaultDialog({
  isOpen,
  onClose,
  onLink,
  isLinking,
}: LinkPortableVaultDialogProps): React.ReactElement | null {
  const { t } = useTranslation();
  const [directoryPath, setDirectoryPath] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [inspection, setInspection] = useState<InspectState | null>(null);
  const [isInspecting, setIsInspecting] = useState(false);
  const [localError, setLocalError] = useState('');

  useEffect(() => {
    if (!isOpen) {
      setDirectoryPath('');
      setDisplayName('');
      setInspection(null);
      setIsInspecting(false);
      setLocalError('');
    }
  }, [isOpen]);

  const inspectDirectory = useCallback(
    async (path: string) => {
      if (!window.electron?.vaults?.inspectPortableDir) return;
      setIsInspecting(true);
      setLocalError('');
      try {
        const result = await window.electron.vaults.inspectPortableDir(path);
        if (!result.success || !result.data) {
          setInspection({
            valid: false,
            reason: result.error || t('portableVault.invalidFolder'),
          });
          return;
        }
        const data = result.data;
        setInspection({
          valid: data.valid,
          name: data.manifest?.name,
          reason: data.reason,
          alreadyLinked: data.alreadyLinked,
          directoryPath: data.directoryPath,
        });
      } catch (err) {
        setInspection({
          valid: false,
          reason: err instanceof Error ? err.message : t('portableVault.invalidFolder'),
        });
      } finally {
        setIsInspecting(false);
      }
    },
    [t],
  );

  const handleChooseFolder = useCallback(async () => {
    if (!window.electron?.vaults?.selectPortableDirDialog) return;
    try {
      const result = await window.electron.vaults.selectPortableDirDialog();
      if (result.success && result.data?.directoryPath) {
        setDirectoryPath(result.data.directoryPath);
        setDisplayName('');
        await inspectDirectory(result.data.directoryPath);
      }
    } catch {
      setLocalError(t('portableVault.invalidFolder'));
    }
  }, [inspectDirectory, t]);

  const handleLink = useCallback(async () => {
    if (!directoryPath || !inspection?.valid || inspection.alreadyLinked) return;
    const success = await onLink(directoryPath, displayName.trim() || undefined);
    if (success) {
      onClose();
    }
  }, [directoryPath, inspection, displayName, onLink, onClose]);

  if (!isOpen) return null;

  const canLink = Boolean(inspection?.valid) && !inspection?.alreadyLinked && !isLinking;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div
        className="absolute inset-0 bg-black/50 backdrop-blur-sm"
        onClick={onClose}
        aria-hidden="true"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('portableVault.linkDialog.title')}
        className="relative z-10 w-full max-w-sm animate-fade-in rounded-xl border border-surface-200 bg-white p-6 shadow-xl dark:border-surface-700 dark:bg-surface-800"
      >
        <h2 className="mb-1 text-base font-semibold text-surface-900 dark:text-surface-50">
          {t('portableVault.linkDialog.title')}
        </h2>
        <p className="mb-4 text-xs text-surface-500 dark:text-surface-400">
          {t('portableVault.linkDialog.description')}
        </p>

        <div className="space-y-4">
          <button
            type="button"
            onClick={handleChooseFolder}
            disabled={isLinking || isInspecting}
            className="notion-button-ghost h-9 w-full text-xs"
          >
            {t('portableVault.linkDialog.chooseFolder')}
          </button>

          {directoryPath && (
            <p
              className="truncate text-xs text-surface-600 dark:text-surface-300"
              title={directoryPath}
            >
              {directoryPath}
            </p>
          )}

          {isInspecting && (
            <p className="text-xs text-surface-500 dark:text-surface-400">
              {t('portableVault.linkDialog.inspecting')}
            </p>
          )}

          {!isInspecting && inspection && (
            <div
              className={`rounded-lg border px-3 py-2 text-xs ${
                inspection.valid && !inspection.alreadyLinked
                  ? 'border-emerald-300 bg-emerald-50 text-emerald-700 dark:border-emerald-800 dark:bg-emerald-900/20 dark:text-emerald-300'
                  : 'border-danger-300 dark:border-danger-800 dark:bg-danger-900/20 bg-danger-50 text-danger-600 dark:text-danger-400'
              }`}
            >
              {inspection.valid && !inspection.alreadyLinked && (
                <span>{t('portableVault.linkDialog.valid', { name: inspection.name ?? '' })}</span>
              )}
              {inspection.valid && inspection.alreadyLinked && (
                <span>{t('portableVault.linkDialog.alreadyLinked')}</span>
              )}
              {!inspection.valid && (
                <span>
                  {t('portableVault.linkDialog.invalid', {
                    reason: inspection.reason || t('portableVault.invalidFolder'),
                  })}
                </span>
              )}
            </div>
          )}

          {inspection?.valid && !inspection.alreadyLinked && (
            <div>
              <label
                htmlFor="portable-display-name"
                className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-surface-500 dark:text-surface-400"
              >
                {t('portableVault.linkDialog.displayName')}
              </label>
              <input
                id="portable-display-name"
                type="text"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                maxLength={100}
                disabled={isLinking}
                className="notion-input rounded-lg border border-surface-200 dark:border-surface-700"
              />
            </div>
          )}

          {localError && <p className="text-xs text-danger-500">{localError}</p>}

          <div className="flex gap-3">
            <button
              type="button"
              onClick={onClose}
              disabled={isLinking}
              className="notion-button-ghost flex-1 rounded-lg py-2.5 text-sm"
            >
              {t('portableVault.linkDialog.cancel')}
            </button>
            <button
              type="button"
              onClick={handleLink}
              disabled={!canLink}
              className="notion-button-primary flex-1 rounded-lg py-2.5 text-sm"
            >
              {isLinking
                ? t('portableVault.linkDialog.linking')
                : t('portableVault.linkDialog.link')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
