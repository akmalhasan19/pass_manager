import React, { useState, useCallback, useEffect, useRef } from 'react';
import { useTranslation } from '../../i18n/useTranslation';
import type { WebDavRemoteVaultSummary, WebDavConnectVaultResult } from '../../../shared/types';

interface LinkWebDavVaultDialogProps {
  isOpen: boolean;
  onClose: () => void;
  onConnected: (result: WebDavConnectVaultResult) => Promise<void> | void;
}

type WizardStep = 'credentials' | 'select' | 'done';

function shortVaultId(vaultId: string): string {
  return vaultId.slice(0, 8);
}

/**
 * Two-step modal to discover and pull an existing SecurePass vault from a
 * WebDAV server on a new device, without needing a dummy local vault first.
 *
 * SECURITY: The WebDAV password is never stored in React state or persisted
 * by the renderer. It lives only in refs while the modal is open and is
 * wiped whenever the modal closes, unmounts, or the pull succeeds.
 */
export default function LinkWebDavVaultDialog({
  isOpen,
  onClose,
  onConnected,
}: LinkWebDavVaultDialogProps): React.ReactElement | null {
  const { t, locale } = useTranslation();

  const [step, setStep] = useState<WizardStep>('credentials');
  const [serverUrl, setServerUrl] = useState('');
  const [username, setUsername] = useState('');
  const [remotePath, setRemotePath] = useState('/SecurePass');
  const [allowInsecure, setAllowInsecure] = useState(false);
  const [remoteVaults, setRemoteVaults] = useState<WebDavRemoteVaultSummary[] | null>(null);
  const [selectedVaultId, setSelectedVaultId] = useState('');
  const [localVaultName, setLocalVaultName] = useState('');
  const [isDiscovering, setIsDiscovering] = useState(false);
  const [isConnecting, setIsConnecting] = useState(false);
  const [localError, setLocalError] = useState('');

  const passwordInputRef = useRef<HTMLInputElement>(null);
  const passwordValueRef = useRef('');

  const wipePassword = useCallback(() => {
    passwordValueRef.current = '';
    if (passwordInputRef.current) {
      passwordInputRef.current.value = '';
    }
  }, []);

  // Reset the wizard and wipe any held secrets when the modal closes.
  useEffect(() => {
    if (!isOpen) {
      wipePassword();
      setStep('credentials');
      setServerUrl('');
      setUsername('');
      setRemotePath('/SecurePass');
      setAllowInsecure(false);
      setRemoteVaults(null);
      setSelectedVaultId('');
      setLocalVaultName('');
      setIsDiscovering(false);
      setIsConnecting(false);
      setLocalError('');
    }
  }, [isOpen, wipePassword]);

  // Always wipe secrets on unmount.
  useEffect(
    () => () => {
      wipePassword();
    },
    [wipePassword],
  );

  // Restore the carried-over password into the uncontrolled input when the
  // user navigates back to the credentials step.
  useEffect(() => {
    if (isOpen && step === 'credentials' && passwordInputRef.current) {
      passwordInputRef.current.value = passwordValueRef.current;
    }
  }, [isOpen, step]);

  const busy = isDiscovering || isConnecting;

  useEffect(() => {
    if (!isOpen) return undefined;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, busy, onClose]);

  const handleClose = useCallback(() => {
    if (busy) return;
    onClose();
  }, [busy, onClose]);

  const handleDiscover = useCallback(async () => {
    setLocalError('');
    if (!window.electron?.webdav?.discoverVaults) {
      setLocalError(t('lockScreen.connectWebDav.ipcUnavailable'));
      return;
    }
    if (!serverUrl.trim()) {
      setLocalError(t('lockScreen.connectWebDav.serverUrlRequired'));
      return;
    }
    setIsDiscovering(true);
    try {
      const result = await window.electron.webdav.discoverVaults({
        serverUrl: serverUrl.trim(),
        username: username.trim(),
        password: passwordValueRef.current,
        remotePath: remotePath.trim() || '/',
        allowInsecureLocalhost: allowInsecure,
      });
      if (!result.success || !result.data) {
        setLocalError(result.error || t('lockScreen.connectWebDav.discoverFailed'));
        return;
      }
      setRemoteVaults(result.data);
      setSelectedVaultId('');
      setLocalVaultName('');
      setStep('select');
    } catch (err) {
      setLocalError(
        err instanceof Error ? err.message : t('lockScreen.connectWebDav.discoverFailed'),
      );
    } finally {
      setIsDiscovering(false);
    }
  }, [serverUrl, username, remotePath, allowInsecure, t]);

  const selectedVault = remoteVaults?.find((v) => v.vaultId === selectedVaultId) ?? null;

  const handleConnect = useCallback(async () => {
    if (!selectedVault || selectedVault.alreadyExistsLocally || isConnecting) return;
    const name = localVaultName.trim();
    if (!name) {
      setLocalError(t('lockScreen.connectWebDav.localVaultNameRequired'));
      return;
    }
    if (!window.electron?.webdav?.connectVault) {
      setLocalError(t('lockScreen.connectWebDav.ipcUnavailable'));
      return;
    }
    setLocalError('');
    setIsConnecting(true);
    try {
      const result = await window.electron.webdav.connectVault({
        serverUrl: serverUrl.trim(),
        username: username.trim(),
        password: passwordValueRef.current,
        remotePath: remotePath.trim() || '/',
        allowInsecureLocalhost: allowInsecure,
        remoteVaultId: selectedVault.vaultId,
        localVaultName: name,
      });
      if (!result.success || !result.data) {
        setLocalError(result.error || t('lockScreen.connectWebDav.connectFailed'));
        return;
      }
      const data = result.data;
      wipePassword();
      await onConnected(data);
      if (data.credentialsSaved) {
        onClose();
      } else {
        setStep('done');
      }
    } catch (err) {
      setLocalError(
        err instanceof Error ? err.message : t('lockScreen.connectWebDav.connectFailed'),
      );
    } finally {
      setIsConnecting(false);
    }
  }, [
    selectedVault,
    isConnecting,
    localVaultName,
    serverUrl,
    username,
    remotePath,
    allowInsecure,
    t,
    wipePassword,
    onConnected,
    onClose,
  ]);

  const handleBack = useCallback(() => {
    if (busy) return;
    setLocalError('');
    setStep('credentials');
  }, [busy]);

  const handleDone = useCallback(() => {
    wipePassword();
    onClose();
  }, [wipePassword, onClose]);

  if (!isOpen) return null;

  const canDiscover = !busy && serverUrl.trim().length > 0;
  const canConnect =
    !busy &&
    !!selectedVault &&
    !selectedVault.alreadyExistsLocally &&
    localVaultName.trim().length > 0;

  const inputLabelClass =
    'mb-1.5 block text-xs font-medium uppercase tracking-wider text-surface-500 dark:text-surface-400';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div
        className="absolute inset-0 bg-black/50 backdrop-blur-sm"
        onClick={handleClose}
        aria-hidden="true"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('lockScreen.connectWebDav.title')}
        className="relative z-10 max-h-[85vh] w-full max-w-md animate-fade-in overflow-y-auto rounded-xl border border-surface-200 bg-white p-6 shadow-xl dark:border-surface-700 dark:bg-surface-800"
      >
        <h2 className="mb-1 text-base font-semibold text-surface-900 dark:text-surface-50">
          {step === 'done'
            ? t('lockScreen.connectWebDav.doneTitle')
            : t('lockScreen.connectWebDav.title')}
        </h2>
        {step !== 'done' && (
          <p className="mb-4 text-xs text-surface-500 dark:text-surface-400">
            {step === 'credentials'
              ? t('lockScreen.connectWebDav.description')
              : t('lockScreen.connectWebDav.stepSelect')}
          </p>
        )}

        {step === 'credentials' && (
          <div className="space-y-4">
            <p className="text-xs font-medium uppercase tracking-wider text-surface-500 dark:text-surface-400">
              {t('lockScreen.connectWebDav.stepCredentials')}
            </p>

            <div>
              <label htmlFor="webdav-server-url" className={inputLabelClass}>
                {t('lockScreen.connectWebDav.serverUrl')}
              </label>
              <input
                id="webdav-server-url"
                type="url"
                value={serverUrl}
                onChange={(e) => setServerUrl(e.target.value)}
                placeholder={t('lockScreen.connectWebDav.serverUrlPlaceholder')}
                maxLength={2048}
                disabled={busy}
                autoComplete="off"
                className="notion-input rounded-lg border border-surface-200 dark:border-surface-700"
              />
            </div>

            <div>
              <label htmlFor="webdav-username" className={inputLabelClass}>
                {t('lockScreen.connectWebDav.username')}
              </label>
              <input
                id="webdav-username"
                type="text"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                maxLength={256}
                disabled={busy}
                autoComplete="off"
                className="notion-input rounded-lg border border-surface-200 dark:border-surface-700"
              />
            </div>

            <div>
              <label htmlFor="webdav-password" className={inputLabelClass}>
                {t('lockScreen.connectWebDav.password')}
              </label>
              <input
                id="webdav-password"
                ref={passwordInputRef}
                type="password"
                defaultValue=""
                onChange={(e) => {
                  passwordValueRef.current = e.target.value;
                }}
                maxLength={4096}
                disabled={busy}
                autoComplete="off"
                className="notion-input rounded-lg border border-surface-200 dark:border-surface-700"
              />
            </div>

            <div>
              <label htmlFor="webdav-remote-path" className={inputLabelClass}>
                {t('lockScreen.connectWebDav.remotePath')}
              </label>
              <input
                id="webdav-remote-path"
                type="text"
                value={remotePath}
                onChange={(e) => setRemotePath(e.target.value)}
                placeholder={t('lockScreen.connectWebDav.remotePathPlaceholder')}
                maxLength={512}
                disabled={busy}
                autoComplete="off"
                className="notion-input rounded-lg border border-surface-200 dark:border-surface-700"
              />
            </div>

            <label className="flex items-start gap-2 text-xs text-surface-600 dark:text-surface-300">
              <input
                type="checkbox"
                checked={allowInsecure}
                onChange={(e) => setAllowInsecure(e.target.checked)}
                disabled={busy}
                className="mt-0.5 h-4 w-4 rounded border-surface-300 text-accent-500 focus:ring-accent-500"
              />
              <span>{t('lockScreen.connectWebDav.allowInsecure')}</span>
            </label>

            {localError && <p className="text-xs text-danger-500">{localError}</p>}

            <div className="flex gap-3">
              <button
                type="button"
                onClick={handleClose}
                disabled={busy}
                className="notion-button-ghost flex-1 rounded-lg py-2.5 text-sm"
              >
                {t('lockScreen.connectWebDav.cancel')}
              </button>
              <button
                type="button"
                onClick={handleDiscover}
                disabled={!canDiscover}
                className="notion-button-primary flex-1 rounded-lg py-2.5 text-sm"
              >
                {isDiscovering
                  ? t('lockScreen.connectWebDav.searching')
                  : t('lockScreen.connectWebDav.findVaults')}
              </button>
            </div>
          </div>
        )}

        {step === 'select' && (
          <div className="space-y-4">
            {remoteVaults && remoteVaults.length === 0 && (
              <p className="rounded-lg border border-surface-200 bg-surface-50 px-3 py-2 text-xs text-surface-600 dark:border-surface-700 dark:bg-surface-900/40 dark:text-surface-300">
                {t('lockScreen.connectWebDav.noVaults')}
              </p>
            )}

            {remoteVaults && remoteVaults.length > 0 && (
              <div
                className="space-y-2"
                role="radiogroup"
                aria-label={t('lockScreen.connectWebDav.title')}
              >
                {remoteVaults.map((vault) => {
                  const isSelected = vault.vaultId === selectedVaultId;
                  const disabled = vault.alreadyExistsLocally || busy;
                  return (
                    <button
                      key={vault.vaultId}
                      type="button"
                      role="radio"
                      aria-checked={isSelected}
                      disabled={disabled}
                      onClick={() => {
                        setSelectedVaultId(vault.vaultId);
                        setLocalError('');
                      }}
                      className={`w-full rounded-lg border px-3 py-2.5 text-left text-xs transition-colors ${
                        vault.alreadyExistsLocally
                          ? 'cursor-not-allowed border-surface-200 bg-surface-50 opacity-60 dark:border-surface-700 dark:bg-surface-900/30'
                          : isSelected
                            ? 'border-accent-500 bg-accent-50 dark:bg-accent-900/20'
                            : 'border-surface-200 hover:border-surface-300 dark:border-surface-700 dark:hover:border-surface-600'
                      }`}
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold text-surface-900 dark:text-surface-50">
                          {t('lockScreen.connectWebDav.vaultId')} {shortVaultId(vault.vaultId)}
                        </span>
                        {vault.keyfileRequired && (
                          <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:bg-amber-900/40 dark:text-amber-300">
                            {t('lockScreen.connectWebDav.keyfileRequired')}
                          </span>
                        )}
                        {vault.alreadyExistsLocally && (
                          <span className="rounded bg-surface-200 px-1.5 py-0.5 text-[10px] font-medium text-surface-600 dark:bg-surface-700 dark:text-surface-300">
                            {t('lockScreen.connectWebDav.alreadyLinked')}
                          </span>
                        )}
                      </div>
                      <div className="mt-1 space-y-0.5 text-surface-500 dark:text-surface-400">
                        <p>
                          {t('lockScreen.connectWebDav.updatedAt', {
                            date: new Date(vault.updatedAt).toLocaleString(locale),
                          })}
                        </p>
                        <p>
                          {t('lockScreen.connectWebDav.attachments', {
                            count: vault.attachmentCount,
                          })}
                          {' · '}
                          {t('lockScreen.connectWebDav.appVersion', {
                            version: vault.appVersion,
                          })}
                        </p>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}

            {remoteVaults && remoteVaults.length > 0 && !selectedVault && (
              <p className="text-xs text-surface-500 dark:text-surface-400">
                {t('lockScreen.connectWebDav.selectVault')}
              </p>
            )}

            {selectedVault && !selectedVault.alreadyExistsLocally && (
              <div>
                <label htmlFor="webdav-local-vault-name" className={inputLabelClass}>
                  {t('lockScreen.connectWebDav.localVaultName')}
                </label>
                <input
                  id="webdav-local-vault-name"
                  type="text"
                  value={localVaultName}
                  onChange={(e) => setLocalVaultName(e.target.value)}
                  placeholder={t('lockScreen.connectWebDav.localVaultNamePlaceholder')}
                  maxLength={100}
                  disabled={isConnecting}
                  className="notion-input rounded-lg border border-surface-200 dark:border-surface-700"
                />
              </div>
            )}

            {localError && <p className="text-xs text-danger-500">{localError}</p>}

            <div className="flex gap-3">
              <button
                type="button"
                onClick={handleBack}
                disabled={busy}
                className="notion-button-ghost flex-1 rounded-lg py-2.5 text-sm"
              >
                {t('lockScreen.connectWebDav.back')}
              </button>
              <button
                type="button"
                onClick={handleConnect}
                disabled={!canConnect}
                className="notion-button-primary flex-1 rounded-lg py-2.5 text-sm"
              >
                {isConnecting
                  ? t('lockScreen.connectWebDav.connecting')
                  : t('lockScreen.connectWebDav.downloadConnect')}
              </button>
            </div>
          </div>
        )}

        {step === 'done' && (
          <div className="space-y-4">
            <div className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-300">
              {t('lockScreen.connectWebDav.credentialsNotSaved')}
            </div>
            <button
              type="button"
              onClick={handleDone}
              className="notion-button-primary w-full rounded-lg py-2.5 text-sm"
            >
              {t('lockScreen.connectWebDav.done')}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
