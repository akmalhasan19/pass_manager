import React, { useState, useCallback, useEffect, useRef, useId } from 'react';
import { useAuthStore } from '../stores/authStore';
import { useTranslation } from '../i18n/useTranslation';
import {
  evaluateStrength,
  getStrengthBarColor,
  getStrengthTextColor,
  type StrengthResult,
} from '../utils/passwordStrength';
import ImportDialog from '../components/import-export/ImportDialog';
import DropZone from '../components/import-export/DropZone';
import SecurityIndicator from '../components/security/SecurityIndicator';
import VaultSelector from '../components/lock-screen/VaultSelector';
import CreateVaultDialog from '../components/lock-screen/CreateVaultDialog';
import ImportVaultDialog from '../components/lock-screen/ImportVaultDialog';
import RestoreVaultDialog from '../components/lock-screen/RestoreVaultDialog';
import LinkPortableVaultDialog from '../components/lock-screen/LinkPortableVaultDialog';
import LinkWebDavVaultDialog from '../components/lock-screen/LinkWebDavVaultDialog';
import type { ImportFormat, WebDavConnectVaultResult } from '../../shared/types';
import { generatePassphrase } from '../../shared/passwordGenerator';
import RecoveryKitModal from '../components/security/RecoveryKitModal';
import ExtensionPairingModal from '../components/extension/ExtensionPairingModal';
import type { GeneratedRecoveryKit } from '../../shared/types';

export default function LockScreenPage(): React.ReactElement {
  const {
    status,
    error,
    vaults,
    selectedVaultId,
    isCreatingVault,
    isRestoringVault,
    isLinkingVault,
    initApp,
    unlock,
    checkAuth,
    clearError,
    setSelectedVaultId,
    createVault,
    linkPortable,
    importVault,
    restoreVault,
    vaultError,
    clearVaultError,
    throttleRetryAfterMs,
    refreshThrottleStatus,
    clearThrottle,
  } = useAuthStore();
  const { t, locale, setLocale } = useTranslation();

  const isSetup = status === 'setup';

  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [localError, setLocalError] = useState('');
  const [strength, setStrength] = useState<StrengthResult>({
    score: 0,
    label: 'Very Weak',
    entropy: 0,
  });

  const inputRef = useRef<HTMLInputElement>(null);
  const passwordErrorId = useId();
  const confirmPasswordErrorId = useId();

  // Vault management dialogs
  const [showCreateVaultDialog, setShowCreateVaultDialog] = useState(false);
  const [showImportVaultDialog, setShowImportVaultDialog] = useState(false);
  const [showRestoreVaultDialog, setShowRestoreVaultDialog] = useState(false);
  const [showLinkPortableDialog, setShowLinkPortableDialog] = useState(false);
  const [showLinkWebDavDialog, setShowLinkWebDavDialog] = useState(false);
  // Emergency Recovery Kit (Phase 3): link shown only when the selected
  // vault has a recoveryKeySlot.
  const [recoveryMode, setRecoveryMode] = useState(false);
  const [recoveryKeyInput, setRecoveryKeyInput] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [recoveryError, setRecoveryError] = useState('');
  const [isRecovering, setIsRecovering] = useState(false);
  const [hasRecoveryKey, setHasRecoveryKey] = useState(false);
  const [recoveredKit, setRecoveredKit] = useState<GeneratedRecoveryKit | null>(null);
  const [showRecoveredKitModal, setShowRecoveredKitModal] = useState(false);
  const recoveryErrorId = useId();

  // Optional Keyfile 2FA (v0.12.0): status for the selected vault plus the
  // local file selection used for this unlock attempt. Only the path stays in
  // renderer state for the current attempt; it is never persisted.
  const [keyfileEnabled, setKeyfileEnabled] = useState(false);
  const [keyfileExpectedFingerprint, setKeyfileExpectedFingerprint] = useState<string | null>(null);
  const [keyfilePath, setKeyfilePath] = useState('');
  const [keyfileName, setKeyfileName] = useState('');
  const [keyfileFingerprint, setKeyfileFingerprint] = useState<string | null>(null);
  const [keyfileError, setKeyfileError] = useState('');

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const [remainingSeconds, setRemainingSeconds] = useState(0);

  // Sync the local countdown with the store's throttle state and refresh
  // from the main process whenever the selected vault changes.
  useEffect(() => {
    setRemainingSeconds(Math.ceil(throttleRetryAfterMs / 1000));
  }, [throttleRetryAfterMs]);

  useEffect(() => {
    void refreshThrottleStatus(selectedVaultId);
  }, [selectedVaultId, refreshThrottleStatus]);

  // 1-second countdown; active only while throttled and always cleaned up
  // on unmount / vault change via the effect teardown.
  useEffect(() => {
    if (remainingSeconds <= 0) {
      return undefined;
    }
    const timer = window.setInterval(() => {
      setRemainingSeconds((prev) => Math.max(0, prev - 1));
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [remainingSeconds > 0, selectedVaultId]);

  useEffect(() => {
    if (remainingSeconds <= 0) {
      clearThrottle();
    }
  }, [remainingSeconds, clearThrottle]);

  // SECURITY: Clear password fields from React state on unmount to minimize
  // the window where plaintext password is held in memory.
  useEffect(() => {
    return () => {
      setPassword('');
      setConfirmPassword('');
      setRecoveryKeyInput('');
      setNewPassword('');
      setConfirmNewPassword('');
      setKeyfilePath('');
      setKeyfileName('');
      setKeyfileFingerprint(null);
      setKeyfileError('');
    };
  }, []);

  // Ask the main process whether the selected vault requires a keyfile.
  // Only non-sensitive metadata (enabled + expected fingerprint) is read.
  useEffect(() => {
    let cancelled = false;
    setKeyfilePath('');
    setKeyfileName('');
    setKeyfileFingerprint(null);
    setKeyfileError('');
    if (isSetup || !selectedVaultId || !window.electron?.auth?.getKeyfileStatus) {
      setKeyfileEnabled(false);
      setKeyfileExpectedFingerprint(null);
      return undefined;
    }
    void window.electron.auth
      .getKeyfileStatus(selectedVaultId)
      .then((result) => {
        if (cancelled) return;
        const enabled = Boolean(result.success && result.data?.enabled);
        setKeyfileEnabled(enabled);
        setKeyfileExpectedFingerprint(enabled ? (result.data?.fingerprint ?? null) : null);
      })
      .catch(() => {
        if (!cancelled) {
          setKeyfileEnabled(false);
          setKeyfileExpectedFingerprint(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [isSetup, selectedVaultId]);

  const keyfileMismatch =
    keyfileEnabled &&
    !!keyfileFingerprint &&
    !!keyfileExpectedFingerprint &&
    keyfileFingerprint.toLowerCase() !== keyfileExpectedFingerprint.toLowerCase();

  const handleSelectKeyfile = useCallback(async () => {
    setKeyfileError('');
    try {
      const result = await window.electron?.auth?.selectKeyfileDialog();
      if (!result || !result.success) {
        setKeyfileError(result?.error || t('keyfile.error.selectFailed'));
        return;
      }
      if (!result.data) return; // Cancelled
      setKeyfilePath(result.data.filePath);
      setKeyfileName(result.data.fileName);
      setKeyfileFingerprint(result.data.fingerprint);
    } catch (err) {
      setKeyfileError(err instanceof Error ? err.message : t('keyfile.error.selectFailed'));
    }
  }, [t]);

  const clearKeyfileSelection = useCallback(() => {
    setKeyfilePath('');
    setKeyfileName('');
    setKeyfileFingerprint(null);
    setKeyfileError('');
  }, []);

  useEffect(() => {
    setStrength(evaluateStrength(password));
  }, [password]);

  // Fill the setup fields with a generated passphrase (Fase 4). Uses the
  // shared passphrase defaults because vault settings are not loaded yet.
  const handleGeneratePassphrase = useCallback(() => {
    const result = generatePassphrase();
    setPassword(result.value);
    setConfirmPassword(result.value);
    setShowPassword(true);
    setShowConfirm(true);
    setLocalError('');
  }, []);

  useEffect(() => {
    if (error) {
      setLocalError(error);
    }
  }, [error]);

  // Sync vaultError to local display
  useEffect(() => {
    if (vaultError) {
      setLocalError(vaultError);
    }
  }, [vaultError]);

  const resetForm = useCallback(() => {
    setPassword('');
    setConfirmPassword('');
    setShowPassword(false);
    setShowConfirm(false);
    setLocalError('');
    setRecoveryMode(false);
    setRecoveryKeyInput('');
    setNewPassword('');
    setConfirmNewPassword('');
    setRecoveryError('');
    setKeyfilePath('');
    setKeyfileName('');
    setKeyfileFingerprint(null);
    setKeyfileError('');
    clearError();
    clearVaultError();
  }, [clearError, clearVaultError]);

  const handlePasswordChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      setPassword(e.target.value);
      if (localError) {
        setLocalError('');
        clearError();
        clearVaultError();
      }
    },
    [localError, clearError, clearVaultError],
  );

  const handleConfirmChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      setConfirmPassword(e.target.value);
      if (localError) {
        setLocalError('');
        clearError();
        clearVaultError();
      }
    },
    [localError, clearError, clearVaultError],
  );

  const handleSubmit = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      setLocalError('');

      if (!password) {
        setLocalError(t('auth.error.passwordRequired'));
        return;
      }

      if (isSetup) {
        if (password.length < 8) {
          setLocalError(t('auth.error.passwordTooShort'));
          return;
        }
        if (password !== confirmPassword) {
          setLocalError(t('auth.error.passwordMismatch'));
          return;
        }
        await initApp(password, keyfilePath || undefined);
      } else {
        if (keyfileEnabled && !keyfilePath) {
          setLocalError(t('keyfile.error.required'));
          return;
        }
        await unlock(password, keyfilePath || undefined);
      }

      // SECURITY: Clear password fields from React state after submission
      // to minimize the window where plaintext password is held in memory.
      setPassword('');
      setConfirmPassword('');
      clearKeyfileSelection();
    },
    [
      password,
      confirmPassword,
      isSetup,
      initApp,
      unlock,
      t,
      keyfileEnabled,
      keyfilePath,
      clearKeyfileSelection,
    ],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Escape') {
        resetForm();
      }
    },
    [resetForm],
  );

  const handleSelectVault = useCallback(
    (vaultId: string) => {
      setSelectedVaultId(vaultId);
      resetForm();
    },
    [setSelectedVaultId, resetForm],
  );

  const handleCreateVault = useCallback(
    async (
      name: string,
      masterPassword: string,
      options?: {
        storageMode?: 'managed' | 'portable';
        portableDirectory?: string;
        keyfilePath?: string;
      },
    ): Promise<boolean> => {
      return createVault(name, masterPassword, options);
    },
    [createVault],
  );

  const handleImportVault = useCallback(
    async (filePath: string, name: string): Promise<boolean> => {
      return importVault(filePath, name);
    },
    [importVault],
  );

  const handleRestoreVault = useCallback(
    async (filePath: string, name: string): Promise<boolean> => {
      return restoreVault(filePath, name);
    },
    [restoreVault],
  );

  const handleWebDavConnected = useCallback(
    async (result: WebDavConnectVaultResult): Promise<void> => {
      await checkAuth();
      setSelectedVaultId(result.vault.id);
      resetForm();
    },
    [checkAuth, setSelectedVaultId, resetForm],
  );

  const handleCheckVaultNameExists = useCallback(
    (name: string): boolean => {
      const trimmed = name.trim().toLowerCase();
      return vaults.some((v) => v.name.toLowerCase() === trimmed);
    },
    [vaults],
  );

  // Ask the main process whether the selected vault has a recovery key.
  // The link is only shown when it does.
  useEffect(() => {
    let cancelled = false;
    if (isSetup || !selectedVaultId || !window.electron?.auth?.getRecoveryStatus) {
      setHasRecoveryKey(false);
      return undefined;
    }
    void window.electron.auth
      .getRecoveryStatus(selectedVaultId)
      .then((result) => {
        if (cancelled) return;
        setHasRecoveryKey(Boolean(result.success && result.data?.hasRecoveryKey));
      })
      .catch(() => {
        if (!cancelled) setHasRecoveryKey(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isSetup, selectedVaultId]);

  const handleRecover = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      setRecoveryError('');
      if (!selectedVaultId) {
        setRecoveryError(t('recoveryKit.lockScreen.noVault'));
        return;
      }
      if (!recoveryKeyInput.trim()) {
        setRecoveryError(t('recoveryKit.lockScreen.keyRequired'));
        return;
      }
      if (newPassword.length < 8) {
        setRecoveryError(t('auth.error.newPasswordTooShort'));
        return;
      }
      if (newPassword !== confirmNewPassword) {
        setRecoveryError(t('auth.error.newPasswordMismatch'));
        return;
      }
      setIsRecovering(true);
      try {
        const result = await window.electron.auth.recoverWithKey({
          vaultId: selectedVaultId,
          recoveryKey: recoveryKeyInput,
          newMasterPassword: newPassword,
        });
        setRecoveryKeyInput('');
        setNewPassword('');
        setConfirmNewPassword('');
        if (!result.success) {
          if (result.throttled && typeof result.retryAfterMs === 'number') {
            useAuthStore.setState({
              throttleRetryAfterMs: result.retryAfterMs,
              throttleFailedAttempts: result.failedAttempts ?? 0,
            });
          }
          setRecoveryError(result.error || t('recoveryKit.lockScreen.recoverFailed'));
          return;
        }
        if (result.data) {
          setRecoveredKit(result.data);
          setShowRecoveredKitModal(true);
        } else {
          setRecoveryMode(false);
          await checkAuth();
        }
      } catch (err) {
        setRecoveryKeyInput('');
        setNewPassword('');
        setConfirmNewPassword('');
        setRecoveryError(
          err instanceof Error ? err.message : t('recoveryKit.lockScreen.recoverFailed'),
        );
      } finally {
        setIsRecovering(false);
      }
    },
    [selectedVaultId, recoveryKeyInput, newPassword, confirmNewPassword, t, checkAuth],
  );

  const handleLocaleToggle = useCallback(
    async (nextLocale: 'en' | 'id') => {
      await setLocale(nextLocale);
      try {
        await window.electron.app.setLifecyclePrefs({ locale: nextLocale });
      } catch {
        // The UI language still changes for this session.
      }
    },
    [setLocale],
  );

  const isLoading = status === 'checking';
  const [showImportDialog, setShowImportDialog] = useState(false);
  const [droppedFile, setDroppedFile] = useState<{
    format: ImportFormat;
    filePath: string;
    content: string;
  } | null>(null);

  const handleFileDropped = useCallback(
    (file: { format: ImportFormat; filePath: string; content: string }) => {
      setDroppedFile(file);
      setShowImportDialog(true);
    },
    [],
  );

  const handleImportDialogClose = useCallback(() => {
    setShowImportDialog(false);
    setDroppedFile(null);
  }, []);

  // Determine if we should show the vault selector (multiple vaults in locked state)
  const showVaultSelector = !isSetup && vaults.length > 1;

  return (
    <div className="relative flex h-screen w-screen items-center justify-center bg-surface-50 dark:bg-surface-900">
      {/* Compact language toggle (EN | ID) available before unlock/setup */}
      <div
        className="absolute right-4 top-4 flex items-center gap-1 rounded-full border border-surface-200 bg-white p-0.5 text-xs dark:border-surface-700 dark:bg-surface-850"
        role="group"
        aria-label={t('lockScreen.languageToggleAria')}
      >
        {(['en', 'id'] as const).map((option) => (
          <button
            key={option}
            type="button"
            onClick={() => void handleLocaleToggle(option)}
            aria-pressed={locale === option}
            className={`rounded-full px-2 py-0.5 font-medium transition-colors ${
              locale === option
                ? 'bg-accent-500 text-white'
                : 'text-surface-500 hover:text-surface-700 dark:text-surface-400 dark:hover:text-surface-200'
            }`}
          >
            {option.toUpperCase()}
          </button>
        ))}
      </div>
      <div className="w-full max-w-sm animate-fade-in px-6" onKeyDown={handleKeyDown}>
        {/* Logo & Branding */}
        <div className="mb-8 flex flex-col items-center">
          <div className="mb-4 flex h-16 w-16 items-center justify-center rounded-2xl bg-accent-50 dark:bg-accent-900/30">
            <span className="text-3xl" role="img" aria-label="SecurePass logo">
              🔐
            </span>
          </div>
          <h1 className="text-xl font-semibold text-surface-900 dark:text-surface-50">
            SecurePass Manager
          </h1>
          <p className="mt-1 text-sm text-surface-500 dark:text-surface-400">
            {isSetup ? t('auth.heading.setup') : t('auth.heading.unlock')}
          </p>
        </div>

        {/* Security Indicator (shown when vault is locked) */}
        {!isSetup && <SecurityIndicator isVisible={!isSetup} />}

        {/* Vault Selector (shown when multiple vaults exist and not in setup mode) */}
        {showVaultSelector && (
          <VaultSelector
            vaults={vaults}
            selectedVaultId={selectedVaultId}
            onSelectVault={handleSelectVault}
            disabled={isLoading}
          />
        )}

        {/* Single vault name display (shown when only one vault exists) */}
        {!isSetup && vaults.length === 1 && (
          <VaultSelector
            vaults={vaults}
            selectedVaultId={selectedVaultId}
            onSelectVault={handleSelectVault}
            disabled={isLoading}
          />
        )}

        {/* Recovery form (Phase 3) — shown instead of the unlock form when
            the user clicks "Forgot master password? Use a recovery key".
            SECURITY: fields are cleared on submit/unmount; the recovery
            key is never logged. */}
        {recoveryMode ? (
          <form onSubmit={handleRecover} className="animate-fade-in space-y-4">
            <div>
              <label
                htmlFor="recovery-key"
                className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-surface-500 dark:text-surface-400"
              >
                {t('recoveryKit.lockScreen.keyLabel')}
              </label>
              <input
                id="recovery-key"
                type="text"
                value={recoveryKeyInput}
                onChange={(e) => {
                  setRecoveryKeyInput(e.target.value);
                  if (recoveryError) setRecoveryError('');
                }}
                placeholder={t('recoveryKit.lockScreen.keyPlaceholder')}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                disabled={isRecovering}
                aria-invalid={!!recoveryError || undefined}
                aria-describedby={recoveryError ? recoveryErrorId : undefined}
                className="notion-input rounded-lg border border-surface-200 font-mono dark:border-surface-700"
              />
              <p className="mt-1 text-xs text-surface-400 dark:text-surface-500">
                {t('recoveryKit.lockScreen.keyHintText')}
              </p>
            </div>
            <div>
              <label
                htmlFor="recovery-new-password"
                className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-surface-500 dark:text-surface-400"
              >
                {t('recoveryKit.lockScreen.newPasswordLabel')}
              </label>
              <input
                id="recovery-new-password"
                type="password"
                value={newPassword}
                onChange={(e) => {
                  setNewPassword(e.target.value);
                  if (recoveryError) setRecoveryError('');
                }}
                placeholder={t('recoveryKit.lockScreen.newPasswordPlaceholder')}
                autoComplete="off"
                disabled={isRecovering}
                aria-invalid={!!recoveryError || undefined}
                aria-describedby={recoveryError ? recoveryErrorId : undefined}
                className="notion-input rounded-lg border border-surface-200 dark:border-surface-700"
              />
            </div>
            <div>
              <label
                htmlFor="recovery-confirm-password"
                className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-surface-500 dark:text-surface-400"
              >
                {t('recoveryKit.lockScreen.confirmPasswordLabel')}
              </label>
              <input
                id="recovery-confirm-password"
                type="password"
                value={confirmNewPassword}
                onChange={(e) => {
                  setConfirmNewPassword(e.target.value);
                  if (recoveryError) setRecoveryError('');
                }}
                placeholder={t('auth.placeholder.confirmPassword')}
                autoComplete="off"
                disabled={isRecovering}
                className="notion-input rounded-lg border border-surface-200 dark:border-surface-700"
              />
            </div>
            <div aria-live="polite">
              {recoveryError && (
                <div
                  role="alert"
                  id={recoveryErrorId}
                  className="rounded-lg border border-danger-400/30 bg-danger-50 px-4 py-3 dark:bg-danger-500/10"
                >
                  <p className="text-sm text-danger-600 dark:text-danger-400">{recoveryError}</p>
                </div>
              )}
              {remainingSeconds > 0 && (
                <p className="mt-2 text-sm text-danger-600 dark:text-danger-400">
                  {t('auth.throttle.retryIn', { seconds: remainingSeconds })}
                </p>
              )}
            </div>
            <button
              type="submit"
              disabled={
                isRecovering || remainingSeconds > 0 || !recoveryKeyInput.trim() || !newPassword
              }
              className="notion-button-primary w-full rounded-lg py-2.5"
            >
              {remainingSeconds > 0
                ? t('auth.throttle.retryIn', { seconds: remainingSeconds })
                : isRecovering
                  ? t('recoveryKit.lockScreen.recovering')
                  : t('recoveryKit.lockScreen.recoverButton')}
            </button>
            <button
              type="button"
              onClick={() => {
                setRecoveryMode(false);
                setRecoveryError('');
                setRecoveryKeyInput('');
                setNewPassword('');
                setConfirmNewPassword('');
              }}
              disabled={isRecovering}
              className="notion-button-ghost h-8 w-full text-xs"
            >
              {t('recoveryKit.lockScreen.backToUnlock')}
            </button>
          </form>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-4">
            {/* Password Field */}
            <div>
              <label
                htmlFor="master-password"
                className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-surface-500 dark:text-surface-400"
              >
                {t('auth.label.masterPassword')}
              </label>
              <div className="relative">
                <input
                  ref={inputRef}
                  id="master-password"
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  onChange={handlePasswordChange}
                  placeholder={t('auth.placeholder.enterPassword')}
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  disabled={isLoading}
                  aria-invalid={!!localError || undefined}
                  aria-describedby={localError ? passwordErrorId : undefined}
                  className="notion-input rounded-lg border border-surface-200 pr-10 dark:border-surface-700"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-surface-400 transition-colors hover:text-surface-600 dark:hover:text-surface-300"
                  tabIndex={-1}
                  aria-label={
                    showPassword ? t('auth.button.hidePassword') : t('auth.button.showPassword')
                  }
                >
                  {showPassword ? (
                    <svg
                      xmlns="http://www.w3.org/2000/svg"
                      className="h-4 w-4"
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                      strokeWidth={2}
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21"
                      />
                    </svg>
                  ) : (
                    <svg
                      xmlns="http://www.w3.org/2000/svg"
                      className="h-4 w-4"
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                      strokeWidth={2}
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
                      />
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"
                      />
                    </svg>
                  )}
                </button>
              </div>
            </div>

            {/* Keyfile (unlock when the selected vault requires one) */}
            {!isSetup && keyfileEnabled && (
              <div className="animate-slide-up space-y-2">
                <label
                  htmlFor="keyfile-path"
                  className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-surface-500 dark:text-surface-400"
                >
                  {t('keyfile.lockScreen.label')}
                </label>
                <div className="flex gap-2">
                  <input
                    id="keyfile-path"
                    type="text"
                    readOnly
                    value={keyfileName || keyfilePath}
                    placeholder={t('keyfile.lockScreen.placeholder')}
                    disabled={isLoading}
                    className="notion-input min-w-0 flex-1 rounded-lg border border-surface-200 text-xs dark:border-surface-700"
                  />
                  <button
                    type="button"
                    onClick={() => void handleSelectKeyfile()}
                    disabled={isLoading}
                    className="notion-button-ghost h-9 shrink-0 text-xs"
                  >
                    {t('keyfile.lockScreen.browse')}
                  </button>
                </div>
                {keyfileExpectedFingerprint && (
                  <p className="text-xs text-surface-500 dark:text-surface-400">
                    {t('keyfile.lockScreen.expectedId', {
                      fingerprint: keyfileExpectedFingerprint,
                    })}
                  </p>
                )}
                {keyfileFingerprint && !keyfileMismatch && (
                  <p className="text-xs text-success-500">
                    {t('keyfile.lockScreen.selectedFingerprint', {
                      fingerprint: keyfileFingerprint,
                    })}
                  </p>
                )}
                {keyfileMismatch && (
                  <p
                    role="alert"
                    className="rounded-md border border-amber-400/40 bg-amber-50 px-3 py-2 text-xs text-amber-700 dark:bg-amber-500/10 dark:text-amber-300"
                  >
                    {t('keyfile.lockScreen.mismatch', {
                      fingerprint: keyfileFingerprint ?? '',
                    })}
                  </p>
                )}
                {keyfileError && (
                  <p role="alert" className="text-xs text-danger-500">
                    {keyfileError}
                  </p>
                )}
                {keyfilePath && (
                  <button
                    type="button"
                    onClick={clearKeyfileSelection}
                    disabled={isLoading}
                    className="text-xs text-surface-500 underline-offset-2 hover:underline dark:text-surface-400"
                  >
                    {t('keyfile.lockScreen.clear')}
                  </button>
                )}
              </div>
            )}

            {/* Confirm Password (Setup only) */}
            {isSetup && (
              <div className="animate-slide-up">
                <label
                  htmlFor="confirm-password"
                  className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-surface-500 dark:text-surface-400"
                >
                  {t('auth.label.masterPassword')}
                </label>
                <div className="relative">
                  <input
                    id="confirm-password"
                    type={showConfirm ? 'text' : 'password'}
                    value={confirmPassword}
                    onChange={handleConfirmChange}
                    placeholder={t('auth.placeholder.confirmPassword')}
                    autoComplete="off"
                    disabled={isLoading}
                    aria-invalid={!!localError || undefined}
                    aria-describedby={localError ? confirmPasswordErrorId : undefined}
                    className="notion-input rounded-lg border border-surface-200 pr-10 dark:border-surface-700"
                  />
                  <button
                    type="button"
                    onClick={() => setShowConfirm(!showConfirm)}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-surface-400 transition-colors hover:text-surface-600 dark:hover:text-surface-300"
                    tabIndex={-1}
                    aria-label={
                      showConfirm ? t('auth.button.hideConfirm') : t('auth.button.showConfirm')
                    }
                  >
                    {showConfirm ? (
                      <svg
                        xmlns="http://www.w3.org/2000/svg"
                        className="h-4 w-4"
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke="currentColor"
                        strokeWidth={2}
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21"
                        />
                      </svg>
                    ) : (
                      <svg
                        xmlns="http://www.w3.org/2000/svg"
                        className="h-4 w-4"
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke="currentColor"
                        strokeWidth={2}
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
                        />
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"
                        />
                      </svg>
                    )}
                  </button>
                </div>
                <button
                  type="button"
                  onClick={handleGeneratePassphrase}
                  disabled={isLoading}
                  className="notion-button-ghost mt-2 h-8 text-xs"
                >
                  {t('auth.generatePassphrase')}
                </button>
              </div>
            )}

            {/* Strength Indicator (Setup only) */}
            {isSetup && password.length > 0 && (
              <div className="animate-slide-up space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs text-surface-500 dark:text-surface-400">
                    {t('lockScreen.passwordStrength')}
                  </span>
                  <span className={`text-xs font-medium ${getStrengthTextColor(strength.score)}`}>
                    {t(
                      `strength.${strength.score === 0 ? 'veryWeak' : strength.score === 1 ? 'weak' : strength.score === 2 ? 'fair' : strength.score === 3 ? 'strong' : 'veryStrong'}`,
                    )}
                  </span>
                </div>
                <div className="flex gap-1">
                  {[0, 1, 2, 3, 4].map((i) => (
                    <div
                      key={i}
                      className={`h-1 flex-1 rounded-full transition-all duration-300 ${
                        i <= strength.score
                          ? getStrengthBarColor(strength.score)
                          : 'bg-surface-200 dark:bg-surface-700'
                      }`}
                    />
                  ))}
                </div>
                <p className="text-xs text-surface-400 dark:text-surface-500">
                  {t('lockScreen.entropyBits', { entropy: strength.entropy })}
                </p>
              </div>
            )}

            {/* Error Display */}
            <div aria-live="polite">
              {localError && (
                <div
                  role="alert"
                  id={passwordErrorId}
                  className="animate-slide-up rounded-lg border border-danger-400/30 bg-danger-50 px-4 py-3 dark:bg-danger-500/10"
                >
                  <div className="flex items-start gap-2">
                    <svg
                      xmlns="http://www.w3.org/2000/svg"
                      className="mt-0.5 h-4 w-4 shrink-0 text-danger-500"
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                      strokeWidth={2}
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
                      />
                    </svg>
                    <p className="text-sm text-danger-600 dark:text-danger-400">{localError}</p>
                  </div>
                </div>
              )}
              {remainingSeconds > 0 && (
                <p className="mt-2 text-sm text-danger-600 dark:text-danger-400">
                  {t('auth.throttle.retryIn', { seconds: remainingSeconds })}
                </p>
              )}
            </div>

            {/* Submit Button */}
            <button
              type="submit"
              disabled={isLoading || isCreatingVault || remainingSeconds > 0 || !password}
              className="notion-button-primary w-full rounded-lg py-2.5"
            >
              {isLoading || isCreatingVault ? (
                <span className="flex items-center gap-2">
                  <svg
                    className="h-4 w-4 animate-spin"
                    xmlns="http://www.w3.org/2000/svg"
                    fill="none"
                    viewBox="0 0 24 24"
                  >
                    <circle
                      className="opacity-25"
                      cx="12"
                      cy="12"
                      r="10"
                      stroke="currentColor"
                      strokeWidth="4"
                    />
                    <path
                      className="opacity-75"
                      fill="currentColor"
                      d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
                    />
                  </svg>
                  {isSetup ? t('auth.button.setupLoading') : t('auth.button.unlockLoading')}
                </span>
              ) : (
                <span className="flex items-center gap-2">
                  {remainingSeconds > 0 ? (
                    t('auth.throttle.retryIn', { seconds: remainingSeconds })
                  ) : isSetup ? (
                    <>
                      <svg
                        xmlns="http://www.w3.org/2000/svg"
                        className="h-4 w-4"
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke="currentColor"
                        strokeWidth={2}
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z"
                        />
                      </svg>
                      {t('auth.button.setup')}
                    </>
                  ) : (
                    <>
                      <svg
                        xmlns="http://www.w3.org/2000/svg"
                        className="h-4 w-4"
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke="currentColor"
                        strokeWidth={2}
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          d="M8 11V7a4 4 0 118 0m-4 8v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2z"
                        />
                      </svg>
                      {t('auth.button.unlock')}
                    </>
                  )}
                </span>
              )}
            </button>
          </form>
        )}

        {/* Footer */}
        <div className="mt-6 flex flex-col items-center gap-3">
          <p className="text-center text-xs text-surface-400 dark:text-surface-500">
            {isSetup ? t('auth.footer.setupInfo') : t('auth.footer.unlockInfo')}
          </p>
          {!isSetup && (
            <div className="flex w-full flex-col items-center gap-2">
              <DropZone onFileDropped={handleFileDropped} disabled={isLoading || isCreatingVault} />
              <div className="relative w-full text-center">
                <div className="absolute inset-0 flex items-center">
                  <div className="w-full border-t border-surface-200 dark:border-surface-700" />
                </div>
                <div className="relative flex justify-center text-xs">
                  <span className="bg-surface-50 px-2 text-surface-400 dark:bg-surface-900 dark:text-surface-500">
                    {t('lockScreen.or')}
                  </span>
                </div>
              </div>
              <div className="flex w-full items-center justify-center gap-3">
                {hasRecoveryKey && (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        setRecoveryMode(true);
                        setRecoveryError('');
                        setLocalError('');
                      }}
                      disabled={isLoading || isCreatingVault}
                      className="flex items-center gap-1.5 text-xs text-accent-500 transition-colors hover:text-accent-600 dark:text-accent-400 dark:hover:text-accent-300"
                    >
                      <svg
                        xmlns="http://www.w3.org/2000/svg"
                        className="h-3.5 w-3.5"
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke="currentColor"
                        strokeWidth={2}
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          d="M15 7a2 2 0 012 2m4 0a6 6 0 01-7.743 5.743L11 17H9v2H7v2H4a1 1 0 01-1-1v-2.586a1 1 0 01.293-.707l5.964-5.964A6 6 0 1121 9z"
                        />
                      </svg>
                      {t('recoveryKit.lockScreen.forgotLink')}
                    </button>
                    <span className="text-surface-300 dark:text-surface-600">•</span>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => setShowImportDialog(true)}
                  className="flex items-center gap-1.5 text-xs text-accent-500 transition-colors hover:text-accent-600 dark:text-accent-400 dark:hover:text-accent-300"
                >
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    className="h-3.5 w-3.5"
                    fill="none"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                    strokeWidth={2}
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      d="M4 16v-4a1 1 0 011-1h4m6 0h4a1 1 0 011 1v4m-5-5l-3-3m0 0l3-3m-3 3h12"
                    />
                  </svg>
                  {t('lockScreen.importData')}
                </button>
              </div>
            </div>
          )}

          {/* Link Portable Vault (available on first run and lock screen) */}
          <button
            type="button"
            onClick={() => setShowLinkPortableDialog(true)}
            disabled={isLoading || isCreatingVault || isLinkingVault}
            className="flex items-center gap-1.5 text-xs text-accent-500 transition-colors hover:text-accent-600 dark:text-accent-400 dark:hover:text-accent-300"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              className="h-3.5 w-3.5"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1"
              />
            </svg>
            {t('portableVault.linkButton')}
          </button>

          {/* Connect from WebDAV (new-device onboarding; available before unlock) */}
          <button
            type="button"
            onClick={() => setShowLinkWebDavDialog(true)}
            disabled={isLoading || isCreatingVault || isLinkingVault || isRestoringVault}
            className="flex items-center gap-1.5 text-xs text-accent-500 transition-colors hover:text-accent-600 dark:text-accent-400 dark:hover:text-accent-300"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              className="h-3.5 w-3.5"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M12 12v9m0 0l-3-3m3 3l3-3"
              />
            </svg>
            {t('lockScreen.connectWebDav.button')}
          </button>

          {/* Vault Management Buttons (shown on lock screen when vaults exist) */}
          {!isSetup && vaults.length > 0 && (
            <div className="flex w-full flex-wrap items-center justify-center gap-3 pt-1">
              <button
                type="button"
                onClick={() => setShowCreateVaultDialog(true)}
                disabled={isLoading || isCreatingVault}
                className="flex items-center gap-1.5 text-xs text-surface-500 transition-colors hover:text-surface-700 dark:text-surface-400 dark:hover:text-surface-300"
              >
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  className="h-3.5 w-3.5"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={2}
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M12 6v6m0 0v6m0-6h6m-6 0H6"
                  />
                </svg>
                {t('lockScreen.createVault')}
              </button>
              <span className="text-surface-300 dark:text-surface-600">•</span>
              <button
                type="button"
                onClick={() => setShowImportVaultDialog(true)}
                disabled={isLoading || isCreatingVault}
                className="flex items-center gap-1.5 text-xs text-surface-500 transition-colors hover:text-surface-700 dark:text-surface-400 dark:hover:text-surface-300"
              >
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  className="h-3.5 w-3.5"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={2}
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12"
                  />
                </svg>
                {t('lockScreen.importExistingVault')}
              </button>
              <span className="text-surface-300 dark:text-surface-600">•</span>
              <button
                type="button"
                onClick={() => setShowRestoreVaultDialog(true)}
                disabled={isLoading || isCreatingVault || isRestoringVault}
                className="flex items-center gap-1.5 text-xs text-surface-500 transition-colors hover:text-surface-700 dark:text-surface-400 dark:hover:text-surface-300"
              >
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  className="h-3.5 w-3.5"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={2}
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"
                  />
                </svg>
                {t('lockScreen.restoreVault')}
              </button>
            </div>
          )}
        </div>
      </div>

      <ImportDialog
        isOpen={showImportDialog}
        onClose={handleImportDialogClose}
        initialFile={droppedFile}
      />

      <CreateVaultDialog
        isOpen={showCreateVaultDialog}
        onClose={() => setShowCreateVaultDialog(false)}
        onCreateVault={handleCreateVault}
        isCreating={isCreatingVault}
      />

      <ImportVaultDialog
        isOpen={showImportVaultDialog}
        onClose={() => setShowImportVaultDialog(false)}
        onImportVault={handleImportVault}
        isImporting={isCreatingVault}
      />

      <RestoreVaultDialog
        isOpen={showRestoreVaultDialog}
        onClose={() => setShowRestoreVaultDialog(false)}
        onRestore={handleRestoreVault}
        onCheckNameExists={handleCheckVaultNameExists}
        isRestoring={isRestoringVault}
      />

      <LinkPortableVaultDialog
        isOpen={showLinkPortableDialog}
        onClose={() => setShowLinkPortableDialog(false)}
        onLink={linkPortable}
        isLinking={isLinkingVault}
      />

      <LinkWebDavVaultDialog
        isOpen={showLinkWebDavDialog}
        onClose={() => setShowLinkWebDavDialog(false)}
        onConnected={handleWebDavConnected}
      />

      <RecoveryKitModal
        isOpen={showRecoveredKitModal}
        kit={recoveredKit}
        onClose={() => {
          setShowRecoveredKitModal(false);
          setRecoveredKit(null);
          setRecoveryMode(false);
          void checkAuth();
        }}
      />

      <ExtensionPairingModal />
    </div>
  );
}
